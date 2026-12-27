/*
 * PS4 trophy collection for jailbroken PS5.
 *
 * Encrypted trophy.img unsealing / PFS mount protocol and PS4 TRPTITLE.DAT
 * binary format adapted from gowithme-club/ps5-playtime-tracker (MIT License):
 * see LICENSES/MIT-ps5-playtime-tracker.txt.
 */

#include "trophy_ps4.h"
#include "common.h"
#include "cJSON.h"
#include "sqlite3.h"
#include "tv_db.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef HOST_TEST
#include <sys/ioctl.h>
#include <ps5/kernel.h>
#endif

#define NOTIF_DB_PATH          "/system_data/priv/mms/notification2.db"
#define NOTIF_DB_MAX_BYTES     (16u * 1024u * 1024u)
#define PS4_TRPTITLE_MAX_BYTES (8u * 1024u * 1024u)
#define PS4_IMAGE_MAX_BYTES    (16u * 1024u * 1024u)
#define PS4_T1_MAGIC_LEN       4u
#define PS4_T1_TITLES_TAG      0x200u
#define PS4_T1_TROPHY_TAG      0x800u
#define PS4_MIN_UNIX_SEC       1356998400LL /* 2013-01-01T00:00:00Z */

#define PS4_SEALED_LEN         0x60u
#define PS4_KEY_LEN            0x20u
#define PS4_PFSMGR_DEV         "/dev/pfsmgr"
#define PS4_PFSMGR_UNSEAL      0xc0845302UL
#define PS4_SAVE_TOOL_AUTHID   0x4800000000000010ULL
#define PS4_FS_LIB             "/system/priv/lib/libSceFsInternalForVsh.sprx"
#define PS4_TMP_IMAGE          PSSTATS_TV_DATA_DIR "/trophy1.img"
#define PS4_TMP_MOUNT          PSSTATS_TV_DATA_DIR "/trophy1.mnt"
#define PS4_CACHE_DIR          PSSTATS_TV_DATA_DIR "/ps4_cache"

uint32_t trp_read_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

uint64_t trp_read_be64(const uint8_t *p) {
    return ((uint64_t)p[0] << 56) | ((uint64_t)p[1] << 48) |
           ((uint64_t)p[2] << 40) | ((uint64_t)p[3] << 32) |
           ((uint64_t)p[4] << 24) | ((uint64_t)p[5] << 16) |
           ((uint64_t)p[6] << 8) | (uint64_t)p[7];
}

void trp_rtc_tick_to_iso(uint64_t tick, char out[32]) {
    out[0] = '\0';
    if (tick < MIN_VALID_RTC_TICK || tick > MAX_VALID_RTC_TICK) return;
    time_t sec = (time_t)((tick - RTC_UNIX_EPOCH_US) / 1000000ULL);
    struct tm tm_utc;
    if (!gmtime_r(&sec, &tm_utc)) return;
    strftime(out, 32, "%Y-%m-%dT%H:%M:%S.000Z", &tm_utc);
}

static void unix_ms_to_iso(int64_t ms, char out[32]) {
    out[0] = '\0';
    int64_t sec = ms / 1000;
    if (sec < PS4_MIN_UNIX_SEC || sec > 4102444800LL) return;
    time_t t = (time_t)sec;
    struct tm tm_utc;
    if (!gmtime_r(&t, &tm_utc)) return;
    strftime(out, 32, "%Y-%m-%dT%H:%M:%S.000Z", &tm_utc);
}

static int is_hex8_str(const char *s) {
    return s && strlen(s) == 8 && strspn(s, "0123456789abcdefABCDEF") == 8;
}

int trp_is_valid_npwr(const char *s) {
    if (!s || strlen(s) != 12) return 0;
    if (strncmp(s, "NPWR", 4) != 0 || s[9] != '_') return 0;
    return strspn(s + 4, "0123456789") == 5 && strspn(s + 10, "0123456789") == 2;
}

const char *trp_grade_to_str(trp_grade_t g) {
    switch (g) {
        case GRADE_PLATINUM: return "platinum";
        case GRADE_GOLD: return "gold";
        case GRADE_SILVER: return "silver";
        case GRADE_BRONZE: return "bronze";
        default: return "unknown";
    }
}

char *trp_dup_utf8_capped(const char *src, size_t max_bytes) {
    if (!src || max_bytes == 0) return NULL;
    size_t len = strlen(src);
    if (len > max_bytes) {
        len = max_bytes;
        while (len > 0 && ((unsigned char)src[len] & 0xc0u) == 0x80u) {
            len--;
        }
    }
    char *out = (char *)malloc(len + 1);
    if (!out) return NULL;
    memcpy(out, src, len);
    out[len] = '\0';
    return out;
}

void trophy_set_free(trophy_set_t *ts) {
    if (!ts) return;
    free(ts->set_name);
    for (size_t i = 0; i < ts->count; i++) {
        free(ts->items[i].name);
        free(ts->items[i].detail);
    }
    free(ts->items);
    memset(ts, 0, sizeof(*ts));
}

trophy_item_t *trophy_set_ensure(trophy_set_t *ts, int id) {
    if (!ts || id < 0 || id > 65535) return NULL;
    for (size_t i = 0; i < ts->count; i++) {
        if (ts->items[i].id == id) return &ts->items[i];
    }
    if (ts->count >= MAX_TROPHIES_PER_SET) return NULL;
    if (ts->count == ts->cap) {
        size_t nc = ts->cap ? ts->cap * 2 : 32;
        if (nc > MAX_TROPHIES_PER_SET) nc = MAX_TROPHIES_PER_SET;
        trophy_item_t *p = (trophy_item_t *)realloc(ts->items, nc * sizeof(*p));
        if (!p) return NULL;
        ts->items = p;
        ts->cap = nc;
    }
    trophy_item_t *it = &ts->items[ts->count++];
    memset(it, 0, sizeof(*it));
    it->id = id;
    return it;
}

