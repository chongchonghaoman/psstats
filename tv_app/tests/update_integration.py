"""Use the same synthetic console, foreground samples and databases as PSStats Lab.
Only 127.0.0.1 is used. The supplied ELF bytes are test data, never executed here.
"""
import argparse, json, os, threading, time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request
from unittest.mock import patch

import offline_clock as lab

class Source(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, code, body):
        self.send_response(code)
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError):
            pass

    def do_GET(self):
        s=self.server
        assert self.headers.get('Authorization') is None
        s.hits.append(self.path)
        if self.path=='/updates/psstats-connect/stable.manifest':
            if s.case=='offline': return self.send(503,b'unavailable')
            if s.case=='redirect': return self.send(302,b'')
            return self.send(200,s.manifest)
        assert self.path=='/updates/psstats-connect/30502/psstats-connect.elf'
        start,end=map(int,self.headers['Range'].removeprefix('bytes=').split('-'))
        assert 0<=start<=end<len(s.elf) and end-start+1<=262144
        s.ranges.append((start,end))
        if s.case in ('cancel','interrupt','start-playing') and not s.released.is_set():
            s.waiting.set()
            assert s.released.wait(10)
        body=s.elf[start:end+1]
        if s.case=='disconnect' and start: return self.send(503,b'')
        if s.case=='no-range': return self.send(200,body)
        if s.case=='short': return self.send(206,body[:-1])
        if s.case=='corrupt': body=bytes([body[0]^1])+body[1:]
        self.send_response(206)
        self.send_header('Content-Range',f'bytes {start}-{end}/{len(s.elf)}')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        try: self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError): pass

@contextmanager
def server(case,manifest,elf):
    with ThreadingHTTPServer(('127.0.0.1',0),Source) as s:
        s.case,s.manifest,s.elf=case,manifest,elf
        s.hits,s.ranges=[],[]
        s.waiting,s.released=threading.Event(),threading.Event()
        threading.Thread(target=s.serve_forever,args=(.03,),daemon=True).start()
        try:
            with patch.dict(os.environ,PSSTATS_TEST_UPDATE_PORT=str(s.server_port)):
                yield s
        finally:
            s.released.set()
            s.shutdown()

def poll(t,expected,seconds=8):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        got=t.get('/api/update')
        if got['state']==expected:return got
        time.sleep(.04)
    raise AssertionError((expected,got))

def post(t,mode='auto',expected=200,**edits):
    headers={'Content-Type':'application/json','Origin':t.url}
    for k,v in edits.items():
        if v is None: headers.pop(k,None)
        else: headers[k]=v
    req=Request(t.url+'/api/update',data=('{"mode":"'+mode+'"}').encode(),headers=headers)
    try:
        with lab.proxyless.open(req,timeout=3) as resp:
            assert resp.status==expected and json.load(resp)['mode']==mode
    except HTTPError as e:
        assert e.code==expected,(expected,e.code)
        e.close()

