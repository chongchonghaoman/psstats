"""Actual collector, persist/restart and signed upload path with synthetic users."""
import hashlib, json, os, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.request import Request, urlopen

A, B = 513995993, 513995994
GAME, NATIVE, OTHER = "PPSA03355", "CUSA10001", "PPSA20447"
tokens = {uid:"psd2."+letter*32+"."+letter*64 for uid,letter in [(A,"a"),(B,"b")]}
wire = []

class Receiver(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        uid = next(k for k,v in tokens.items() if self.headers["Authorization"]=="Bearer "+v)
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        wire.append((uid,self.path,body))
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true,"merged":true,"missing":[]}')

def auto_upload(uid,seconds,start=0):
    def match():
        return next((d for k,p,d in wire[start:] if k==uid and p=="/api/device/merge"
                     and d["clockV1"].get(GAME)==seconds),None)
    wait(match)
    return match()

def request(path,post=False,owner=None):
    headers={"X-PSStats-Owner":str(owner)} if owner else {}
    with urlopen(Request(base+path,data=b"{}" if post else None,headers=headers),timeout=8) as r:
        return json.load(r)

def wait(fn):
    for _ in range(150):
        try:
            if fn(): return
        except OSError: pass
        time.sleep(.06)
    raise RuntimeError("test timer timeout")

def put(name,data):
    f=root/"swap"
    f.write_text(data)
    f.replace(root/name)

def user(uid):
    put("foreground-user",f"{uid:08x}")

def tick(ms,app=100,focus=None,title=GAME):
    put("foreground-game",f"{app} {app if focus is None else focus} {title} {ms}")
    time.sleep(.16)

def log(key,seconds,title=GAME):
    with sqlite3.connect(activity) as db:
        payload={"appTitleId":title,"appSessionId":key,"appCategoryType":"game","fgTime":[seconds]}
        db.execute("INSERT INTO tbl_log VALUES('ApplicationSessionEnd','2026-12-17',?,?)",(json.dumps(payload),A))

def launch(fw="0x04030000"):
    global proc,base
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0));port=sock.getsockname()[1]
    base=f"http://127.0.0.1:{port}"
    env=dict(os.environ,PS5STATS_ROOT=str(root),PS5STATS_HTTP_PORT=str(port),
             PSSTATS_TEST_FW=fw,PS5STATS_NO_BROWSER="1",PS5STATS_PLAYER_TEST_PORT=str(server.server_port))
    proc=subprocess.Popen([sys.argv[1]],env=env)
    wait(lambda: request("/health"))

def stop():
    if proc.poll() is None:
        request("/quit")
        assert proc.wait(timeout=10)==0

def check(uid,seconds,khazan=616,native=7200):
    wait(lambda: request("/api/state")["profile"]["profileName"]==("Alice" if uid==A else "Bob"))
    owner=request("/api/state")["owner"]
    assert request("/api/rescan",True,owner)["ok"]
    state=request("/api/state")
    assert "foregroundTimeMs" not in json.dumps(state)
    games={g["titleId"]:g for g in state["profile"]["games"]}
    assert games[GAME]["playtimeSec"]==seconds, (seconds,games[GAME])
    assert games[NATIVE]["playtimeSec"]==native and not games[NATIVE].get("playtimeEstimated")
    assert games[OTHER]["playtimeSec"]==(khazan if uid==A else None)
    if seconds: assert games[GAME]["playtimeEstimated"] is True
    return owner

