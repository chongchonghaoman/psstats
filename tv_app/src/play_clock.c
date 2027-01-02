#include "play_clock.h"
#include "title_index.h"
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
#define CHECKPOINT_MS 12000
#define INDEPENDENT_CHECKPOINT_MS 10000
#define RESOLVE_RETRY_MS 2000
#define STALLED_MS 300000
#define RESCAN_COOLDOWN_MS 60000
#define BACKGROUND_SETTLE_MS 8000
#define EXIT_SETTLE_MS 3000
#define MAX_STEP_MS 3500
#define MAX_SPANS 1024
#define ESTIMATED_SPAN 0x80000000u
#define MAX_PENDING_MS 120000
#define MIN_WALL_MS 1577836800000LL
#define MAX_WALL_MS 4102444800000LL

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
    int64_t first_ms;      /* Earliest observed start. -1 if chronology is unknown. */
} record_t;

#define V3_RECORD_BYTES offsetof(record_t,first_ms)
_Static_assert(V3_RECORD_BYTES == 72, "v0.3.4 clock record layout");
typedef struct {
    uint32_t row, session;
    int64_t start_ms, end_ms, measured_ms;
} span_t;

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

/* Append-only within a selected ledger. Rebuild the allowlist in scan order.
   All accesses are under mu. Neither index is part of a saved snapshot. */
static uint16_t record_index[4096], allowed_index[1024];
static unsigned indexed_rows;
/* One-based links in journal order, rebuilt only after a structural edit.
   Extending the current interval never changes a link. */
static uint16_t first_span[MAX_RECORDS], next_span[MAX_SPANS];
static int spans_indexed;
_Static_assert(MAX_RECORDS < 4096 && TV_MAX_LIBRARY < 1024,"title index capacity");
static const char *record_id(const void *p,size_t i) { return ((const record_t *)p)[i].id; }
static const char *eligible_id(const void *p,size_t i) { return ((const eligible_t *)p)[i].id; }

static void reset_record_index(void) {
    spans_indexed=0;
    if (indexed_rows) memset(record_index,0,sizeof(record_index));
    indexed_rows=0;
}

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
    int64_t written_ms, rescan_ms, last_auto_ms, retry_ms;
    uint32_t rescan_owner;
    int rescan_app, checked_app, checked_attempts;
    int64_t checked_next_ms;
    int last_fail_code;
    const char *last_fail_reason;
    int64_t last_fail_log_ms;
    uint32_t member_uid;
    unsigned char member[32], seed[32];
    int established, separate, adopt_local;
    int storage_problem;
    uint64_t revision;
    span_t spans[MAX_SPANS];
    size_t span_count;
    int span_active;
    uint32_t pending_uid;
    int pending_app;
    char pending_id[16];
    int64_t pending_ms, pending_wall;
    int64_t pending_start_wall, last_api_retry_ms;
} clock_state = {.lock_fd=-1};

