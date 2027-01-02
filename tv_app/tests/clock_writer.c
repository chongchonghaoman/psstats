/* HOST_TEST regression for the asynchronous play-clock writer.
 * The fsync wrapper is armed only after init, account selection, and the first
 * sample.  Thus playclock.lock acquisition/instance pinning is never stalled. */
#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <dirent.h>
#include <unistd.h>

static pthread_mutex_t gate_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t gate_cv = PTHREAD_COND_INITIALIZER;
static int block_fsync, entered_fsync, calls;

int __real_fsync(int);
int __wrap_fsync(int fd) {
    pthread_mutex_lock(&gate_mu);
    ++calls;
    if (block_fsync) {
        entered_fsync = 1;
        pthread_cond_broadcast(&gate_cv);
        while (block_fsync) pthread_cond_wait(&gate_cv, &gate_mu);
    }
    pthread_mutex_unlock(&gate_mu);
    return __real_fsync(fd);
}

/* The source is included deliberately, as in clock_policy.c, so HOST_TEST can
 * exercise process_sample without exporting its production-only test seam. */
#include "../src/play_clock.c"

static uint32_t uid = 0x1ea2f4d9u;
static int64_t tick;
static int app = 0x201;
static const char *title = "PPSA03355";

int collector_foreground_user(char text[9]) {
    snprintf(text, 9, "%08x", uid);
    return uid ? 0 : -1;
}

static sample_t sample(int stopped) {
    sample_t s = {0};
    tick += 1000;
    s.app = stopped ? 0 : app;
    s.uid = stopped ? 0 : uid;
    s.ms = tick;
    s.wall = 1900000000LL + tick / 1000;
    if (!stopped) strcpy(s.id, title);
    s.stopped = stopped;
    return s;
}

static void alarm_stop(int sig) { (void)sig; _exit(124); }
static void wait_entered(void) {
    pthread_mutex_lock(&gate_mu);
    while (!entered_fsync) pthread_cond_wait(&gate_cv, &gate_mu);
    pthread_mutex_unlock(&gate_mu);
}
static void release_fsync(void) {
    pthread_mutex_lock(&gate_mu);
    block_fsync = 0;
    pthread_cond_broadcast(&gate_cv);
    pthread_mutex_unlock(&gate_mu);
}
static void advance(int menu) {
    sample_t s=sample(0);
    if (menu) s.uid=0;
    process_sample(s,tick);
}

int main(void) {
    signal(SIGALRM,alarm_stop);
    alarm(15);
    assert(getenv("PS5STATS_ROOT") && *getenv("PS5STATS_ROOT"));
    assert(play_clock_init()==0);
    assert(play_clock_account(uid,"",0)==0);
    activity_title_t t={.title_id=title};
    play_clock_reconcile(uid,&t,1);
    tick=clock_state.written_ms-1000;
    advance(0);
    assert(play_clock_start_writer()==0);
    int unsaved=0;
    play_clock_revision(&unsaved);
    assert(!unsaved);
    pthread_mutex_lock(&gate_mu);
    block_fsync=1;
    calls=0;
    pthread_mutex_unlock(&gate_mu);
    for (int i=0;i<10;i++) advance(0);
    wait_entered();
    uint64_t before=play_clock_revision(&unsaved);
    assert(unsaved);
    advance(0);
    advance(0);
    assert(play_clock_revision(&unsaved)==before+2 && unsaved);
    /* Two forced saves with different totals must collapse to the latest. */
    advance(1);
    advance(0);
    advance(0);
    advance(1);
    assert(lookup(title)->observed_ms==13000 && play_clock_health()!=5);
    usleep(140000);
    release_fsync();
    for (int i=0;i<100;i++) {
        play_clock_revision(&unsaved);
        if (!unsaved) break;
        usleep(10000);
    }
    assert(!unsaved);
    play_clock_close();
    assert(calls==2);
    char path[112], *data=NULL;
    size_t n=0;
    ledger_path(uid,4,path);
    assert(!ps5stats_read_file(path,FILE_CAP,&data,&n,NULL));
    assert(n>=offsetof(ledger_t,rows)+sizeof(record_t)+32);
    unsigned char sum[32];
    checksum(data,n-32,sum);
    assert(!memcmp(sum,data+n-32,32));
    const ledger_t *l=(const ledger_t *)(const void *)data;
    assert(l->uid==uid && l->count==1 && !strcmp(l->rows[0].id,title));
    assert(l->rows[0].observed_ms==13000 && l->rows[0].timer_ms==13000);
    free(data);
    puts("PASS blocked fsync permits foreground samples, two pending saves merged, 13s persisted exactly once");
    return 0;
}
