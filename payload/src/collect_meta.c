#include "collect_meta.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#define UCP_HEADER_SIZE   0x60u
#define UCP_ENTRY_SIZE    0x40u
#define UCP_MAX_ENTRIES   4096u
#define UCP_PNG_SET_CAP   (12u * 1024u * 1024u)
#define UCP_MAX_ITEM_READ (16u * 1024u * 1024u)

static uint32_t read_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint64_t read_be64(const uint8_t *p) {
    return ((uint64_t)p[0] << 56) | ((uint64_t)p[1] << 48) | ((uint64_t)p[2] << 40) | ((uint64_t)p[3] << 32) |
           ((uint64_t)p[4] << 24) | ((uint64_t)p[5] << 16) | ((uint64_t)p[6] << 8) | (uint64_t)p[7];
}

static int ends_with_ci(const char *s, const char *suf) {
    size_t sl = strlen(s);
    size_t tl = strlen(suf);
    if (sl < tl) return 0;
    return strcasecmp(s + sl - tl, suf) == 0;
}

static int contains_ci(const char *hay, const char *needle) {
    size_t nl = strlen(needle);
    if (nl == 0) return 1;
    for (const char *p = hay; *p; p++) {
        if (strncasecmp(p, needle, nl) == 0) return 1;
    }
    return 0;
}

static int is_game_title_dir(const char *name) {
    if (!name || strlen(name) < 9) return 0;
    if (strncasecmp(name, "NPXS", 4) == 0) return 0;
    return (strncasecmp(name, "PPSA", 4) == 0 || strncasecmp(name, "CUSA", 4) == 0);
}

static void trim_username(char *buf, size_t len) {
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)buf[i];
        if (c == '\0') {
            len = i;
            break;
        }
        if (c < 0x20 && c != '\t') {
            buf[i] = ' ';
        }
    }
    while (len > 0 && (buf[len - 1] == ' ' || buf[len - 1] == '\t' || buf[len - 1] == '\r' || buf[len - 1] == '\n')) {
        len--;
    }
    size_t start = 0;
    while (start < len && (buf[start] == ' ' || buf[start] == '\t')) {
        start++;
    }
    if (start > 0 && start < len) {
        memmove(buf, buf + start, len - start);
        len -= start;
    } else if (start == len) {
        len = 0;
    }
    buf[len] = '\0';
}

void collect_read_username(const char *uid, char *out, size_t cap) {
    if (!uid || !out || cap == 0) return;
    char uname_path[PATH_MAX];
    snprintf(uname_path, sizeof(uname_path), "/user/home/%s/username.dat", uid);
    char *ubuf = NULL;
    size_t ulen = 0;
    int uerr = 0;
    if (ps5stats_read_file(uname_path, 256, &ubuf, &ulen, &uerr) == 0 && ubuf) {
        size_t cpy = (ulen < cap - 1) ? ulen : (cap - 1);
        memcpy(out, ubuf, cpy);
        out[cpy] = '\0';
        trim_username(out, cpy);
        free(ubuf);
    } else {
        snprintf(out, cap, "%s", uid);
    }
}

