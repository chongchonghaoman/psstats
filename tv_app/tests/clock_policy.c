/* Deterministic monotonic timestamps exercise the production policy. */
#include "play_clock.c"
#include <assert.h>
static const uint32_t alice=0x1ea2f4d9u, bob=0x1ea2f4dau;
static uint32_t user=0x1ea2f4d9u;
static int64_t now;
static int app=201;
static const char *title="PPSA03355";

int collector_foreground_user(char text[9]) {
    snprintf(text,9,"%08x",user);
    return user ? 0 : -1;
}

static activity_title_t refresh(int native, int seconds) {
    activity_title_t t={.title_id=title,.native_seconds=native,.seconds=seconds};
    play_clock_reconcile(user,&t,1);
    return t;
}

static unsigned step(int kind) {
    sample_t s={0};
    now+=1000;
    if (kind==1) {
        s.app=app;
        s.ms=now;
        s.wall=now/1000;
        s.uid=user;
        strcpy(s.id,title);
    } else if (kind==2) s.app=app;
    else if (!kind) s.stopped=1;
    else s.failed=1;
    return process_sample(s,now);
}

static void play(int samples) {
    for (int i=0;i<samples;i++) assert(step(1)==1);
}

static void expect(int native, int log, int total, int estimated) {
    activity_title_t t=refresh(native,log);
    assert(t.clock_seconds==total && t.use_clock==estimated);
}

static sample_t sample_at(const char *id, int app_id, uint32_t uid, int64_t ms,
                          int64_t wall) {
    sample_t s = {0};
    s.app = app_id; s.uid = uid; s.ms = ms; s.wall = wall;
    snprintf(s.id, sizeof(s.id), "%s", id);
    return s;
}

