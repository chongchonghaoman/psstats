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

int main(int argc, char **argv) {
    (void)argv;
    assert(getenv("PS5STATS_ROOT") && *getenv("PS5STATS_ROOT"));
    assert(play_clock_init()==0 && clock_state.ready);
    now=mono_ms();
    if (argc==1) {
        refresh(7200,0);
        now=clock_state.written_ms;
        play(59);
        assert(clock_state.dirty);
        play(1);
        assert(!clock_state.dirty);
        play(240);
        expect(7200,0,7200,0);
        assert(lookup(title)->observed_ms==299000);
        play(1);
        expect(7200,0,7500,1);
        for (int i=0;i<30;i++) expect(7200,7500,7500,1);
        puts("PASS 60-second checkpoint, 299s native, 300s fallback, 30 log replays unchanged");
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
        assert(step(-1)==2 && step(-1)==4 && step(-1)==8 && step(-1)==16);
        assert(step(-1)==30 && step(-1)==30 && step(0)==5 && step(-1)==2);
        puts("PASS 1/2/5-second polling, capped 30-second backoff, debounce and coalesced scans");
    }
    play_clock_close();
    return 0;
}