static void clear_pending(void) {
    clock_state.pending_uid=0;
    clock_state.pending_app=0;
    clock_state.pending_id[0]=0;
    clock_state.pending_ms=clock_state.pending_wall=clock_state.pending_start_wall=0;
}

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
    if (version>=3) {
        char key[65];
        hex_digest(clock_state.member,key);
        snprintf(path,112,PSSTATS_TV_DATA_DIR "/playclock-%08x-%s.v%d",uid,key,version);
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

/* The sampler owns the live ledger under mu. A separate writer owns the
   immutable on-disk base. The writer never takes mu, including on failure.
   At most one snapshot waits behind the one in flight. Both are absolute. */
#define FILE_CAP (sizeof(ledger_t)+MAX_SPANS*sizeof(span_t)+32)
#define DELTA_THRESHOLD 16384u
#define DELTA_CAP 4096u
#define BLOCK_SIZE 256u
#define SLOW_WRITE_MS 80
typedef struct {
    size_t len;
    char path[112];
    unsigned char bytes[FILE_CAP];
} snapshot_t;

static struct {
    pthread_mutex_t lock;
    pthread_cond_t wake;
    pthread_t thread;
    int started, stop, busy, pending, completed, error;
    int slow, failures;
    int64_t retry_ms;
    snapshot_t slots[2];
    unsigned next;
} writer = {.lock=PTHREAD_MUTEX_INITIALIZER};
static struct {
    size_t len;
    int patched;
    unsigned char bytes[FILE_CAP];
    unsigned char patch[DELTA_CAP];
} disk_base;

/* Patch = version, target length, SHA-256 of the verified v4 base, then
   strictly increasing block numbers and absolute replacement bytes. The
   reconstructed v4 digest validates the entire result before any import. */
typedef struct {
    uint32_t magic, length;
    unsigned char base[32];
} patch_header_t;
#define PATCH_MAGIC 0x31444350u

static void snapshot(snapshot_t *s) {
    const ledger_t *l=&clock_state.ledger;
    size_t n=offsetof(ledger_t,rows)+l->count*sizeof(record_t);
    size_t history=clock_state.span_count*sizeof(span_t);
    ledger_path(l->uid,4,s->path);
    memcpy(s->bytes,l,n);
    memcpy(s->bytes+n,clock_state.spans,history);
    s->len=n+history+32;
}

static size_t make_patch(const snapshot_t *s) {
    size_t n=sizeof(patch_header_t);
    if (s->len<DELTA_THRESHOLD || disk_base.len<DELTA_THRESHOLD) return 0;
    patch_header_t head={.magic=PATCH_MAGIC,.length=(uint32_t)s->len};
    memcpy(head.base,disk_base.bytes+disk_base.len-32,32);
    memcpy(disk_base.patch,&head,n);
    for (size_t off=0;off<s->len;off+=BLOCK_SIZE) {
        size_t take=s->len-off;
        if (take>BLOCK_SIZE) take=BLOCK_SIZE;
        if (off+take<=disk_base.len && !memcmp(disk_base.bytes+off,s->bytes+off,take)) continue;
        if (n+sizeof(uint32_t)+take+32>DELTA_CAP) return 0;
        uint32_t block=(uint32_t)(off/BLOCK_SIZE);
        memcpy(disk_base.patch+n,&block,sizeof(block));
        n+=sizeof(block);
        memcpy(disk_base.patch+n,s->bytes+off,take);
        n+=take;
    }
    if (n==sizeof(patch_header_t)) return 0;
    checksum(disk_base.patch,n,disk_base.patch+n);
    return n+32;
}

static int restore_patch(const char *path,char **data,size_t *len) {
    if (*len<DELTA_THRESHOLD || *len>FILE_CAP) return 0;
    unsigned char digest[32];
    checksum(*data,*len-32,digest);
    if (memcmp(digest,*data+*len-32,32)) return -1;
    memcpy(disk_base.bytes,*data,*len);
    disk_base.len=*len;
    char side[128],*patch=NULL;
    snprintf(side,sizeof(side),"%s.delta",path);
    int err=0;
    size_t size=0;
    if (ps5stats_read_file(side,DELTA_CAP,&patch,&size,&err)) return err==ENOENT ? 0 : -1;
    patch_header_t h;
    size_t pos=sizeof(h),previous=0;
    char *result=NULL;
    if (size<=pos+32) goto bad;
    size-=32;
    unsigned char patch_digest[32];
    checksum(patch,size,patch_digest);
    if (memcmp(patch_digest,patch+size,32)) goto bad;
    memcpy(&h,patch,pos);
    if (h.magic!=PATCH_MAGIC) goto bad;
    if (memcmp(h.base,digest,32)) {
        /* A new full v4 may already be committed after a crash. */
        free(patch);
        return 0;
    }
    if (h.length<DELTA_THRESHOLD || h.length>FILE_CAP) goto bad;
    result=calloc(1,h.length);
    if (!result) goto bad;
    memcpy(result,*data,*len<h.length ? *len : h.length);
    while (pos<size) {
        uint32_t block;
        if (size-pos<sizeof(block)) goto bad;
        memcpy(&block,patch+pos,sizeof(block));
        pos+=sizeof(block);
        size_t off=(size_t)block*BLOCK_SIZE;
        if (off<previous || off>=h.length) goto bad;
        size_t take=h.length-off;
        if (take>BLOCK_SIZE) take=BLOCK_SIZE;
        if (size-pos<take) goto bad;
        memcpy(result+off,patch+pos,take);
        previous=off+take;
        pos+=take;
    }
    checksum(result,h.length-32,digest);
    if (memcmp(result+h.length-32,digest,32)) goto bad;
    free(patch);
    free(*data);
    *data=result;
    *len=h.length;
    disk_base.patched=1;
    return 0;
bad:
    free(patch);
    free(result);
    return -1;
}

static int commit_snapshot(snapshot_t *s,int compact) {
    checksum(s->bytes,s->len-32,s->bytes+s->len-32);
    size_t delta=compact ? 0 : make_patch(s);
    char side[128],temp[144],host[PATH_MAX],tmp[PATH_MAX];
    snprintf(side,sizeof(side),"%s.delta",s->path);
    const char *target=delta ? side : s->path;
    snprintf(temp,sizeof(temp),"%s.tmp",target);
    const char *to=rootpath(target,host,sizeof(host)), *from=rootpath(temp,tmp,sizeof(tmp));
    int fd=open(from,O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW,0600);
    if (fd<0) return -1;
    int bad=write_bytes(fd,delta ? disk_base.patch : s->bytes,delta ? delta : s->len) || fsync(fd);
    if (close(fd) || bad || rename(from,to)) return -1;
    if (delta) {
        disk_base.patched=1;
    } else {
        if (disk_base.patched) (void)unlink(rootpath(side,host,sizeof(host)));
        disk_base.len=s->len;
        if (s->len>=DELTA_THRESHOLD) memcpy(disk_base.bytes,s->bytes,s->len);
        disk_base.patched=0;
    }
    return 0;
}

/* Called with writer.lock held in threaded mode. */
static void save_result(int rc,int64_t start) {
    int64_t end=mono_ms();
    writer.completed=1;
    writer.error=rc;
    if (rc) {
        if (writer.failures<5) ++writer.failures;
        writer.retry_ms=end+(writer.failures>=5 ? 30000 : (1000LL<<writer.failures));
    } else {
        writer.failures=0;
        writer.retry_ms=0;
        if (end-start>=SLOW_WRITE_MS) {
            if (writer.slow<2) ++writer.slow;
        } else if (writer.slow) --writer.slow;
    }
}

static void *writer_main(void *unused) {
    (void)unused;
    pthread_mutex_lock(&writer.lock);
    for (;;) {
        while (!writer.pending && !writer.stop) pthread_cond_wait(&writer.wake,&writer.lock);
        if (!writer.pending && writer.stop) break;
        snapshot_t *s=&writer.slots[writer.next];
        writer.next^=1;
        writer.pending=0;
        writer.busy=1;
        pthread_mutex_unlock(&writer.lock);
        int64_t start=mono_ms();
        int rc=commit_snapshot(s,0);
        pthread_mutex_lock(&writer.lock);
        save_result(rc,start);
        writer.busy=0;
        pthread_cond_broadcast(&writer.wake);
    }
    pthread_mutex_unlock(&writer.lock);
    return NULL;
}

int play_clock_start_writer(void) {
    if (writer.started || !clock_state.enabled) return 0;
    if (pthread_cond_init(&writer.wake,NULL)) return -1;
    if (pthread_create(&writer.thread,NULL,writer_main,NULL)) {
        pthread_cond_destroy(&writer.wake);
        return -1;
    }
    writer.started=1;
    return 0;
}

/* All callers hold mu. The worker can finish without mu while a user
   transition waits for its old file, so no prior snapshot can cross owners. */
static int writer_status(int drain,int *period) {
    if (writer.started) pthread_mutex_lock(&writer.lock);
    while (drain && (writer.pending || writer.busy))
        pthread_cond_wait(&writer.wake,&writer.lock);
    int active=writer.pending || writer.busy;
    if (writer.completed && !active) {
        clock_state.storage_problem=!!writer.error;
        if (writer.error) clock_state.dirty=1;
        writer.completed=0;
    }
    if (period && *period==INDEPENDENT_CHECKPOINT_MS) *period<<=writer.slow;
    clock_state.retry_ms=writer.retry_ms;
    if (writer.started) pthread_mutex_unlock(&writer.lock);
    return active;
}

/* Compact on close and owner change so older v0.3.5 readers see a complete
   file. Normal periodic and focus saves only submit a bounded snapshot. */
static int checkpoint_mode(int drain) {
    writer_status(drain,NULL);
    if (!clock_state.dirty && !(drain && disk_base.patched)) return 0;
    int64_t now=mono_ms();
    if (!drain && clock_state.retry_ms>now) return -1;
    if (writer.started && !drain) {
        pthread_mutex_lock(&writer.lock);
        snapshot(&writer.slots[writer.next]);
        writer.pending=1;
        pthread_cond_broadcast(&writer.wake);
        pthread_mutex_unlock(&writer.lock);
    } else {
        snapshot_t *s=&writer.slots[0];
        snapshot(s);
        int rc=commit_snapshot(s,drain);
        if (writer.started) pthread_mutex_lock(&writer.lock);
        save_result(rc,now);
        if (writer.started) pthread_mutex_unlock(&writer.lock);
        writer_status(0,NULL);
        if (rc) return -1;
    }
    clock_state.written_ms=now;
    clock_state.dirty=0;
    return 0;
}

static int checkpoint(void) { return checkpoint_mode(0); }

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
    if (checkpoint_mode(1)) { pthread_mutex_unlock(&mu); return -1; }
    int separate=linked ? claim_old_clock(uid,member) : 0;
    if (separate<0) { pthread_mutex_unlock(&mu); return -1; }
    clock_state.member_uid=uid;
    memcpy(clock_state.member,member,32);
    memcpy(clock_state.seed,seed,32);
    clock_state.established=linked && established;
    clock_state.separate=separate==1;
    clock_state.adopt_local=separate==2 && !established;
    clock_state.last=(sample_t){0};
    clock_state.span_count=clock_state.span_active=0;
    clear_pending();
    clock_state.count=0;
    clock_state.checked_app=0;
    clock_state.rescan_ms=clock_state.last_auto_ms=0;
    memset(&clock_state.ledger,0,sizeof(clock_state.ledger));
    reset_record_index();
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
    if (checkpoint_mode(1)) return -1; /* retain unsaved state for its owner */
    disk_base.len=0;
    disk_base.patched=0;
    clock_state.span_count=clock_state.span_active=0;
    clear_pending();
    memset(l,0,sizeof(*l));
    reset_record_index();
    char path[112], *data = NULL;
    size_t n = 0, header = offsetof(ledger_t,rows);
    int error = 0;
    int version = 4;
    int adopting=0;
    const size_t capacity=sizeof(*l)+sizeof(clock_state.spans)+32;
    for (; version; --version) {
        if (version<3 && clock_state.separate) { version=0; break; }
        ledger_path(uid,version,path);
        if (!ps5stats_read_file(path,capacity,&data,&n,&error)) break;
        if (error != ENOENT) { clock_state.storage_problem=1; return -1; }
        if (version==3 && clock_state.adopt_local) {
            // If RC8 first started unpaired, carry its offline time forward
            // on the very first registration only. A later rebind cannot
            // adopt any earlier member's file.
            for (int local=4;local>=3;--local) {
                snprintf(path,sizeof(path),PSSTATS_TV_DATA_DIR "/playclock-%08x-%064d.v%d",uid,0,local);
                if (!ps5stats_read_file(path,capacity,&data,&n,&error)) { adopting=1; version=local; break; }
                if (error!=ENOENT) { clock_state.storage_problem=1; return -1; }
            }
            if (adopting) break;
        }
    }
    if (version==4 && restore_patch(path,&data,&n)) {
        free(data);
        disk_base.len=0;
        disk_base.patched=0;
        clock_state.storage_problem=1;
        return -1;
    }
    clock_state.written_ms = mono_ms();
    size_t stride = version==1 ? RC5_RECORD_BYTES : version==2 ? RC7_RECORD_BYTES :
                    version==3 ? V3_RECORD_BYTES : sizeof(record_t);
    if (version<3) header=offsetof(ledger_t,member);
    int valid = !version || (n >= header+32 && n <= capacity);
    if (valid && version) {
        unsigned char digest[32];
        checksum(data,n-32,digest);
        memcpy(l,data,header);
        valid = !memcmp(digest,data+n-32,32) && l->format == (unsigned)version && l->uid == uid &&
                l->count <= MAX_RECORDS && n >= header+l->count*stride+32 &&
                (version<3 || (!memcmp(l->member,adopting ? (unsigned char[32]){0} : clock_state.member,32) && l->reserved<=3 &&
                 !!(l->reserved&2u)==clock_state.separate));
        for (unsigned i = 0; valid && i < l->count; i++) {
            memcpy(&l->rows[i],data+header+i*stride,stride);
            const record_t *r = &l->rows[i];
            valid = r->id[0] && memchr(r->id,0,sizeof(r->id)) && r->sessions <= 30000 &&
                    (r->sessions>0 || (version==4 && !r->sessions && !r->observed_ms && r->floor_ms>0)) &&
                    r->observed_ms >= 0 && r->observed_ms <= MAX_MS && r->timer_ms >= 0 &&
                    r->timer_ms <= MAX_MS && r->floor_ms >= 0 && r->floor_ms <= MAX_MS &&
                    r->mode <= ESTIMATED && r->native_ms >= 0 && r->native_ms <= MAX_MS &&
                    r->legacy_ms>=0 && r->legacy_ms<=r->observed_ms;
            if (valid && (version<3 || adopting)) l->rows[i].legacy_ms=r->observed_ms;
            if (valid && version<4 && r->observed_ms) l->rows[i].first_ms=-1;
        }
        if (valid) {
            size_t offset=header+l->count*stride, extra=n-offset-32;
            valid=(!extra || version==4) && extra<=sizeof(clock_state.spans) && !(extra%sizeof(span_t));
            if (valid) {
                clock_state.span_count=extra/sizeof(span_t);
                memcpy(clock_state.spans,data+offset,extra);
            }
            for (size_t i=0;valid && i<clock_state.span_count;i++) {
                const span_t *s=&clock_state.spans[i];
                valid=s->row<l->count && s->start_ms>=MIN_WALL_MS && s->end_ms<=MAX_WALL_MS &&
                      s->end_ms>s->start_ms && s->measured_ms>0 && s->measured_ms<=86400000;
            }
        }
    }
    free(data);
    if (!valid) {
        disk_base.len=0;
        disk_base.patched=0;
        clock_state.storage_problem=1;
        clock_state.span_count=0;
        memset(l,0,sizeof(*l));
        ps5stats_log("clock: unreadable ledger, leaving it untouched");
        return -1;
    }
    if (version<3 || adopting) {
        l->uid=uid;
        l->reserved=(clock_state.established ? 1u:0u) | (clock_state.separate ? 2u:0u);
        memcpy(l->member,clock_state.member,32);
        memcpy(l->stream,clock_state.seed,32);
    }
    clock_state.storage_problem=0;
    if (version<4 || adopting) {
        disk_base.len=0;
        disk_base.patched=0;
        l->format=4;
        clock_state.dirty=1;
        if (checkpoint_mode(1)) return -1;
    }
    return 0;
}