static void ship_and_record_file(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const char *logical_path,
    const char *kind,
    const char *uid,
    const char *title_id,
    const char *npwr,
    ps5stats_error_list_t *errors
) {
    char host_buf[PATH_MAX];
    const char *host_path = rootpath(logical_path, host_buf, sizeof(host_buf));
    struct stat st;
    if (lstat(host_path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return; /* optional file missing */
    }

    long long sz = 0, mt = 0;
    obj_chunk_list_t chunks;
    char err_buf[256] = {0};
    int errnum = 0;
    int rc = objects_ship_file(cfg, sc, logical_path, 0, 0, &sz, &mt, &chunks, &m->stats, err_buf, sizeof(err_buf), &errnum);
    if (rc == OBJ_OK) {
        manifest_add_file(m, logical_path, kind, uid, title_id, npwr, NULL, sz, mt, "ok", NULL, &chunks);
    } else {
        error_list_add(errors, logical_path, err_buf, errnum);
        manifest_add_file(m, logical_path, kind, uid, title_id, npwr, NULL, sz, mt, "error", err_buf, NULL);
    }
    chunk_list_free(&chunks);
}

static void scan_save_titles_in_dir(const char *logical_dir, title_registry_t *titles) {
    char host_buf[PATH_MAX];
    const char *host_dir = rootpath(logical_dir, host_buf, sizeof(host_buf));
    DIR *dir = opendir(host_dir);
    if (!dir) return;

    struct dirent *de;
    size_t count = 0;
    while ((de = readdir(dir)) != NULL && count < 500) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
        count++;
        if (strncasecmp(de->d_name, "_tmp_", 5) == 0 || strncasecmp(de->d_name, "sce_backup", 10) == 0) {
            continue;
        }
        if (!is_game_title_dir(de->d_name)) continue;

        char child_host[PATH_MAX];
        if (snprintf(child_host, sizeof(child_host), "%s/%s", host_dir, de->d_name) >= (int)sizeof(child_host)) continue;
        struct stat st;
        if (lstat(child_host, &st) == 0 && S_ISDIR(st.st_mode)) {
            title_registry_add(titles, de->d_name, NULL, 0);
        }
    }
    closedir(dir);
}

int collect_users_and_trophies(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    title_registry_t *titles,
    ps5stats_error_list_t *errors
) {
    char home_buf[PATH_MAX];
    const char *home_host = rootpath("/user/home", home_buf, sizeof(home_buf));
    DIR *hdir = opendir(home_host);
    if (!hdir) {
        int e = errno;
        error_list_add(errors, "/user/home", strerror(e), e);
        return -1;
    }

    struct dirent *ude;
    size_t ucount = 0;
    while ((ude = readdir(hdir)) != NULL && ucount < 500) {
        if (strcmp(ude->d_name, ".") == 0 || strcmp(ude->d_name, "..") == 0) continue;
        ucount++;

        char uhost[PATH_MAX];
        if (snprintf(uhost, sizeof(uhost), "%s/%s", home_host, ude->d_name) >= (int)sizeof(uhost)) continue;
        struct stat ust;
        if (lstat(uhost, &ust) != 0 || !S_ISDIR(ust.st_mode)) continue;

        const char *uid = ude->d_name;
        char uname[128] = {0};
        collect_read_username(uid, uname, sizeof(uname));
        manifest_add_user(m, uid, uname);

        if (!cfg->stats_only) {
            char sdir[PATH_MAX];
            snprintf(sdir, sizeof(sdir), "/user/home/%s/savedata_prospero", uid);
            scan_save_titles_in_dir(sdir, titles);
            snprintf(sdir, sizeof(sdir), "/user/home/%s/savedata", uid);
            scan_save_titles_in_dir(sdir, titles);
        }

        /* PS5 trophy progress: /user/home/<uid>/trophy2/nobackup/data/<NPWR>/TRPTITLE.DAT */
        char t2_logical[PATH_MAX];
        snprintf(t2_logical, sizeof(t2_logical), "/user/home/%s/trophy2/nobackup/data", uid);
        char t2_host_buf[PATH_MAX];
        const char *t2_host = rootpath(t2_logical, t2_host_buf, sizeof(t2_host_buf));
        DIR *t2dir = opendir(t2_host);
        if (t2dir) {
            struct dirent *nde;
            size_t ncnt = 0;
            while ((nde = readdir(t2dir)) != NULL && ncnt < 500) {
                if (strcmp(nde->d_name, ".") == 0 || strcmp(nde->d_name, "..") == 0) continue;
                ncnt++;
                if (strncasecmp(nde->d_name, "NPWR", 4) != 0) continue;

                char trp_logical[PATH_MAX];
                snprintf(trp_logical, sizeof(trp_logical), "%s/%s/TRPTITLE.DAT", t2_logical, nde->d_name);
                ship_and_record_file(cfg, sc, m, trp_logical, "trophy_progress", uid, NULL, nde->d_name, errors);
            }
            closedir(t2dir);
        }

        /* PS4 trophies: list /user/home/<uid>/trophy/data/<NPWR>/ presence only (never read encrypted trophy files) */
        char t4_logical[PATH_MAX];
        snprintf(t4_logical, sizeof(t4_logical), "/user/home/%s/trophy/data", uid);
        char t4_host_buf[PATH_MAX];
        const char *t4_host = rootpath(t4_logical, t4_host_buf, sizeof(t4_host_buf));
        DIR *t4dir = opendir(t4_host);
        if (t4dir) {
            struct dirent *nde;
            size_t ncnt = 0;
            while ((nde = readdir(t4dir)) != NULL && ncnt < 500) {
                if (strcmp(nde->d_name, ".") == 0 || strcmp(nde->d_name, "..") == 0) continue;
                ncnt++;
                if (strncasecmp(nde->d_name, "NPWR", 4) != 0) continue;

                char np_host[PATH_MAX];
                if (snprintf(np_host, sizeof(np_host), "%s/%s", t4_host, nde->d_name) >= (int)sizeof(np_host)) continue;
                struct stat nst;
                if (lstat(np_host, &nst) == 0 && S_ISDIR(nst.st_mode)) {
                    char np_logical[PATH_MAX];
                    snprintf(np_logical, sizeof(np_logical), "%s/%s/", t4_logical, nde->d_name);
                    manifest_add_file(m, np_logical, "trophy_ps4", uid, NULL, nde->d_name, NULL,
                                      0, (long long)nst.st_mtime, "ok", NULL, NULL);
                }
            }
            closedir(t4dir);
        }
    }
    closedir(hdir);
    return 0;
}

