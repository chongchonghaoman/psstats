#include "play_clock.h"
#include "collector.h"
#include "common.h"
#include "bearssl_hash.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>
#ifndef HOST_TEST
#include <dlfcn.h>
#endif

/* Foreground sampling is independent of network requests and SQLite. The
   collector hands over a verified per-user allowlist at each scan. */
#define MAX_RECORDS 2048
#define MAX_MS 1000000000000LL
#define CHECKPOINT_MS 60000
#define STALLED_MS 300000
#define RESCAN_COOLDOWN_MS 60000
#define BACKGROUND_SETTLE_MS 8000
#define EXIT_SETTLE_MS 3000
#define MAX_STEP_MS 3500

enum { IMPORTED, NATIVE, ESTIMATED };

typedef struct {
    char id[16];
    int64_t observed_ms;   /* Time measured by this client only. */
    int64_t timer_ms;      /* Last disjoint baseline plus observed intervals. */
    int64_t floor_ms;      /* Published high-water mark, never an additive delta. */
    int32_t instance;
    int32_t sessions;
    /* RC5 ends here. Keep the preceding fields byte-compatible. */
    int64_t native_ms;     /* Last high native value for this exact player/title. */
    uint32_t mode, reserved;
    int64_t legacy_ms;     /* Frozen before any RC8 sampling. Never advances. */
} record_t;

#define RC5_RECORD_BYTES offsetof(record_t,native_ms)
_Static_assert(RC5_RECORD_BYTES == 48, "RC5 clock record layout");
#define RC7_RECORD_BYTES offsetof(record_t,legacy_ms)
_Static_assert(RC7_RECORD_BYTES == 64, "RC6/7 clock record layout");

typedef struct {
    uint32_t format, uid, count, reserved;
    unsigned char member[32], stream[32];
    record_t rows[MAX_RECORDS];
} ledger_t;

typedef struct {
    char id[16];
    int64_t baseline_ms, native_ms;
} eligible_t;

typedef struct {
    uint32_t uid;
    int app, stopped, failed;
    char id[16];
    int64_t ms, wall;
    const char *fail_reason;
    int fail_code;
} sample_t;

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static struct {
    int enabled, ready, dirty, count, api_error;
    int lock_fd;
    ledger_t ledger;
    eligible_t allow[TV_MAX_LIBRARY];
    sample_t last;
    int instance;
    uint32_t instance_owner;
    int64_t written_ms, rescan_ms, last_auto_ms;
    uint32_t rescan_owner;
    int rescan_app, checked_app, checked_attempts;
    int64_t checked_next_ms;
    int last_fail_code;
    const char *last_fail_reason;
    int64_t last_fail_log_ms;
    uint32_t member_uid;
    unsigned char member[32], seed[32];
    int established, separate, adopt_local;
} clock_state = {.lock_fd=-1};

static int64_t mono_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC,&t)) return 0;
    return (int64_t)t.tv_sec*1000 + t.tv_nsec/1000000;
}

static uint32_t foreground_user(void) {
    char text[9];
    if (collector_foreground_user(text)) return 0;
    uint32_t uid = (uint32_t)strtoul(text,NULL,16);
    return uid && uid != 255 && uid != UINT32_MAX ? uid : 0;
}

static void hex_digest(const unsigned char bytes[32], char hex[65]) {
    for (int i=0;i<32;i++) snprintf(hex+i*2,3,"%02x",bytes[i]);
}

static void ledger_path(uint32_t uid, int version, char path[112]) {
    if (version==3) {
        char key[65];
        hex_digest(clock_state.member,key);
        snprintf(path,112,PSSTATS_TV_DATA_DIR "/playclock-%08x-%s.v3",uid,key);
    } else snprintf(path,112,PSSTATS_TV_DATA_DIR "/playclock-%08x.v%d",uid,version);
}

static void checksum(const void *bytes, size_t n, unsigned char digest[32]) {
    br_sha256_context h;
    br_sha256_init(&h);
    br_sha256_update(&h,bytes,n);
    br_sha256_out(&h,digest);
}

static int write_bytes(int fd, const void *bytes, size_t n) {
    const unsigned char *p = bytes;
    while (n) {
        ssize_t k = write(fd,p,n);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        n -= (size_t)k;
        p += k;
    }
    return 0;
}

