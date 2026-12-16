import hashlib, sys, json, os, subprocess, tempfile, time, threading, sqlite3, socket
from http.server import BaseHTTPRequestHandler, HTTPServer
import urllib.request
from pathlib import Path
uid=513995993
code=f"{uid:08x}"
token="psd2."+"d"*32+"."+"e"*64
captures={}
reports=[]
class Receiver(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        assert self.headers["Authorization"]=="Bearer "+token
        raw=self.rfile.read(int(self.headers["Content-Length"]))
        data=json.loads(raw)
        assert b"never-transmit" not in raw
        if data.get("schema")=="psstats.time-fields/1":
            assert self.path=="/api/device/diagnostics"
            reports.append(data)
        else:
            captures[self.path]=data
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.end_headers()
        self.wfile.write(b'{"ok":true,"merged":true,"missing":[]}')
def wait_for(fn):
    for _ in range(80):
        if fn(): return
        time.sleep(.1)
    raise RuntimeError("capture timeout")
with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1",0),Receiver) as recv:
    root=Path(tmp)
    threading.Thread(target=recv.serve_forever,daemon=True).start()
    db1=root/"system_data/priv/mms/app.db"
    db2=root/"system_data/priv/system_logger2/nobackup/database/sl2_log.db"
    home=root/"user/home"/code
    device=root/"data/ps5stats"
    for p in [db1.parent,db2.parent,home,device]: p.mkdir(parents=True)
    (home/"username.dat").write_bytes(b'Diagnostic Test')
    (device/f"device_{code}.json").write_text(json.dumps({"uid":code,"token":token}))
    (root/"foreground-user").write_text(code)
    with sqlite3.connect(db1) as db:
        table=f"tbl_iconinfo_{uid:010d}"
        db.execute(f"CREATE TABLE {table}(titleId TEXT,titleName TEXT,playedTimeOnConsole INT,lastPlayedDateOnConsole TEXT,lastPlayedDate TEXT,lastAccessTime TEXT,gltTotalPlayedTime INT)")
        for i,(secs,col) in enumerate([(None,2),(0,0),(None,1),(99,4)]):
            dates=[None if j<col else f"2026-0{j+1}-01T12:00:00Z" for j in range(3)]
            db.execute(f"INSERT INTO {table} VALUES(?,?,?,?,?,?,?)",(f"PPSA{80000+i}",f"Diagnostic Sample {i}",secs,*dates,[None,0,77123,34][i]))
        db.execute(f"CREATE TABLE tbl_concepticoninfo_{uid:010d}(primaryTitleId TEXT,totalPlayedTime INT)")
        db.executemany(f"INSERT INTO tbl_concepticoninfo_{uid:010d} VALUES(?,?)",[("PPSA80000", 60),("PPSA80000",70),("PPSA80001",0),("PPSA81111",841)])
        db.execute(f"ALTER TABLE {table} ADD COLUMN accumulatedPlayDurationMs INTEGER")
        db.execute(f"UPDATE {table} SET accumulatedPlayDurationMs=62135596800000777 WHERE titleId='PPSA80000'")
        db.execute(f"ALTER TABLE {table} ADD COLUMN playTimeToken TEXT DEFAULT 'never-transmit'")
        db.execute(f"ALTER TABLE {table} ADD COLUMN playClockTicks TEXT DEFAULT 'never-transmit'")
        db.execute(f"CREATE TABLE tbl_iconinfo_{uid+1:010d}(titleId TEXT, secretPlayHours INT, otherPlayDuration INT)")
        db.execute(f"INSERT INTO tbl_iconinfo_{uid+1:010d} VALUES('PPSA80000',5555555,8888888)")
        db.execute("CREATE TABLE tbl_contentinfo(titleId TEXT, playTotalSeconds INTEGER)")
        db.execute("INSERT INTO tbl_contentinfo VALUES('PPSA80000',8888888)")
        db.execute("CREATE TABLE tbl_history(title_id TEXT,user_id INT,playTimeMs REAL)")
        db.executemany("INSERT INTO tbl_history VALUES('PPSA80000', ?,?)",[(uid,123.5),(uid+1,8888888)])
        db.execute(f"CREATE TABLE tbl_playhistory_{uid:010d}(appTitleId TEXT, active_minutes INTEGER)")
        db.execute(f"INSERT INTO tbl_playhistory_{uid:010d} VALUES('PPSA80000',44)")
    with sqlite3.connect(db2) as db:
        db.execute("CREATE TABLE tbl_log(event_id TEXT,created_date TEXT,log TEXT,user_id0 INTEGER)")
        # More than 300k expanded keys, most of them irrelevant. The final
        # attributed session must survive the diagnostic scan as well as totals.
        noisy={"appTitleId":"PPSA80001","appCategoryType":"ps5_game","appSessionId":"unused",
               "extra":{"playDurationMs":0, **{f"option{j}":j for j in range(64)}}}
        db.executemany("INSERT INTO tbl_log VALUES(?,?,?,?)",
                       [("ApplicationSessionStart","2026-07-16",json.dumps(noisy),uid)]*4650)
        for user,secs in [(uid,616),(uid+1,962)]:
            data={"appTitleId":"PPSA80000","appCategoryType":"ps5_game","appSessionId":"never-transmit"+str(user),"totalFgTime":secs}
            if user!=uid: data["otherStartTime"]=8888888
            else: data["extra"]={"totalSplitScreenTime":120,"sessionAccessToken":"never-transmit"}
            db.execute("INSERT INTO tbl_log VALUES(?,?,?,?)",("ApplicationSessionEndBi","2026-07-18T13:48:25.00Z",json.dumps(data),user))
        db.execute("CREATE TABLE tbl_pe(event_id TEXT,created_date TEXT,log TEXT,user_id INTEGER)")
        data={"appTitleId":"PPSA80001","appCategoryType":"game","fgTime":[0,3]}
        db.execute("INSERT INTO tbl_pe VALUES(?,?,?,?)",("ApplicationSessionEnd","2026-07-18",json.dumps(data),uid))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0));port=sock.getsockname()[1]
    base=f"http://127.0.0.1:{port}"
    proc=subprocess.Popen([sys.argv[1]],env=dict(os.environ,PSSTATS_TEST_FW='0x04030000',PS5STATS_ROOT=tmp,PS5STATS_HTTP_PORT=str(port),PS5STATS_NO_BROWSER="1",PS5STATS_PLAYER_TEST_PORT=str(recv.server_port)))
    try:
        wait_for(lambda:"/api/device/merge" in captures and reports)
        full=captures["/api/device/merge"]
        held={k:v for k,v in full["diagnostics"].items() if k!="date_sources"}
        assert not ({"games","date_sources","profileName","owner","uid","titleId"} & held.keys())
        assert held["activity_games"]==1 and held["library"]==4 and held["zero_times"]==held["unknown_times"]==1
        assert held["glt_positive"]==2 and held["concept_matched"]==2 and held["concept_positive"]==1 and held["access_dates"]==1
        assert len(reports)==1
        fields=reports[0]
        assert fields["fw"]=="0x04030000" and fields["library"]==4
        assert fields["log"]=="ok" and not fields["limited"], (fields["log"],fields["limited"])
        assert fields["libraryHash"]==hashlib.sha256("".join(f"PPSA{80000+i}\n" for i in range(4)).encode()).hexdigest()
        encoded=json.dumps(fields)
        assert all(value not in encoded for value in ("PPSA","Diagnostic Sample","otherPlayDuration","otherStartTime","8888888","playTimeToken",code,str(uid)))
        cols={(c["table"],c["name"]):c for c in fields["columns"]}
        assert cols["iconinfo","playedTimeOnConsole"]["values"]==[None,"0",None,"99"]
        assert cols["iconinfo","accumulatedPlayDurationMs"]["values"][0]=="62135596800000777"
        assert cols["iconinfo","playClockTicks"]["values"][0]=="?"
        assert cols["concepticoninfo","totalPlayedTime"]["values"]==[["60","70"],"0","-","-"]
        assert cols["concepticoninfo","totalPlayedTime"]["duplicates"]==1
        assert cols["playhistory","active_minutes"]["values"][0]=="44"
        assert cols["history","playTimeMs"]["values"][0]=="123.5"
        assert cols["contentinfo","playTotalSeconds"]["scope"]=="schema"
        assert "values" not in cols["contentinfo","playTotalSeconds"]
        assert cols["derived","sessionSeconds"]["values"]==[616,None,None,None]
        assert cols["derived","sessionTotalFgSeconds"]["values"]==[616,None,None,None]
        assert cols["derived","sessionSlotSeconds"]["values"]==[0,None,None,None]
        assert cols["log","totalFgTime"]["values"]==[1,0,0,0]
        assert cols["log","totalSplitScreenTime"]["values"]==[1,0,0,0]
        assert cols["log","playDurationMs"]["values"]==[0,4650,0,0]
        assert cols["pe","fgTime"]["values"]==[0,1,0,0]
        state=json.load(urllib.request.urlopen(base+"/api/state"))
        assert "diagnostics" not in state["profile"] and "date_sources" not in json.dumps(state) and 'time-fields' not in json.dumps(state)
        assert "/api/device/sync" not in captures
        assert full["diagnostics"]=={**held,"date_sources":"ACP-"}
        assert [g["playtimeSec"] for g in full["games"]]==[616,0,None,99]
        assert full["games"][0]["lastPlayed"].startswith("2026-03-01")
        print("PASS real collector -> automatic merge with diagnostics. Zero, unknown, activity and native values. All 3 date sources and no date. Second user excluded.")
        assert len(reports)==1
        with sqlite3.connect(db1) as db:
            db.execute(f"UPDATE {table} SET accumulatedPlayDurationMs=62135596800300777 WHERE titleId='PPSA80000'")
        wait_for(lambda:len(reports)>=2)
        changed=reports[1]
        assert changed!=fields and changed["libraryHash"]==fields["libraryHash"]
        assert any(c["name"]=="accumulatedPlayDurationMs" and c["values"][0]=="62135596800300777" for c in changed["columns"])
        print("PASS low-firmware table discovery, log keys, exact int64, null, missing, invalid, shared and duplicate rows, automatic delta")
        if len(sys.argv)>2:
            Path(sys.argv[2]).write_text(json.dumps({"held":held,"full":full,"fields":fields,"changed":changed}))
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        recv.shutdown()