int collect_appmeta(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const title_registry_t *titles,
    ps5stats_error_list_t *errors
) {
    if (!titles) return 0;

    for (size_t i = 0; i < titles->count; i++) {
        const char *tid = titles->items[i].title_id;
        if (!is_game_title_dir(tid)) continue;

        char p[PATH_MAX];
        snprintf(p, sizeof(p), "/user/appmeta/%s/param.json", tid);
        ship_and_record_file(cfg, sc, m, p, "app_param_json", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/user/appmeta/%s/icon0.png", tid);
        ship_and_record_file(cfg, sc, m, p, "app_icon", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/param.sfo", tid);
        ship_and_record_file(cfg, sc, m, p, "app_param_sfo", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/param.json", tid);
        ship_and_record_file(cfg, sc, m, p, "app_param_json", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/icon0.png", tid);
        ship_and_record_file(cfg, sc, m, p, "app_icon", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/npbind.dat", tid);
        ship_and_record_file(cfg, sc, m, p, "npbind", NULL, tid, NULL, errors);

        snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/trophy2/npbind.dat", tid);
        ship_and_record_file(cfg, sc, m, p, "npbind", NULL, tid, NULL, errors);
    }

    /* Also scan /system_data/priv/appmeta for any extra game titles that have npbind.dat */
    char sys_host_buf[PATH_MAX];
    const char *sys_host = rootpath("/system_data/priv/appmeta", sys_host_buf, sizeof(sys_host_buf));
    DIR *sdir = opendir(sys_host);
    if (sdir) {
        struct dirent *de;
        size_t cnt = 0;
        while ((de = readdir(sdir)) != NULL && cnt < 500) {
            if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
            cnt++;
            if (!is_game_title_dir(de->d_name)) continue;

            int already = 0;
            for (size_t i = 0; i < titles->count; i++) {
                if (strcasecmp(titles->items[i].title_id, de->d_name) == 0) {
                    already = 1;
                    break;
                }
            }
            if (already) continue;

            char npb_logical[PATH_MAX];
            snprintf(npb_logical, sizeof(npb_logical), "/system_data/priv/appmeta/%s/npbind.dat", de->d_name);
            char npb_host_buf[PATH_MAX];
            const char *npb_host = rootpath(npb_logical, npb_host_buf, sizeof(npb_host_buf));
            struct stat nst;
            if (lstat(npb_host, &nst) == 0 && S_ISREG(nst.st_mode)) {
                ship_and_record_file(cfg, sc, m, npb_logical, "npbind", NULL, de->d_name, NULL, errors);
                char p[PATH_MAX];
                snprintf(p, sizeof(p), "/system_data/priv/appmeta/%s/param.sfo", de->d_name);
                ship_and_record_file(cfg, sc, m, p, "app_param_sfo", NULL, de->d_name, NULL, errors);
                snprintf(p, sizeof(p), "/user/appmeta/%s/icon0.png", de->d_name);
                ship_and_record_file(cfg, sc, m, p, "app_icon", NULL, de->d_name, NULL, errors);
            }
        }
        closedir(sdir);
    }

    return 0;
}

typedef struct ucp_entry {
    char name[33];
    uint64_t offset;
    uint64_t size;
    int ship;
    char kind[32];
} ucp_entry_t;

static int read_exact(int fd, void *buf, size_t len) {
    uint8_t *p = (uint8_t *)buf;
    size_t got = 0;
    while (got < len) {
        ssize_t n = read(fd, p + got, len - got);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        got += (size_t)n;
    }
    return 0;
}

static int is_preferred_tropmeta_lang(const char *name) {
    static const char *LANGS[] = { "zh-Hans", "zh-Hant", "en-US", "ja-JP" };
    for (size_t i = 0; i < sizeof(LANGS) / sizeof(LANGS[0]); i++) {
        if (contains_ci(name, LANGS[i])) return 1;
    }
    return 0;
}

static void process_one_ucp(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const char *npwr,
    const char *ucp_logical,
    ps5stats_error_list_t *errors
) {
    char host_buf[PATH_MAX];
    const char *host_path = rootpath(ucp_logical, host_buf, sizeof(host_buf));

    int fd = open(host_path, O_RDONLY);
    if (fd < 0) {
        int e = errno;
        if (e != ENOENT) {
            error_list_add(errors, ucp_logical, strerror(e), e);
            manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL, 0, 0, "error", strerror(e), NULL);
        }
        return;
    }

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        int e = errno ? errno : EINVAL;
        close(fd);
        error_list_add(errors, ucp_logical, strerror(e), e);
        return;
    }

    uint64_t fsize = (uint64_t)st.st_size;
    long long mtime = (long long)st.st_mtime;

    if (fsize < UCP_HEADER_SIZE) {
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_too_small", EINVAL);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_too_small", NULL);
        return;
    }

    uint8_t hdr[UCP_HEADER_SIZE];
    if (read_exact(fd, hdr, sizeof(hdr)) != 0) {
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_read_header_failed", EIO);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_read_header_failed", NULL);
        return;
    }

    /* Magic bytes 0..3 = 0A C6 28 B2 (SPEC_v1 §2.4) */
    if (!(hdr[0] == 0x0A && hdr[1] == 0xC6 && hdr[2] == 0x28 && hdr[3] == 0xB2)) {
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_bad_magic", EINVAL);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_bad_magic", NULL);
        return;
    }

    uint32_t entry_count = read_be32(hdr + 0x10);
    uint32_t toc_entry_sz = read_be32(hdr + 0x14);
    if (toc_entry_sz != UCP_ENTRY_SIZE || entry_count > UCP_MAX_ENTRIES) {
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_bad_toc_header", EINVAL);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_bad_toc_header", NULL);
        return;
    }

    uint64_t toc_bytes = (uint64_t)entry_count * UCP_ENTRY_SIZE;
    if (UCP_HEADER_SIZE + toc_bytes > fsize) {
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_toc_oob", EINVAL);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_toc_oob", NULL);
        return;
    }

    uint8_t *toc_raw = (uint8_t *)malloc((size_t)(toc_bytes ? toc_bytes : 1));
    ucp_entry_t *entries = (ucp_entry_t *)calloc(entry_count ? entry_count : 1, sizeof(ucp_entry_t));
    if (!toc_raw || !entries) {
        free(toc_raw);
        free(entries);
        close(fd);
        error_list_add(errors, ucp_logical, "oom", ENOMEM);
        return;
    }

    if (toc_bytes > 0 && read_exact(fd, toc_raw, (size_t)toc_bytes) != 0) {
        free(toc_raw);
        free(entries);
        close(fd);
        error_list_add(errors, ucp_logical, "ucp_toc_read_failed", EIO);
        manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                          (long long)fsize, mtime, "error", "ucp_toc_read_failed", NULL);
        return;
    }

    int has_preferred_meta = 0;
    for (uint32_t i = 0; i < entry_count; i++) {
        const uint8_t *er = toc_raw + (size_t)i * UCP_ENTRY_SIZE;
        ucp_entry_t *e = &entries[i];
        memcpy(e->name, er, 32);
        e->name[32] = '\0';
        e->offset = read_be64(er + 32);
        e->size = read_be64(er + 40);

        if (e->offset > fsize || e->size > fsize - e->offset) {
            free(toc_raw);
            free(entries);
            close(fd);
            error_list_add(errors, ucp_logical, "ucp_entry_oob", EINVAL);
            manifest_add_file(m, ucp_logical, "trophy_conf", NULL, NULL, npwr, NULL,
                              (long long)fsize, mtime, "error", "ucp_entry_oob", NULL);
            return;
        }

        manifest_add_ucp_toc_entry(m, npwr, e->name, e->size);

        if (ends_with_ci(e->name, ".json") && contains_ci(e->name, "tropmeta")) {
            if (is_preferred_tropmeta_lang(e->name)) {
                has_preferred_meta = 1;
            }
        }
    }
    free(toc_raw);

    /* Select JSON entries */
    int picked_fallback_meta = 0;
    for (uint32_t i = 0; i < entry_count; i++) {
        ucp_entry_t *e = &entries[i];
        if (!ends_with_ci(e->name, ".json")) continue;

        if (contains_ci(e->name, "tropmeta")) {
            if (has_preferred_meta) {
                if (is_preferred_tropmeta_lang(e->name)) {
                    e->ship = 1;
                    snprintf(e->kind, sizeof(e->kind), "trophy_meta");
                }
            } else if (!picked_fallback_meta) {
                picked_fallback_meta = 1;
                e->ship = 1;
                snprintf(e->kind, sizeof(e->kind), "trophy_meta");
            }
        } else {
            e->ship = 1;
            snprintf(e->kind, sizeof(e->kind), "trophy_conf");
        }
    }

    /* Select PNG entries (prefer icon0 / TROP*, cap 12 MiB per set) */
    uint64_t png_total = 0;
    for (int pass = 0; pass < 2; pass++) {
        for (uint32_t i = 0; i < entry_count; i++) {
            ucp_entry_t *e = &entries[i];
            if (!ends_with_ci(e->name, ".png") || e->ship) continue;
            int preferred = (contains_ci(e->name, "icon0") || strncasecmp(e->name, "TROP", 4) == 0);
            if ((pass == 0 && !preferred) || (pass == 1 && preferred)) continue;

            if (png_total + e->size <= UCP_PNG_SET_CAP) {
                e->ship = 1;
                snprintf(e->kind, sizeof(e->kind), "trophy_icon");
                png_total += e->size;
            } else {
                char sk[128];
                snprintf(sk, sizeof(sk), "%s/%s", npwr, e->name);
                manifest_add_skipped(m, sk, "ucp_png_cap");
            }
        }
    }

    /* Ship selected entries */
    for (uint32_t i = 0; i < entry_count; i++) {
        ucp_entry_t *e = &entries[i];
        if (!e->ship) continue;

        if (e->size > UCP_MAX_ITEM_READ) {
            char sk[128];
            snprintf(sk, sizeof(sk), "%s/%s", npwr, e->name);
            manifest_add_skipped(m, sk, "ucp_entry_too_large");
            continue;
        }

        char vpath[PATH_MAX];
        snprintf(vpath, sizeof(vpath), "%s#%s", ucp_logical, e->name);

        if (sc) {
            const state_file_entry_t *fe = state_cache_find_file(sc, vpath);
            if (fe && fe->size == (long long)e->size && fe->mtime == mtime) {
                int all_known = 1;
                for (size_t c = 0; c < fe->chunks.count; c++) {
                    if (!fe->chunks.items[c].z && !state_cache_has_uploaded(sc, fe->chunks.items[c].h)) {
                        all_known = 0;
                        break;
                    }
                }
                if (all_known) {
                    for (size_t c = 0; c < fe->chunks.count; c++) {
                        if (fe->chunks.items[c].z) m->stats.zero_chunks++;
                        else m->stats.dedup_hits++;
                    }
                    manifest_add_file(m, ucp_logical, e->kind, NULL, NULL, npwr, e->name,
                                      (long long)e->size, mtime, "ok", NULL, &fe->chunks);
                    continue;
                }
            }
        }

        uint8_t *ebuf = (uint8_t *)malloc((size_t)(e->size ? e->size : 1));
        if (!ebuf) {
            error_list_add(errors, vpath, "oom", ENOMEM);
            continue;
        }
        if (e->size > 0 && (lseek(fd, (off_t)e->offset, SEEK_SET) < 0 || read_exact(fd, ebuf, (size_t)e->size) != 0)) {
            free(ebuf);
            error_list_add(errors, vpath, "ucp_entry_read_failed", EIO);
            manifest_add_file(m, ucp_logical, e->kind, NULL, NULL, npwr, e->name,
                              (long long)e->size, mtime, "error", "ucp_entry_read_failed", NULL);
            continue;
        }

        obj_chunk_list_t chunks;
        char ship_err[256] = {0};
        int s_rc = objects_ship_buffer(cfg, sc, ebuf, (size_t)e->size, &chunks, &m->stats, ship_err, sizeof(ship_err));
        free(ebuf);

        if (s_rc == OBJ_OK) {
            if (sc) (void)state_cache_put_file(sc, vpath, (long long)e->size, mtime, &chunks);
            manifest_add_file(m, ucp_logical, e->kind, NULL, NULL, npwr, e->name,
                              (long long)e->size, mtime, "ok", NULL, &chunks);
        } else {
            error_list_add(errors, vpath, ship_err, s_rc);
            manifest_add_file(m, ucp_logical, e->kind, NULL, NULL, npwr, e->name,
                              (long long)e->size, mtime, "error", ship_err, NULL);
        }
        chunk_list_free(&chunks);
    }

    free(entries);
    close(fd);
}

int collect_ucp_trophies(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    ps5stats_error_list_t *errors
) {
    char conf_buf[PATH_MAX];
    const char *conf_host = rootpath("/user/trophy2/nobackup/conf", conf_buf, sizeof(conf_buf));
    DIR *cdir = opendir(conf_host);
    if (!cdir) {
        int e = errno;
        if (e != ENOENT) {
            error_list_add(errors, "/user/trophy2/nobackup/conf", strerror(e), e);
        }
        return 0;
    }

    struct dirent *de;
    size_t cnt = 0;
    while ((de = readdir(cdir)) != NULL && cnt < 500) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
        cnt++;
        if (strncasecmp(de->d_name, "NPWR", 4) != 0) continue;

        char ucp_logical[PATH_MAX];
        snprintf(ucp_logical, sizeof(ucp_logical), "/user/trophy2/nobackup/conf/%s/TROPHY.UCP", de->d_name);
        process_one_ucp(cfg, sc, m, de->d_name, ucp_logical, errors);
    }
    closedir(cdir);
    return 0;
}
