#include "update.h"
#include "update_fetch.h"
#include "play_clock.h"
#include <stdio.h>
#include <string.h>
#include <time.h>

#define STR_INNER(x) #x
#define STR(x) STR_INNER(x)
static const char identity[]="PSSTATS-CONNECT/" PSSTATS_TV_VERSION "/" STR(PSSTATS_TV_BUILD);
enum { OFF, NOTIFY, AUTO };
static const char *const modes[]={"off","notify","auto"};
static pthread_mutex_t lock=PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake=PTHREAD_COND_INITIALIZER;
static unsigned revision;
static int mode, stopped, committed;
static int inferred, probe_pending;
static tv_runtime_t *runtime;
static const char *state="disabled";
static update_manifest_t latest;

void update_init(tv_runtime_t *rt) {
    runtime=rt;
    char setting[16];
    int preference=update_read_setting(setting,sizeof(setting));
    if (preference==1) {
        /* A missing preference is not an opt-out. Remain notify-only until the
           worker authenticates an existing internal install, even offline. */
        inferred=probe_pending=1;
        mode=NOTIFY;
    } else if (!preference) {
        if (!strcmp(setting,"auto")) mode=AUTO;
        if (!strcmp(setting,"notify")) mode=NOTIFY;
    }
    if (mode!=OFF) state=probe_pending ? "checking" : "waiting";
}
void update_shutdown(void) {
    pthread_mutex_lock(&lock);
    stopped=1;
    pthread_cond_broadcast(&wake);
    pthread_mutex_unlock(&lock);
}

int update_mode(const char *name) {
    int choice=OFF;
    while (choice<=AUTO && strcmp(name,modes[choice])) choice++;
    if (choice>AUTO) return -1;
    pthread_mutex_lock(&lock);
    int rc=0;
    if (stopped) rc=-1;
    else if (mode!=choice || inferred) {
        int changed=mode!=choice || probe_pending;
        if (update_write_setting(modes[choice])) {
            state="storage";
            rc=-1;
            /* A failed opt-out must still cancel this session. Report the
               storage error and allow a later click to retry persistence. */
            if (choice==AUTO || (mode!=AUTO && !probe_pending && choice!=OFF)) changed=0;
            else {
                mode=OFF;
                inferred=1;
                probe_pending=0;
                changed=1;
            }
        } else {
            mode=choice;
            inferred=probe_pending=0;
            if (changed) state=committed ? "ready" : (mode==OFF ? "disabled" : "waiting");
        }
        if (changed) {
            revision++;
            if (!committed) memset(&latest,0,sizeof(latest));
            pthread_cond_broadcast(&wake);
        }
    }
    pthread_mutex_unlock(&lock);
    return rc;
}

int update_status(char *out, size_t size, int local) {
    pthread_mutex_lock(&lock);
    int len=snprintf(out,size,
        "{\"mode\":\"%s\",\"state\":\"%s\",\"build\":%u,\"latestBuild\":%u,"
        "\"latestVersion\":\"%s\",\"local\":%s,\"identity\":\"%s\"}\n",
        modes[mode],state,(unsigned)PSSTATS_TV_BUILD,(unsigned)latest.build,
        latest.version,local?"true":"false",identity);
    pthread_mutex_unlock(&lock);
    return len>0 && (size_t)len<size ? len : -1;
}

static int active(unsigned gen) {
    return !stopped && !runtime->stop_requested && !committed && revision==gen && mode!=OFF;
}
static int mark(unsigned gen, const char *new_state) {
    pthread_mutex_lock(&lock);
    int ok=active(gen);
    if (ok) state=new_state;
    pthread_mutex_unlock(&lock);
    return ok;
}

/* Wait without holding the clock, sync or HTTP locks. Use monotonic time for
   scheduling, including consoles with an incorrect or reset wall clock. */