static record_t *lookup(const char *title) {
    ledger_t *l = &clock_state.ledger;
    if (l->count<=1) return l->count && !strcmp(title,l->rows[0].id) ? l->rows : NULL;
    while (indexed_rows<l->count) {
        unsigned row=indexed_rows++;
        uint16_t *slot=title_slot(record_index,4096,l->rows,record_id,l->rows[row].id,0);
        if (!*slot) *slot=(uint16_t)(row+1);
    }
    uint16_t v=*title_slot(record_index,4096,l->rows,record_id,title,0);
    return v ? &l->rows[v-1] : NULL;
}

static int64_t larger(int64_t a, int64_t b) { return a > b ? a : b; }

static int legal_title_id(const char *id) {
    static const char *prefixes[] = {"PPSA","CUSA","PPCS","PCAS","PLAS","PCJS","PLJS"};
    size_t n = id ? strlen(id) : 0;
    if ((n != 9 && n != 12) || strspn(id + 4, "0123456789") < 5) return 0;
    if (n == 12 && (id[9] != '_' || strspn(id + 10, "0123456789") != 2)) return 0;
    for (size_t i=0; i<sizeof(prefixes)/sizeof(*prefixes); ++i)
        if (!strncmp(id,prefixes[i],4)) return 1;
    return 0;
}

