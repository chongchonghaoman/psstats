#include "update.h"
#include "update_fetch.h"
#include "common.h"
#include <bearssl.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* Only this existing, explicitly provisioned PSStats file is eligible.
   Never enumerate other loaders, writable volumes, or user game directories. */
#define DIRECTORY "/data/ps5_autoloader"
#define APP DIRECTORY "/psstats-connect.elf"
#define PREF PSSTATS_TV_DATA_DIR "/update-mode"
#define BLOCK 262144u
#define MAX_PATH_BYTES 1024

static const char *mapped(const char *logical, char *buf) {
#ifdef HOST_TEST
    const char *base=getenv("PS5STATS_ROOT");
    if (!base || base[0]!='/' || !base[1] || strlen(base)+strlen(logical)>=MAX_PATH_BYTES) return "";
#endif
    return rootpath(logical,buf,MAX_PATH_BYTES);
}
static int directory_ok(const char *logical) {
    char buf[MAX_PATH_BYTES];
    struct stat st;
    return !lstat(mapped(logical,buf),&st) && S_ISDIR(st.st_mode);
}
static int move_file(const char *src, const char *dest) {
    char a[MAX_PATH_BYTES],b[MAX_PATH_BYTES];
    return rename(mapped(src,a),mapped(dest,b));
}
static void discard(const char *logical) {
    char buf[MAX_PATH_BYTES];
    (void)unlink(mapped(logical,buf));
}
static int open_regular(const char *logical) {
    char buf[MAX_PATH_BYTES];
    const char *path=mapped(logical,buf);
    int fd=open(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    struct stat st;
    if (fd<0) return -1;
    if (fstat(fd,&st) || !S_ISREG(st.st_mode) || st.st_nlink!=1) {
        close(fd);
        return -1;
    }
    return fd;
}
static int create_temp(const char *logical) {
    char buf[MAX_PATH_BYTES];
    const char *path=mapped(logical,buf);
    /* Only our reserved staging names can be discarded after a power cut. */
    if (unlink(path) && errno!=ENOENT) return -1;
    return open(path,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
}
static int write_all(int fd, const void *buf, size_t n) {
    const unsigned char *p=buf;
    while (n) {
        ssize_t rc=write(fd,p,n);
        if (rc<0 && errno==EINTR) continue;
        if (rc<=0) return -1;
        p+=rc;
        n-=(size_t)rc;
    }
    return 0;
}
static int finish(int fd) {
    int err=fsync(fd);
    return close(fd) || err ? -1 : 0;
}
static int write_atomic(const char *path, const char *temp, const void *data, size_t n) {
    int fd=create_temp(temp);
    if (fd<0) return -1;
    int bad=write_all(fd,data,n);
    if (finish(fd) || bad || move_file(temp,path)) {
        discard(temp);
        return -1;
    }
    return 0;
}
static int small_file(const char *path, char *out, size_t cap) {
    int fd=open_regular(path);
    if (fd<0) return -1;
    struct stat st;
    int n=-1;
    if (!fstat(fd,&st) && st.st_size>0 && (size_t)st.st_size<cap &&
        read(fd,out,(size_t)st.st_size)==st.st_size) {
        n=(int)st.st_size;
        out[n]=0;
    }
    close(fd);
    return n;
}
int update_write_setting(const char *contents) {
    if (!directory_ok("/data") || !directory_ok(PSSTATS_TV_DATA_DIR)) return -1;
    return write_atomic(PREF,PREF ".tmp",contents,strlen(contents));
}
int update_read_setting(char *contents, size_t cap) {
    if (!directory_ok("/data") || !directory_ok(PSSTATS_TV_DATA_DIR)) return -1;
    char buf[MAX_PATH_BYTES];
    struct stat st;
    if (lstat(mapped(PREF,buf),&st)) return errno==ENOENT ? 1 : -1;
    if (!S_ISREG(st.st_mode) || st.st_nlink!=1) return -1;
    int n=small_file(PREF,contents,cap);
    return n>0 && (size_t)n==strlen(contents)?0:-1;
}

/* A channel manifest covers every downloaded byte. A distinct signed
   receipt covers the linked ELF before the trailer. The footer is exactly
   uint32_le(receipt length) || "PSSTATS1", at EOF, outside loadable segments. */
enum { SIDECAR, PENDING, EMBEDDED };
enum { MAX_RECEIPT=2048, FOOTER=12 };
typedef struct {
    update_manifest_t meta;
    int type;
    size_t len;
    unsigned char data[MAX_RECEIPT+FOOTER];
} proof_t;

static int read_exact(int fd, unsigned char *dst, size_t n) {
    while (n) {
        ssize_t r=read(fd,dst,n);
        if (r<0 && errno==EINTR) continue;
        if (r<=0) return -1;
        dst+=r;
        n-=(size_t)r;
    }
    return 0;
}

/* 1 = valid signed metadata, 0 = legacy ELF, -1 = invalid or unreadable.
   check_file authenticates the body and rechecks the exact trailer bytes. */
static int embedded(int fd, proof_t *p) {
    unsigned char tail[FOOTER];
    struct stat st;
    if (fstat(fd,&st) || st.st_size<64 || st.st_size>8388608 ||
        lseek(fd,-FOOTER,SEEK_END)!=st.st_size-FOOTER || read_exact(fd,tail,FOOTER)) return -1;
    if (memcmp(tail+4,"PSSTATS1",8)) return 0;
    uint32_t n=(uint32_t)tail[0] | ((uint32_t)tail[1]<<8) |
        ((uint32_t)tail[2]<<16) | ((uint32_t)tail[3]<<24);
    if (!n || n>MAX_RECEIPT || st.st_size<(off_t)(64+n+FOOTER)) return -1;
    off_t offset=st.st_size-(off_t)(n+FOOTER);
    if (lseek(fd,offset,SEEK_SET)!=offset || read_exact(fd,p->data,n) ||
        update_receipt_verify(p->data,n,&p->meta) || (off_t)p->meta.size!=offset) return -1;
    memcpy(p->data+n,tail,FOOTER);
    p->len=n+FOOTER;
    p->type=EMBEDDED;
    return 1;
}

static int installation(int fd, proof_t *p, uint32_t fw) {
    int present=embedded(fd,p);
    if (present<0 || !fw) return -1;
    if (!present) {
        /* A 30503/30504 pair can be migrated, including a power-cut .pending.
           Never consult stale sidecars when an embedded receipt is present. */
        int i;
        for (i=0;i<2;++i) {
            int n=small_file(i ? APP ".pending" : APP ".manifest",(char *)p->data,MAX_RECEIPT+1);
            if (n>0 && !update_manifest_verify(p->data,(size_t)n,&p->meta) &&
                p->meta.build==PSSTATS_TV_BUILD && !strcmp(p->meta.version,PSSTATS_TV_VERSION)) {
                p->type=i ? PENDING : SIDECAR;
                p->len=(size_t)n;
                break;
            }
        }
        if (i==2) return -1;
    }
    const update_manifest_t *m=&p->meta;
    return m->build==PSSTATS_TV_BUILD && !strcmp(m->version,PSSTATS_TV_VERSION) &&
        (!m->min_fw || fw>=m->min_fw) && (!m->max_fw || fw<=m->max_fw) ? 0 : -1;
}

static int check_file(int fd, const proof_t *proof, const update_manifest_t *channel,
                      uint8_t *buf, int backup, unsigned gen) {
    const update_manifest_t *m=&proof->meta;
    size_t tail=proof->type==EMBEDDED ? proof->len : 0;
    struct stat st;
    if (fstat(fd,&st) || st.st_size!=(off_t)(m->size+tail) || lseek(fd,0,SEEK_SET)!=0) return -1;
    if (channel && ((off_t)channel->size!=st.st_size || channel->build!=m->build ||
        strcmp(channel->version,m->version) || channel->min_fw!=m->min_fw ||
        channel->max_fw!=m->max_fw)) return -1;
    br_sha256_context sc;
    br_sha256_init(&sc);
    size_t left=m->size;
    while (left) {
        if (!update_idle(gen,"checking")) return -1;
        ssize_t n=read(fd,buf,left<BLOCK?left:BLOCK);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) return -1;
        if (backup>=0 && write_all(backup,buf,(size_t)n)) return -1;
        br_sha256_update(&sc,buf,(size_t)n);
        left-=(size_t)n;
    }
    uint8_t digest[32];
    br_sha256_out(&sc,digest);
    if (memcmp(digest,m->sha256,sizeof(digest))) return -1;
    if (tail) {
        if (read_exact(fd,buf,tail) || memcmp(buf,proof->data,tail)) return -1;
        if (backup>=0 && write_all(backup,buf,tail)) return -1;
        /* BearSSL's out() leaves sc intact. Finish the channel hash without
           a second pass through the downloaded file. */
        if (channel) {
            br_sha256_update(&sc,buf,tail);
            br_sha256_out(&sc,digest);
            if (memcmp(digest,channel->sha256,sizeof(digest))) return -1;
        }
    }
    return 0;
}

static int same_file(const char *logical, const struct stat *before) {
    struct stat now;
    char buf[MAX_PATH_BYTES];
    return directory_ok(DIRECTORY) && !lstat(mapped(logical,buf),&now) && S_ISREG(now.st_mode) &&
        before->st_dev==now.st_dev && before->st_ino==now.st_ino && before->st_size==now.st_size &&
        before->st_mtime==now.st_mtime && before->st_ctime==now.st_ctime &&
        before->st_mtim.tv_nsec==now.st_mtim.tv_nsec && before->st_ctim.tv_nsec==now.st_ctim.tv_nsec &&
        now.st_nlink==1;
}

/* Probe only the fixed internal path. Do not extract a receipt, create
   preferences or contact the network to decide the default. */
int update_default_eligible(unsigned gen, uint32_t fw) {
    if (!fw || !directory_ok("/data") || !directory_ok(DIRECTORY)) return 0;
    int current=open_regular(APP);
    if (current<0) return 0;
    proof_t proof;
    struct stat original;
    uint8_t *chunk=NULL;
    int ok=update_idle(gen,"checking") && !fstat(current,&original) &&
        !installation(current,&proof,fw) && (chunk=malloc(BLOCK)) &&
        !check_file(current,&proof,NULL,chunk,-1,gen) && same_file(APP,&original);
    free(chunk);
    close(current);
    return ok;
}

const char *update_install(unsigned gen, uint32_t fw, const update_manifest_t *target,
                           const void *signed_text, size_t length) {
    if (!directory_ok("/data") || !directory_ok(DIRECTORY)) return "unsupported";
    proof_t old,next;
    if (!fw || target->build<=PSSTATS_TV_BUILD) return "unsupported";
    int current=open_regular(APP);
    if (current<0) return "unsupported";
    const char *state="unsupported";
    uint8_t *chunk=malloc(BLOCK);
    struct stat original,staged;
    int fd=-1,partial=0,copy=0;
    if (!chunk) { state="storage"; goto done; }
    if (fstat(current,&original) || installation(current,&old,fw) ||
        check_file(current,&old,NULL,chunk,-1,gen)) goto done;
    state="storage";
    /* Recover if power was lost between the executable and receipt renames. */
    if (old.type==PENDING && move_file(APP ".pending",APP ".manifest")) goto done;
    if (!update_continue(gen)) goto done;
    fd=create_temp(APP ".part");
    if (fd<0) goto done;
    partial=1;
    for (size_t offset=0;offset<target->size;) {
        size_t n=target->size-offset;
        if (n>BLOCK) n=BLOCK;
        if (!update_continue(gen)) goto done;
        if (update_fetch_part(target->build,offset,n,target->size,chunk)) {
            state="offline";
            goto done;
        }
        if (!update_continue(gen) || write_all(fd,chunk,n)) goto done;
        offset+=n;
#ifndef HOST_TEST
        const struct timespec throttle={0,200000000};
        nanosleep(&throttle,NULL);
#endif
    }
    int failed=finish(fd);
    fd=-1;
    if (failed) goto done;
    fd=open_regular(APP ".part");
    if (fd<0) goto done;
    if (fstat(fd,&staged)) goto done;
    int has_receipt=embedded(fd,&next);
    if (!has_receipt) {
        next.type=SIDECAR;
        next.meta=*target;
    }
    if (has_receipt<0 || check_file(fd,&next,target,chunk,-1,gen)) {
        state="invalid";
        goto done;
    }
    close(fd); fd=-1;

    /* Only after verifying the on-disk download, back up the authenticated
       current bytes. A full disk must leave the live name untouched. */
    if (!update_continue(gen) || !same_file(APP,&original)) goto done;
    fd=create_temp(APP ".previous.tmp");
    if (fd<0) goto done;
    copy=1;
    failed=check_file(current,&old,NULL,chunk,fd,gen);
    if (finish(fd) || failed) { fd=-1; goto done; }
    fd=-1;
    if (move_file(APP ".previous.tmp",APP ".previous")) goto done;
    copy=0;
    if (old.type!=EMBEDDED &&
        write_atomic(APP ".previous.manifest",APP ".previous.manifest.tmp",old.data,old.len)) goto done;
    if (!has_receipt && write_atomic(APP ".pending",APP ".pending.tmp",signed_text,length)) goto done;
    if (!update_continue(gen) || !update_begin_commit(gen)) goto done;
    int installed=same_file(APP,&original) && same_file(APP ".part",&staged) && !move_file(APP ".part",APP);
    if (installed) {
        partial=0;
        if (!has_receipt) (void)move_file(APP ".pending",APP ".manifest");
        state="ready";
    }
    update_end_commit(installed);
done:
    if (fd>=0) close(fd);
    if (partial) discard(APP ".part");
    if (copy) discard(APP ".previous.tmp");
    free(chunk);
    close(current);
    return state;
}