static int wait_for(unsigned gen, int seconds) {
    struct timespec start,now;
    if (clock_gettime(CLOCK_MONOTONIC,&start)) return 0;
    pthread_mutex_lock(&lock);
    for (;;) {
        if (!active(gen)) { pthread_mutex_unlock(&lock); return 0; }
        if (clock_gettime(CLOCK_MONOTONIC,&now)) { pthread_mutex_unlock(&lock); return 0; }
        int remaining=seconds-(int)(now.tv_sec-start.tv_sec);
        if (remaining<=0) break;
        struct timespec until;
        if (clock_gettime(CLOCK_REALTIME,&until)) { pthread_mutex_unlock(&lock); return 0; }
        until.tv_sec+=remaining>60 ? 60 : remaining;
        pthread_cond_timedwait(&wake,&lock,&until);
    }
    pthread_mutex_unlock(&lock);
    return 1;
}

int update_idle(unsigned gen,const char *phase) {
    /* Never guess that a missing or failed foreground API means idle. */
    while (play_clock_health()!=0) {
        if (!mark(gen,"paused") || !wait_for(gen,2)) return 0;
    }
    return mark(gen,phase);
}
int update_continue(unsigned gen) {
    return update_idle(gen,"downloading");
}
int update_begin_commit(unsigned gen) {
    pthread_mutex_lock(&lock);
    if (active(gen) && mode==AUTO) return 1;
    pthread_mutex_unlock(&lock);
    return 0;
}
void update_end_commit(int installed) {
    if (installed) { committed=1; state="ready"; }
    pthread_mutex_unlock(&lock);
}

static const char *check(unsigned gen, int automatic) {
    char text[2048];
    size_t size=0;
    update_manifest_t m;
    if (automatic && !update_idle(gen,"checking")) return "paused";
    if (!mark(gen,"checking") || update_fetch_manifest(text,sizeof(text),&size)) return "offline";
    if (update_manifest_verify(text,size,&m)) return "invalid";
    if (m.build<PSSTATS_TV_BUILD ||
        update_version_code(m.version)<update_version_code(PSSTATS_TV_VERSION) ||
        (m.build==PSSTATS_TV_BUILD && strcmp(m.version,PSSTATS_TV_VERSION))) return "invalid";
    if (m.build==PSSTATS_TV_BUILD) return "current";
    uint32_t fw=runtime->fw_version;
    if (!fw || (m.min_fw && fw<m.min_fw) || (m.max_fw && fw>m.max_fw)) return "incompatible";
    pthread_mutex_lock(&lock);
    if (active(gen)) latest=m;
    pthread_mutex_unlock(&lock);
    if (!automatic) {
        if (mark(gen,"available") && play_clock_health()==0) {
            char notice[128];
            snprintf(notice,sizeof(notice),"PSStats v%s (build %u) is available",m.version,(unsigned)m.build);
            tv_notify(notice);
        }
        return "available";
    }
    if (!update_continue(gen)) return "paused";
    return update_install(gen,fw,&m,text,size);
}

void *update_thread(void *arg) {
    (void)arg;
#ifndef HOST_TEST
    int grace=1;
#endif
    for (;;) {
        pthread_mutex_lock(&lock);
        while (!stopped && (mode==OFF || committed)) pthread_cond_wait(&wake,&lock);
        if (stopped || runtime->stop_requested) { pthread_mutex_unlock(&lock); break; }
        unsigned gen=revision;
        int automatic=mode==AUTO, probe=probe_pending;
        pthread_mutex_unlock(&lock);
#ifndef HOST_TEST
        /* Give initial game detection, ledger recovery and first sync priority. */
        if (grace && !wait_for(gen,15)) continue;
        grace=0;
#endif
        if (probe) {
            int eligible=update_default_eligible(gen,runtime->fw_version);
            pthread_mutex_lock(&lock);
            /* An explicit change while checking the file always wins. */
            if (!active(gen) || !probe_pending) {
                pthread_mutex_unlock(&lock);
                continue;
            }
            probe_pending=0;
            automatic=eligible;
            mode=automatic ? AUTO : NOTIFY;
            state="waiting";
            pthread_mutex_unlock(&lock);
        }
        const char *result=check(gen,automatic);
        if (!mark(gen,result)) continue;
        /* A failed connection gets a limited recovery opportunity. A completed
           check, invalid signature or unsupported install waits a full day. */
        if (!strcmp(result,"offline")) {
            if (!wait_for(gen,1800)) continue;
            result=check(gen,automatic);
            if (!mark(gen,result)) continue;
        }
        (void)wait_for(gen,86400);
    }
    return NULL;
}