/* Kept deliberately tiny and lock-protected: callers use it for /health and
   for the collector's own diagnostic snapshot, never for raw samples. */
int play_clock_health(void) {
    pthread_mutex_lock(&mu);
    writer_status(0,NULL);
    int h = !clock_state.enabled || clock_state.storage_problem ? 5 : !clock_state.ready ? 3 :
            clock_state.api_error ? 4 : clock_state.pending_uid ? 6 :
            (clock_state.last.app > 0 && clock_state.last.uid ? 1 : clock_state.instance ? 2 : 0);
    pthread_mutex_unlock(&mu);
    return h;
}

uint64_t play_clock_revision(int *unsaved) {
    pthread_mutex_lock(&mu);
    int writing=writer_status(0,NULL);
    if (unsaved) *unsaved=clock_state.dirty || writing;
    uint64_t value=clock_state.revision;
    pthread_mutex_unlock(&mu);
    return value;
}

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
        r->floor_ms = native;
        r->timer_ms = larger(native,r->timer_ms);
    }
    if (!native || native < r->native_ms ||
        (r->mode == NATIVE && r->timer_ms - native >= STALLED_MS)) {
        r->mode = ESTIMATED;
    }
    r->native_ms = larger(r->native_ms,native);
    if (r->mode == ESTIMATED) {
        /* A cumulative log cannot be added to an existing baseline. Only a
           demonstrably older history can precede the entire measured stream.
           Date-only or untrusted log rows never authorize this addition. */
        if (!r->native_ms && r->first_ms>0 && t->latest_log_end_ms>0 &&
            t->latest_log_end_ms+1000 < r->first_ms &&
            log<=MAX_MS-r->observed_ms)
            r->timer_ms=larger(r->timer_ms,log+r->observed_ms);
        r->floor_ms = larger(larger(r->floor_ms,r->timer_ms),larger(native,log));
        r->timer_ms = larger(r->timer_ms,r->floor_ms);
        t->use_clock = 1;
    }
    t->clock_seconds = r->floor_ms/1000;
    t->foreground_ms = r->observed_ms;
    t->legacy_ms = r->legacy_ms;
    t->clock_sessions = r->sessions ? r->sessions : !!r->floor_ms;
}