def main():
    parser=argparse.ArgumentParser()
    for k in ['host','elf','manifest','next-elf','next-manifest','limited-manifest']:
        parser.add_argument('--'+k,type=Path,required=True)
    a=parser.parse_args()
    lab.EXE=a.host.resolve()
    old,receipt,new,release,limited=(p.read_bytes() for p in
        [a.elf,a.manifest,a.next_elf,a.next_manifest,a.limited_manifest])
    results=[]
    def run(case,expected,fw=lab.FW4):
        page={'current':receipt,'incompatible':limited,'invalid':release.replace(b'build=30502',b'build=30509'),
              'truncated':release[:30],'rollback':release.replace(b'0.3.5',b'0.3.4')}.get(case,release)
        with server(case,page,new) as s, lab.Sim(fw,native=7200 if case=='native' else None) as t:
            folder=t.root/'data/ps5_autoloader'
            folder.mkdir()
            exe=folder/'psstats-connect.elf'
            meta=folder/'psstats-connect.elf.manifest'
            orig=old if case!='mismatch' else old[:-1]+bytes([old[-1]^1])
            exe.write_bytes(orig)
            if case!='missing': meta.write_bytes(receipt)
            if case=='symlink':
                exe.rename(folder/'other')
                exe.symlink_to(folder/'other')
            if case=='storage':(folder/'psstats-connect.elf.part').mkdir()
            if case=='recovery':
                meta.replace(folder/'psstats-connect.elf.pending')
            guard=t.dev/'device_1234abcd.json'
            guard.write_bytes(b'keep pairing and local data')
            extra=folder/'unrelated.elf'
            extra.write_bytes(b'never replace')
            t.start()
            info=poll(t,'disabled')
            assert info['mode']=='off' and info['build']==30501 and info['local']
            if case=='permissions':
                post(t,expected=403,Origin=None)
                post(t,expected=403,Origin='http://example.invalid')
                post(t,expected=403,Host='example.invalid',Origin='http://example.invalid')
                post(t,expected=403,**{'Content-Type':'text/plain'})
                post(t,'not-a-mode',expected=400)
                req=Request(t.url+'/api/update',headers={'Host':'example.invalid'})
                with lab.proxyless.open(req,timeout=3) as r: assert not json.load(r)['local']
                time.sleep(.15)
                assert not s.hits
            elif case=='notify':
                post(t,'notify')
                assert poll(t,'available')['latestBuild']==30502
                assert len(s.hits)==1 and not s.ranges
                post(t,'notify')
                time.sleep(.2)
                assert len(s.hits)==1
                t.stop(); t.start()
                assert poll(t,'available')['mode']=='notify'
                assert len(s.hits)==2 and not s.ranges
            else:
                if case in ('playing','native'):
                    t.tick(1);t.advance(3)
                    assert lab.secs(t.scan())==(7200 if case=='native' else 3)
                post(t)
                if case in ('cancel','interrupt','start-playing'):
                    assert s.waiting.wait(4)
                    if case=='cancel':post(t,'off')
                    elif case=='interrupt':t.stop(hard=True)
                    else:t.tick(1);t.advance(3)
                    s.released.set()
                    if case=='interrupt':
                        assert exe.read_bytes()==old and meta.read_bytes()==receipt
                        t.start()
                if case in ('playing','start-playing','native'):
                    poll(t,'paused')
                    assert len(s.ranges)==(1 if case=='start-playing' else 0)
                    t.advance(9)
                    assert lab.secs(t.scan())==(7200 if case=='native' else 12)
                    assert exe.read_bytes()==old
                    (t.root/'foreground-game').write_text('0 0 NONE 0')
            info=poll(t,expected)
            if expected=='ready':
                assert exe.read_bytes()==new and meta.read_bytes()==release
                assert (folder/'psstats-connect.elf.previous').read_bytes()==old
                assert (folder/'psstats-connect.elf.previous.manifest').read_bytes()==receipt
                assert t.get('/health')['build']==30501
                if case in ('playing','start-playing'):assert lab.secs(t.scan())==12
                if case=='native':
                    sample=t.scan()
                    assert lab.secs(sample)==7200 and not sample.get('playtimeEstimated')
                if case!='interrupt':assert sum(b-a+1 for a,b in s.ranges)==len(new)
            else:
                time.sleep(.12)
                assert exe.read_bytes()==orig and not (folder/'psstats-connect.elf.previous').exists()
                assert (not meta.exists() if case=='missing' else meta.read_bytes()==receipt)
            if case!='storage':assert not (folder/'psstats-connect.elf.part').exists()
            assert extra.read_bytes()==b'never replace' and guard.read_bytes()==b'keep pairing and local data'
            entry=dict(case=case,fw=fw,state=expected,ranges=len(s.ranges))
            results.append(entry)
            print('PASS',case,fw,expected,len(s.ranges),flush=True)
    for case,state in [('normal','ready'),('current','current'),('permissions','disabled'),
        ('notify','available'),('incompatible','incompatible'),('offline','offline'),
        ('redirect','offline'),('disconnect','offline'),('no-range','offline'),
        ('short','offline'),('invalid','invalid'),('truncated','invalid'),('corrupt','invalid'),
        ('missing','unsupported'),('mismatch','unsupported'),('symlink','unsupported'),
        ('storage','storage'),('cancel','disabled'),('interrupt','ready'),('recovery','ready'),
        ('playing','ready'),('start-playing','ready')]:
        run(case,state)
    run('native','ready',lab.FW10)
    run('unknown-firmware','incompatible','0x00000000')
    for fw in ['0x05500000','0x07610000',lab.FW10,'0x11600000']:
        run('normal','ready',fw)
    print(json.dumps({'passed':len(results),'cases':results},separators=(',',':')))
if __name__=='__main__':main()
