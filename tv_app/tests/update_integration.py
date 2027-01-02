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
        assert self.path==f'/updates/psstats-connect/{build(s.manifest)}/psstats-connect.elf'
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

def build(text):
    return int(text.split(b'\nbuild=',1)[1].splitlines()[0])

def check_defaults(old,receipt,previous,results):
    """Exercise an unmodified candidate host against its real signed pair."""
    one_file=old.endswith(b'PSSTATS1')
    def run(case,expected,mode,fw=lab.FW4):
        page=previous if case=='older' else receipt
        with server(case,page,old) as s, lab.Sim(fw) as t:
            folder=t.root/'data/ps5_autoloader'
            folder.mkdir()
            app=folder/'psstats-connect.elf'
            meta=folder/'psstats-connect.elf.manifest'
            pref=t.dev/'update-mode'
            if case=='usb':
                external=t.root/'mnt/usb0'
                external.mkdir(parents=True)
                (external/app.name).write_bytes(old)
                (external/meta.name).write_bytes(receipt)
            elif case!='pc':
                app.write_bytes(old if case!='tamper' else old[:-1]+bytes([old[-1]^1]))
                if case!='missing' and (not one_file or case in ('stale','paired','invalid-receipt','bad-link')):
                    meta.write_bytes(previous if case=='stale' else receipt)
            if case=='invalid-receipt':meta.write_bytes(receipt[:-14]+b'bad\n')
            if case=='bad-link':
                meta.rename(folder/'real')
                meta.symlink_to(folder/'real')
            if case=='hard-link':os.link(app,folder/'second')
            if case=='missing-app':app.unlink()
            prefs={'off':b'off','notify':b'notify','auto':b'auto','broken':b'auto\0off','empty':b''}
            if case in prefs:pref.write_bytes(prefs[case])
            if case=='unsafe-setting':pref.symlink_to(t.dev/'absent')
            if case=='setting-dir':pref.mkdir()
            if case=='write-failure':(t.dev/'update-mode.tmp').mkdir()
            before={p.name:p.read_bytes() for p in folder.iterdir()}
            t.start()
            data=poll(t,expected)
            assert data['build']==build(receipt) and data['mode']==mode,(case,data)
            if case in ('off','broken','empty','unsafe-setting','setting-dir'):
                time.sleep(.15)
                assert not s.hits,case
            else:
                assert len(s.hits)==1 and not s.ranges,case
            if case in prefs:assert pref.read_bytes()==prefs[case]
            elif case not in ('unsafe-setting','setting-dir'):assert not pref.exists()
            if case=='switch-off':
                post(t,'off')
                t.stop(); t.start()
                assert poll(t,'disabled')['mode']=='off' and pref.read_bytes()==b'off'
                assert len(s.hits)==1
            if case=='missing':
                post(t,'notify')
                assert pref.read_bytes()==b'notify' and len(s.hits)==1
                t.stop(); meta.write_bytes(receipt); t.start()
                before[meta.name]=receipt
                assert poll(t,'current')['mode']=='notify'
            if case=='write-failure':
                post(t,'off',503)
                assert poll(t,'storage')['mode']=='off'
                (t.dev/'update-mode.tmp').rmdir()
                post(t,'off')
                assert pref.read_bytes()==b'off'
            if case=='offline':
                t.tick(1); t.advance(12)
                assert lab.secs(t.scan())==12
                t.stop(); t.start()
                # The foreground fixture survives a client restart. The
                # worker must defer its idle probe until the player exits.
                poll(t,'paused')
                assert len(s.hits)==1 and not s.ranges
                (t.root/'foreground-game').write_text('0 0 NONE 0')
                assert poll(t,'offline')['mode']=='auto'
                assert len(s.hits)==2 and lab.secs(t.scan())==12 and not pref.exists()
            assert not s.ranges
            assert before=={p.name:p.read_bytes() for p in folder.iterdir()}
            if case=='usb':
                assert (external/app.name).read_bytes()==old and (external/meta.name).read_bytes()==receipt
            results.append(dict(case=case,fw=fw,state=expected,mode=mode,ranges=0))
            print('PASS default',case,fw,expected,mode,flush=True)
    for fw in (lab.FW4,'0x05500000','0x07610000',lab.FW10,'0x11600000'):
        run('current','current','auto',fw)
    for case in ('usb','pc','tamper','hard-link','missing-app','notify'):
        run(case,'current','notify')
    for case in ('missing','stale','invalid-receipt','bad-link'):
        run(case,'current','auto' if one_file else 'notify')
    if one_file:run('paired','current','auto')
    for case in ('off','broken','empty','unsafe-setting','setting-dir'):
        run(case,'disabled','off')
    for case in ('auto','switch-off','write-failure'):
        run(case,'current','auto')
    run('older','invalid','auto')
    run('unknown-fw','current','notify','0x00000000')
    run('offline','offline','auto')

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--defaults',action='store_true')
    parser.add_argument('--previous-manifest',type=Path)
    for k in ['host','elf','manifest']:
        parser.add_argument('--'+k,type=Path,required=True)
    for k in ['next-elf','next-manifest','limited-manifest']:
        parser.add_argument('--'+k,type=Path)
    a=parser.parse_args()
    lab.EXE=a.host.resolve()
    if a.defaults:
        if not a.previous_manifest:parser.error('--defaults requires --previous-manifest')
        results=[]
        check_defaults(a.elf.read_bytes(),a.manifest.read_bytes(),a.previous_manifest.read_bytes(),results)
        print(json.dumps({'passed':len(results),'cases':results},separators=(',',':')))
        return
    if not all((a.next_elf,a.next_manifest,a.limited_manifest)):
        parser.error('upgrade tests require a newer signed pair and an incompatible manifest')
    old,receipt,new,release,limited=(p.read_bytes() for p in
        [a.elf,a.manifest,a.next_elf,a.next_manifest,a.limited_manifest])
    results=[]
    def run(case,expected,fw=lab.FW4):
        page={'current':receipt,'incompatible':limited,'invalid':release.replace(b'build=',b'build=9'),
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
            pref=t.dev/'update-mode'
            implicit=case in ('normal','cancel','start-playing','interrupt','missing','mismatch','symlink')
            if not implicit:pref.write_text('off')
            t.start()
            if not implicit:
                info=poll(t,'disabled')
                assert info['mode']=='off' and info['build']==build(receipt) and info['local']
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
                assert poll(t,'available')['latestBuild']==build(release)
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
                if not implicit:post(t)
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
                assert t.get('/health')['build']==build(receipt)
                if implicit:assert info['mode']=='auto' and not pref.exists()
                if case in ('playing','start-playing'):assert lab.secs(t.scan())==12
                if case=='native':
                    sample=t.scan()
                    assert lab.secs(sample)==7200 and not sample.get('playtimeEstimated')
                if case!='interrupt':assert sum(b-a+1 for a,b in s.ranges)==len(new)
            else:
                time.sleep(.12)
                assert exe.read_bytes()==orig and not (folder/'psstats-connect.elf.previous').exists()
                assert (not meta.exists() if case=='missing' else meta.read_bytes()==receipt)
                if expected=='available':
                    assert info['mode']=='notify' and not s.ranges
                if case=='cancel':
                    assert pref.read_bytes()==b'off'
                    t.stop(); t.start()
                    assert poll(t,'disabled')['mode']=='off' and len(s.ranges)==1
            if case!='storage':assert not (folder/'psstats-connect.elf.part').exists()
            assert extra.read_bytes()==b'never replace' and guard.read_bytes()==b'keep pairing and local data'
            entry=dict(case=case,fw=fw,state=expected,ranges=len(s.ranges))
            results.append(entry)
            print('PASS',case,fw,expected,len(s.ranges),flush=True)
    for case,state in [('normal','ready'),('current','current'),('permissions','disabled'),
        ('notify','available'),('incompatible','incompatible'),('offline','offline'),
        ('redirect','offline'),('disconnect','offline'),('no-range','offline'),
        ('short','offline'),('invalid','invalid'),('truncated','invalid'),('corrupt','invalid'),
        ('missing','available'),('mismatch','available'),('symlink','available'),
        ('storage','storage'),('cancel','disabled'),('interrupt','ready'),('recovery','ready'),
        ('playing','ready'),('start-playing','ready')]:
        run(case,state)
    run('native','ready',lab.FW10)
    run('unknown-firmware','incompatible','0x00000000')
    for fw in ['0x05500000','0x07610000',lab.FW10,'0x11600000']:
        run('normal','ready',fw)
    print(json.dumps({'passed':len(results),'cases':results},separators=(',',':')))
if __name__=='__main__':main()
