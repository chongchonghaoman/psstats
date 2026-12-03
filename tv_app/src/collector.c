#include "collector.h"
#include "bearssl_hash.h"
#include "cJSON.h"
#include "common.h"
#include "json.h"
#include "net.h"
#include "sqlite3.h"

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

#ifndef HOST_TEST
int sceUserServiceGetForegroundUser(int32_t *user_id);
int sceUserServiceGetUserName(int32_t user_id, char *name, size_t max_size);
#endif

#define APP_DB_PATH          "/system_data/priv/mms/app.db"
#define MAX_COLLECT_GAMES    500
#define MAX_SCAN_ROWS        30000
#define MAX_TROPHIES_PER_SET 400
#define UCP_HEADER_SIZE      0x60u
#define UCP_ENTRY_SIZE       0x40u
#define UCP_MAX_ENTRIES      4096u
#define UCP_JSON_MAX_BYTES   (4u * 1024u * 1024u)
#define T2PD_MAX_BYTES       (8u * 1024u * 1024u)
#define T2PD_HEADER_SIZE     0x40u
#define T2PD_PAGE_DATA       0x400u
#define T2PD_PAGE_STRIDE     0x420u
#define COVER_MAX_BYTES      (4u * 1024u * 1024u)
#define RTC_UNIX_EPOCH_US    62135596800000000ULL
#define MIN_VALID_RTC_TICK   50000000000000000ULL
#define MAX_VALID_RTC_TICK   70000000000000000ULL

static uint32_t read_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static uint64_t read_be64(const uint8_t *p) {
    return ((uint64_t)p[0] << 56) | ((uint64_t)p[1] << 48) | ((uint64_t)p[2] << 40) | ((uint64_t)p[3] << 32) |
           ((uint64_t)p[4] << 24) | ((uint64_t)p[5] << 16) | ((uint64_t)p[6] << 8) | (uint64_t)p[7];
}

void tv_snapshot_free(tv_snapshot_t *snap) {
    if (!snap) return;
    free(snap->profile_json);
    free(snap->artwork_json);
    memset(snap, 0, sizeof(*snap));
}

static int is_hex8(const char *s) {
    return s && strlen(s) == 8 && strspn(s, "0123456789abcdefABCDEF") == 8;
}

static void to_lower_hex(const char *in, char out[9]) {
    for (int i = 0; i < 8; i++) {
        out[i] = (char)tolower((unsigned char)in[i]);
    }
    out[8] = '\0';
}

static int is_valid_npwr(const char *s) {
    if (!s || strlen(s) != 12) return 0;
    if (strncmp(s, "NPWR", 4) != 0 || s[9] != '_') return 0;
    return strspn(s + 4, "0123456789") == 5 && strspn(s + 10, "0123456789") == 2;
}

static int is_valid_title_id(const char *id) {
    static const char *const prefixes[] = {"PPSA", "CUSA", "PPCS", "PCAS", "PLAS", "PCJS", "PLJS"};
    size_t len = id ? strlen(id) : 0;
    if ((len != 9 && len != 12) || strspn(id + 4, "0123456789") != 5) return 0;
    if (len == 12 && (id[9] != '_' || strspn(id + 10, "0123456789") != 2)) return 0;
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(*prefixes); i++) {
        if (strncmp(id, prefixes[i], 4) == 0) return 1;
    }
    return 0;
}

static int is_game_name_allowed(const char *name) {
    static const char *const apps[] = {
        "ProsperoStore", "Prospero Store", "YouTube", "YouTube TV", "YouTube Music", "Y2JB",
        "Y2JB Autoloader", "PlayStation Plus", "PlayStation Store", "Netflix", "Spotify",
        "Media Gallery", "Media Player", "PS Remote Play", "Share Factory Studio", "SHAREfactory",
        "Itemzflow", "Itemzflow Game Manager", "PS5-Xplorer", "PS5 Payload Loader", "etaHEN Toolbox"
    };
    if (!name) return 0;
    size_t len = strlen(name);
    if (len == 0 || len > 512) return 0;
    const char *start = name;
    while (len > 0 && isspace((unsigned char)*start)) { start++; len--; }
    while (len > 0 && isspace((unsigned char)start[len - 1])) len--;
    if (len == 0) return 0;

    char trimmed[513];
    memcpy(trimmed, start, len);
    trimmed[len] = '\0';
    for (size_t i = 0; i < sizeof(apps) / sizeof(*apps); i++) {
        if (strcasecmp(trimmed, apps[i]) == 0) return 0;
    }
    char upper[513];
    for (size_t i = 0; i < len; i++) {
        upper[i] = (char)toupper((unsigned char)trimmed[i]);
    }
    upper[len] = '\0';
    if (is_valid_title_id(upper) || is_valid_npwr(upper)) return 0;
    return 1;
}

static void trim_text(char *s) {
    if (!s) return;
    size_t len = strlen(s);
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '\0') { len = i; break; }
        if (c < 0x20 && c != '\t') s[i] = ' ';
    }
    while (len > 0 && isspace((unsigned char)s[len - 1])) len--;
    size_t st = 0;
    while (st < len && isspace((unsigned char)s[st])) st++;
    if (st > 0 && st < len) {
        memmove(s, s + st, len - st);
        len -= st;
    } else if (st == len) {
        len = 0;
    }
    s[len] = '\0';
}

static char *dup_utf8_capped(const char *src, size_t max_bytes) {
    if (!src) return NULL;
    size_t slen = strlen(src);
    if (slen > max_bytes) {
        size_t n = max_bytes;
        while (n > 0 && (((unsigned char)src[n]) & 0xC0u) == 0x80u) {
            n--;
        }
        slen = n;
    }
    char *out = (char *)malloc(slen + 1);
    if (!out) return NULL;
    memcpy(out, src, slen);
    out[slen] = '\0';
    trim_text(out);
    if (out[0] == '\0') {
        free(out);
        return NULL;
    }
    return out;
}