/* Single writer, atomic replacement, and a user-bound checksum. Never save
   timestamps as running state, so a restart cannot accrue offline time. */
static int checkpoint(void) {
    if (!clock_state.dirty) return 0;
    const ledger_t *l = &clock_state.ledger;
    size_t size = offsetof(ledger_t,rows) + l->count*sizeof(record_t);
    unsigned char digest[32];
    checksum(l,size,digest);
    char path[112], temp[128], host[PATH_MAX], tmp[PATH_MAX];
    ledger_path(l->uid,3,path);
    snprintf(temp,sizeof(temp),"%s.tmp",path);
    const char *to = rootpath(path,host,sizeof(host)), *from = rootpath(temp,tmp,sizeof(tmp));
    int fd = open(from,O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW,0600);
    if (fd < 0) return -1;
    int bad = write_bytes(fd,l,size) || write_bytes(fd,digest,sizeof(digest)) || fsync(fd);
    if (close(fd) || bad || rename(from,to)) return -1;
    clock_state.dirty = 0;
    clock_state.written_ms = mono_ms();
    return 0;
}

// Pin the old UID-only archive to at most one registered account. The member
// hash is local, independent of a pairing nonce. No account ID goes on wire.
static int claim_old_clock(uint32_t uid, const unsigned char member[32]) {
    char file[96],host[PATH_MAX];
    snprintf(file,sizeof(file),PSSTATS_TV_DATA_DIR "/playclock-%08x.member",uid);
    const char *path=rootpath(file,host,sizeof(host));
    int fd=open(path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if (fd>=0) {
        int bad=write_bytes(fd,member,32) || fsync(fd);
        if (close(fd) || bad) return -1;
        return 2; /* first account ever linked under RC8 */
    }
    if (errno!=EEXIST) return -1;
    char *data=NULL;
    size_t n=0;
    if (ps5stats_read_file(file,32,&data,&n,NULL) || n!=32) { free(data); return -1; }
    int different=memcmp(data,member,32)!=0;
    free(data);
    return different;
}

int play_clock_account(uint32_t uid,const char *token,int established) {
    if (!clock_state.enabled || !uid) return 0;
    unsigned char member[32]={0},seed[32]={0};
    int linked=token && *token;
    if (linked) {
        checksum(token+5,32,member); /* validated psd2.<member>.<proof> */
        br_sha256_context h;
        br_sha256_init(&h);
        br_sha256_update(&h,"PSStats/clock-v2/",17);
        br_sha256_update(&h,&uid,sizeof(uid));
        br_sha256_update(&h,token,strlen(token));
        br_sha256_out(&h,seed);
    }
    pthread_mutex_lock(&mu);
    if (uid==clock_state.member_uid && !memcmp(clock_state.member,member,32)) {
        pthread_mutex_unlock(&mu);
        return 0;
    }
    if (checkpoint()) { pthread_mutex_unlock(&mu); return -1; }
    int separate=linked ? claim_old_clock(uid,member) : 0;
    if (separate<0) { pthread_mutex_unlock(&mu); return -1; }
    clock_state.member_uid=uid;
    memcpy(clock_state.member,member,32);
    memcpy(clock_state.seed,seed,32);
    clock_state.established=linked && established;
    clock_state.separate=separate==1;
    clock_state.adopt_local=separate==2 && !established;
    clock_state.last=(sample_t){0};
    clock_state.count=0;
    clock_state.checked_app=0;
    clock_state.rescan_ms=clock_state.last_auto_ms=0;
    memset(&clock_state.ledger,0,sizeof(clock_state.ledger));
    pthread_mutex_unlock(&mu);
    return 0;
}

int play_clock_stream(uint32_t uid,char out[65],int *established,int *separate) {
    pthread_mutex_lock(&mu);
    ledger_t *l=&clock_state.ledger;
    int ready=uid && uid==l->uid && uid==clock_state.member_uid &&
              memcmp(l->stream,(unsigned char[32]){0},32);
    if (ready) {
        hex_digest(l->stream,out);
        *established=!!(l->reserved&1u);
        *separate=!!(l->reserved&2u);
    }
    pthread_mutex_unlock(&mu);
    return ready;
}

int play_clock_is_separate(uint32_t uid) {
    pthread_mutex_lock(&mu);
    int other=uid==clock_state.member_uid && clock_state.separate;
    pthread_mutex_unlock(&mu);
    return other;
}

static int select_player(uint32_t uid) {
    if (clock_state.member_uid && uid!=clock_state.member_uid) return -1;
    ledger_t *l = &clock_state.ledger;
    if (l->uid == uid) return 0;
    clock_state.last = (sample_t){0};
    clock_state.count = 0;
    clock_state.checked_app = 0;
    clock_state.rescan_ms = clock_state.last_auto_ms = 0;
    if (checkpoint()) return -1; /* retain unsaved state for its owner */
    memset(l,0,sizeof(*l));
    char path[112], *data = NULL;
    size_t n = 0, header = offsetof(ledger_t,rows);
    int error = 0;
    int version = 3;
    int adopting=0;
    for (; version; --version) {
        if (version<3 && clock_state.separate) { version=0; break; }
        ledger_path(uid,version,path);
        if (!ps5stats_read_file(path,sizeof(*l)+32,&data,&n,&error)) break;
        if (error != ENOENT) return -1;
        if (version==3 && clock_state.adopt_local) {
            // If RC8 first started unpaired, carry its offline time forward
            // on the very first registration only. A later rebind cannot
            // adopt any earlier member's file.
            snprintf(path,sizeof(path),PSSTATS_TV_DATA_DIR "/playclock-%08x-%064d.v3",uid,0);
            if (!ps5stats_read_file(path,sizeof(*l)+32,&data,&n,&error)) { adopting=1; break; }
            if (error!=ENOENT) return -1;
        }
    }
    clock_state.written_ms = mono_ms();
    size_t stride = version==1 ? RC5_RECORD_BYTES : version==2 ? RC7_RECORD_BYTES : sizeof(record_t);
    if (version<3) header=offsetof(ledger_t,member);
    int valid = !version || (n >= header+32 && n <= sizeof(*l)+32);
    if (valid && version) {
        unsigned char digest[32];
        checksum(data,n-32,digest);
        memcpy(l,data,header);
        valid = !memcmp(digest,data+n-32,32) && l->format == (unsigned)version && l->uid == uid &&
                l->count <= MAX_RECORDS && n == header+l->count*stride+32 &&
                (version<3 || (!memcmp(l->member,adopting ? (unsigned char[32]){0} : clock_state.member,32) && l->reserved<=3 &&
                 !!(l->reserved&2u)==clock_state.separate));
        for (unsigned i = 0; valid && i < l->count; i++) {
            memcpy(&l->rows[i],data+header+i*stride,stride);
            const record_t *r = &l->rows[i];
            valid = r->id[0] && memchr(r->id,0,sizeof(r->id)) && r->sessions > 0 && r->sessions <= 30000 &&
                    r->observed_ms >= 0 && r->observed_ms <= MAX_MS && r->timer_ms >= 0 &&
                    r->timer_ms <= MAX_MS && r->floor_ms >= 0 && r->floor_ms <= MAX_MS &&
                    r->mode <= ESTIMATED && r->native_ms >= 0 && r->native_ms <= MAX_MS &&
                    r->legacy_ms>=0 && r->legacy_ms<=r->observed_ms;
            if (valid && (version<3 || adopting)) l->rows[i].legacy_ms=r->observed_ms;
        }
    }
    free(data);
    if (!valid) {
        memset(l,0,sizeof(*l));
        ps5stats_log("clock: unreadable ledger, leaving it untouched");
        return -1;
    }
    if (version<3 || adopting) {
        l->uid=uid;
        l->format=3;
        l->reserved=(clock_state.established ? 1u:0u) | (clock_state.separate ? 2u:0u);
        memcpy(l->member,clock_state.member,32);
        memcpy(l->stream,clock_state.seed,32);
        clock_state.dirty=1;
        if (checkpoint()) return -1;
    }
    return 0;
}

static record_t *lookup(const char *title) {
    ledger_t *l = &clock_state.ledger;
    for (unsigned i=0; i<l->count; i++) if (!strcmp(l->rows[i].id,title)) return &l->rows[i];
    return NULL;
}

static int64_t larger(int64_t a, int64_t b) { return a > b ? a : b; }

/* On regular scans, keep healthy native games out of the session reader.
   A stalled counter must still be eligible even in an all-positive library.
   The timer always receives the entire library, in either order. */
int play_clock_log_targets(uint32_t uid, activity_title_t *titles, int count, int *order) {
    int verified = clock_state.enabled && uid && uid == foreground_user();
    int wanted = 0;
    pthread_mutex_lock(&mu);
    if (verified && select_player(uid)) verified = 0;
    for (int i=0; i<count; i++) {
        int64_t native = titles[i].native_seconds*1000;
        const record_t *r = verified ? lookup(titles[i].title_id) : NULL;
        if (native > 0 && (!r || (r->mode == NATIVE && native >= r->native_ms &&
            (native > r->native_ms || r->timer_ms-native < STALLED_MS)))) continue;
        if (i != wanted) {
            activity_title_t tmp = titles[wanted];
            titles[wanted] = titles[i];
            titles[i] = tmp;
            int original = order[wanted];
            order[wanted] = order[i];
            order[i] = original;
        }
        ++wanted;
    }
    pthread_mutex_unlock(&mu);
    return wanted;
}

/* Native, log and foreground time measure overlapping intervals. A healthy
   native counter hides the shadow interval. Only an actual foreground gap
   of five minutes with no increase can promote a positive counter's shadow.
   A system catch-up replaces the estimate; never add its increment again. */
static void reconcile_record(record_t *r, activity_title_t *t, int64_t native, int64_t log) {
    if (r->mode == IMPORTED) {
        /* RC5 also timed healthy titles in the background. Do not publish that
           old shadow in place of a valid native counter when upgrading. */
        r->mode = ESTIMATED;
        if (r->floor_ms && native >= r->floor_ms && r->timer_ms-native < STALLED_MS)
            r->timer_ms = native;
    }
    /* A native value is integral seconds; 903 s covers a displayed 903.8 s. */
    if (native && native/1000 >= r->floor_ms/1000 &&
        ((r->mode == NATIVE && native > r->native_ms) ||
         (r->mode == ESTIMATED && native/1000 >= r->timer_ms/1000))) {
        r->mode = NATIVE;
        r->floor_ms = r->timer_ms = native;
    }
    if (!native || native < r->native_ms ||
        (r->mode == NATIVE && r->timer_ms - native >= STALLED_MS)) {
        r->mode = ESTIMATED;
    }
    r->native_ms = larger(r->native_ms,native);
    if (r->mode == ESTIMATED) {
        r->floor_ms = larger(larger(r->floor_ms,r->timer_ms),larger(native,log));
        t->use_clock = 1;
    }
    t->clock_seconds = r->floor_ms/1000;
    t->foreground_ms = r->observed_ms;
    t->legacy_ms = r->legacy_ms;
    t->clock_sessions = r->sessions;
}

void play_clock_reconcile(uint32_t uid, activity_title_t *titles, int count) {
    if (!clock_state.enabled || !uid || count < 0 || count > TV_MAX_LIBRARY || uid != foreground_user()) return;
    pthread_mutex_lock(&mu);
    if (!select_player(uid)) {
        /* This full scan satisfies any pending focus-triggered refresh. */
        clock_state.rescan_ms = 0;
        clock_state.count = count;
        for (int i=0; i<count; i++) {
            activity_title_t *t = &titles[i];
            eligible_t *a = &clock_state.allow[i];
            strcpy(a->id,t->title_id);
            int64_t log_ms = t->seconds > 0 && t->seconds <= MAX_MS/1000 ? t->seconds*1000 : 0;
            a->native_ms = t->native_seconds > 0 && t->native_seconds <= MAX_MS/1000 ? t->native_seconds*1000 : 0;
            a->baseline_ms = a->native_ms ? a->native_ms : log_ms;
            t->clock_ready = clock_state.ready && !clock_state.api_error;
            record_t *r = lookup(t->title_id);
            if (!r) continue;
            record_t old = *r;
            reconcile_record(r,t,a->native_ms,log_ms);
            if (memcmp(&old,r,sizeof(old))) clock_state.dirty = 1;
        }
        if (checkpoint()) ps5stats_log("clock: checkpoint failed, will retry");
    }
    pthread_mutex_unlock(&mu);
}

#ifndef HOST_TEST
/* Resolve the optional focus API once. An unavailable service must not stop
   an older system loading the ELF or turn mere process lifetime into play. */
static int (*running_app)(void);
static int (*app_title)(int,char *);
static int (*focused_app)(void *,void *);
static int (*other_focus)(void *,void *);
static void resolve_services(void) {
    void *lib = dlopen("libSceSystemService.sprx",RTLD_LAZY);
    if (!lib) lib = RTLD_DEFAULT;
    running_app = dlsym(lib,"sceSystemServiceGetAppIdOfRunningBigApp");
    if (!running_app) running_app = dlsym(lib,"sceLncUtilGetAppIdOfRunningBigApp");
    app_title = dlsym(lib,"sceSystemServiceGetAppTitleId");
    if (!app_title) app_title = dlsym(lib,"sceLncUtilGetAppTitleId");
    focused_app = dlsym(lib,"sceSystemServiceGetAppFocusedAppStatus");
    other_focus = dlsym(lib,"sceLncUtilGetAppFocusedAppStatus");
    clock_state.ready = running_app && app_title && (focused_app || other_focus);
}

#endif

/* Remember which player first owned the still-running instance, even across
   an ELF restart. The local lock contains no time or cloud credentials. */
static int remember_instance(int app, uint32_t uid) {
    uint32_t owner[4] = {(uint32_t)app,uid,~(uint32_t)app,~uid};
    int fd = clock_state.lock_fd;
    if (lseek(fd,0,SEEK_SET) < 0 || write_bytes(fd,owner,sizeof(owner)) || fsync(fd)) return -1;
    clock_state.instance = app;
    clock_state.instance_owner = uid;
    return 0;
}

int play_clock_init(void) {
    tv_ensure_dir(PSSTATS_TV_DATA_DIR);
    char host[PATH_MAX];
    int fd = open(rootpath(PSSTATS_TV_DATA_DIR "/playclock.lock",host,sizeof(host)),
                  O_RDWR|O_CREAT|O_NOFOLLOW,0600);
    int rc = -1;
    /* An older copy may be checkpointing after the local /quit request. */
    for (int i=0; fd >= 0 && i<21; ++i) {
        rc = flock(fd,LOCK_EX|LOCK_NB);
        if (!rc || errno != EWOULDBLOCK || i==20) break;
        const struct timespec wait = {0,100000000};
        nanosleep(&wait,NULL);
    }
    if (rc) {
        int busy = fd >= 0 && errno == EWOULDBLOCK;
        if (fd >= 0) close(fd);
        ps5stats_log("clock: exclusive state unavailable");
        return busy ? -1 : 0;
    }
    clock_state.lock_fd = fd;
    uint32_t saved[4];
    ssize_t n = read(fd,saved,sizeof(saved));
    if (n == (ssize_t)sizeof(saved) && saved[0] <= INT32_MAX && saved[0] == ~saved[2] &&
        saved[1] == ~saved[3] && !!saved[0] == !!saved[1]) {
        clock_state.instance = (int)saved[0];
        clock_state.instance_owner = saved[1];
    } else if (n != 0) {
        /* Do not reassign an unknown, possibly inherited game until exit. */
        clock_state.instance = -1;
    }
    clock_state.enabled = 1;
#ifdef HOST_TEST
    clock_state.ready = 1;
#else
    resolve_services();
#endif
    if (!clock_state.ready) ps5stats_log("clock: focus API unavailable, no new samples");
    return 0;
}

static sample_t read_sample(void) {
    sample_t s = {0};
    int focus = 0;
    char title[64] = {0};
#ifdef HOST_TEST
    char file[PATH_MAX];
    FILE *f = fopen(rootpath("/foreground-game",file,sizeof(file)),"r");
    if (!f) return s;
    long long ms = 0;
    int n = fscanf(f,"%d %d %63s %lld",&s.app,&focus,title,&ms);
    fclose(f);
    if (n < 3) {
        return (sample_t){.failed=1, .fail_reason="host_fixture_short"};
    }
    if (!s.app) s.stopped = 1;
    if (n == 4) s.ms = ms;
#else
    s.app = running_app();
    if (s.app <= 0) { s.stopped = s.app == 0; return s; }
#endif
    if (s.app <= 0) return s;
    uint32_t uid = foreground_user();
    if (!uid) {
        s.failed = 1;
        s.fail_reason = "fg_user";
        return s;
    }
#ifndef HOST_TEST
    /* The leading word of the focused-app status is the app ID. Both
       output regions are private aligned scratch space, never persisted. */
    _Alignas(16) uint32_t status[256] = {0}, extra[256] = {0};
    int result = focused_app ? focused_app(status,extra) : -1;
    if (result != 0 && other_focus && other_focus != focused_app) {
        memset(status,0,sizeof(status));
        memset(extra,0,sizeof(extra));
        result = other_focus(status,extra);
    }
    if (result != 0) {
        s.failed = 1;
        s.fail_reason = "focused_app";
        s.fail_code = result;
        return s;
    }
    memcpy(&focus,status,sizeof(focus));
    if (focus != s.app) return s;
    int trc = app_title(s.app,title);
    if (trc != 0 || !title[0]) {
        s.failed = 1;
        s.fail_reason = "app_title";
        s.fail_code = trc;
        return s;
    }
    if (running_app() != s.app) return s;
#endif
    title[sizeof(title)-1] = 0;
    if (s.app <= 0 || focus != s.app || strlen(title) >= sizeof(s.id) || !title[0] ||
        uid != foreground_user()) return s;
    strcpy(s.id,title);
    s.uid = uid;
    if (!s.ms) s.ms = mono_ms();
    s.wall = time(NULL);
    return s;
}

static unsigned process_sample(sample_t s, int64_t now) {
    pthread_mutex_lock(&mu);
    unsigned delay = s.app <= 0 ? 5 : s.uid ? 1 : 2;
    if (s.failed) {
        if (!clock_state.api_error ||
            (now - clock_state.last_fail_log_ms >= 60000 &&
             (clock_state.last_fail_code != s.fail_code || clock_state.last_fail_reason != s.fail_reason))) {
            ps5stats_log("clock: player or focus unavailable (%s rc=0x%x), backing off",
                         s.fail_reason ? s.fail_reason : "unknown", (unsigned)s.fail_code);
            clock_state.last_fail_log_ms = now;
            clock_state.last_fail_reason = s.fail_reason;
            clock_state.last_fail_code = s.fail_code;
        }
        if (clock_state.api_error < 5) ++clock_state.api_error;
        delay = clock_state.api_error == 5 ? 30 : 1u << clock_state.api_error;
    } else clock_state.api_error = 0;
    const sample_t prev = clock_state.last;
    ledger_t *l = &clock_state.ledger;
    eligible_t *game = NULL;
    if (s.uid && s.uid == l->uid) {
        for (int i=0; i<clock_state.count; i++) {
            if (!strcmp(clock_state.allow[i].id,s.id)) { game = &clock_state.allow[i]; break; }
        }
    }
    /* If the user switches while the same game is still running, do not
       assign an existing running instance to the newly selected account. */
    int old_app = clock_state.instance;
    uint32_t closed_uid = s.stopped && old_app > 0 ? clock_state.instance_owner : 0;
    if (s.stopped && clock_state.instance) {
        clock_state.checked_app = 0;
        clock_state.checked_attempts = 0;
        clock_state.checked_next_ms = 0;
        if (closed_uid == l->uid) {
            for (uint32_t i=0; i<l->count; i++) {
                if (l->rows[i].instance == old_app) {
                    l->rows[i].instance = 0;
                    clock_state.dirty = 1;
                }
            }
        }
        if (remember_instance(0,0)) clock_state.instance = -1;
    } else if (s.app > 0 && s.uid && clock_state.instance >= 0 && s.app != clock_state.instance) {
        if (remember_instance(s.app,s.uid)) clock_state.instance = -1;
    }
    int in_menu = s.app > 0 && !s.uid && !s.failed;
    /* A game installed after launch may lag in app.db WAL/checkpoint; retry
       rescan a few times cleanly, without counting unverified titles. */
    if (!game && s.uid && s.uid == l->uid && s.uid == clock_state.instance_owner &&
        strlen(s.id)==9 &&
        (!strncmp(s.id,"PPSA",4) || !strncmp(s.id,"CUSA",4)) &&
        strspn(s.id+4,"0123456789")==5) {
        if (s.app != clock_state.checked_app) {
            clock_state.checked_app = s.app;
            clock_state.checked_attempts = 0;
            clock_state.checked_next_ms = 0;
        }
        if (clock_state.checked_attempts < 4 &&
            (!clock_state.checked_next_ms || now >= clock_state.checked_next_ms)) {
            clock_state.checked_attempts++;
            clock_state.checked_next_ms = now + 20000;
            clock_state.rescan_ms = now + EXIT_SETTLE_MS;
            clock_state.rescan_owner = s.uid;
            clock_state.rescan_app = s.app;
            ps5stats_log("clock: title %s not in allowlist yet (app=0x%x attempt=%d/4), scheduling rescan",
                         s.id, (unsigned)s.app, clock_state.checked_attempts);
        }
    }
    if (!game || clock_state.instance != s.app || s.uid != clock_state.instance_owner || s.ms <= 0) {
        if (s.uid && delay == 1) delay = 2;
        s = (sample_t){0};
    }
    int same = prev.uid && prev.uid == s.uid && prev.app == s.app && !strcmp(prev.id,s.id);
    int64_t delta = s.ms - prev.ms;
    if (same && delta > 0 && delta <= MAX_STEP_MS && s.wall >= prev.wall && s.wall-prev.wall <= 4) {
        record_t *r = lookup(s.id);
        if (!r && l->count < MAX_RECORDS) {
            r = &l->rows[l->count++];
            *r = (record_t){0};
            strcpy(r->id,s.id);
            r->mode = game->native_ms ? NATIVE : ESTIMATED;
            r->native_ms = game->native_ms;
            r->floor_ms = game->baseline_ms;
        }
        if (r) {
            if (r->instance != s.app) {
                r->instance = s.app;
                r->timer_ms = larger(r->timer_ms,larger(r->floor_ms,game->baseline_ms));
                if (r->sessions < 30000) ++r->sessions;
            }
            if (r->timer_ms <= MAX_MS - delta && r->observed_ms <= MAX_MS - delta) {
                r->timer_ms += delta;
                r->observed_ms += delta;
                clock_state.dirty = 1;
            }
        }
    }
    clock_state.last = s;
    if (prev.uid && !same) {
        clock_state.rescan_ms = now + (in_menu ? BACKGROUND_SETTLE_MS : EXIT_SETTLE_MS);
        clock_state.rescan_owner = prev.uid;
        clock_state.rescan_app = prev.app;
    } else if (closed_uid && closed_uid == l->uid) {
        clock_state.rescan_ms = now + EXIT_SETTLE_MS;
        clock_state.rescan_owner = closed_uid;
        clock_state.rescan_app = old_app;
    } else if (s.uid && s.uid == clock_state.rescan_owner && s.app == clock_state.rescan_app) {
        /* A brief visit to Home shouldn't cause a full trophy/log scan. */
        clock_state.rescan_ms = 0;
    }
    if ((prev.uid && !same) || closed_uid || now-clock_state.written_ms >= CHECKPOINT_MS) {
        if (checkpoint()) {
            clock_state.written_ms = now;
            ps5stats_log("clock: checkpoint deferred");
        }
    }
    pthread_mutex_unlock(&mu);
    return delay;
}

static uint32_t scan_due(int64_t now) {
    pthread_mutex_lock(&mu);
    uint32_t owner = 0;
    if (clock_state.rescan_ms && now >= clock_state.rescan_ms &&
        (!clock_state.last_auto_ms || now-clock_state.last_auto_ms >= RESCAN_COOLDOWN_MS)) {
        owner = clock_state.rescan_owner;
        clock_state.rescan_ms = 0;
        clock_state.last_auto_ms = now;
    }
    pthread_mutex_unlock(&mu);
    return owner;
}

uint32_t play_clock_scan_owner(void) {
    return clock_state.enabled ? scan_due(mono_ms()) : 0;
}

void play_clock_run(tv_runtime_t *rt) {
    ps5stats_log("clock: watcher started (ready=%d)", clock_state.ready);
    if (!clock_state.ready) return;
    while (!rt->stop_requested) {
        sample_t s = read_sample();
        unsigned seconds = process_sample(s, mono_ms());
#ifdef HOST_TEST
        (void)seconds;
        const struct timespec delay = {0,50000000};
        nanosleep(&delay,NULL);
#else
        /* Stop promptly even while backing off a failing system service. */
        const struct timespec delay = {1,0};
        while (seconds-- && !rt->stop_requested) nanosleep(&delay,NULL);
#endif
    }
}

void play_clock_close(void) {
    if (checkpoint()) ps5stats_log("clock: unable to persist final interval");
    if (clock_state.lock_fd >= 0) close(clock_state.lock_fd);
}