static void index_spans(void) {
    memset(first_span,0,sizeof(first_span));
    for (size_t i=clock_state.span_count; i-- > 0;) {
        uint32_t owner=clock_state.spans[i].row;
        next_span[i]=first_span[owner];
        first_span[owner]=(uint16_t)(i+1);
    }
    spans_indexed=1;
}

/* session 0 is a verified system-log entry. Keep at most half the journal
   for these so a large historical import cannot evict recent observations.
   Store only the interval and seconds, never raw log identifiers. */
static int remember_log(record_t *r,const activity_history_t *h) {
    int changed=0;
    uint32_t row=(uint32_t)(r-clock_state.ledger.rows);
    for (size_t i=0;i<h->n_sessions && i<MAX_SPANS/2;i++) {
        const activity_session_rec_t *s=&h->sessions[i];
        if (s->start_ms<MIN_WALL_MS || s->end_ms>MAX_WALL_MS || s->start_ms>=s->end_ms ||
            s->duration_sec<=0 || s->duration_sec>86400) continue;
        int64_t duration=(int64_t)s->duration_sec*1000;
        size_t n=clock_state.span_count, oldest=0, logged=0;
        /* On a repeat scan only visit this title. In a batch of insertions,
           avoid rebuilding the index after every move. */
        span_t *found=NULL;
        if (spans_indexed) {
            for (uint16_t link=first_span[row];link;link=next_span[link-1]) {
                span_t *a=&clock_state.spans[link-1];
                if (!a->session && a->start_ms==s->start_ms && a->end_ms==s->end_ms) {
                    found=a;
                    break;
                }
            }
        }
        if (!found) {
            for (size_t k=0;k<n;k++) {
                span_t *a=&clock_state.spans[k];
                if (a->session) continue;
                if (!logged++ || a->end_ms<clock_state.spans[oldest].end_ms) oldest=k;
                if (a->row==row && a->start_ms==s->start_ms && a->end_ms==s->end_ms) {
                    found=a;
                    break;
                }
            }
        }
        if (found) {
            if (duration>found->measured_ms) { found->measured_ms=duration; changed=1; }
            continue;
        }
        span_t value={row,0,s->start_ms,s->end_ms,duration};
        if (logged>=MAX_SPANS/2 || n==MAX_SPANS) {
            if (!logged || s->end_ms<=clock_state.spans[oldest].end_ms) break;
            clock_state.spans[oldest]=value;
        } else {
            memmove(clock_state.spans+1,clock_state.spans,n*sizeof(span_t));
            clock_state.spans[0]=value;
            clock_state.span_count=n+1;
        }
        spans_indexed=0;
        changed=1;
    }
    return changed;
}

