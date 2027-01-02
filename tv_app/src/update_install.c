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

static int check_file(int fd, const update_manifest_t *m, uint8_t *buf, int backup, unsigned gen,
                      const char *phase) {
    struct stat st;
    if (fstat(fd,&st) || st.st_size!=(off_t)m->size) return -1;
    br_sha256_context sc;
    br_sha256_init(&sc);
    size_t left=m->size;
    while (left) {
        if (!update_idle(gen,phase)) return -1;
        ssize_t n=read(fd,buf,left<BLOCK?left:BLOCK);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) return -1;
        if (backup>=0 && write_all(backup,buf,(size_t)n)) return -1;
        br_sha256_update(&sc,buf,(size_t)n);
        left-=(size_t)n;
    }
    uint8_t digest[32];
    br_sha256_out(&sc,digest);
    return memcmp(digest,m->sha256,sizeof(digest));
}

static int installation(char *text, size_t cap, update_manifest_t *old, int *pending) {
    for (int i=0;i<2;++i) {
        int n=small_file(i ? APP ".pending" : APP ".manifest",text,cap);
        if (n>0 && !update_manifest_verify(text,(size_t)n,old) &&
            old->build==PSSTATS_TV_BUILD && !strcmp(old->version,PSSTATS_TV_VERSION)) {
            *pending=i;
            return n;
        }
    }
    return -1;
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

/* Provisioning is defined by the authenticated internal pair. The runtime
   does not supply a reliable origin for an ELF sent by another loader.
   Do not create a preference or repair files when deciding the default. */
int update_default_eligible(unsigned gen, uint32_t fw) {
    if (!fw || !directory_ok("/data") || !directory_ok(DIRECTORY)) return 0;
    char local[2049];
    update_manifest_t old;
    int pending=0;
    if (installation(local,sizeof(local),&old,&pending)<0 ||
        (old.min_fw && fw<old.min_fw) || (old.max_fw && fw>old.max_fw)) return 0;
    if (!update_idle(gen,"checking")) return 0;
    int current=open_regular(APP);
    if (current<0) return 0;
    struct stat original;
    uint8_t *chunk=malloc(BLOCK);
    int ok=chunk && !fstat(current,&original) &&
        !check_file(current,&old,chunk,-1,gen,"checking") && same_file(APP,&original);
    free(chunk);
    close(current);
    return ok;
}

const char *update_install(unsigned gen, const update_manifest_t *target,
                           const void *signed_text, size_t length) {
    if (!directory_ok("/data") || !directory_ok(DIRECTORY)) return "unsupported";
    char local[2049];
    update_manifest_t old;
    int pending=0;
    int count=installation(local,sizeof(local),&old,&pending);
    if (count<0 || target->build<=old.build) return "unsupported";
    int current=open_regular(APP);
    if (current<0) return "unsupported";
    const char *state="unsupported";
    uint8_t *chunk=malloc(BLOCK);
    struct stat original,staged;
    int fd=-1,partial=0,copy=0;
    if (!chunk) { state="storage"; goto done; }
    if (fstat(current,&original) || check_file(current,&old,chunk,-1,gen,"checking")) goto done;
    state="storage";
    /* Recover if power was lost between the executable and receipt renames. */
    if (pending && move_file(APP ".pending",APP ".manifest")) goto done;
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
    if (fstat(fd,&staged) || check_file(fd,target,chunk,-1,gen,"checking")) { state="invalid"; goto done; }
    close(fd); fd=-1;

    /* Only after verifying the on-disk download, back up the authenticated
       current bytes. A full disk must leave the live name untouched. */
    if (!update_continue(gen) || !same_file(APP,&original) || lseek(current,0,SEEK_SET)!=0) goto done;
    fd=create_temp(APP ".previous.tmp");
    if (fd<0) goto done;
    copy=1;
    failed=check_file(current,&old,chunk,fd,gen,"checking");
    if (finish(fd) || failed) { fd=-1; goto done; }
    fd=-1;
    if (move_file(APP ".previous.tmp",APP ".previous")) goto done;
    copy=0;
    if (write_atomic(APP ".previous.manifest",APP ".previous.manifest.tmp",local,(size_t)count) ||
        write_atomic(APP ".pending",APP ".pending.tmp",signed_text,length)) goto done;
    if (!update_continue(gen) || !update_begin_commit(gen)) goto done;
    int installed=same_file(APP,&original) && same_file(APP ".part",&staged) && !move_file(APP ".part",APP);
    if (installed) {
        partial=0;
        (void)move_file(APP ".pending",APP ".manifest");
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