int trp_cmp_trophy_id(const void *a, const void *b) {
    const trophy_item_t *ta = (const trophy_item_t *)a;
    const trophy_item_t *tb = (const trophy_item_t *)b;
    return (ta->id > tb->id) - (ta->id < tb->id);
}

static int is_title_code_9(const char *s) {
    static const char *const prefixes[] = {"CUSA", "PPSA", "PCAS", "PLAS", "PCJS", "PLJS"};
    if (!s || strlen(s) != 9) return 0;
    if (strspn(s + 4, "0123456789") != 5) return 0;
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(*prefixes); i++) {
        if (strncmp(s, prefixes[i], 4) == 0) return 1;
    }
    return 0;
}

int ps4_parse_trptitle_dat(const uint8_t *buf, size_t len, trophy_set_t *ts, char out_title_id[16]) {
    static const uint8_t magic[PS4_T1_MAGIC_LEN] = {0x8d, 0x1f, 0x8d, 0x08};
    if (out_title_id) out_title_id[0] = '\0';
    if (!buf || !ts || len < 0x30u || memcmp(buf, magic, PS4_T1_MAGIC_LEN) != 0) {
        return -1;
    }

    uint32_t blocks = trp_read_be32(buf + 0x08u);
    if (blocks > 64u || (uint64_t)blocks * 0x20u > (uint64_t)len - 0x30u) {
        return -1;
    }

    int have_trophy_block = 0;
    for (uint32_t b = 0; b < blocks; b++) {
        const uint8_t *e = buf + 0x30u + (size_t)b * 0x20u;
        uint32_t type = trp_read_be32(e);
        uint32_t size = trp_read_be32(e + 0x04u);
        uint32_t count = trp_read_be32(e + 0x0cu);
        uint64_t base = trp_read_be64(e + 0x10u);

        if (type != PS4_T1_TITLES_TAG && type != PS4_T1_TROPHY_TAG) continue;
        if (size < 0x20u || size > 0x10000u || count > 4096u || base > (uint64_t)len) {
            return -1;
        }
        uint64_t step = 0x10ULL + (uint64_t)size;
        if ((uint64_t)count * step > (uint64_t)len - base) {
            return -1;
        }

        if (type == PS4_T1_TITLES_TAG && out_title_id && out_title_id[0] == '\0') {
            for (uint32_t i = 0; i < count; i++) {
                const uint8_t *rec = buf + (size_t)base + (size_t)i * (size_t)step;
                const uint8_t *pl = rec + 0x10u;
                char cand[10] = {0};
                size_t clen = 0;
                while (clen < 9u && ((pl[clen] >= 'A' && pl[clen] <= 'Z') ||
                                      (pl[clen] >= '0' && pl[clen] <= '9'))) {
                    cand[clen] = (char)pl[clen];
                    clen++;
                }
                cand[clen] = '\0';
                if (is_title_code_9(cand)) {
                    snprintf(out_title_id, 16, "%s", cand);
                    break;
                }
            }
            continue;
        }

        if (type == PS4_T1_TROPHY_TAG) {
            have_trophy_block = 1;
            for (uint32_t i = 0; i < count; i++) {
                const uint8_t *rec = buf + (size_t)base + (size_t)i * (size_t)step;
                if (trp_read_be32(rec) != PS4_T1_TROPHY_TAG) return -1;
                const uint8_t *pl = rec + 0x10u;
                uint32_t tid = trp_read_be32(pl);
                if (tid > 65535u) continue;
                uint32_t flags = trp_read_be32(pl + 0x04u);
                uint64_t ts1 = trp_read_be64(pl + 0x10u);
                uint64_t ts2 = (size >= 0x20u) ? trp_read_be64(pl + 0x18u) : 0;

                trophy_item_t *it = trophy_set_ensure(ts, (int)tid);
                if (it) {
                    it->earned = (flags & 1u) ? 1 : 0;
                    if (it->earned) {
                        /* Prefer system clock (+0x28) to match notification timestamps; fall back to journal clock (+0x20). */
                        trp_rtc_tick_to_iso(ts2, it->earned_at);
                        if (it->earned_at[0] == '\0') {
                            trp_rtc_tick_to_iso(ts1, it->earned_at);
                        }
                    }
                }
            }
        }
    }

    return have_trophy_block ? 0 : -1;
}

static int parse_url_param(const char *url, const char *name, char *out, size_t out_len) {
    if (!url || !name || !out || out_len == 0) return 0;
    out[0] = '\0';
    size_t nl = strlen(name);
    const char *p = strchr(url, '?');
    while (p) {
        p++;
        if (strncmp(p, name, nl) == 0 && p[nl] == '=') {
            p += nl + 1;
            size_t n = 0;
            while (p[n] && p[n] != '&' && n + 1 < out_len) {
                out[n] = p[n];
                n++;
            }
            out[n] = '\0';
            return n > 0;
        }
        p = strchr(p, '&');
    }
    return 0;
}

static trp_grade_t parse_notif_grade(const char *s) {
    if (!s) return GRADE_UNKNOWN;
    if (!strcasecmp(s, "platinum")) return GRADE_PLATINUM;
    if (!strcasecmp(s, "gold")) return GRADE_GOLD;
    if (!strcasecmp(s, "silver")) return GRADE_SILVER;
    if (!strcasecmp(s, "bronze")) return GRADE_BRONZE;
    return GRADE_UNKNOWN;
}