static void read_username_dat(const char *uid_hex, int32_t fg_id, char out[128]) {
    char logical[PATH_MAX];
    snprintf(logical, sizeof(logical), "/user/home/%s/username.dat", uid_hex);
    char *buf = NULL;
    size_t len = 0;
    if (ps5stats_read_file(logical, 256, &buf, &len, NULL) == 0 && buf) {
        size_t cpy = len < 127 ? len : 127;
        memcpy(out, buf, cpy);
        out[cpy] = '\0';
        free(buf);
        trim_text(out);
        if (out[0] != '\0') return;
    }
#ifndef HOST_TEST
    if (fg_id > 0) {
        char svc_name[64] = {0};
        if (sceUserServiceGetUserName(fg_id, svc_name, sizeof(svc_name)) == 0) {
            trim_text(svc_name);
            if (svc_name[0] != '\0') {
                snprintf(out, 128, "%s", svc_name);
                return;
            }
        }
    }
#else
    (void)fg_id;
#endif
    snprintf(out, 128, "PS5 玩家");
}

static int resolve_active_user(sqlite3 *db, char uid_hex[9], char uid_dec[16], char profile_name[128]) {
    uid_hex[0] = '\0';
    uid_dec[0] = '\0';
    int32_t fg_id = 0;

#ifndef HOST_TEST
    if (sceUserServiceGetForegroundUser(&fg_id) == 0 && fg_id > 0) {
        char cand[9];
        snprintf(cand, sizeof(cand), "%08x", (uint32_t)fg_id);
        char dir_logical[PATH_MAX], dir_host[PATH_MAX];
        snprintf(dir_logical, sizeof(dir_logical), "/user/home/%s", cand);
        struct stat st;
        if (stat(rootpath(dir_logical, dir_host, sizeof(dir_host)), &st) == 0 && S_ISDIR(st.st_mode)) {
            memcpy(uid_hex, cand, 9);
        }
    }
#endif

    if (uid_hex[0] == '\0') {
        char home_host[PATH_MAX];
        DIR *dir = opendir(rootpath("/user/home", home_host, sizeof(home_host)));
        if (dir) {
            char fallback[9] = "";
            struct dirent *de;
            while ((de = readdir(dir)) != NULL) {
                if (!is_hex8(de->d_name)) continue;
                char child_logical[PATH_MAX], child_host[PATH_MAX];
                snprintf(child_logical, sizeof(child_logical), "/user/home/%s", de->d_name);
                struct stat st;
                if (lstat(rootpath(child_logical, child_host, sizeof(child_host)), &st) != 0 || !S_ISDIR(st.st_mode)) {
                    continue;
                }
                char low[9];
                to_lower_hex(de->d_name, low);
                if (fallback[0] == '\0') memcpy(fallback, low, 9);

                if (db) {
                    unsigned long num = strtoul(low, NULL, 16);
                    char sql[160];
                    snprintf(sql, sizeof(sql),
                             "SELECT 1 FROM sqlite_master WHERE type='table' AND "
                             "(name='tbl_iconinfo_%010lu' OR name='tbl_iconinfo_%s') LIMIT 1",
                             num, low);
                    sqlite3_stmt *stq = NULL;
                    if (sqlite3_prepare_v2(db, sql, -1, &stq, NULL) == SQLITE_OK) {
                        int has = (sqlite3_step(stq) == SQLITE_ROW);
                        sqlite3_finalize(stq);
                        if (has) {
                            memcpy(uid_hex, low, 9);
                            break;
                        }
                    }
                }
            }
            closedir(dir);
            if (uid_hex[0] == '\0' && fallback[0] != '\0') {
                memcpy(uid_hex, fallback, 9);
            }
        }
    }

    if (uid_hex[0] == '\0') return -1;
    unsigned long dec_val = strtoul(uid_hex, NULL, 16);
    snprintf(uid_dec, 16, "%010lu", dec_val);
    read_username_dat(uid_hex, fg_id, profile_name);
    return 0;
}

static int find_iconinfo_table(sqlite3 *db, const char *uid_dec, const char *uid_hex, char out_table[64]) {
    char candidates[2][64];
    snprintf(candidates[0], sizeof(candidates[0]), "tbl_iconinfo_%s", uid_dec);
    snprintf(candidates[1], sizeof(candidates[1]), "tbl_iconinfo_%s", uid_hex);

    for (int i = 0; i < 2; i++) {
        sqlite3_stmt *st = NULL;
        if (sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1",
                               -1, &st, NULL) == SQLITE_OK) {
            sqlite3_bind_text(st, 1, candidates[i], -1, SQLITE_STATIC);
            if (sqlite3_step(st) == SQLITE_ROW) {
                const char *nm = (const char *)sqlite3_column_text(st, 0);
                if (nm) {
                    snprintf(out_table, 64, "%s", nm);
                    sqlite3_finalize(st);
                    return 0;
                }
            }
            sqlite3_finalize(st);
        }
    }

    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_iconinfo_%' ORDER BY name LIMIT 1",
                           -1, &st, NULL) == SQLITE_OK) {
        if (sqlite3_step(st) == SQLITE_ROW) {
            const char *nm = (const char *)sqlite3_column_text(st, 0);
            if (nm && strlen(nm) < 64 && strspn(nm, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") == strlen(nm)) {
                snprintf(out_table, 64, "%s", nm);
                sqlite3_finalize(st);
                return 0;
            }
        }
        sqlite3_finalize(st);
    }
    return -1;
}