int main(int argc, char **argv) {
    (void)argv;
    assert(CHECKPOINT_MS == 12000);
    assert(INDEPENDENT_CHECKPOINT_MS == 10000 && RESOLVE_RETRY_MS == 2000);
    assert(getenv("PS5STATS_ROOT") && *getenv("PS5STATS_ROOT"));
    assert(play_clock_init()==0 && clock_state.ready);
    now=mono_ms();
    if (argc==1) {
        refresh(7200,0);
        now=clock_state.written_ms;
        play(11);
        assert(clock_state.dirty);
        play(1);
        assert(!clock_state.dirty);
        play(288);
        expect(7200,0,7200,0);
        assert(lookup(title)->observed_ms==299000);
        play(1);
        expect(7200,0,7500,1);
        for (int i=0;i<30;i++) expect(7200,7500,7500,1);
        puts("PASS 12-second checkpoint, 299s native, 300s fallback, 30 log replays unchanged");
    } else {
        expect(7200,0,7500,1);
        play(11);
        expect(7300,7500,7510,1);
        expect(7510,7510,7510,0);
        play(10);
        expect(7520,7520,7520,0);
        expect(0,7520,7520,1);
        play(10);
        expect(-1,7530,7530,1);
        expect(7530,7530,7530,0);
        puts("PASS persisted stall, partial/full native catch-up, missing and restored counter");
        user=bob;
        refresh(-1,0);
        assert(step(1)==2 && step(1)==2 && !lookup(title));
        assert(step(0)==5);
        play(11);
        expect(-1,10,10,1);
        user=alice;
        expect(7530,0,7530,0);
        assert(step(1)==2 && step(1)==2 && step(0)==5);
        ++app;
        play(21);
        expect(7550,0,7550,0);
        play(285);
        expect(7550,0,7550,0);
        expect(7835,0,7835,0);
        puts("PASS cross-player instance pin, same app ID after stop, per-title native reset");
        play(2);
        assert(step(2)==2 && !scan_due(now+7000));
        play(2);
        assert(!scan_due(now+60000));
        assert(step(0)==5 && !scan_due(now+2999));
        now+=3000;
        assert(scan_due(now)==alice && !scan_due(now));
        play(2);
        assert(step(2)==2 && !scan_due(now+8000));
        now+=60000;
        assert(scan_due(now)==alice);
        play(2);
        assert(step(0)==5);
        refresh(7835,0);
        assert(!scan_due(now+65000));
        assert(step(-1)==1 && play_clock_health()==4);
        for (int i=0;i<60;i++) assert(step(-1)==2);
        assert(step(0)==5 && step(-1)==1);
        puts("PASS normal 1/2/5s polling, 1s then 2s retries, debounce and coalesced scans");
    }
    /* Independent candidate-window regression.  The title is intentionally
       absent from allow[] for the first two samples, then becomes verified. */
    if (argc>1) {
        const char *candidate = "PPCS54321";
        int candidate_app = app + 100;
        int64_t epoch = 1900000000LL;
        user = alice;
        clock_state.instance = candidate_app;
        clock_state.instance_owner = alice;
        clock_state.last = (sample_t){0};
        clock_state.pending_uid = 0;
        clock_state.pending_ms = 0;
        assert(process_sample(sample_at(candidate,candidate_app,alice,100000,epoch),100000)==1);
        assert(process_sample(sample_at(candidate,candidate_app,alice,103000,epoch+3),103000)==1);
        assert(clock_state.pending_ms == 3000);

        activity_title_t verified = {.title_id=candidate,.native_seconds=0,.seconds=0};
        play_clock_reconcile(alice,&verified,1);
        assert(process_sample(sample_at(candidate,candidate_app,alice,104000,epoch+4),104000)==1);
        assert(clock_state.pending_ms == 0);
        record_t *cr = lookup(candidate);
        assert(cr && cr->observed_ms == 4000);

        /* A native catch-up is authoritative and must not replay the shadow. */
        verified.native_seconds = 4;
        play_clock_reconcile(alice,&verified,1);
        int64_t before = cr->observed_ms;
        assert(process_sample(sample_at(candidate,candidate_app,alice,105000,epoch+5),105000)==1);
        play_clock_reconcile(alice,&verified,1);
        assert(cr->observed_ms == before + 1000);

        /* A focus break and a long gap both discard an unverified candidate. */
        const char *lost = "PCAS67890";
        clock_state.last = (sample_t){0}; clock_state.pending_ms = 0;
        assert(process_sample(sample_at(lost,candidate_app,alice,200000,epoch+20),200000)==1);
        assert(process_sample(sample_at(lost,candidate_app,alice,201000,epoch+21),201000)==1);
        assert(clock_state.pending_ms == 1000);
        assert(process_sample(sample_at(lost,candidate_app,alice,202000,epoch+40),202000)==1);
        assert(!clock_state.pending_ms);
        assert(process_sample(sample_at(lost,candidate_app,alice,203000,epoch+41),203000)==1);
        assert(clock_state.pending_ms==1000);
        process_sample((sample_t){.app=candidate_app},204000);
        assert(!clock_state.pending_uid && !clock_state.pending_ms);
        for (int i=0;i<124;++i)
            process_sample(sample_at(lost,candidate_app,alice,205000+i*1000,epoch+43+i),205000+i*1000);
        activity_title_t late={.title_id=lost};
        play_clock_reconcile(alice,&late,1);
        process_sample(sample_at(lost,candidate_app,alice,329000,epoch+167),329000);
        assert(lookup(lost)->observed_ms==1000 && !clock_state.pending_uid);
        puts("PASS candidate short recovery, native no-replay, focus/timeout discard");
        title="CUSA39991";
        refresh(0,0);
        for (int i=0;i<11;i++)
            process_sample(sample_at(title,901,alice,400000+i*1000,epoch+200+i),400000+i*1000);
        activity_title_t old={.title_id=title,.seconds=5,.latest_log_end_ms=epoch*1000};
        for (int i=0;i<3;i++) {
            play_clock_reconcile(alice,&old,1);
            assert(old.clock_seconds==15);
        }
        old.seconds=12;
        old.latest_log_end_ms=(epoch+209)*1000;
        play_clock_reconcile(alice,&old,1);
        assert(old.clock_seconds==15);
        old.seconds=20;
        old.latest_log_end_ms=-1;
        play_clock_reconcile(alice,&old,1);
        assert(old.clock_seconds==20);
        puts("PASS short disjoint log, overlapping history, unknown dates and repeat protection");
        title="PPSA41234";
        refresh(7200,0);
        for (int i=0;i<=1200;i++) {
            process_sample(sample_at(title,902,alice,500000+i*1000,epoch+500+i),500000+i*1000);
            if (i && i%60==0) expect(7200+i,0,7200+i,0);
        }
        expect(8400,0,8400,0);
        assert(lookup(title)->observed_ms==1200000);
        puts("PASS 20 healthy native updates over 1200 seconds, no foreground double credit");
        title="CUSA33331";
        refresh(-1,0);
        int64_t base=clock_state.written_ms;
        for (int i=0;i<=3;i++)
            process_sample(sample_at(title,903,alice,base+i*1000,epoch+i),base+i*1000);
        assert(clock_state.dirty && lookup(title)->observed_ms==3000);
        /* The user changes system time during verified foreground play. */
        process_sample(sample_at(title,903,alice,base+4000,epoch+1),base+4000);
        process_sample(sample_at(title,903,alice,base+5000,epoch+2),base+5000);
        process_sample(sample_at(title,903,alice,base+6000,epoch+3),base+6000);
        process_sample(sample_at(title,903,alice,base+7000,epoch+4),base+7000);
        activity_title_t adjusted=refresh(-1,0);
        assert(adjusted.clock_seconds==7 && adjusted.foreground_ms==7000);
        assert(lookup(title)->first_ms<0);
        activity_session_rec_t intervals[8],live={0};
        size_t len=play_clock_history(alice,&adjusted,intervals,8,&live);
        assert(len==2 && intervals[0].duration_sec==3 && intervals[1].duration_sec==1);
        assert(intervals[0].end_ms<=intervals[1].start_ms);
        adjusted.seconds=7; adjusted.latest_log_end_ms=(epoch-100)*1000;
        play_clock_reconcile(alice,&adjusted,1);
        assert(adjusted.clock_seconds==7);
        process_sample(sample_at(title,903,alice,base+15000,epoch-120),base+15000);
        process_sample(sample_at(title,903,alice,base+15000,epoch-121),base+15000);
        process_sample(sample_at(title,903,alice,base+16000,epoch+600),base+16000);
        assert(lookup(title)->observed_ms==7000);
        puts("PASS deferred independent save, verified rollback, calendar dedup, gap and forward-jump rejection");
    }
    play_clock_close();
    return 0;
}
