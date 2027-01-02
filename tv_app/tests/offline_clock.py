"""PSStats release HOST_TEST. All files are synthetic. Traffic goes to loopback only."""
from pathlib import Path
import json, os, sys, threading, sqlite3, socket, tempfile, time, subprocess, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

if len(sys.argv) < 2:
    raise SystemExit("usage: offline_clock.py HOST_TEST [capture.json]")
EXE=Path(sys.argv[1]).resolve()
CAPTURE=Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else Path(tempfile.gettempdir())/'psstats-offline-clock.json'
FW4,FW10="0x04030000","0x10010000"
UID=513995993
G="PPSA50001"
H="CUSA50002"
proxyless=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        return s.getsockname()[1]

class Sink(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_POST(self):
        data=self.rfile.read(int(self.headers['Content-Length']))
        status=200
        if self.path=="/api/device/merge":
            status=self.server.status
            self.server.messages.append((status,{**json.loads(data),'_timerHeader':self.headers.get('X-PSStats-Timer')}))
        self.send_response(status)
        self.send_header('Content-Type','application/json')
        self.end_headers()
        self.wfile.write(b'{"ok":true,"merged":true,"missing":[]}' if status==200 else b'{"ok":false,"error":"offline_fixture"}')

def wait(pred):
    for _ in range(190):
        try:
            value=pred()
            if value:return value
        except OSError:pass
        time.sleep(.045)
    raise AssertionError("Local fixture timeout")

def game(profile,tid=G):return next(x for x in profile['games'] if x['titleId']==tid)

class Sim:
    def __init__(self,fw,linked=False,native=None,net=200):
        self.folder=tempfile.TemporaryDirectory(prefix="psstats-lab-")
        self.root=Path(self.folder.name)
        self.fw,self.ms,self.proc,self.pid=fw,0,None,76
        self.app=self.root/'system_data/priv/mms/app.db'
        self.logs=self.root/'system_data/priv/system_logger2/nobackup/database/sl2_log.db'
        self.dev=self.root/'data/ps5stats'
        home=self.root/'user/home'/f'{UID:08x}'
        for path in (self.app.parent,self.logs.parent,self.dev,home):path.mkdir(parents=True)
        (home/'username.dat').write_text('Local fixture')
        (self.root/'foreground-user').write_text(f'{UID:08x}')
        if linked:
            (self.dev/f'device_{UID:08x}.json').write_text(json.dumps({'uid':f'{UID:08x}','token':'psd2.'+'d'*32+'.'+'e'*64}))
        self.server=HTTPServer(('127.0.0.1',0),Sink)
        self.server.status=net
        self.server.messages=[]
        threading.Thread(target=self.server.serve_forever,args=(.04,),daemon=True).start()
        self.tbl=f'tbl_iconinfo_{UID:010d}'
        with sqlite3.connect(self.app) as db:
            db.execute(f'CREATE TABLE {self.tbl}(titleId TEXT,titleName TEXT)')
            db.executemany(f'INSERT INTO {self.tbl} VALUES(?,?)',[(G,'Offline Game'),(H,'Offline History')])
            if self.fw==FW10:
                db.execute(f'ALTER TABLE {self.tbl} ADD COLUMN playedTimeOnConsole INTEGER')
                db.execute(f'UPDATE {self.tbl} SET playedTimeOnConsole=? WHERE titleId=?',(native,G))
        with sqlite3.connect(self.logs) as db:
            db.execute('CREATE TABLE tbl_log(event_id TEXT,created_date TEXT,log TEXT,user_id0 INTEGER)')
    def __enter__(self):return self
    def __exit__(self,*args):
        try:self.stop()
        finally:
            self.server.shutdown(); self.server.server_close(); self.folder.cleanup()
    def history(self,tid,secs):
        with sqlite3.connect(self.logs) as db:
            if secs is None:
                db.execute('DELETE FROM tbl_log WHERE log LIKE ?',('%'+tid+'%',))
            else:
                detail={'appTitleId':tid,'appCategoryType':'game','appSessionId':'past-'+tid,'totalFgTime':secs}
                db.execute("INSERT INTO tbl_log VALUES('ApplicationSessionEnd','2026-07-03T12:00:00.00Z',?,?)",(json.dumps(detail),UID))
    def start(self):
        p=port()
        self.url='http://127.0.0.1:'+str(p)
        env=dict(os.environ,PS5STATS_ROOT=str(self.root),PSSTATS_TEST_FW=self.fw,
            PS5STATS_HTTP_PORT=str(p),PS5STATS_PLAYER_TEST_PORT=str(self.server.server_port),PS5STATS_NO_BROWSER='1')
        self.proc=subprocess.Popen([str(EXE)],cwd=self.root,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        wait(lambda:self.get('/api/state').get('profile',{}).get('games'))
    def stop(self,hard=False):
        if self.proc and self.proc.poll() is None:
            try:
                if hard:self.proc.kill()
                else:self.get('/quit')
                self.proc.wait(timeout=6)
            finally:
                if self.proc.poll() is None:self.proc.kill(); self.proc.wait()
    def get(self,path,owner=None):
        r=urllib.request.Request(self.url+path,data=b'{}' if owner else None,headers={'X-PSStats-Owner':str(owner)} if owner else {})
        with proxyless.open(r,timeout=3) as response:return json.load(response)
    def scan(self,tid=G,refresh=True):
        if refresh:assert self.get('/api/rescan',self.get('/api/state')['owner'])['ok']
        return game(self.get('/api/state')['profile'],tid)
    def tick(self,step,focused=True):
        self.ms+=1000*step
        f=self.root/'incoming'
        f.write_text(f'{self.pid} {self.pid if focused else 0} {G} {self.ms}')
        f.replace(self.root/'foreground-game')
        time.sleep(.117)
    def advance(self,seconds):
        while seconds:
            k=min(3,seconds)
            self.tick(k); seconds-=k
    def transfer(self,tid,stamp,status=200):
        def find():
            for code,r in reversed(self.server.messages):
                if code==status and r['clockV1'].get(tid)==stamp:return r
        return wait(find)
def secs(x):return x['playtimeSec']
def note(*s):print(*s,flush=True)
def totals_only(fw):
    with Sim(fw) as t:
        t.start(); t.tick(1);t.advance(12)
        before=t.scan(refresh=False)
        after=t.scan()
        assert secs(after)==12
        note('CLOCK_ONLY',fw,'snapshot-before',secs(before),'after-scan',secs(after),'date',after.get('lastPlayed'),'days',len(after.get('dailyPlaytime',[])),'sessions',len(after.get('sessions',[])))
        t.tick(3,False); t.tick(600,False); t.tick(1); t.advance(6)
        assert secs(t.scan())==18
        t.stop()
        t.start()
        value=secs(t.scan())
        assert value==18
        note('PASS',fw,'menu and long gap excluded, clean restart',value)
def log_rotation(fw):
    with Sim(fw,linked=True,net=503) as t:
        t.history(H,1800);t.start()
        failed=t.transfer(H,0,503)
        assert secs(game(failed,H))==1800
        assert t.get('/health')['sync_pending']
        t.stop()
        t.history(H,None)
        t.server.status=200
        t.start()
        after=t.scan(H)
        success=t.transfer(H,0)
        assert secs(after)==secs(game(success,H))==1800
        assert sum(x['seconds'] for x in after['dailyPlaytime'])==1800 and len(after['sessions'])==1
        wait(lambda:not t.get('/health')['sync_pending'])
        note('OFFLINE_ROTATE',fw,'unsynced',secs(game(failed,H)),'local',secs(after),'reconnected',secs(game(success,H)))
        return [success]
def log_shift(fw,early):
    with Sim(fw,linked=True) as t:
        if early:t.history(G,600)
        t.start(); packets=[t.transfer(G,0)]
        t.tick(1);t.advance(9)
        first=secs(t.scan());packets.append(t.transfer(G,9))
        if not early:
            t.history(G,600)
            second=secs(t.scan())
            late=wait(lambda:next((p for status,p in reversed(t.server.messages) if p['clockV1'].get(G)==9 and secs(game(p))==second),None))
            packets.append(late)
        else:second=first
        t.advance(10)
        third=secs(t.scan());packets.append(t.transfer(G,19))
        assert packets[-1]['clockV1'][G]==19
        assert second==609 and third==619,(first,second,third)
        assert len(game(packets[-1]).get('sessions',[]))==1
        t.tick(1,False)
        assert secs(t.scan())==619
        packets.append(wait(lambda:next((p for status,p in reversed(t.server.messages)
            if p['clockV1'].get(G)==19 and len(game(p).get('sessions',[]))==2),None)))
        note('OLD_LOG',fw,'pre-existing' if early else 'arrived-late',first,second,third,'foreground',packets[-1]['clockV1'][G])
        return packets
def crash_window():
    for hard in (False,True):
        with Sim(FW4) as t:
            t.start();t.tick(1);t.advance(27)
            if hard:
                time.sleep(14.0)
            t.stop(hard=hard)
            t.start()
            recovered=secs(t.scan())
            note('RESTART', 'forced' if hard else 'clean','27s, recovered',recovered)
            assert recovered == 27
def slow_native():
    with Sim(FW10,linked=True,native=7200) as t:
        t.start();packets=[t.transfer(G,0)]
        t.tick(1);t.advance(299)
        a=secs(t.scan());packets.append(t.transfer(G,299))
        with sqlite3.connect(t.app) as db:db.execute(f'UPDATE {t.tbl} SET playedTimeOnConsole=7201 WHERE titleId=?',(G,))
        b=secs(t.scan())
        assert a==7200 and b==7201
        packets.append(wait(lambda:next((p for status,p in reversed(t.server.messages) if p['clockV1'].get(G)==299 and secs(game(p))==b),None)))
        t.advance(300)
        c=secs(t.scan());packets.append(t.transfer(G,599))
        assert c==7799
        with sqlite3.connect(t.app) as db:db.execute(f'UPDATE {t.tbl} SET playedTimeOnConsole=7799 WHERE titleId=?',(G,))
        native=t.scan()
        assert secs(native)==7799 and not native.get('playtimeEstimated')
        assert len(native['sessions'])==1 and native['sessions'][0]['durationSec']==599
        packets.append(wait(lambda:next((p for status,p in reversed(t.server.messages)
            if p['clockV1'].get(G)==599 and secs(game(p))==7799 and not game(p).get('playtimeEstimated')),None)))
        note('SLOW_NATIVE',a,b,c,'foreground',packets[-1]['clockV1'][G],'baseline+foreground',7200+599)
        return packets
def foreground_retry(fw):
    with Sim(fw,linked=True,net=503,native=0) as t:
        t.start();t.transfer(G,0,503)
        t.tick(1);t.advance(12)
        snapshot=t.scan()
        assert secs(snapshot)==12
        assert snapshot.get('lastPlayed') and snapshot.get('dailyPlaytime') and snapshot.get('sessions')
        assert secs(game(t.transfer(G,12,503)))==12
        t.stop()
        t.server.status=200
        t.start()
        after=t.transfer(G,12)
        assert secs(game(after))==12
        restarted=t.scan()
        assert secs(restarted)==12 and restarted.get('lastPlayed') and restarted.get('dailyPlaytime')
        note('PASS',fw,'foreground 12 s retained on clean restart after failed upload; lastPlayed',game(after).get('lastPlayed'),'days',len(game(after).get('dailyPlaytime',[])))
        return [after]
def missing_owner():
    with Sim(FW4) as t:
        t.history(H,240)
        (t.root/'foreground-user').write_text('invalid')
        t.start();t.tick(1);t.advance(12)
        secs_without=secs(t.scan())
        health=t.get('/health')
        # Health values are a public numeric contract; do not silently accept
        # strings or a missing clock status while the user is unverified.
        assert isinstance(health.get('clock_health'), int)
        assert health['clock_health']==4
        note('NO_FOREGROUND_USER','single user','library',health['library'],'activity',health['activity'],'clock flags',[k for k in health if 'clock' in k or 'focus' in k],'foreground result',secs_without)
        (t.root/'foreground-user').write_text(f'{UID:08x}')
        t.scan()
        t.tick(1);t.advance(6)
        after=secs(t.scan())
        note('USER_RESTORED','current total',after)
        assert secs_without is None and after==6
def delayed_install():
    with Sim(FW4) as t:
        with sqlite3.connect(t.app) as db: db.execute(f'DELETE FROM {t.tbl} WHERE titleId=?',(G,))
        t.start()
        t.tick(1);t.advance(12)
        with sqlite3.connect(t.app) as db: db.execute(f'INSERT INTO {t.tbl} VALUES(?,?)',(G,"Offline game"))
        after=secs(t.scan())
        assert after is None or after == 0
        t.advance(6)
        confirmed=secs(t.scan())
        assert confirmed==18,confirmed
        note('NEW_TITLE','unverified before library scan, at validation',after,'after another 6s',confirmed)
def failed_storage():
    with Sim(FW4) as t:
        t.start()
        journal=next(t.dev.glob("playclock-*.v4"))
        before=journal.read_bytes()
        temporary=journal.with_suffix(".v4.tmp")
        temporary.mkdir()
        t.tick(1);t.advance(6)
        assert secs(t.scan())==6
        wait(lambda:t.get('/health')['clock_health']==5)
        health=t.get('/health')
        assert health['clock_health']==5 and health['clock_unsaved'] and journal.read_bytes()==before
        temporary.rmdir()
        wait(lambda:not t.get('/health')['clock_unsaved'])
        t.stop(hard=True); t.start()
        assert secs(t.scan())==6
        note('PASS failed temporary write leaves old file intact; automatic retry, hard restart = 6s')
if __name__=='__main__':
    cases={}
    for fw in (FW4,FW10):
        totals_only(fw)
        cases[fw+'-rotated']=log_rotation(fw)
        cases[fw+'-offline']=foreground_retry(fw)
        for early in (True,False):cases[fw+('-early' if early else '-late')]=log_shift(fw,early)
    missing_owner()
    delayed_install()
    failed_storage()
    crash_window()
    cases['slow-native']=slow_native()
    CAPTURE.parent.mkdir(parents=True, exist_ok=True)
    CAPTURE.write_text(json.dumps(cases), encoding='utf-8')
    note('COMPLETE: synthetic data only; captures',CAPTURE)