typedef enum trp_grade {
    GRADE_UNKNOWN = 0,
    GRADE_PLATINUM = 1,
    GRADE_GOLD = 2,
    GRADE_SILVER = 3,
    GRADE_BRONZE = 4
} trp_grade_t;

static const char *grade_to_str(trp_grade_t g) {
    switch (g) {
        case GRADE_PLATINUM: return "platinum";
        case GRADE_GOLD: return "gold";
        case GRADE_SILVER: return "silver";
        case GRADE_BRONZE: return "bronze";
        default: return "unknown";
    }
}

static trp_grade_t parse_grade_json(const cJSON *obj) {
    const char *keys[] = {"grade", "trophyType", "trophy_type", "type", "rank"};
    for (size_t i = 0; i < sizeof(keys) / sizeof(*keys); i++) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, keys[i]);
        if (!v) continue;
        if (cJSON_IsNumber(v)) {
            int n = v->valueint;
            if (n >= 1 && n <= 4) return (trp_grade_t)n;
        } else if (cJSON_IsString(v) && v->valuestring) {
            const char *s = v->valuestring;
            if (!strcasecmp(s, "P") || !strcasecmp(s, "platinum") || !strcasecmp(s, "plat")) return GRADE_PLATINUM;
            if (!strcasecmp(s, "G") || !strcasecmp(s, "gold")) return GRADE_GOLD;
            if (!strcasecmp(s, "S") || !strcasecmp(s, "silver")) return GRADE_SILVER;
            if (!strcasecmp(s, "B") || !strcasecmp(s, "bronze")) return GRADE_BRONZE;
        }
    }
    return GRADE_UNKNOWN;
}

static int parse_id_json(const cJSON *obj) {
    const char *keys[] = {"trophyId", "trophy_id", "id", "trophyNo", "index"};
    for (size_t i = 0; i < sizeof(keys) / sizeof(*keys); i++) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, keys[i]);
        if (!v) continue;
        if (cJSON_IsNumber(v) && v->valuedouble == v->valueint && v->valueint >= 0 && v->valueint < 10000) {
            return v->valueint;
        }
        if (cJSON_IsString(v) && v->valuestring) {
            size_t l = strlen(v->valuestring);
            if (l >= 1 && l <= 4 && strspn(v->valuestring, "0123456789") == l) {
                return atoi(v->valuestring);
            }
        }
    }
    return -1;
}

static int parse_hidden_json(const cJSON *obj, int *out_found) {
    const char *keys[] = {"hidden", "isHidden", "is_hidden", "secret", "trophyHidden"};
    for (size_t i = 0; i < sizeof(keys) / sizeof(*keys); i++) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, keys[i]);
        if (!v) continue;
        if (cJSON_IsBool(v)) {
            *out_found = 1;
            return cJSON_IsTrue(v);
        }
        if (cJSON_IsNumber(v)) {
            *out_found = 1;
            return v->valueint != 0;
        }
        if (cJSON_IsString(v) && v->valuestring) {
            if (!strcasecmp(v->valuestring, "true") || !strcasecmp(v->valuestring, "yes") || !strcmp(v->valuestring, "1")) {
                *out_found = 1;
                return 1;
            }
            if (!strcasecmp(v->valuestring, "false") || !strcasecmp(v->valuestring, "no") || !strcmp(v->valuestring, "0")) {
                *out_found = 1;
                return 0;
            }
        }
    }
    *out_found = 0;
    return 0;
}

static const char *parse_str_field(const cJSON *obj, const char *const *keys, size_t nkeys) {
    for (size_t i = 0; i < nkeys; i++) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, keys[i]);
        if (cJSON_IsString(v) && v->valuestring && v->valuestring[0] != '\0') {
            return v->valuestring;
        }
    }
    return NULL;
}

typedef struct trophy_item {
    int id;
    trp_grade_t grade;
    int hidden;
    int earned;
    char earned_at[32];
    char *name;
    char *detail;
} trophy_item_t;

typedef struct trophy_set {
    int supported;
    char npwr[16];
    char *set_name;
    trophy_item_t *items;
    size_t count;
    size_t cap;
} trophy_set_t;

static void trophy_set_free(trophy_set_t *ts) {
    if (!ts) return;
    free(ts->set_name);
    for (size_t i = 0; i < ts->count; i++) {
        free(ts->items[i].name);
        free(ts->items[i].detail);
    }
    free(ts->items);
    memset(ts, 0, sizeof(*ts));
}

