/* Run the actual update scheduler with synthetic clock, network and storage
 * boundaries. No TLS requests, firmware, signed packages, or wall-clock sleeps. */
#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <pthread.h>
static time_t seconds, wall=1000000;
static unsigned hits, offline, settings, implicit, probes;
static int test_clock(clockid_t id, struct timespec *t) {
    t->tv_nsec=0;
    t->tv_sec=id==CLOCK_MONOTONIC ? seconds : wall;
    return 0;
}
static int test_wait(pthread_cond_t *cond, pthread_mutex_t *mutex, const struct timespec *until) {
    (void)cond; (void)mutex;
    assert(until->tv_sec>wall && until->tv_sec<=wall+60);
    seconds+=until->tv_sec-wall;
    /* Force alternating calendar corrections while monotonic time advances. */
    wall=wall==1000000 ? 1500000000 : 1000000;
    return ETIMEDOUT;
}
#define clock_gettime test_clock
#define pthread_cond_timedwait test_wait
#include "../src/update.c"
#undef clock_gettime
#undef pthread_cond_timedwait

int update_fetch_manifest(void *data,size_t cap,size_t *n) {
    (void)data;(void)cap;(void)n;
    const int schedule[]={15,86415,172815};
    const int retry[]={15,1815,88215};
    assert(hits<3);
    assert(seconds==(offline?retry:schedule)[hits]);
    if (++hits==3) { runtime->stop_requested=1; update_shutdown(); }
    return offline ? -1 : 0;
}
int update_manifest_verify(const void *data,size_t len,update_manifest_t *m) {
    (void)data;(void)len;(void)m;
    return -1; /* a completed request with invalid metadata must not retry early */
}
int update_version_code(const char *s){(void)s;assert(0);return -1;}
void tv_notify(const char *s){(void)s;assert(0);}
int play_clock_health(void){assert(implicit);return 0;}
int update_default_eligible(unsigned gen,uint32_t fw) {
    assert(implicit && !gen && fw==0x04030000 && seconds==15 && !probes);
    probes++;
    return 1;
}
const char *update_install(unsigned g,uint32_t fw,const update_manifest_t *m,const void *s,size_t n) {
    (void)g;(void)fw;(void)m;(void)s;(void)n;assert(0);return NULL;
}
int update_read_setting(char *out,size_t cap){(void)out;(void)cap;return implicit?1:-1;}
int update_write_setting(const char *s){assert(!strcmp(s,"notify"));settings++;return 0;}
int main(int argc,char **argv) {
    offline=argc>1 && !strcmp(argv[1],"offline");
    implicit=argc>2 && !strcmp(argv[2],"default");
    tv_runtime_t rt={0};
    rt.fw_version=0x04030000;
    update_init(&rt);
    if (!implicit) {
        assert(!update_mode("off") && settings==0);
        assert(update_mode("unknown")==-1 && settings==0);
        assert(!update_mode("notify") && !update_mode("notify") && settings==1);
    }
    update_thread(NULL);
    assert(hits==3);
    if (implicit) assert(probes==1 && mode==AUTO && settings==0);
    printf("PASS %s, elapsed simulated seconds %lld, settings writes %u\n",
           offline?"offline backoff":"daily schedule",(long long)seconds,settings);
    return 0;
}