static int json_get_bool_opt(const cJSON *obj, const char *key, int *out_val) {
    const cJSON *v = obj ? cJSON_GetObjectItemCaseSensitive(obj, key) : NULL;
    if (!cJSON_IsBool(v)) return 0;
    *out_val = cJSON_IsTrue(v);
    return 1;
}

static const char *json_get_str_opt(const cJSON *obj, const char *key) {
    const cJSON *v = obj ? cJSON_GetObjectItemCaseSensitive(obj, key) : NULL;
    return (cJSON_IsString(v) && v->valuestring && v->valuestring[0] != '\0') ? v->valuestring : NULL;
}

static int json_get_int_opt(const cJSON *obj, const char *key, int *out_val) {
    const cJSON *v = obj ? cJSON_GetObjectItemCaseSensitive(obj, key) : NULL;
    if (!v) return 0;
    if (cJSON_IsNumber(v) && v->valuedouble == (double)v->valueint && v->valueint >= 0 && v->valueint <= 65535) {
        *out_val = v->valueint;
        return 1;
    }
    if (cJSON_IsString(v) && v->valuestring) {
        size_t l = strlen(v->valuestring);
        if (l >= 1 && l <= 5 && strspn(v->valuestring, "0123456789") == l) {
            long val = strtol(v->valuestring, NULL, 10);
            if (val >= 0 && val <= 65535) {
                *out_val = (int)val;
                return 1;
            }
        }
    }
    return 0;
}

static const cJSON *notif_find_action_url_obj(const cJSON *view_data) {
    const cJSON *actions = view_data ? cJSON_GetObjectItemCaseSensitive(view_data, "actions") : NULL;
    if (!cJSON_IsArray(actions)) return NULL;
    const cJSON *item = NULL;
    cJSON_ArrayForEach(item, actions) {
        const cJSON *params = cJSON_GetObjectItemCaseSensitive(item, "parameters");
        if (json_get_str_opt(params, "actionUrl")) return params;
    }
    return NULL;
}

static int parse_notif_raw_json(const char *raw, int64_t created_ms, ps4_notif_item_t *out) {
    memset(out, 0, sizeof(*out));
    out->trophy_id = -1;
    if (!raw || !raw[0]) return 0;

    cJSON *root = cJSON_Parse(raw);
    if (!root) return 0;

    const cJSON *tele = cJSON_GetObjectItemCaseSensitive(root, "telemetryData");
    const cJSON *tparams = tele ? cJSON_GetObjectItemCaseSensitive(tele, "parameters") : NULL;
    const cJSON *view = cJSON_GetObjectItemCaseSensitive(root, "viewData");
    const cJSON *vparams = view ? cJSON_GetObjectItemCaseSensitive(view, "parameters") : NULL;
    const cJSON *vgame = vparams ? cJSON_GetObjectItemCaseSensitive(vparams, "game") : NULL;
    const cJSON *aparams = notif_find_action_url_obj(view);

    int attained = 1;
    if (!json_get_bool_opt(tparams, "isTrophyAttained", &attained)) {
        (void)json_get_bool_opt(root, "isTrophyAttained", &attained);
    }
    if (!attained) {
        cJSON_Delete(root);
        return 0;
    }

    int legacy = 0;
    if (!json_get_bool_opt(tparams, "isTrophyLegacy", &legacy)) {
        (void)json_get_bool_opt(root, "isTrophyLegacy", &legacy);
    }
    out->is_legacy = legacy;

    const char *npwr = json_get_str_opt(tparams, "trophyNpCommIdLegacy");
    if (!npwr) npwr = json_get_str_opt(root, "trophyNpCommIdLegacy");
    if (!npwr) npwr = json_get_str_opt(tparams, "trophyNpCommId");
    if (!npwr) npwr = json_get_str_opt(root, "trophyNpCommId");
    if (npwr && trp_is_valid_npwr(npwr)) {
        memcpy(out->npwr, npwr, 13);
    }

    int tid = -1;
    int have_id = json_get_int_opt(tparams, "trophyId", &tid) || json_get_int_opt(root, "trophyId", &tid);

    const char *url = json_get_str_opt(aparams, "actionUrl");
    if (!url) url = json_get_str_opt(root, "actionUrl");
    if (url) {
        char buf[32];
        if (out->npwr[0] == '\0' && parse_url_param(url, "comm", buf, sizeof(buf)) && trp_is_valid_npwr(buf)) {
            memcpy(out->npwr, buf, 13);
        }
        if (!have_id && parse_url_param(url, "trophy", buf, sizeof(buf)) &&
            strspn(buf, "0123456789") == strlen(buf)) {
            long val = strtol(buf, NULL, 10);
            if (val >= 0 && val <= 65535) {
                tid = (int)val;
                have_id = 1;
            }
        }
    }

    if (out->npwr[0] == '\0' || !have_id || tid < 0) {
        cJSON_Delete(root);
        return 0;
    }
    out->trophy_id = tid;

    const char *grade = json_get_str_opt(tparams, "trophyGrade");
    if (!grade) grade = json_get_str_opt(root, "trophyGrade");
    out->grade = parse_notif_grade(grade);

    const char *name = json_get_str_opt(tparams, "trophyName");
    if (!name) name = json_get_str_opt(root, "trophyName");
    if (name) out->name = trp_dup_utf8_capped(name, 512);

    const char *detail = json_get_str_opt(vparams, "secondaryText");
    if (!detail) detail = json_get_str_opt(root, "secondaryText");
    if (detail) out->detail = trp_dup_utf8_capped(detail, 4096);

    const char *set_name = json_get_str_opt(vgame, "trophySetName");
    if (!set_name) set_name = json_get_str_opt(root, "trophySetName");
    if (set_name) out->set_name = trp_dup_utf8_capped(set_name, 512);

    unix_ms_to_iso(created_ms, out->earned_at);
    cJSON_Delete(root);
    return 1;
}