static trophy_item_t *trophy_set_ensure(trophy_set_t *ts, int id) {
    if (id < 0 || id > 65535) return NULL;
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

static int cmp_trophy_id(const void *a, const void *b) {
    const trophy_item_t *ta = (const trophy_item_t *)a;
    const trophy_item_t *tb = (const trophy_item_t *)b;
    return (ta->id > tb->id) - (ta->id < tb->id);
}

static void rtc_tick_to_iso(uint64_t tick, char out[32]) {
    out[0] = '\0';
    if (tick < MIN_VALID_RTC_TICK || tick > MAX_VALID_RTC_TICK) return;
    time_t sec = (time_t)((tick - RTC_UNIX_EPOCH_US) / 1000000ULL);
    struct tm tm_utc;
    if (!gmtime_r(&sec, &tm_utc)) return;
    strftime(out, 32, "%Y-%m-%dT%H:%M:%S.000Z", &tm_utc);
}

static int parse_trptitle_dat(const char *uid_hex, const char *npwr, trophy_set_t *ts) {
    char logical[PATH_MAX];
    snprintf(logical, sizeof(logical), "/user/home/%s/trophy2/nobackup/data/%s/TRPTITLE.DAT", uid_hex, npwr);
    char *raw = NULL;
    size_t len = 0;
    if (ps5stats_read_file(logical, T2PD_MAX_BYTES, &raw, &len, NULL) != 0 || !raw) {
        return -1;
    }
    const uint8_t *buf = (const uint8_t *)raw;
    if (len < T2PD_HEADER_SIZE || memcmp(buf, "T2PD", 4) != 0 || read_be32(buf + 0x0c) != T2PD_PAGE_STRIDE) {
        free(raw);
        return -1;
    }
    uint64_t decl_pages = read_be64(buf + 0x20);
    uint64_t avail_pages = (len - T2PD_HEADER_SIZE) / T2PD_PAGE_STRIDE;
    size_t page_count = (size_t)(decl_pages < avail_pages ? decl_pages : avail_pages);
    if (page_count == 0 || page_count > 16384) {
        free(raw);
        return -1;
    }

    size_t vlen = page_count * T2PD_PAGE_DATA;
    uint8_t *vbuf = (uint8_t *)malloc(vlen);
    if (!vbuf) {
        free(raw);
        return -1;
    }
    for (size_t p = 0; p < page_count; p++) {
        memcpy(vbuf + p * T2PD_PAGE_DATA, buf + T2PD_HEADER_SIZE + p * T2PD_PAGE_STRIDE, T2PD_PAGE_DATA);
    }
    free(raw);

    if (vlen < 0x30 || memcmp(vbuf, "T2TD", 4) != 0) {
        free(vbuf);
        return -1;
    }

    uint32_t dir_count = read_be32(vbuf + 0x08);
    if (dir_count > 64) dir_count = 64;

    for (uint32_t e = 0; e < dir_count; e++) {
        size_t dir_off = 0x30u + (size_t)e * 0x20u;
        if (dir_off + 0x20u > vlen) break;
        uint32_t tag = read_be32(vbuf + dir_off);
        uint32_t sz = read_be32(vbuf + dir_off + 0x04);
        uint32_t cnt = read_be32(vbuf + dir_off + 0x0c);
        uint64_t off64 = read_be64(vbuf + dir_off + 0x10);
        if (off64 > vlen || cnt > 4096) continue;
        size_t off = (size_t)off64;
        size_t stride = (0x10u + (size_t)sz + 15u) & ~15u;
        if (stride < 0x10u) continue;

        for (uint32_t i = 0; i < cnt; i++) {
            size_t rec = off + (size_t)i * stride;
            if (rec > vlen || 0x10u + sz > vlen - rec) break;
            if (read_be32(vbuf + rec) != tag || read_be32(vbuf + rec + 0x04) != sz) continue;
            const uint8_t *pl = vbuf + rec + 0x10u;

            if (tag == 0x500 && sz >= 0x08) {
                int tid = (int)read_be32(pl);
                uint32_t g = read_be32(pl + 0x04);
                trophy_item_t *it = trophy_set_ensure(ts, tid);
                if (it && it->grade == GRADE_UNKNOWN && g >= 1 && g <= 4) {
                    it->grade = (trp_grade_t)g;
                }
            } else if (tag == 0x800 && sz >= 0x20) {
                int tid = (int)read_be32(pl);
                uint32_t state = read_be32(pl + 0x04);
                uint64_t ts1 = read_be64(pl + 0x10);
                uint64_t ts2 = read_be64(pl + 0x18);
                trophy_item_t *it = trophy_set_ensure(ts, tid);
                if (it) {
                    it->earned = (state & 1u) ? 1 : 0;
                    if (it->earned) {
                        rtc_tick_to_iso(ts1, it->earned_at);
                        if (it->earned_at[0] == '\0') {
                            rtc_tick_to_iso(ts2, it->earned_at);
                        }
                    }
                }
            }
        }
    }

    free(vbuf);
    return 0;
}

static void walk_ucp_conf(const cJSON *node, trophy_set_t *ts, int depth) {
    if (!node || depth > 12) return;
    if (cJSON_IsArray(node)) {
        const cJSON *item = NULL;
        cJSON_ArrayForEach(item, node) {
            if (cJSON_IsObject(item)) {
                int id = parse_id_json(item);
                trp_grade_t g = parse_grade_json(item);
                if (id >= 0 && g != GRADE_UNKNOWN) {
                    trophy_item_t *it = trophy_set_ensure(ts, id);
                    if (it) {
                        it->grade = g;
                        int found_h = 0;
                        int h = parse_hidden_json(item, &found_h);
                        if (found_h) it->hidden = h;
                    }
                } else {
                    walk_ucp_conf(item, ts, depth + 1);
                }
            } else {
                walk_ucp_conf(item, ts, depth + 1);
            }
        }
    } else if (cJSON_IsObject(node)) {
        const cJSON *child = NULL;
        cJSON_ArrayForEach(child, node) {
            walk_ucp_conf(child, ts, depth + 1);
        }
    }
}

static void walk_ucp_meta(const cJSON *node, trophy_set_t *ts, int depth) {
    if (!node || depth > 12) return;
    static const char *const name_keys[] = {"name", "trophyName", "trophy_name", "title"};
    static const char *const detail_keys[] = {"detail", "description", "desc", "trophyDetail", "trophy_detail"};
    static const char *const set_keys[] = {"trophySetName", "titleName", "setTitle", "title"};

    if (cJSON_IsObject(node) && !ts->set_name) {
        const char *sn = parse_str_field(node, set_keys, sizeof(set_keys) / sizeof(*set_keys));
        /* Only pick top-level / non-trophy object setName */
        if (sn && parse_id_json(node) < 0) {
            ts->set_name = dup_utf8_capped(sn, 512);
        }
    }

    if (cJSON_IsArray(node)) {
        const cJSON *item = NULL;
        cJSON_ArrayForEach(item, node) {
            if (cJSON_IsObject(item)) {
                int id = parse_id_json(item);
                const char *nm = parse_str_field(item, name_keys, sizeof(name_keys) / sizeof(*name_keys));
                const char *dt = parse_str_field(item, detail_keys, sizeof(detail_keys) / sizeof(*detail_keys));
                if (id >= 0 && (nm || dt)) {
                    trophy_item_t *it = trophy_set_ensure(ts, id);
                    if (it) {
                        if (nm && !it->name) it->name = dup_utf8_capped(nm, 512);
                        if (dt && !it->detail) it->detail = dup_utf8_capped(dt, 2048);
                        int found_h = 0;
                        int h = parse_hidden_json(item, &found_h);
                        if (found_h) it->hidden = h;
                    }
                } else {
                    walk_ucp_meta(item, ts, depth + 1);
                }
            } else {
                walk_ucp_meta(item, ts, depth + 1);
            }
        }
    } else if (cJSON_IsObject(node)) {
        const cJSON *child = NULL;
        cJSON_ArrayForEach(child, node) {
            walk_ucp_meta(child, ts, depth + 1);
        }
    }
}

static int read_fd_exact(int fd, void *buf, size_t len) {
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

static int meta_lang_rank(const char *name) {
    if (!name) return 99;
    if (strcasestr(name, "zh-Hans")) return 0;
    if (strcasestr(name, "zh-Hant")) return 1;
    if (strcasestr(name, "en-US")) return 2;
    if (strcasestr(name, "ja-JP")) return 3;
    if (strcasestr(name, "tropmeta")) return 4;
    return 99;
}

static int parse_trophy_ucp(const char *npwr, trophy_set_t *ts, uint8_t **out_icon, size_t *out_icon_len) {
    char logical[PATH_MAX], host_buf[PATH_MAX];
    snprintf(logical, sizeof(logical), "/user/trophy2/nobackup/conf/%s/TROPHY.UCP", npwr);
    int fd = open(rootpath(logical, host_buf, sizeof(host_buf)), O_RDONLY);
    if (fd < 0) return -1;

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < (off_t)UCP_HEADER_SIZE) {
        close(fd);
        return -1;
    }
    uint64_t fsize = (uint64_t)st.st_size;
    uint8_t hdr[UCP_HEADER_SIZE];
    if (read_fd_exact(fd, hdr, sizeof(hdr)) != 0 ||
        !(hdr[0] == 0x0A && hdr[1] == 0xC6 && hdr[2] == 0x28 && hdr[3] == 0xB2)) {
        close(fd);
        return -1;
    }

    uint32_t count = read_be32(hdr + 0x10);
    uint32_t esz = read_be32(hdr + 0x14);
    if (esz != UCP_ENTRY_SIZE || count == 0 || count > UCP_MAX_ENTRIES ||
        UCP_HEADER_SIZE + (uint64_t)count * UCP_ENTRY_SIZE > fsize) {
        close(fd);
        return -1;
    }

    uint8_t *toc = (uint8_t *)malloc((size_t)count * UCP_ENTRY_SIZE);
    if (!toc) {
        close(fd);
        return -1;
    }
    if (read_fd_exact(fd, toc, (size_t)count * UCP_ENTRY_SIZE) != 0) {
        free(toc);
        close(fd);
        return -1;
    }

    int conf_idx = -1, meta_idx = -1, best_rank = 99, icon_idx = -1;
    for (uint32_t i = 0; i < count; i++) {
        const uint8_t *er = toc + (size_t)i * UCP_ENTRY_SIZE;
        char name[33];
        memcpy(name, er, 32);
        name[32] = '\0';
        size_t nlen = strlen(name);
        if (nlen >= 5 && strcasecmp(name + nlen - 5, ".json") == 0) {
            if (strcasestr(name, "tropmeta")) {
                int r = meta_lang_rank(name);
                if (r < best_rank) {
                    best_rank = r;
                    meta_idx = (int)i;
                }
            } else if (conf_idx < 0) {
                conf_idx = (int)i;
            }
        } else if (out_icon && icon_idx < 0 && strcasecmp(name, "icon0.png") == 0) {
            icon_idx = (int)i;
        }
    }

    int indices[2] = {conf_idx, meta_idx};
    for (int k = 0; k < 2; k++) {
        int idx = indices[k];
        if (idx < 0) continue;
        const uint8_t *er = toc + (size_t)idx * UCP_ENTRY_SIZE;
        uint64_t off = read_be64(er + 32);
        uint64_t sz = read_be64(er + 40);
        if (sz == 0 || sz > UCP_JSON_MAX_BYTES || off > fsize || sz > fsize - off) continue;
        char *jbuf = (char *)malloc((size_t)sz + 1);
        if (!jbuf) continue;
        if (lseek(fd, (off_t)off, SEEK_SET) >= 0 && read_fd_exact(fd, jbuf, (size_t)sz) == 0) {
            jbuf[sz] = '\0';
            cJSON *root = cJSON_ParseWithLength(jbuf, (size_t)sz);
            if (root) {
                if (k == 0) walk_ucp_conf(root, ts, 0);
                else walk_ucp_meta(root, ts, 0);
                cJSON_Delete(root);
            }
        }
        free(jbuf);
    }

    if (out_icon && out_icon_len && icon_idx >= 0) {
        const uint8_t *er = toc + (size_t)icon_idx * UCP_ENTRY_SIZE;
        uint64_t off = read_be64(er + 32);
        uint64_t sz = read_be64(er + 40);
        if (sz > 0 && sz <= COVER_MAX_BYTES && off <= fsize && sz <= fsize - off) {
            uint8_t *ibuf = (uint8_t *)malloc((size_t)sz);
            if (ibuf && lseek(fd, (off_t)off, SEEK_SET) >= 0 && read_fd_exact(fd, ibuf, (size_t)sz) == 0) {
                *out_icon = ibuf;
                *out_icon_len = (size_t)sz;
            } else {
                free(ibuf);
            }
        }
    }

    free(toc);
    close(fd);
    return 0;
}

static int find_npwr_for_title(const char *title_id, char out_npwr[16]) {
    const char *fmts[2] = {
        "/system_data/priv/appmeta/%s/trophy2/npbind.dat",
        "/system_data/priv/appmeta/%s/npbind.dat",
    };
    out_npwr[0] = '\0';
    for (int f = 0; f < 2; f++) {
        char logical[PATH_MAX];
        snprintf(logical, sizeof(logical), fmts[f], title_id);
        char *buf = NULL;
        size_t len = 0;
        if (ps5stats_read_file(logical, 128 * 1024, &buf, &len, NULL) != 0 || !buf) continue;
        if (len >= 12) {
            for (size_t i = 0; i + 12 <= len; i++) {
                if (memcmp(buf + i, "NPWR", 4) == 0 && buf[i + 9] == '_') {
                    char cand[13];
                    memcpy(cand, buf + i, 12);
                    cand[12] = '\0';
                    if (is_valid_npwr(cand)) {
                        snprintf(out_npwr, 16, "%s", cand);
                        free(buf);
                        return 0;
                    }
                }
            }
        }
        free(buf);
    }
    return -1;
}

static int has_cover_for_title(const char *title_id) {
    const char *fmts[2] = {
        "/user/appmeta/%s/icon0.png",
        "/system_data/priv/appmeta/%s/icon0.png",
    };
    for (int i = 0; i < 2; i++) {
        char logical[PATH_MAX], host[PATH_MAX];
        snprintf(logical, sizeof(logical), fmts[i], title_id);
        struct stat st;
        if (stat(rootpath(logical, host, sizeof(host)), &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) {
            return 1;
        }
    }
    return 0;
}

int collector_read_cover(const char *title_id, uint8_t **out_buf, size_t *out_len) {
    *out_buf = NULL;
    *out_len = 0;
    if (!title_id || (!is_valid_title_id(title_id) && !is_valid_npwr(title_id))) {
        return -1;
    }

    if (is_valid_npwr(title_id)) {
        trophy_set_t dummy;
        memset(&dummy, 0, sizeof(dummy));
        int rc = parse_trophy_ucp(title_id, &dummy, out_buf, out_len);
        trophy_set_free(&dummy);
        return (rc == 0 && *out_buf && *out_len > 0) ? 0 : -1;
    }

    const char *fmts[2] = {
        "/user/appmeta/%s/icon0.png",
        "/system_data/priv/appmeta/%s/icon0.png",
    };
    for (int i = 0; i < 2; i++) {
        char logical[PATH_MAX];
        snprintf(logical, sizeof(logical), fmts[i], title_id);
        char *buf = NULL;
        size_t len = 0;
        if (ps5stats_read_file(logical, COVER_MAX_BYTES, &buf, &len, NULL) == 0 && buf && len > 0) {
            *out_buf = (uint8_t *)buf;
            *out_len = len;
            return 0;
        }
        free(buf);
    }
    return -1;
}

static void write_trophy_set_json(json_buf_t *jb, const trophy_set_t *ts, int include_details) {
    if (!ts || !ts->supported || ts->count == 0) {
        jb_puts(jb, "{\"supported\":false,\"total\":0,\"earned\":0,\"list\":[]}");
        return;
    }

    int earned = 0;
    int counts[5] = {0};
    for (size_t i = 0; i < ts->count; i++) {
        if (ts->items[i].earned) {
            earned++;
            if (ts->items[i].grade >= 1 && ts->items[i].grade <= 4) {
                counts[ts->items[i].grade]++;
            }
        }
    }

    jb_printf(jb,
              "{\"supported\":true,\"total\":%zu,\"earned\":%d,"
              "\"counts\":{\"platinum\":%d,\"gold\":%d,\"silver\":%d,\"bronze\":%d},\"list\":[",
              ts->count, earned,
              counts[GRADE_PLATINUM], counts[GRADE_GOLD], counts[GRADE_SILVER], counts[GRADE_BRONZE]);

    for (size_t i = 0; i < ts->count; i++) {
        const trophy_item_t *it = &ts->items[i];
        if (i > 0) jb_putc(jb, ',');
        jb_printf(jb, "{\"id\":%d,\"grade\":", it->id);
        jb_str(jb, grade_to_str(it->grade));
        jb_puts(jb, ",\"earned\":");
        jb_bool(jb, it->earned);
        if (it->name && it->name[0] != '\0') {
            jb_puts(jb, ",\"name\":");
            jb_str(jb, it->name);
        }
        if (include_details && it->detail && it->detail[0] != '\0') {
            jb_puts(jb, ",\"detail\":");
            jb_str(jb, it->detail);
        }
        if (it->earned && it->earned_at[0] != '\0') {
            jb_puts(jb, ",\"earnedAt\":");
            jb_str(jb, it->earned_at);
        }
        if (it->hidden) {
            jb_puts(jb, ",\"hidden\":true");
        }
        jb_putc(jb, '}');
    }
    jb_puts(jb, "]}");
}

static void build_immutable_uri(const char *host_path, char *uri, size_t uri_len) {
    snprintf(uri, uri_len, "file:%s?immutable=1&mode=ro", host_path);
}

static void collect_trophies_for_npwr(const char *uid_hex, const char *npwr, trophy_set_t *ts, int *out_has_icon) {
    memset(ts, 0, sizeof(*ts));
    snprintf(ts->npwr, sizeof(ts->npwr), "%s", npwr);
    int has_t2pd = (parse_trptitle_dat(uid_hex, npwr, ts) == 0);
    uint8_t *icon = NULL;
    size_t icon_len = 0;
    int has_ucp = (parse_trophy_ucp(npwr, ts, out_has_icon ? &icon : NULL, &icon_len) == 0);
    if (out_has_icon) *out_has_icon = (icon != NULL && icon_len > 0);
    free(icon);

    if ((has_t2pd || has_ucp) && ts->count > 0) {
        ts->supported = 1;
        qsort(ts->items, ts->count, sizeof(ts->items[0]), cmp_trophy_id);
    }
}

typedef struct collected_game {
    char title_id[16];
    char name[513];
    char platform[8];
    long long playtime_sec;
    char last_played[32];
    char npwr[16];
    int trophy_only;
    int has_cover;
    trophy_set_t trophies;
} collected_game_t;

int collector_collect_profile(tv_snapshot_t *out) {
    memset(out, 0, sizeof(*out));
    out->captured_at = net_adjusted_time();

    char host[PATH_MAX], uri[PATH_MAX + 32];
    const char *app_db_host = rootpath(APP_DB_PATH, host, sizeof(host));
    build_immutable_uri(app_db_host, uri, sizeof(uri));

    sqlite3 *db = NULL;
    if (sqlite3_open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX, NULL) == SQLITE_OK) {
        (void)sqlite3_exec(db, "PRAGMA query_only=1", NULL, NULL, NULL);
    } else {
        if (db) { sqlite3_close(db); db = NULL; }
    }

    if (resolve_active_user(db, out->uid_hex, out->uid_dec, out->profile_name) != 0) {
        snprintf(out->uid_hex, sizeof(out->uid_hex), "00000000");
        snprintf(out->uid_dec, sizeof(out->uid_dec), "0000000000");
        snprintf(out->profile_name, sizeof(out->profile_name), "PS5 玩家");
    }

    collected_game_t *games = (collected_game_t *)calloc(MAX_COLLECT_GAMES, sizeof(collected_game_t));
    if (!games) {
        if (db) sqlite3_close(db);
        return -1;
    }
    size_t n_games = 0;

    char table[64];
    if (db && find_iconinfo_table(db, out->uid_dec, out->uid_hex, table) == 0) {
        const char *dates[3] = {"NULL", "NULL", "NULL"};
        const char *opt[3] = {"lastPlayedDateOnConsole", "lastPlayedDate", "lastAccessTime"};
        char sql[640];
        snprintf(sql, sizeof(sql), "PRAGMA table_info(\"%s\")", table);
        sqlite3_stmt *cols = NULL;
        if (sqlite3_prepare_v2(db, sql, -1, &cols, NULL) == SQLITE_OK) {
            while (sqlite3_step(cols) == SQLITE_ROW) {
                const char *f = (const char *)sqlite3_column_text(cols, 1);
                for (int i = 0; f && i < 3; i++) {
                    if (strcasecmp(f, opt[i]) == 0) dates[i] = opt[i];
                }
            }
            sqlite3_finalize(cols);
        }

        snprintf(sql, sizeof(sql),
                 "SELECT titleId,titleName,playedTimeOnConsole,"
                 "coalesce(strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                          "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                          "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto')) "
                 "FROM \"%s\" ORDER BY titleId LIMIT %d",
                 dates[0], dates[1], dates[2], table, MAX_SCAN_ROWS);
        sqlite3_stmt *rows = NULL;
        if (sqlite3_prepare_v2(db, sql, -1, &rows, NULL) == SQLITE_OK) {
            while (sqlite3_step(rows) == SQLITE_ROW && n_games < MAX_COLLECT_GAMES) {
                const char *tid = (const char *)sqlite3_column_text(rows, 0);
                const char *tname = (const char *)sqlite3_column_text(rows, 1);
                int sec_type = sqlite3_column_type(rows, 2);
                sqlite3_int64 secs = (sec_type == SQLITE_INTEGER) ? sqlite3_column_int64(rows, 2) : 0;
                if (!tid || !is_valid_title_id(tid) || !is_game_name_allowed(tname)) continue;
                if ((sec_type != SQLITE_INTEGER && sec_type != SQLITE_NULL) || secs < 0 || secs > 1000000000) continue;

                int dup = 0;
                for (size_t i = 0; i < n_games; i++) {
                    if (strcasecmp(games[i].title_id, tid) == 0) { dup = 1; break; }
                }
                if (dup) continue;

                collected_game_t *g = &games[n_games];
                memset(g, 0, sizeof(*g));
                snprintf(g->title_id, sizeof(g->title_id), "%s", tid);
                for (char *p = g->title_id; *p; p++) *p = (char)toupper((unsigned char)*p);
                snprintf(g->name, sizeof(g->name), "%s", tname);
                trim_text(g->name);
                if (g->name[0] == '\0') continue;
                n_games++;
                snprintf(g->platform, sizeof(g->platform), "%s", strncmp(g->title_id, "CUSA", 4) == 0 ? "ps4" : "ps5");
                g->playtime_sec = (long long)secs;
                const char *lp = (const char *)sqlite3_column_text(rows, 3);
                if (lp && strlen(lp) == 24) snprintf(g->last_played, sizeof(g->last_played), "%s", lp);
                g->has_cover = has_cover_for_title(g->title_id);
                if (find_npwr_for_title(g->title_id, g->npwr) == 0) {
                    collect_trophies_for_npwr(out->uid_hex, g->npwr, &g->trophies, NULL);
                    if (g->trophies.supported) out->trophy_games_count++;
                }
            }
            sqlite3_finalize(rows);
        }
    }
    if (db) sqlite3_close(db);

    /* Add any unbound PS5 trophy sets from /user/home/<uid>/trophy2/nobackup/data/ */
    char t2_logical[PATH_MAX], t2_host[PATH_MAX];
    snprintf(t2_logical, sizeof(t2_logical), "/user/home/%s/trophy2/nobackup/data", out->uid_hex);
    DIR *t2d = opendir(rootpath(t2_logical, t2_host, sizeof(t2_host)));
    if (t2d) {
        struct dirent *nde;
        while ((nde = readdir(t2d)) != NULL && n_games < MAX_COLLECT_GAMES) {
            if (!is_valid_npwr(nde->d_name)) continue;
            int seen = 0;
            for (size_t i = 0; i < n_games; i++) {
                if (strcmp(games[i].npwr, nde->d_name) == 0) { seen = 1; break; }
            }
            if (seen) continue;
            trophy_set_t ts;
            int has_ic = 0;
            collect_trophies_for_npwr(out->uid_hex, nde->d_name, &ts, &has_ic);
            if (!ts.supported || !ts.set_name || !is_game_name_allowed(ts.set_name)) {
                trophy_set_free(&ts);
                continue;
            }
            collected_game_t *g = &games[n_games];
            memset(g, 0, sizeof(*g));
            memcpy(g->title_id, nde->d_name, 13);
            memcpy(g->npwr, nde->d_name, 13);
            snprintf(g->name, sizeof(g->name), "%s", ts.set_name);
            trim_text(g->name);
            if (g->name[0] == '\0') {
                trophy_set_free(&ts);
                continue;
            }
            n_games++;
            snprintf(g->platform, sizeof(g->platform), "ps5");
            g->trophy_only = 1;
            g->has_cover = has_ic;
            g->trophies = ts;
            out->trophy_games_count++;
        }
        closedir(t2d);
    }

    char captured_iso[32] = "2026-12-02T00:00:00.000Z";
    struct tm tm_cap;
    if (gmtime_r(&out->captured_at, &tm_cap)) {
        strftime(captured_iso, sizeof(captured_iso), "%Y-%m-%dT%H:%M:%S.000Z", &tm_cap);
    }

    json_buf_t prof = {0}, art = {0};
    size_t player_data_start = 0;
    int encoded = 0;
    for (int include_details = 1; include_details >= 0; include_details--) {
        memset(&prof, 0, sizeof(prof));
        memset(&art, 0, sizeof(art));
        if (jb_init(&prof, 8192, 1900u * 1024u) != 0 || jb_init(&art, 1024, 128u * 1024u) != 0) {
            jb_free(&prof);
            jb_free(&art);
            break;
        }

        jb_puts(&prof, "{\"schema\":\"ps5stats.profile/1\",\"capturedAt\":");
        jb_str(&prof, captured_iso);
        /* A rescan gets a fresh timestamp even when the player's data is identical. */
        player_data_start = prof.len;
        jb_puts(&prof, ",\"profileName\":");
        jb_str(&prof, out->profile_name);
        jb_puts(&prof, ",\"games\":[");

        jb_putc(&art, '{');
        int art_cnt = 0;

        for (size_t i = 0; i < n_games; i++) {
            collected_game_t *g = &games[i];
            if (i > 0) jb_putc(&prof, ',');
            jb_puts(&prof, "{\"titleId\":");
            jb_str(&prof, g->title_id);
            jb_puts(&prof, ",\"name\":");
            jb_str(&prof, g->name);
            jb_puts(&prof, ",\"platform\":");
            jb_str(&prof, g->platform);
            jb_printf(&prof, ",\"playtimeSec\":%lld,\"lastPlayed\":", g->playtime_sec);
            if (g->last_played[0] != '\0') jb_str(&prof, g->last_played);
            else jb_null(&prof);
            if (g->npwr[0] != '\0') {
                jb_puts(&prof, ",\"npwr\":");
                jb_str(&prof, g->npwr);
            }
            if (g->trophy_only) jb_puts(&prof, ",\"trophyOnly\":true");
            if (g->trophies.supported) {
                jb_puts(&prof, ",\"trophies\":");
                write_trophy_set_json(&prof, &g->trophies, include_details);
            }
            jb_putc(&prof, '}');

            if (g->has_cover) {
                if (art_cnt++ > 0) jb_putc(&art, ',');
                jb_str(&art, g->title_id);
                jb_puts(&art, ":\"/api/cover/");
                jb_puts(&art, g->title_id);
                jb_putc(&art, '"');
            }
        }

        jb_puts(&prof, "]}");
        jb_putc(&art, '}');

        if (!prof.oom && !prof.truncated && !art.oom && !art.truncated) {
            encoded = 1;
            break;
        }
        ps5stats_log("collector: payload exceeded budget (details=%d), %s",
                     include_details, include_details ? "retrying compact mode" : "aborting");
        jb_free(&prof);
        jb_free(&art);
    }

    for (size_t i = 0; i < n_games; i++) trophy_set_free(&games[i].trophies);
    free(games);

    if (!encoded) {
        return -1;
    }

    out->profile_json = prof.data;
    out->profile_len = prof.len;
    out->artwork_json = art.data;
    out->artwork_len = art.len;
    out->games_count = (int)n_games;

    br_sha256_context hctx;
    br_sha256_init(&hctx);
    br_sha256_update(&hctx, out->profile_json + player_data_start, out->profile_len - player_data_start);
    br_sha256_out(&hctx, out->sha256);

    ps5stats_log("collector: uid=%s (%s) games=%d trophy_sets=%d json=%zu",
                 out->uid_hex, out->profile_name, out->games_count, out->trophy_games_count, out->profile_len);
    return 0;
}