void play_clock_reconcile_all(uint32_t uid, activity_title_t *titles, int count,const activity_history_t *history) {
    if (!clock_state.enabled || !uid || count < 0 || count > TV_MAX_LIBRARY || uid != foreground_user()) return;
    pthread_mutex_lock(&mu);
    if (!select_player(uid)) {
        /* This full scan satisfies any pending focus-triggered refresh. */
        clock_state.rescan_ms = 0;
        clock_state.count = count;
        if (count>1) memset(allowed_index,0,sizeof(allowed_index));
        if (history && clock_state.span_count && !spans_indexed) index_spans();
        unsigned char publish[(MAX_RECORDS+7)/8]={0};
        int important=0;
        for (int i=0; i<count; i++) {
            activity_title_t *t = &titles[i];
            eligible_t *a = &clock_state.allow[i];
            strcpy(a->id,t->title_id);
            if (count>1) {
                uint16_t *slot=title_slot(allowed_index,1024,clock_state.allow,eligible_id,a->id,0);
                if (!*slot) *slot=(uint16_t)(i+1);
            }
            int64_t log_ms = t->seconds > 0 && t->seconds <= MAX_MS/1000 ? t->seconds*1000 : 0;
            a->native_ms = t->native_seconds > 0 && t->native_seconds <= MAX_MS/1000 ? t->native_seconds*1000 : 0;
            a->baseline_ms = a->native_ms ? a->native_ms : log_ms;
            t->clock_ready = clock_state.ready && !clock_state.api_error;
            record_t *r = lookup(t->title_id);
            if (!r && !a->native_ms && log_ms && legal_title_id(t->title_id) &&
                clock_state.ledger.count<MAX_RECORDS) {
                /* The log may rotate before the server ever accepts a merge. */
                r=&clock_state.ledger.rows[clock_state.ledger.count++];
                *r=(record_t){.mode=ESTIMATED,.floor_ms=log_ms,.timer_ms=log_ms};
                strcpy(r->id,t->title_id);
                clock_state.dirty=1;
                important=1;
            }
            if (!r) continue;
            record_t old = *r;
            reconcile_record(r,t,a->native_ms,log_ms);
            if (history && t->use_clock && log_ms && remember_log(r,&history[i])) {
                important=1;
                clock_state.dirty=1;
            }
            if (t->use_clock && t->clock_seconds>0) {
                r->reserved=1;
                unsigned row=(unsigned)(r-clock_state.ledger.rows);
                publish[row/8]|=(unsigned char)(1u<<(row%8));
            } else if (old.mode==ESTIMATED && r->mode==NATIVE && clock_state.span_active &&
                       clock_state.span_count && clock_state.spans[clock_state.span_count-1].row==
                       (uint32_t)(r-clock_state.ledger.rows)) {
                /* The native counter caught up mid-session. Seal the already
                   published interval before resuming private shadow samples. */
                clock_state.span_active=0;
            }
            t->saved_history=!!r->reserved;
            if (old.mode!=r->mode || old.reserved!=r->reserved || log_ms>old.timer_ms ||
                (log_ms && old.timer_ms<r->timer_ms && r->mode==ESTIMATED))
                important=1;
            if (memcmp(&old,r,sizeof(old))) clock_state.dirty = 1;
        }
        /* Log insertions can move spans, but never change their row IDs. */
        for (size_t j=0;j<clock_state.span_count;j++) {
            span_t *s=&clock_state.spans[j];
            if (s->session && (publish[s->row/8] & (1u<<(s->row%8))))
                s->session|=ESTIMATED_SPAN;
        }
        /* Scanning a live counter should not defeat the periodic cadence.
           Preserve new history, first publication and mode transitions. */
        if ((important || !clock_state.last.uid) && checkpoint())
            ps5stats_log("clock: checkpoint failed, will retry");
    }
    pthread_mutex_unlock(&mu);
}

void play_clock_reconcile(uint32_t uid,activity_title_t *titles,int count) {
    play_clock_reconcile_all(uid,titles,count,NULL);
}

#ifndef HOST_TEST
/* Resolve the optional focus API once. An unavailable service must not stop
   an older system loading the ELF or turn mere process lifetime into play. */