static sqlite3 *open_db_readonly_memory(const char *host_path) {
    char journal[PATH_MAX];
    struct stat st;

    if (!host_path || stat(host_path, &st) != 0 || !S_ISREG(st.st_mode) ||
        st.st_size <= 0 || (uint64_t)st.st_size > NOTIF_DB_MAX_BYTES) {
        return NULL;
    }
    snprintf(journal, sizeof(journal), "%s-journal", host_path);
    struct stat jst;
    if (stat(journal, &jst) == 0 && jst.st_size > 0) {
        return NULL;
    }

    int fd = open(host_path, O_RDONLY);
    if (fd < 0) return NULL;

    sqlite3_int64 len = (sqlite3_int64)st.st_size;
    unsigned char *buf = (unsigned char *)sqlite3_malloc64((sqlite3_uint64)len);
    if (!buf) {
        close(fd);
        return NULL;
    }

    size_t off = 0;
    while (off < (size_t)len) {
        ssize_t n = read(fd, buf + off, (size_t)len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        off += (size_t)n;
    }
    close(fd);

    sqlite3 *db = NULL;
    if (off != (size_t)len || sqlite3_open(":memory:", &db) != SQLITE_OK) {
        sqlite3_free(buf);
        if (db) sqlite3_close(db);
        return NULL;
    }
    if (sqlite3_deserialize(db, "main", buf, len, len,
                            SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_READONLY) != SQLITE_OK) {
        sqlite3_close(db);
        return NULL;
    }
    return db;
}

typedef struct {
    long long db_mtime;
    long long db_size;
    unsigned long long db_ino;
    long long wal_mtime;
    long long wal_size;
    long long jrn_mtime;
    long long jrn_size;
} ps4_notif_sig_t;

typedef struct {
    int valid;
    uint32_t uid;
    char host_path[PATH_MAX];
    ps4_notif_sig_t sig;
    ps4_notif_list_t list;
} ps4_notif_cache_t;

static pthread_mutex_t g_notif_mu = PTHREAD_MUTEX_INITIALIZER;
static ps4_notif_cache_t g_notif_cache;

static void stat_sig_sidecar(const char *base_path, const char *suffix,
                             long long *out_mtime, long long *out_size) {
    *out_mtime = -1;
    *out_size = -1;
    char *sidecar = (char *)malloc(PATH_MAX);
    if (!sidecar) return;
    int n = snprintf(sidecar, PATH_MAX, "%s%s", base_path, suffix);
    struct stat st;
    if (n > 0 && (size_t)n < PATH_MAX && stat(sidecar, &st) == 0 && S_ISREG(st.st_mode)) {
        *out_mtime = (long long)st.st_mtime;
        *out_size = (long long)st.st_size;
    }
    free(sidecar);
}

static int collect_notif_sig(const char *host_path, ps4_notif_sig_t *sig) {
    memset(sig, 0, sizeof(*sig));
    sig->db_mtime = -1;
    sig->db_size = -1;
    struct stat st;
    if (!host_path || stat(host_path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return -1;
    }
    sig->db_mtime = (long long)st.st_mtime;
    sig->db_size = (long long)st.st_size;
    sig->db_ino = (unsigned long long)st.st_ino;
    stat_sig_sidecar(host_path, "-wal", &sig->wal_mtime, &sig->wal_size);
    stat_sig_sidecar(host_path, "-journal", &sig->jrn_mtime, &sig->jrn_size);
    return 0;
}

static int notif_list_clone(const ps4_notif_list_t *src, ps4_notif_list_t *dst) {
    memset(dst, 0, sizeof(*dst));
    if (!src || src->count == 0) return 0;
    dst->items = (ps4_notif_item_t *)calloc(src->count, sizeof(*dst->items));
    if (!dst->items) return -1;
    dst->cap = src->count;
    for (size_t i = 0; i < src->count; i++) {
        const ps4_notif_item_t *s = &src->items[i];
        ps4_notif_item_t *d = &dst->items[i];
        memcpy(d->npwr, s->npwr, sizeof(d->npwr));
        d->trophy_id = s->trophy_id;
        memcpy(d->earned_at, s->earned_at, sizeof(d->earned_at));
        if (s->name) {
            d->name = trp_dup_utf8_capped(s->name, 512);
            if (!d->name) { ps4_notif_free(dst); return -1; }
        }
        if (s->detail) {
            d->detail = trp_dup_utf8_capped(s->detail, 4096);
            if (!d->detail) { ps4_notif_free(dst); return -1; }
        }
        if (s->set_name) {
            d->set_name = trp_dup_utf8_capped(s->set_name, 512);
            if (!d->set_name) { ps4_notif_free(dst); return -1; }
        }
        dst->count++;
    }
    return 0;
}

static int query_notif_db(sqlite3 *db, uint32_t uid, ps4_notif_list_t *out) {
    memset(out, 0, sizeof(*out));
    if (!db) return -1;

    sqlite3_stmt *stmt = NULL;
    if (sqlite3_prepare_v2(db,
            "SELECT created_date_time, raw_data FROM notification "
            "WHERE bundle_name = 'local:Trophy' AND user_id = ?1 ORDER BY id ASC",
            -1, &stmt, NULL) != SQLITE_OK) {
        return -1;
    }

    sqlite3_bind_int64(stmt, 1, (sqlite3_int64)uid);
    int rc;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        int64_t created_ms = sqlite3_column_int64(stmt, 0);
        const char *raw = (const char *)sqlite3_column_text(stmt, 1);
        ps4_notif_item_t parsed;
        if (!parse_notif_raw_json(raw, created_ms, &parsed)) continue;

        if (out->count == out->cap) {
            size_t nc = out->cap ? out->cap * 2 : 32;
            if (nc > 4096) nc = 4096;
            if (out->count >= nc) {
                free(parsed.name);
                free(parsed.detail);
                free(parsed.set_name);
                rc = SQLITE_DONE;
                break;
            }
            ps4_notif_item_t *p = (ps4_notif_item_t *)realloc(out->items, nc * sizeof(*p));
            if (!p) {
                free(parsed.name);
                free(parsed.detail);
                free(parsed.set_name);
                rc = SQLITE_NOMEM;
                break;
            }
            out->items = p;
            out->cap = nc;
        }
        out->items[out->count++] = parsed;
    }
    sqlite3_finalize(stmt);

    if (rc != SQLITE_DONE) {
        ps4_notif_free(out);
        return -1;
    }
    return 0;
}

void ps4_notif_free(ps4_notif_list_t *nl) {
    if (!nl) return;
    for (size_t i = 0; i < nl->count; i++) {
        free(nl->items[i].name);
        free(nl->items[i].detail);
        free(nl->items[i].set_name);
    }
    free(nl->items);
    memset(nl, 0, sizeof(*nl));
}

void ps4_notif_load_for_uid(uint32_t uid, ps4_notif_list_t *out) {
    memset(out, 0, sizeof(*out));
    if (!uid || uid == 255u || uid == UINT32_MAX) return;

    char host[PATH_MAX];
    const char *host_path = rootpath(NOTIF_DB_PATH, host, sizeof(host));

    ps4_notif_sig_t sig;
    if (collect_notif_sig(host_path, &sig) != 0) return;

    pthread_mutex_lock(&g_notif_mu);
    if (g_notif_cache.valid &&
        g_notif_cache.uid == uid &&
        strcmp(g_notif_cache.host_path, host_path) == 0 &&
        memcmp(&g_notif_cache.sig, &sig, sizeof(sig)) == 0) {
        ps4_notif_list_t cloned;
        int ok = notif_list_clone(&g_notif_cache.list, &cloned);
        pthread_mutex_unlock(&g_notif_mu);
        if (ok == 0) {
            *out = cloned;
            return;
        }
    } else {
        pthread_mutex_unlock(&g_notif_mu);
    }

    ps4_notif_list_t fresh;
    memset(&fresh, 0, sizeof(fresh));
    const char *open_mode = "none";
    sqlite3 *db = NULL;
    int query_ok = -1;

    if (tv_sqlite_open_ro(host_path, &db, &open_mode) == 0 && db) {
        query_ok = query_notif_db(db, uid, &fresh);
        sqlite3_close(db);
        db = NULL;
    }

    if (query_ok != 0) {
        db = open_db_readonly_memory(host_path);
        if (db) {
            open_mode = "memory";
            query_ok = query_notif_db(db, uid, &fresh);
            sqlite3_close(db);
            db = NULL;
        }
    }

    if (query_ok != 0) {
        ps4_notif_free(&fresh);
        return;
    }

    ps4_notif_list_t cached;
    if (notif_list_clone(&fresh, &cached) == 0) {
        pthread_mutex_lock(&g_notif_mu);
        ps4_notif_free(&g_notif_cache.list);
        g_notif_cache.valid = 1;
        g_notif_cache.uid = uid;
        snprintf(g_notif_cache.host_path, sizeof(g_notif_cache.host_path), "%s", host_path);
        g_notif_cache.sig = sig;
        g_notif_cache.list = cached;
        pthread_mutex_unlock(&g_notif_mu);
    }

    *out = fresh;
}

void ps4_notif_overlay_set(const ps4_notif_list_t *nl, trophy_set_t *ts, int create_missing) {
    if (!nl || !ts || ts->npwr[0] == '\0') return;
    for (size_t i = 0; i < nl->count; i++) {
        const ps4_notif_item_t *n = &nl->items[i];
        if (strcmp(n->npwr, ts->npwr) != 0) continue;

        if (!ts->set_name && n->set_name && n->set_name[0] != '\0') {
            ts->set_name = trp_dup_utf8_capped(n->set_name, 512);
        }

        trophy_item_t *it = NULL;
        if (create_missing) {
            it = trophy_set_ensure(ts, n->trophy_id);
        } else {
            for (size_t j = 0; j < ts->count; j++) {
                if (ts->items[j].id == n->trophy_id) {
                    it = &ts->items[j];
                    break;
                }
            }
        }
        if (!it) continue;

        it->earned = 1;
        if (it->earned_at[0] == '\0' && n->earned_at[0] != '\0') {
            snprintf(it->earned_at, sizeof(it->earned_at), "%s", n->earned_at);
        }
        if (it->grade == GRADE_UNKNOWN && n->grade != GRADE_UNKNOWN) {
            it->grade = n->grade;
        }
        if (!it->name && n->name && n->name[0] != '\0') {
            it->name = trp_dup_utf8_capped(n->name, 512);
        }
        if (!it->detail && n->detail && n->detail[0] != '\0') {
            it->detail = trp_dup_utf8_capped(n->detail, 4096);
        }
    }
}

static int cache_read(const char *uid_hex, const char *npwr,
                      long long img_mtime, long long img_size,
                      trophy_set_t *ts, char out_title_id[16]) {
    if (!is_hex8_str(uid_hex) || !trp_is_valid_npwr(npwr)) return -1;
    char logical[PATH_MAX], host[PATH_MAX];
    snprintf(logical, sizeof(logical), "%s/%s_%s.cache", PS4_CACHE_DIR, uid_hex, npwr);
    FILE *f = fopen(rootpath(logical, host, sizeof(host)), "r");
    if (!f) return -1;

    char line[256];
    long long mtime = -1, size = -1;
    char tid[32] = {0};
    unsigned count = 0;
    if (!fgets(line, sizeof(line), f) ||
        sscanf(line, "PS4CACHE1 %lld %lld %31s %u", &mtime, &size, tid, &count) != 4 ||
        mtime != img_mtime || size != img_size || count > MAX_TROPHIES_PER_SET) {
        fclose(f);
        return -1;
    }
    if (out_title_id) {
        if (strcmp(tid, "-") != 0 && is_title_code_9(tid)) snprintf(out_title_id, 16, "%s", tid);
        else out_title_id[0] = '\0';
    }

    for (unsigned i = 0; i < count; i++) {
        int id = -1, earned = 0;
        char when[40] = {0};
        if (!fgets(line, sizeof(line), f) ||
            sscanf(line, "%d %d %39s", &id, &earned, when) != 3) {
            fclose(f);
            trophy_set_free(ts);
            snprintf(ts->npwr, sizeof(ts->npwr), "%s", npwr);
            return -1;
        }
        trophy_item_t *it = trophy_set_ensure(ts, id);
        if (it) {
            it->earned = earned ? 1 : 0;
            if (it->earned && strcmp(when, "-") != 0 && strlen(when) < sizeof(it->earned_at)) {
                snprintf(it->earned_at, sizeof(it->earned_at), "%s", when);
            }
        }
    }
    fclose(f);
    return 0;
}

static void cache_write(const char *uid_hex, const char *npwr,
                        long long img_mtime, long long img_size,
                        const trophy_set_t *ts, const char *title_id) {
    if (!is_hex8_str(uid_hex) || !trp_is_valid_npwr(npwr) || !ts) return;
    tv_ensure_dir(PS4_CACHE_DIR);

    char logical[PATH_MAX], tmp_logical[PATH_MAX];
    char host[PATH_MAX], tmp_host[PATH_MAX];
    snprintf(logical, sizeof(logical), "%s/%s_%s.cache", PS4_CACHE_DIR, uid_hex, npwr);
    snprintf(tmp_logical, sizeof(tmp_logical), "%s/%s_%s.cache.tmp", PS4_CACHE_DIR, uid_hex, npwr);

    const char *final_path = rootpath(logical, host, sizeof(host));
    const char *tmp_path = rootpath(tmp_logical, tmp_host, sizeof(tmp_host));
    FILE *f = fopen(tmp_path, "w");
    if (!f) return;

    fprintf(f, "PS4CACHE1 %lld %lld %s %zu\n", img_mtime, img_size,
            (title_id && title_id[0] != '\0') ? title_id : "-", ts->count);
    for (size_t i = 0; i < ts->count; i++) {
        const trophy_item_t *it = &ts->items[i];
        fprintf(f, "%d %d %s\n", it->id, it->earned ? 1 : 0,
                (it->earned && it->earned_at[0] != '\0') ? it->earned_at : "-");
    }
    int failed = (fflush(f) != 0 || ferror(f));
    if (!failed) (void)fsync(fileno(f));
    fclose(f);

    if (failed) {
        unlink(tmp_path);
    } else if (rename(tmp_path, final_path) != 0) {
        unlink(tmp_path);
    }
}

#ifndef HOST_TEST

typedef struct { uint8_t reserved; char *budgetid; uint8_t pad[64]; } ps4_mount_opt_t;
typedef struct { uint8_t dummy; uint8_t pad[64]; } ps4_umount_opt_t;

int sceKernelLoadStartModule(const char *path, size_t args, const void *argp,
                             uint32_t flags, void *opt, int *res);

static int (*g_fs_mount_init)(ps4_mount_opt_t *);
static int (*g_fs_mount)(ps4_mount_opt_t *, const char *, const char *, uint8_t *);
static int (*g_fs_umount_init)(ps4_umount_opt_t *);
static int (*g_fs_umount)(ps4_umount_opt_t *, const char *, int, int);
static int g_fs_state = 0; /* 0 = uninitialized, 1 = ready, -1 = unavailable */
static pthread_mutex_t g_mount_mu = PTHREAD_MUTEX_INITIALIZER;

static void resolve_sym(pid_t pid, uint32_t handle, const char *sym, void *dst_fn) {
    intptr_t addr = kernel_dynlib_dlsym(pid, handle, sym);
    void *ptr = (void *)(uintptr_t)addr;
    memcpy(dst_fn, &ptr, sizeof(ptr));
}

static void cleanup_mount(int handle) {
    char mnt_host[PATH_MAX], img_host[PATH_MAX];
    const char *mnt = rootpath(PS4_TMP_MOUNT, mnt_host, sizeof(mnt_host));
    if (g_fs_umount_init && g_fs_umount) {
        ps4_umount_opt_t opt;
        memset(&opt, 0, sizeof(opt));
        g_fs_umount_init(&opt);
        if (g_fs_umount(&opt, mnt, handle, 0) < 0) {
            memset(&opt, 0, sizeof(opt));
            g_fs_umount_init(&opt);
            if (g_fs_umount(&opt, mnt, handle, 1) < 0) {
                ps5stats_log("ps4_trophy: umount failed for %s", mnt);
            }
        }
    }
    rmdir(mnt);
    unlink(rootpath(PS4_TMP_IMAGE, img_host, sizeof(img_host)));
}

static int ensure_fs_mount_api(void) {
    if (g_fs_state != 0) return g_fs_state;
    pid_t pid = getpid();
    int handle = sceKernelLoadStartModule(PS4_FS_LIB, 0, NULL, 0, NULL, NULL);
    if (handle > 0) {
        resolve_sym(pid, (uint32_t)handle, "sceFsInitMountTrophyDataOpt", &g_fs_mount_init);
        resolve_sym(pid, (uint32_t)handle, "sceFsMountTrophyData", &g_fs_mount);
        resolve_sym(pid, (uint32_t)handle, "sceFsInitUmountTrophyDataOpt", &g_fs_umount_init);
        resolve_sym(pid, (uint32_t)handle, "sceFsUmountTrophyData", &g_fs_umount);
    }
    if (!g_fs_mount_init || !g_fs_mount || !g_fs_umount_init || !g_fs_umount ||
        access(PS4_PFSMGR_DEV, F_OK) != 0) {
        g_fs_state = -1;
        ps5stats_log("ps4_trophy: trophy.img mount API unavailable on this firmware (mod=0x%x)", handle);
        return -1;
    }

    tv_ensure_dir(PSSTATS_TV_DATA_DIR);
    char mnt_host[PATH_MAX], img_host[PATH_MAX];
    const char *mnt = rootpath(PS4_TMP_MOUNT, mnt_host, sizeof(mnt_host));
    if (rmdir(mnt) != 0 && errno != ENOENT) cleanup_mount(0);
    unlink(rootpath(PS4_TMP_IMAGE, img_host, sizeof(img_host)));
    g_fs_state = 1;
    return 1;
}

static int copy_image_tmp(const char *src_host, const char *dst_host) {
    enum { COPY_CHUNK = 65536 };
    char *buf = (char *)malloc(COPY_CHUNK);
    if (!buf) return -1;
    int in = open(src_host, O_RDONLY);
    if (in < 0) {
        free(buf);
        return -1;
    }
    int out = open(dst_host, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (out < 0) {
        close(in);
        free(buf);
        return -1;
    }
    int ok = 0;
    ssize_t got;
    while ((got = read(in, buf, COPY_CHUNK)) > 0) {
        ssize_t written = 0;
        while (written < got) {
            ssize_t w = write(out, buf + written, (size_t)(got - written));
            if (w < 0) {
                if (errno == EINTR) continue;
                ok = -1;
                break;
            }
            written += w;
        }
        if (ok < 0) break;
    }
    if (got < 0) ok = -1;
    close(in);
    close(out);
    free(buf);
    if (ok != 0) unlink(dst_host);
    return ok;
}

typedef struct {
    char sk_logical[PATH_MAX];
    char img_logical[PATH_MAX];
    char sk_host[PATH_MAX];
    char img_host[PATH_MAX];
    char tmp_img_host[PATH_MAX];
    char mnt_host[PATH_MAX];
    char dat_logical[PATH_MAX];
} ps4_mount_paths_t;

static int load_from_mounted_img(const char *uid_hex, const char *npwr,
                                 const struct stat *img_st,
                                 trophy_set_t *ts, char out_title_id[16]) {
    ps4_mount_paths_t *p = (ps4_mount_paths_t *)calloc(1, sizeof(*p));
    if (!p) return -1;

    snprintf(p->sk_logical, sizeof(p->sk_logical), "/user/home/%s/trophy/data/%s/sealedkey", uid_hex, npwr);
    snprintf(p->img_logical, sizeof(p->img_logical), "/user/home/%s/trophy/data/%s/trophy.img", uid_hex, npwr);

    const char *sk_path = rootpath(p->sk_logical, p->sk_host, sizeof(p->sk_host));
    const char *img_path = rootpath(p->img_logical, p->img_host, sizeof(p->img_host));
    const char *tmp_img = rootpath(PS4_TMP_IMAGE, p->tmp_img_host, sizeof(p->tmp_img_host));
    const char *mnt = rootpath(PS4_TMP_MOUNT, p->mnt_host, sizeof(p->mnt_host));

    uint8_t *sealed = (uint8_t *)calloc(1, 0x200u);
    if (!sealed) {
        free(p);
        return -1;
    }

    int sfd = open(sk_path, O_RDONLY);
    ssize_t sk_got = sfd >= 0 ? read(sfd, sealed, PS4_SEALED_LEN) : -1;
    if (sfd >= 0) close(sfd);
    if (sk_got != (ssize_t)PS4_SEALED_LEN || memcmp(sealed, "pfsSKKey", 8) != 0) {
        ps5stats_log("ps4_trophy: sealedkey read failed for %s (got=%zd errno=%d)", npwr, sk_got, errno);
        free(sealed);
        free(p);
        return -1;
    }

    pthread_mutex_lock(&g_mount_mu);
    if (ensure_fs_mount_api() < 0) {
        pthread_mutex_unlock(&g_mount_mu);
        memset(sealed, 0, 0x200u);
        free(sealed);
        free(p);
        return -1;
    }

    struct stat after_st;
    if (copy_image_tmp(img_path, tmp_img) != 0 ||
        stat(img_path, &after_st) != 0 ||
        after_st.st_mtime != img_st->st_mtime ||
        after_st.st_size != img_st->st_size) {
        ps5stats_log("ps4_trophy: tmp copy or stat changed for %s", npwr);
        unlink(tmp_img);
        pthread_mutex_unlock(&g_mount_mu);
        memset(sealed, 0, 0x200u);
        free(sealed);
        free(p);
        return -1;
    }

    pid_t pid = getpid();
    uint64_t saved_authid = kernel_get_ucred_authid(pid);
    uint8_t saved_caps[16] = {0}, raised_caps[16];
    int have_caps = (kernel_get_ucred_caps(pid, saved_caps) == 0);
    memcpy(raised_caps, saved_caps, sizeof(raised_caps));
    raised_caps[7] |= 0x40u;
    if (have_caps) (void)kernel_set_ucred_caps(pid, raised_caps);
    (void)kernel_set_ucred_authid(pid, PS4_SAVE_TOOL_AUTHID);

    uint8_t key[PS4_KEY_LEN] = {0};
    int unsealed = 0;
    int pfd = open(PS4_PFSMGR_DEV, O_RDWR);
    if (pfd >= 0) {
        uint32_t ioctl_status = 1;
        if (ioctl(pfd, PS4_PFSMGR_UNSEAL, sealed) >= 0) {
            memcpy(&ioctl_status, sealed + PS4_SEALED_LEN + PS4_KEY_LEN, sizeof(ioctl_status));
        }
        close(pfd);
        if (ioctl_status == 0) {
            memcpy(key, sealed + PS4_SEALED_LEN, PS4_KEY_LEN);
            unsealed = 1;
        } else {
            ps5stats_log("ps4_trophy: unseal ioctl status=%u for %s", (unsigned)ioctl_status, npwr);
        }
    } else {
        ps5stats_log("ps4_trophy: pfsmgr open failed for %s (errno=%d)", npwr, errno);
    }
    memset(sealed, 0, 0x200u);
    free(sealed);

    char *dat = NULL;
    size_t dat_len = 0;
    int mount_rc = -1;
    if (unsealed) {
        tv_ensure_dir(PSSTATS_TV_DATA_DIR);
        (void)mkdir(mnt, 0700);
        ps4_mount_opt_t mopt;
        memset(&mopt, 0, sizeof(mopt));
        g_fs_mount_init(&mopt);
        mopt.budgetid = "system";
        int handle = g_fs_mount(&mopt, tmp_img, mnt, key);
        memset(key, 0, sizeof(key));

        if (handle >= 0) {
            snprintf(p->dat_logical, sizeof(p->dat_logical), "%s/TRPTITLE.DAT", PS4_TMP_MOUNT);
            mount_rc = ps5stats_read_file(p->dat_logical, PS4_TRPTITLE_MAX_BYTES, &dat, &dat_len, NULL);
            if (mount_rc != 0) {
                ps5stats_log("ps4_trophy: TRPTITLE.DAT read failed for %s (rc=%d)", npwr, mount_rc);
            }
            cleanup_mount(handle);
        } else {
            ps5stats_log("ps4_trophy: mount failed for %s (handle=%d)", npwr, handle);
            rmdir(mnt);
        }
    }
    memset(key, 0, sizeof(key));

    if (have_caps) (void)kernel_set_ucred_caps(pid, saved_caps);
    (void)kernel_set_ucred_authid(pid, saved_authid);
    unlink(tmp_img);
    pthread_mutex_unlock(&g_mount_mu);
    free(p);

    if (mount_rc != 0 || !dat) {
        free(dat);
        return -1;
    }

    int parsed = ps4_parse_trptitle_dat((const uint8_t *)dat, dat_len, ts, out_title_id);
    free(dat);
    if (parsed == 0) {
        cache_write(uid_hex, npwr, (long long)img_st->st_mtime, (long long)img_st->st_size,
                    ts, out_title_id);
    } else {
        ps5stats_log("ps4_trophy: TRPTITLE.DAT parse failed for %s", npwr);
    }
    return parsed;
}

#else /* HOST_TEST */

static int load_from_mounted_img(const char *uid_hex, const char *npwr,
                                 const struct stat *img_st,
                                 trophy_set_t *ts, char out_title_id[16]) {
    /* Host tests place decrypted TRPTITLE.DAT fixtures directly alongside trophy.img. */
    char dat_logical[PATH_MAX];
    snprintf(dat_logical, sizeof(dat_logical), "/user/home/%s/trophy/data/%s/TRPTITLE.DAT", uid_hex, npwr);
    char *dat = NULL;
    size_t dat_len = 0;
    if (ps5stats_read_file(dat_logical, PS4_TRPTITLE_MAX_BYTES, &dat, &dat_len, NULL) != 0 || !dat) {
        return -1;
    }
    int parsed = ps4_parse_trptitle_dat((const uint8_t *)dat, dat_len, ts, out_title_id);
    free(dat);
    if (parsed == 0 && img_st) {
        cache_write(uid_hex, npwr, (long long)img_st->st_mtime, (long long)img_st->st_size,
                    ts, out_title_id);
    }
    return parsed;
}

#endif /* HOST_TEST */

int ps4_read_trophy_set(const char *uid_hex, const char *npwr,
                        const ps4_notif_list_t *notifs,
                        trophy_set_t *ts, char out_title_id[16]) {
    if (out_title_id) out_title_id[0] = '\0';
    if (!ts || !is_hex8_str(uid_hex) || !trp_is_valid_npwr(npwr)) return -1;
    snprintf(ts->npwr, sizeof(ts->npwr), "%s", npwr);

    char img_logical[PATH_MAX], host[PATH_MAX];
    snprintf(img_logical, sizeof(img_logical), "/user/home/%s/trophy/data/%s/trophy.img", uid_hex, npwr);
    struct stat st;
    if (stat(rootpath(img_logical, host, sizeof(host)), &st) == 0 &&
        S_ISREG(st.st_mode) && st.st_size > 0 && (uint64_t)st.st_size <= PS4_IMAGE_MAX_BYTES) {
        if (cache_read(uid_hex, npwr, (long long)st.st_mtime, (long long)st.st_size,
                       ts, out_title_id) != 0) {
            (void)load_from_mounted_img(uid_hex, npwr, &st, ts, out_title_id);
        }
    }
#ifdef HOST_TEST
    else {
        /* Allow host tests with a standalone TRPTITLE.DAT fixture even without trophy.img. */
        (void)load_from_mounted_img(uid_hex, npwr, NULL, ts, out_title_id);
    }
#endif

    ps4_notif_overlay_set(notifs, ts, 1);
    if (ts->count > 0) {
        ts->supported = 1;
        qsort(ts->items, ts->count, sizeof(ts->items[0]), trp_cmp_trophy_id);
        return 0;
    }
    return -1;
}