with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1",0),Receiver) as server:
    root=Path(tmp)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    app=root/"system_data/priv/mms/app.db"
    activity=root/"system_data/priv/system_logger2/nobackup/database/sl2_log.db"
    devices=root/"data/ps5stats"
    for path in [app.parent,activity.parent,devices]:path.mkdir(parents=True)
    with sqlite3.connect(app) as db:
        for uid,name in [(A,"Alice"),(B,"Bob")]:
            x=f"{uid:08x}"
            home=root/"user/home"/x
            home.mkdir(parents=True)
            (home/"username.dat").write_text(name)
            (devices/f"device_{x}.json").write_text(json.dumps({"uid":x,"token":tokens[uid]}))
            table="tbl_iconinfo_"+(f"{uid:010d}" if uid==A else x)
            db.execute(f"CREATE TABLE {table}(titleId TEXT,titleName TEXT,playedTimeOnConsole INTEGER)")
            db.executemany(f"INSERT INTO {table} VALUES(?,?,?)",[(GAME,"Hades",None),(NATIVE,"Native",7200),(OTHER,"Khazan",None)])
    with sqlite3.connect(activity) as db:
        db.execute("CREATE TABLE tbl_log(event_id TEXT,created_date TEXT,log TEXT,user_id0 INTEGER)")
    log("baseline",616,OTHER)
    user(A)
    launch()
    try:
        check(A,None)
        tick(1000); tick(4000); tick(6000)
        check(A,5)
        tick(7000,focus=11); tick(9000,focus=11)
        tick(10000); tick(11000); tick(55000); tick(56000)
        check(A,7)
        log("delay",7)
        log("delay",7)
        check(A,7)
        check(A,7)
        tick(58000)
        check(A,9)
        tick(59000,app=200,title=OTHER); tick(62000,app=200,title=OTHER)
        check(A,9,619)
        log("new",3,OTHER)
        check(A,9,619)
        tick(65000,app=300,title=NATIVE);tick(68000,app=300,title=NATIVE)
        check(A,9,619)
        print("PASS focus loss, sleep gap, duplicate/delayed logs, prior 616 + 3 = 619, authoritative native")
        tick(69000); user(B); check(B,None)
        tick(72000);tick(75000)
        check(B,None)
        # Give B a distinctive sample that never occurs in A's clock.
        tick(78000,app=400);tick(80500,app=400)
        owner=check(B,2)
        assert not any(path=="/api/device/sync" for _,path,_ in wire)
        sent=auto_upload(B,2)
        assert next(g for g in sent["games"] if g["titleId"]==GAME)["playtimeSec"]==2
        assert sent["diagnostics"]["activity_games"]==1
        user(A);check(A,9,619)
        tick(84000,app=401);tick(87000,app=401)
        check(A,12,619)
        # An unresolved user or unknown game must break the clock interval.
        put("foreground-user","invalid")
        tick(90000,app=401);user(A)
        tick(92000,app=401);tick(94000,app=402,title="PPSA66666")
        check(A,12,619)
        print("PASS A/B/A, same instance blocked for B, different instance tracked, automatic merge")
        stop()
        tick(1000000,app=401)
        launch()
        check(A,12,619)
        tick(1003000,app=401)
        owner=check(A,15,619)
        # Missing or rotating logs must not erase the persisted local floor.
        with sqlite3.connect(activity) as db:db.execute("DELETE FROM tbl_log")
        check(A,15,619)
        sent_a=auto_upload(A,15)
        assert all(d["profileName"]==("Alice" if k==A else "Bob") for k,p,d in wire if p=="/api/device/merge")
        assert next(g for g in sent_a["games"] if g["titleId"]==GAME)["playtimeSec"]==15
        def measured(d):
            return next(c["values"][1] for c in d["columns"] if c["table"]=="playclock" and c["name"]=="foregroundTimeMs")
        wait(lambda:any(k==A and d.get("schema")=="psstats.time-fields/1" and measured(d)=="15000" for k,_,d in wire))
        stop()
        # A periodic scan may also land between two ticks (A at 3s or 6s).
        # Check both ownership and monotonicity, including those snapshots.
        samples={uid:[int(measured(d)) for k,_,d in wire if k==uid and
                      d.get("schema")=="psstats.time-fields/1"] for uid in (A,B)}
        assert set(samples[B])=={0,2500}, samples
        assert set(samples[A])<={0,3000,5000,6000,7000,9000,12000,15000}, samples
        assert samples[A][-1]==15000 and samples[B][-1]==2500, samples
        assert all(values==sorted(values) for values in samples.values()), samples
        if len(sys.argv)>2:
            Path(sys.argv[2]).write_text(json.dumps([{"owner":"A" if k==A else "B","path":p,"body":d} for k,p,d in wire]))
        print("PASS restart without offline credit, rotating logs, independent account diagnostics and automatic sync")
        ledger=lambda uid: devices/f"playclock-{uid:08x}-{hashlib.sha256(tokens[uid][5:37].encode()).hexdigest()}.v4"
        # The previous process exited with Alice's game still in foreground.
        # Bob's own ledger exists, but that cannot transfer Alice's process.
        user(B);launch("0x07000000")
        tick(1004000,app=401);tick(1007000,app=401)
        check(B,2)
        stop()
        # Neither a copied ledger nor a foreign UID is trusted.
        ledger(B).write_bytes(ledger(A).read_bytes())
        user(B);launch()
        check(B,None)
        stop()
        high_start=len(wire)
        user(A);launch("0x11600005")
        tick(1010000);tick(1013000)
        check(A,18,619)
        stop()
        assert not any(d.get("schema")=="psstats.time-fields/1" for _,_,d in wire[high_start:])
        print("PASS copied ledger rejected, 11.60 resumes A's clock without extending deep diagnostics")
        # Fresh fixtures for the same library on every firmware. Leave no
        # native/log duration for Hades, but keep both other sources active.
        high_start=len(wire)
        table=f"tbl_iconinfo_{A:010d}"
        log("new-baseline",616,OTHER)
        for fw in ("0x07000000","0x11600005","0x00000000","0x04030000"):
            for condition in ("null","zero","missing"):
                ledger(A).unlink(missing_ok=True)
                (root/"foreground-game").unlink(missing_ok=True)
                with sqlite3.connect(app) as db:
                    db.execute(f"DROP TABLE {table}")
                    if condition=="missing":
                        db.execute(f"CREATE TABLE {table}(titleId TEXT,titleName TEXT)")
                        db.executemany(f"INSERT INTO {table} VALUES(?,?)",[(GAME,"Hades"),(OTHER,"Khazan"),(NATIVE,"Native")])
                    else:
                        db.execute(f"CREATE TABLE {table}(titleId TEXT,titleName TEXT,playedTimeOnConsole INTEGER)")
                        db.executemany(f"INSERT INTO {table} VALUES(?,?,?)",[(GAME,"Hades",0 if condition=="zero" else None),
                                             (OTHER,"Khazan",None),(NATIVE,"Native",7200)])
                start=len(wire)
                launch(fw)
                tick(1000);tick(4000);tick(6000)
                check(A,5,616,None if condition=="missing" else 7200)
                auto_upload(A,5,start)
                stop()
                segment=wire[start:]
                assert not any(p=="/api/device/sync" for _,p,_ in segment)
                assert any(d.get("schema")=="psstats.time-fields/1" for _,_,d in segment)==(fw=="0x04030000")
            print("PASS",fw,"null / zero / no native field; 5s timed, 616s log, native preserved if available")
        if len(sys.argv)>3:
            Path(sys.argv[3]).write_text(json.dumps([d for _,_,d in wire[high_start:]]))
        # A v0.3.4 ledger keeps its stream ID and observation watermark on upgrade.
        ledger(A).unlink()
        v3=ledger(A).with_suffix(".v3")
        owner=hashlib.sha256(tokens[A][5:37].encode()).digest()
        body=struct.pack("<4I32s32s",3,A,1,1,owner,b"v"*32)
        body+=struct.pack("<16sqqqiiqIIq",GAME.encode(),42000,642000,642000,100,1,0,2,0,0)
        original=body+hashlib.sha256(body).digest()
        v3.write_bytes(original)
        launch("0x04030000")
        check(A,642,616,None)
        stop()
        assert v3.read_bytes()==original and ledger(A).read_bytes()[48:80]==b"v"*32
        v3.unlink()
        print("PASS v0.3.4 ledger preserves observed seconds, owner and stream, original untouched")
        # Migrate a byte-compatible RC5 file and keep the original unchanged.
        ledger(A).unlink()
        old=devices/f"playclock-{A:08x}.v1"
        body=struct.pack("<4I",1,A,1,0)+struct.pack("<16sqqqii",GAME.encode(),900000,900000,0,100,1)
        original=body+hashlib.sha256(body).digest()
        old.write_bytes(original)
        tick(10000)
        launch("0x07000000")
        check(A,900,616,None)
        tick(13000)
        check(A,903,616,None)
        stop()
        assert old.read_bytes()==original and ledger(A).is_file()
        with sqlite3.connect(app) as db:
            db.execute(f"ALTER TABLE {table} ADD COLUMN playedTimeOnConsole INTEGER")
            db.execute(f"UPDATE {table} SET playedTimeOnConsole=903 WHERE titleId=?",(GAME,))
        launch("0x11600005")
        game=next(g for g in request("/api/state")["profile"]["games"] if g["titleId"]==GAME)
        assert game["playtimeSec"]==903 and not game.get("playtimeEstimated")
        stop()
        print("PASS RC5 migration 900 + 3 = 903; native 903 replaces estimate, no second credit")
    finally:
        stop()
        server.shutdown()