static int (*running_app)(void);
static int (*app_title)(int,char *);
static int (*focused_app)(void *,void *);
static int (*other_focus)(void *,void *);
static void resolve_services(void) {
    static void *lib;
    if (!lib) lib = dlopen("libSceSystemService.sprx",RTLD_LAZY);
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

/* Wall time only locates intervals. Never use it to increment a counter.
   The bounded history can rotate without changing cumulative watermarks. */
static void track_interval(record_t *r, int64_t delta, int64_t wall) {
    int64_t end=wall*1000;
    if (end-delta<MIN_WALL_MS || end>MAX_WALL_MS || end<r->first_ms) {
        r->first_ms=-1;
        clock_state.span_active=0;
        return;
    }
    if (!r->first_ms) r->first_ms=r->observed_ms==delta ? end-delta : -1;
    uint32_t idx=(uint32_t)(r-clock_state.ledger.rows);
    size_t n=clock_state.span_count;
    span_t *last=n ? &clock_state.spans[n-1] : NULL;
    /* A reset wall clock can revisit a date range already in the journal.
       Keep those monotonic seconds in the total, never publish them twice
       on the calendar. The unknown-order marker survives a restart. */
    if (r->first_ms<0) {
        for (size_t i=0;i<n;i++) {
            const span_t *old=&clock_state.spans[i];
            if (clock_state.span_active && old==last && old->row==idx &&
                (old->session&~ESTIMATED_SPAN)==(uint32_t)r->sessions) continue;
            if (old->row==idx && old->start_ms<end && old->end_ms>end-delta) {
                clock_state.span_active=0;
                return;
            }
        }
    }
    if (clock_state.span_active && last && last->row==idx &&
        (last->session&~ESTIMATED_SPAN)==(uint32_t)r->sessions &&
        last->measured_ms+delta<=86400000 && end>=last->end_ms && end-last->end_ms<=4000) {
        last->end_ms=end;
        last->measured_ms+=delta;
        if (end-last->start_ms<last->measured_ms) last->start_ms=end-last->measured_ms;
        if (r->first_ms>last->start_ms) r->first_ms=last->start_ms;
        return;
    }
    if (n==MAX_SPANS) {
        memmove(clock_state.spans,clock_state.spans+1,(n-1)*sizeof(span_t));
        --n;
    }
    clock_state.spans[n]=(span_t){idx,(uint32_t)r->sessions,end-delta,end,delta};
    spans_indexed=0;
    clock_state.span_count=n+1;
    clock_state.span_active=1;
}

size_t play_clock_history(uint32_t uid,const activity_title_t *title,activity_session_rec_t *out,
                          size_t cap,activity_session_rec_t *live) {
    size_t n=0;
    pthread_mutex_lock(&mu);
    const record_t *r=uid && uid==clock_state.ledger.uid ? lookup(title->title_id) : NULL;
    if (r) {
        uint32_t row=(uint32_t)(r-clock_state.ledger.rows);
        if (!spans_indexed) index_spans();
        for (uint16_t link=first_span[row]; link && n<cap; link=next_span[link-1]) {
            size_t i=link-1u;
            const span_t *s=&clock_state.spans[i];
            if (s->row!=row || s->measured_ms<1000) continue;
            if (s->session && !(s->session&ESTIMATED_SPAN)) continue;
            int64_t skip=(s->session && i+1==clock_state.span_count) ? r->observed_ms-title->foreground_ms : 0;
            if (skip<0 || s->measured_ms-skip<1000 || s->end_ms-skip<=s->start_ms) continue;
            int seconds=(int)((s->measured_ms-skip)/1000);
            int64_t end=s->end_ms-skip;
            int64_t start=s->session ? end-(int64_t)seconds*1000 : s->start_ms;
            out[n++]=(activity_session_rec_t){start,end,seconds};
            if (s->session && i+1==clock_state.span_count && clock_state.span_active)
                *live=out[n-1];
        }
    }
    pthread_mutex_unlock(&mu);
    return n;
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
        /* Only a confirmed pair of samples may advance time. Probe again
           promptly even if the service was down for a long time. */
        if (clock_state.api_error < 2) ++clock_state.api_error;
        delay = (unsigned)clock_state.api_error;
    } else clock_state.api_error = 0;
    const sample_t prev = clock_state.last;
    ledger_t *l = &clock_state.ledger;
    eligible_t *game = NULL;
    if (s.uid && s.uid == l->uid && clock_state.count) {
        uint16_t v=clock_state.count==1 ? !strcmp(clock_state.allow[0].id,s.id) :
            *title_slot(allowed_index,1024,clock_state.allow,eligible_id,s.id,0);
        if (v) game=&clock_state.allow[v-1];
    }
    /* If the user switches while the same game is still running, do not
       assign an existing running instance to the newly selected account. */
    int old_app = clock_state.instance;
    uint32_t closed_uid = s.stopped && old_app > 0 ? clock_state.instance_owner : 0;
    if (s.stopped && clock_state.instance) {
        clear_pending();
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
        legal_title_id(s.id)) {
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
    int candidate = !game && s.uid && s.uid==l->uid && s.uid == clock_state.instance_owner && legal_title_id(s.id);
    if ((!game && !candidate) || clock_state.instance != s.app ||
        s.uid != clock_state.instance_owner || s.ms <= 0) {
        if (s.uid && delay == 1) delay = 2;
        s = (sample_t){0};
    }
    int same = prev.uid && prev.uid == s.uid && prev.app == s.app && !strcmp(prev.id,s.id);
    int64_t delta = s.ms - prev.ms;
    int rollback = same && s.wall < prev.wall;
    int checkpoint_ms = CHECKPOINT_MS;
    if (!same || delta<0 || delta>MAX_STEP_MS || s.wall<prev.wall || s.wall-prev.wall>4) {
        clear_pending();
        if (clock_state.span_active) ++clock_state.revision;
        clock_state.span_active=0;
        if (rollback) {
            record_t *r=lookup(s.id);
            if (r) { r->first_ms=-1; clock_state.dirty=1; }
        }
    }
    /* A short, verified monotonic step is still real play during a clock
       correction. Do not bridge a gap, admit a candidate, or date this step. */
    if (same && delta > 0 && delta <= MAX_STEP_MS &&
        (rollback ? game!=NULL : s.wall-prev.wall <= 4)) {
        record_t *r = lookup(s.id);
        if (!game && s.uid == l->uid && s.uid == clock_state.instance_owner && legal_title_id(s.id)) {
            clock_state.span_active=0;
            if (clock_state.pending_uid != s.uid || clock_state.pending_app != s.app ||
                strcmp(clock_state.pending_id, s.id)) {
                clock_state.pending_uid = s.uid; clock_state.pending_app = s.app;
                strcpy(clock_state.pending_id, s.id); clock_state.pending_ms = 0;
                clock_state.pending_start_wall = prev.wall;
            }
            if (clock_state.pending_ms<=MAX_PENDING_MS) clock_state.pending_ms+=delta;
            clock_state.pending_wall=s.wall;
        }
        if (!r && game && l->count < MAX_RECORDS) {
            r = &l->rows[l->count++];
            *r = (record_t){0};
            strcpy(r->id,s.id);
            r->mode = game->native_ms ? NATIVE : ESTIMATED;
            r->native_ms = game->native_ms;
            r->floor_ms = game->baseline_ms;
        }
        /* An existing row is not proof that the current title is verified;
           never append time to it while allowlist lookup is absent. */
        if (r && game) {
            if (r->instance != s.app) {
                r->instance = s.app;
                r->timer_ms = larger(r->timer_ms,larger(r->floor_ms,game->baseline_ms));
                if (r->sessions < 30000) ++r->sessions;
            }
            if (clock_state.pending_uid == s.uid && clock_state.pending_app == s.app &&
                !strcmp(clock_state.pending_id, s.id) && clock_state.pending_ms > 0) {
                int64_t pending = clock_state.pending_ms;
                if (pending>MAX_PENDING_MS || s.wall-clock_state.pending_start_wall>MAX_PENDING_MS/1000 ||
                    game->baseline_ms || game->native_ms || r->floor_ms || r->timer_ms ||
                    r->observed_ms || r->native_ms) {
                    pending = 0;
                }
                if (pending && r->timer_ms <= MAX_MS-pending && r->observed_ms <= MAX_MS-pending) {
                    r->timer_ms += pending; r->observed_ms += pending;
                    track_interval(r, pending, clock_state.pending_wall);
                    clock_state.dirty = 1;
                }
                clear_pending();
            }
            if (r->timer_ms <= MAX_MS - delta && r->observed_ms <= MAX_MS - delta) {
                r->timer_ms += delta;
                r->observed_ms += delta;
                if (rollback) r->first_ms=-1;
                else track_interval(r, delta, s.wall);
                if (r->mode==ESTIMATED || !game->native_ms)
                    checkpoint_ms=INDEPENDENT_CHECKPOINT_MS;
                ++clock_state.revision;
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
    } else if (game && s.uid && s.uid == clock_state.rescan_owner && s.app == clock_state.rescan_app) {
        /* A brief visit to Home shouldn't cause a full trophy/log scan. */
        clock_state.rescan_ms = 0;
    }
    writer_status(0,&checkpoint_ms);
    if (clock_state.dirty && now>=clock_state.retry_ms &&
        ((prev.uid && !same) || closed_uid || now-clock_state.written_ms >= checkpoint_ms ||
        clock_state.storage_problem)) {
        if (checkpoint()) {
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
    if (!clock_state.ready) {
#ifndef HOST_TEST
        /* The service can appear after boot. Retry resolution without opening
           another handle: resolve_services uses the process default namespace. */
        while (!rt->stop_requested) {
            int64_t now = mono_ms();
            if (!clock_state.last_api_retry_ms || now-clock_state.last_api_retry_ms >= RESOLVE_RETRY_MS) {
                clock_state.last_api_retry_ms = now;
                pthread_mutex_lock(&mu);
                resolve_services();
                pthread_mutex_unlock(&mu);
            }
            if (clock_state.ready) break;
            sleep(1);
        }
#endif
        if (!clock_state.ready) return;
    }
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
    pthread_mutex_lock(&mu);
    if (checkpoint_mode(1)) ps5stats_log("clock: unable to persist final interval");
    if (writer.started) {
        pthread_mutex_lock(&writer.lock);
        writer.stop=1;
        pthread_cond_broadcast(&writer.wake);
        pthread_mutex_unlock(&writer.lock);
        pthread_join(writer.thread,NULL);
        pthread_cond_destroy(&writer.wake);
        writer.started=0;
        writer.stop=0;
    }
    if (clock_state.lock_fd >= 0) close(clock_state.lock_fd);
    clock_state.lock_fd=-1;
    pthread_mutex_unlock(&mu);
}
