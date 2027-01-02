#include "collector.h"
#include "title_index.h"
#include "activity_time.h"
#include "play_clock.h"
#include "time_fields.h"
#include "trophy_ps4.h"
#include "tv_db.h"
#include "cover_image.h"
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
#define ACTIVITY_DB_PATH     "/system_data/priv/system_logger2/nobackup/database/sl2_log.db"
#define MAX_COLLECT_GAMES    TV_MAX_LIBRARY
#define MAX_SCAN_ROWS        30000
#define UCP_HEADER_SIZE      0x60u
#define UCP_ENTRY_SIZE       0x40u
#define UCP_MAX_ENTRIES      4096u
#define UCP_JSON_MAX_BYTES   (4u * 1024u * 1024u)
#define T2PD_MAX_BYTES       (8u * 1024u * 1024u)
#define T2PD_HEADER_SIZE     0x40u
#define T2PD_PAGE_DATA       0x400u
#define T2PD_PAGE_STRIDE     0x420u

#define read_be32 trp_read_be32
#define read_be64 trp_read_be64

void tv_snapshot_free(tv_snapshot_t *snap) {
    if (!snap) return;
    free(snap->profile_json);
    free(snap->time_fields);
    free(snap->clock_json);
    free(snap->upgrade_json);
    free(snap->artwork_json);
    free(snap->cover_bindings);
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

#define grade_to_str trp_grade_to_str
#define is_valid_npwr trp_is_valid_npwr
#define cmp_trophy_id trp_cmp_trophy_id
#define rtc_tick_to_iso trp_rtc_tick_to_iso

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

int collector_foreground_user(char uid_hex[9]) {
    uid_hex[0] = '\0';
#ifndef HOST_TEST
    int32_t fg_id = 0;
    if (sceUserServiceGetForegroundUser(&fg_id) == 0 && fg_id > 0 && fg_id != 255) {
        snprintf(uid_hex, 9, "%08x", (uint32_t)fg_id);
        return 0;
    }
#else
    /* Tests can switch the foreground independently of the home directories. */
    char host[PATH_MAX];
    FILE *fg = fopen(rootpath("/foreground-user", host, sizeof(host)), "r");
    if (fg) {
        char id[10] = {0};
        size_t n = fread(id, 1, 9, fg);
        fclose(fg);
        if (n != 8 || !is_hex8(id) || strtoul(id, NULL, 16) == 0) return -1;
        to_lower_hex(id, uid_hex);
        return 0;
    }
#endif
    return -1;
}

int collector_current_user(char uid_hex[9]) {
    if (collector_foreground_user(uid_hex) == 0) return 0;
    /* With no foreground service, only a single unambiguous local user is safe. */
    char home[PATH_MAX], only[9] = "";
    DIR *dir = opendir(rootpath("/user/home", home, sizeof(home)));
    if (!dir) return -1;
    for (;;) {
        errno = 0;
        struct dirent *de = readdir(dir);
        if (!de) {
            if (!errno && only[0]) memcpy(uid_hex, only, 9);
            break;
        }
        if (!is_hex8(de->d_name) || !strcmp(de->d_name, "00000000")) continue;
        char logical[40], child[PATH_MAX], low[9];
        snprintf(logical, sizeof(logical), "/user/home/%.8s", de->d_name);
        struct stat st;
        if (lstat(rootpath(logical, child, sizeof(child)), &st) != 0) break;
        if (!S_ISDIR(st.st_mode)) continue;
        to_lower_hex(de->d_name, low);
        if (only[0] && strcmp(only, low)) break;
        memcpy(only, low, 9);
    }
    closedir(dir);
    return uid_hex[0] ? 0 : -1;
}

static int find_iconinfo_table(sqlite3 *db, const char *uid_dec, const char *uid_hex, char out_table[64]) {
    char candidates[3][64];
    unsigned long uid_num = strtoul(uid_hex ? uid_hex : "0", NULL, 16);
    snprintf(candidates[0], sizeof(candidates[0]), "tbl_iconinfo_%s", uid_dec);
    snprintf(candidates[1], sizeof(candidates[1]), "tbl_iconinfo_%s", uid_hex);
    snprintf(candidates[2], sizeof(candidates[2]), "tbl_iconinfo_%lu", uid_num);

    for (int i = 0; i < 3; i++) {
        if (i == 2 && strcmp(candidates[2], candidates[0]) == 0) continue;
        sqlite3_stmt *st = NULL;
        if (sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?1 COLLATE NOCASE LIMIT 1",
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

    /* Never enumerate another local account's library as a substitute. */
    return -1;
}

static sqlite3_int64 scan_duration(sqlite3_stmt *row) {
    const int type = sqlite3_column_type(row, 2);
    if (type == SQLITE_INTEGER) {
        sqlite3_int64 n = sqlite3_column_int64(row, 2);
        return n >= 0 && n <= 1000000000 ? n : -1;
    }
    if (type == SQLITE_FLOAT) {
        double n = sqlite3_column_double(row, 2);
        return n >= 0 && n <= 1000000000 && n == (sqlite3_int64)n ? (sqlite3_int64)n : -1;
    }
    if (type != SQLITE_TEXT) return -1;
    const unsigned char *text = sqlite3_column_text(row, 2);
    int size = sqlite3_column_bytes(row, 2);
    if (!text || size < 1 || size > 10) return -1;
    sqlite3_int64 n = 0;
    for (int i = 0; i < size; ++i) {
        if (text[i] < '0' || text[i] > '9') return -1;
        n = n * 10 + (text[i] - '0');
    }
    return n <= 1000000000 ? n : -1;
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
        /* Prefer the localized set name over a generic outer title. */
        const cJSON *metadata = cJSON_GetObjectItemCaseSensitive(node, "metadata");
        const cJSON *tm = cJSON_GetObjectItemCaseSensitive(metadata, "titleMetadata");
        if (!tm) tm = cJSON_GetObjectItemCaseSensitive(node, "titleMetadata");
        if (cJSON_IsObject(tm)) {
            const cJSON *tname = cJSON_GetObjectItemCaseSensitive(tm, "name");
            if (cJSON_IsString(tname) && tname->valuestring && tname->valuestring[0] != '\0') {
                ts->set_name = dup_utf8_capped(tname->valuestring, 512);
            }
        }
        if (!ts->set_name) {
            const char *sn = parse_str_field(node, set_keys, sizeof(set_keys) / sizeof(*set_keys));
            /* Only pick top-level / non-trophy object setName */
            if (sn && parse_id_json(node) < 0) {
                ts->set_name = dup_utf8_capped(sn, 512);
            }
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
    if (fd < 0) return !ts && errno == ENOENT ? COVER_ABSENT : COVER_READ_ERROR;

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < (off_t)UCP_HEADER_SIZE) {
        close(fd);
        return -1;
    }
    uint64_t fsize = (uint64_t)st.st_size;
    uint8_t hdr[UCP_HEADER_SIZE];
    if (read_fd_exact(fd, hdr, sizeof(hdr)) != 0 ||
        !((hdr[0] == 0x0A && hdr[1] == 0xC6 && hdr[2] == 0x28 && hdr[3] == 0xB2) ||
          (hdr[0] == 0xB2 && hdr[1] == 0x28 && hdr[2] == 0xC6 && hdr[3] == 0x0A))) {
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
        } else if (out_icon_len &&
                   (strcasecmp(name, "icon0.png") == 0 ||
                    (nlen > 10 && strncasecmp(name, "icon0_", 6) == 0 &&
                     strcasecmp(name + nlen - 4, ".png") == 0))) {
            if (icon_idx < 0 || strcasecmp(name, "icon0.png") == 0) {
                icon_idx = (int)i;
            }
        }
    }

    int indices[2] = {conf_idx, meta_idx};
    for (int k = 0; ts && k < 2; k++) {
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

    int icon_status = COVER_ABSENT;
    if (out_icon_len && icon_idx >= 0) {
        const uint8_t *er = toc + (size_t)icon_idx * UCP_ENTRY_SIZE;
        uint64_t off = read_be64(er + 32);
        uint64_t sz = read_be64(er + 40);
        icon_status = sz > COVER_SOURCE_MAX ? COVER_TOO_LARGE : COVER_READ_ERROR;
        if (sz > 0 && sz <= COVER_SOURCE_MAX && off <= fsize && sz <= fsize - off) {
            /* A profile scan only needs to know whether a valid entry exists. */
            if (!out_icon) {
                *out_icon_len = (size_t)sz;
                icon_status = 0;
            } else {
                uint8_t *ibuf = (uint8_t *)malloc((size_t)sz);
                if (ibuf && lseek(fd, (off_t)off, SEEK_SET) >= 0 && read_fd_exact(fd, ibuf, (size_t)sz) == 0) {
                    *out_icon = ibuf;
                    *out_icon_len = (size_t)sz;
                    icon_status = 0;
                } else {
                    free(ibuf);
                }
            }
        }
    }

    free(toc);
    close(fd);
    return ts ? 0 : icon_status;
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

int collector_read_cover(const char *title_id, const char *fallback_npwr, uint8_t **out_buf, size_t *out_len) {
    *out_buf = NULL;
    *out_len = 0;
    if (!title_id || (!is_valid_title_id(title_id) && !is_valid_npwr(title_id))) {
        return -1;
    }

    if (is_valid_npwr(title_id)) {
        return parse_trophy_ucp(title_id, NULL, out_buf, out_len);
    }

    int status = COVER_ABSENT;
    const char *fmts[2] = {
        "/user/appmeta/%s/icon0.png",
        "/system_data/priv/appmeta/%s/icon0.png",
    };
    for (int i = 0; i < 2; i++) {
        char logical[PATH_MAX];
        snprintf(logical, sizeof(logical), fmts[i], title_id);
        char *buf = NULL;
        size_t len = 0;
        int err = 0;
        if (ps5stats_read_file(logical, COVER_SOURCE_MAX, &buf, &len, &err) == 0 && buf && len > 0) {
            *out_buf = (uint8_t *)buf;
            *out_len = len;
            return 0;
        }
        if (err == EFBIG) status = COVER_TOO_LARGE;
        else if (err != ENOENT && status == COVER_ABSENT) status = COVER_READ_ERROR;
        free(buf);
    }
    if (is_valid_npwr(fallback_npwr)) {
        int rc = parse_trophy_ucp(fallback_npwr, NULL, out_buf, out_len);
        if (rc != COVER_ABSENT) return rc;
    }
    return status;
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

static int is_valid_iso_utc(const char *lp) {
    if (!lp) return 0;
    size_t len = strlen(lp);
    if (len < 20 || len > 27) return 0;
    if (!(isdigit((unsigned char)lp[0]) && isdigit((unsigned char)lp[1]) &&
          isdigit((unsigned char)lp[2]) && isdigit((unsigned char)lp[3]) &&
          lp[4] == '-' && lp[7] == '-' && lp[10] == 'T' && lp[len - 1] == 'Z')) {
        return 0;
    }
    int year = (lp[0] - '0') * 1000 + (lp[1] - '0') * 100 +
               (lp[2] - '0') * 10 + (lp[3] - '0');
    return year >= 1971;
}

static void collect_trophies_for_npwr(const char *uid_hex, const char *npwr,
                                      const char *platform, const ps4_notif_list_t *notifs,
                                      trophy_set_t *ts, int *out_has_icon) {
    memset(ts, 0, sizeof(*ts));
    snprintf(ts->npwr, sizeof(ts->npwr), "%s", npwr);
    if (platform && strcmp(platform, "ps4") == 0) {
        if (out_has_icon) *out_has_icon = 0;
        (void)ps4_read_trophy_set(uid_hex, npwr, notifs, ts, NULL);
        return;
    }

    int has_t2pd = (parse_trptitle_dat(uid_hex, npwr, ts) == 0);
    size_t icon_len = 0;
    int has_ucp = (parse_trophy_ucp(npwr, ts, NULL, out_has_icon ? &icon_len : NULL) == 0);
    if (out_has_icon) *out_has_icon = (icon_len > 0);

    if ((has_t2pd || has_ucp) && ts->count > 0) {
        ps4_notif_overlay_set(notifs, ts, 0);
        ts->supported = 1;
        qsort(ts->items, ts->count, sizeof(ts->items[0]), cmp_trophy_id);
    }
}

typedef struct collected_game {
    char title_id[16];
    char name[513];
    char platform[8];
    long long playtime_sec;
    int estimated;
    char last_played[32];
    char npwr[16];
    int trophy_only;
    int has_cover;
    trophy_set_t trophies;
    activity_history_t history;
    activity_session_rec_t live;
} collected_game_t;

_Static_assert(MAX_COLLECT_GAMES < 1024, "library index capacity");
static const char *game_id(const void *rows, size_t i) {
    return ((const collected_game_t *)rows)[i].title_id;
}

typedef struct {
    trophy_set_t set;
    int has_icon;
    int moved;
} pending_set_t;

/* Only infer a binding for a one-to-one name. Decide after reading the whole
   directory so its enumeration order cannot decide between different editions. */
static collected_game_t *unique_ps5_match(collected_game_t *games, size_t library,
                                          const pending_set_t *sets, size_t count, size_t index) {
    const char *name = sets[index].set.set_name;
    collected_game_t *match = NULL;
    for (size_t i = 0; i < library; ++i) {
        if (strcmp(games[i].platform, "ps5") || strcasecmp(games[i].name, name)) continue;
        if (match || games[i].npwr[0]) return NULL;
        match = &games[i];
    }
    if (!match) return NULL;
    for (size_t i = 0; i < count; ++i) {
        if (i != index && !strcasecmp(sets[i].set.set_name, name)) return NULL;
    }
    return match;
}

static void collect_unbound_ps5(DIR *dir, tv_snapshot_t *out, collected_game_t *games,
                                size_t *n_games, const ps4_notif_list_t *notifs) {
    const size_t library = *n_games;
    pending_set_t *sets = calloc(MAX_COLLECT_GAMES, sizeof(*sets));
    if (!sets) return;
    size_t count = 0;
    int complete = 0;
    while (count < MAX_COLLECT_GAMES) {
        errno = 0;
        const struct dirent *entry = readdir(dir);
        if (!entry) {
            complete = !errno && library < MAX_COLLECT_GAMES && (int)library == out->library_count;
            break;
        }
        if (!is_valid_npwr(entry->d_name)) continue;
        size_t i = 0;
        while (i < library && strcmp(games[i].npwr, entry->d_name)) ++i;
        if (i < library) continue;
        pending_set_t *pending = &sets[count];
        trophy_set_t *ts = &pending->set;
        collect_trophies_for_npwr(out->uid_hex, entry->d_name, "ps5", notifs, ts, &pending->has_icon);
        if (ts->set_name) trim_text(ts->set_name);
        if (!ts->supported || !ts->set_name || !is_game_name_allowed(ts->set_name)) {
            trophy_set_free(ts);
            continue;
        }
        ++count;
    }
    for (size_t i = 0; i < count; ++i) {
        trophy_set_t *ts = &sets[i].set;
        collected_game_t *g = complete ? unique_ps5_match(games, library, sets, count, i) : NULL;
        if (!g) {
            if (*n_games >= MAX_COLLECT_GAMES) continue;
            g = &games[(*n_games)++];
            memcpy(g->title_id, ts->npwr, sizeof(g->title_id));
            snprintf(g->name, sizeof(g->name), "%s", ts->set_name);
            strcpy(g->platform, "ps5");
            g->trophy_only = 1;
        }
        memcpy(g->npwr, ts->npwr, sizeof(g->npwr));
        g->trophies = *ts;
        sets[i].moved = 1;
        g->has_cover |= sets[i].has_icon;
        ++out->trophy_games_count;
    }
    /* Moved sets belong to games. Keep their names alive until matching ends. */
    for (size_t i = 0; i < count; ++i) {
        if (!sets[i].moved) trophy_set_free(&sets[i].set);
    }
    free(sets);
}

/* A candidate counter may come from a different device or cover several
   editions. Only count positive values, never use them as personal seconds. */
static int positive_counter(sqlite3_stmt *row, int col) {
    int type = sqlite3_column_type(row, col);
    if (type == SQLITE_TEXT) {
        const char *s = (const char *)sqlite3_column_text(row, col);
        int n = sqlite3_column_bytes(row, col);
        if (!s || n < 1 || n > 19 || strspn(s, "0123456789") != (size_t)n) return 0;
    } else if (type != SQLITE_INTEGER && type != SQLITE_FLOAT) return 0;
    return sqlite3_column_double(row, col) > 0;
}

static void probe_concept_times(sqlite3 *db, const char *icon_table,
                                const collected_game_t *games, tv_snapshot_t *out,
                                uint16_t *by_title) {
    // Use exactly the verified icon table's player suffix. No global join,
    // no other UID, and one vote per primary title already in this library.
    const char *suffix = icon_table + (sizeof("tbl_iconinfo_") - 1);
    if (strlen(suffix) > 10 || strspn(suffix, "0123456789abcdefABCDEF") != strlen(suffix)) return;
    char sql[192];
    snprintf(sql, sizeof(sql),
        "SELECT primaryTitleId,totalPlayedTime FROM \"tbl_concepticoninfo_%s\" LIMIT %d",
        suffix, MAX_SCAN_ROWS + 1);
    sqlite3_stmt *rows = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &rows, NULL) != SQLITE_OK) return;
    unsigned char seen[MAX_COLLECT_GAMES] = {0};
    int rc, count = 0, matched = 0, positive = 0;
    while ((rc = sqlite3_step(rows)) == SQLITE_ROW && ++count <= MAX_SCAN_ROWS) {
        const char *id = (const char *)sqlite3_column_text(rows, 0);
        if (!id || sqlite3_column_bytes(rows, 0) > 15) continue;
        uint16_t pos = *title_slot(by_title, 1024, games, game_id, id, 1);
        if (!pos) continue;
        int i = pos - 1;
        if (!seen[i]) { seen[i] = 1; ++matched; }
        if (seen[i] == 1 && positive_counter(rows, 1)) { seen[i] = 2; ++positive; }
    }
    if (rc == SQLITE_DONE) {
        out->concept_matched = matched;
        out->concept_positive = positive;
    }
    sqlite3_finalize(rows);
}

static void recover_activity_times(collected_game_t *games, tv_snapshot_t *out,
                                   sqlite3 *db, const char *table, uint32_t fw) {
    out->activity_status = "not_needed";
    uint32_t uid = (uint32_t)strtoul(out->uid_hex, NULL, 16);
    /* The private field report has a restricted server schema. This gate
       must never decide who gets foreground timing or native recovery. */
    int probe = fw >= 0x01000000u && fw < 0x07000000u && uid && uid != 255 && uid != UINT32_MAX;
    int separate=play_clock_is_separate(uid);
    int count = out->library_count, candidates = 0, order[TV_MAX_LIBRARY];
    if (count < 0 || count > TV_MAX_LIBRARY) { out->activity_status = "read_error"; return; }
    if (separate) {
        // A different registered account on this local profile starts at
        // zero. Do not inherit the previous account's native or log totals.
        probe=0;
        out->unknown_times=count;
        out->scan_status=count ? "missing_playtime" : out->scan_status;
        for (int i=0;i<count;i++) games[i].playtime_sec=-1;
    }
    for (int i = 0; i < count; i++) {
        if (games[i].playtime_sec <= 0) ++candidates;
    }
    activity_title_t *targets = calloc(count ? (size_t)count : 1, sizeof(*targets));
    if (!targets) { out->activity_status = "read_error"; return; }
    activity_history_t *histories = calloc(count ? (size_t)count : 1, sizeof(*histories));
    if (!histories) { free(targets); out->activity_status = "read_error"; return; }
    for (int i = 0; i < count; i++) {
        order[i] = i;
        targets[i].title_id = games[i].title_id;
        targets[i].native_seconds = games[i].playtime_sec;
    }
    char *log_host_buf = (char *)malloc(PATH_MAX);
    const char *log_host = log_host_buf ? rootpath(ACTIVITY_DB_PATH, log_host_buf, PATH_MAX) : NULL;
    if (log_host) tv_sqlite_clear_mode(log_host);
    int log_count = probe ? count : play_clock_log_targets(uid,targets,count,order);
    const char *act_status = (!separate && count && log_host) ?
        activity_read_all(log_host, uid, targets, (size_t)log_count, (size_t)count, histories) : "not_needed";
    const char *status = !separate && log_count ? act_status : "not_needed";
    out->timer_revision=play_clock_revision(NULL);
    play_clock_reconcile_all(uid,targets,count,histories);
    activity_session_rec_t *spans=calloc(1024,sizeof(*spans));
    for (int i = 0; i < count; i++) {
        collected_game_t *g=&games[order[i]];
        const activity_title_t *t=&targets[i];
        /* Leave a working native title's calendar and last-played date alone. */
        if (spans && t->saved_history) {
            size_t n=play_clock_history(uid,t,spans,1024,&g->live);
            activity_merge_clock(&histories[i],spans,n);
            if (n && histories[i].n_sessions && (t->foreground_ms>=1000 || !t->seconds)) {
                time_t end=(time_t)(histories[i].sessions[0].end_ms/1000);
                struct tm tm;
                char iso[32];
                if (gmtime_r(&end,&tm) && strftime(iso,sizeof(iso),"%Y-%m-%dT%H:%M:%S.000Z",&tm) &&
                    strcmp(iso,g->last_played)>0) strcpy(g->last_played,iso);
            }
        }
        g->history=histories[i];
    }
    free(spans);
    free(histories);
    char stream[65];
    int established=0;
    json_buf_t upgrade={0};
    if (play_clock_stream(uid,stream,&established,&separate) && !jb_init(&upgrade,512,32768)) {
        jb_printf(&upgrade,"{\"stream\":\"%s\",\"established\":%s,\"history\":{",
                  stream,established ? "true":"false");
        int sent=0;
        for (int i=0;i<count;i++) {
            const activity_title_t *t=&targets[i];
            if (t->legacy_ms<1000) continue;
            if (sent++) jb_putc(&upgrade,',');
            jb_str(&upgrade,t->title_id);
            jb_printf(&upgrade,":%lld",(long long)(t->legacy_ms/1000));
        }
        jb_puts(&upgrade,"}}");
        if (upgrade.oom || upgrade.truncated) jb_free(&upgrade);
        else out->upgrade_json=upgrade.data;
    }
    json_buf_t counters = {0};
    if (!jb_init(&counters,512,32768)) {
        int sent = 0;
        jb_putc(&counters,'{');
        for (int i=0; i<count; i++) {
            const activity_title_t *t = &targets[i];
            if (!t->clock_ready && !t->foreground_ms) continue;
            if (sent++) jb_putc(&counters,',');
            jb_str(&counters,t->title_id);
            jb_printf(&counters,":%lld",(long long)(t->foreground_ms/1000));
        }
        jb_putc(&counters,'}');
        if (counters.oom || counters.truncated) jb_free(&counters);
        else out->clock_json = counters.data;
    }
    if (candidates || (!probe && log_count)) out->activity_status = status;
    for (int i = 0; i < out->library_count; i++) {
        collected_game_t *game = &games[order[i]];
        const activity_title_t *t = &targets[i];
        out->timer_seconds+=t->foreground_ms/1000;
        int64_t estimate = t->seconds > t->clock_seconds ? t->seconds : t->clock_seconds;
        if (game->playtime_sec > 0 && (!t->use_clock || estimate<=game->playtime_sec)) {
            ++out->timer_native;
            continue;
        }
        if (estimate <= 0 || estimate <= game->playtime_sec || estimate > 1000000000) continue;
        if (t->foreground_ms>=1000) ++out->timer_clock;
        else ++out->timer_log;
        if (game->playtime_sec < 0) --out->unknown_times;
        game->playtime_sec = estimate;
        game->estimated = 1;
        out->activity_games++;
        out->activity_sessions += t->sessions > t->clock_sessions ? t->sessions : t->clock_sessions;
    }
    if (probe && log_host) {
        out->time_fields = time_fields_collect(db, table, log_host, uid, fw, targets, count, status);
    }
    const char *rec_log_mode = log_host ? tv_sqlite_recorded_mode(log_host) : NULL;
    out->log_db_mode = rec_log_mode ? rec_log_mode : "not_needed";
    free(log_host_buf);
    if (out->activity_games) out->activity_status = "ok";
    if (out->activity_sessions > 30000) out->activity_sessions = 30000;
    if (!out->activity_games && !strcmp(out->activity_status,"ok")) out->activity_status = "no_matches";
    free(targets);
    if (out->activity_games && !out->unknown_times) out->scan_status = "estimated_playtime";
}

int collector_collect_profile(tv_snapshot_t *out, uint32_t fw) {
    memset(out, 0, sizeof(*out));
    out->app_db_mode = "unavailable";
    out->log_db_mode = "not_needed";
    if (collector_current_user(out->uid_hex) != 0) return -1;
    unsigned long user = strtoul(out->uid_hex, NULL, 16);
    snprintf(out->uid_dec, sizeof(out->uid_dec), "%010lu", user);
    read_username_dat(out->uid_hex, (int32_t)user, out->profile_name);
    out->captured_at = net_adjusted_time();

    char *path_buf = (char *)malloc(PATH_MAX);
    const char *app_db_host = path_buf ? rootpath(APP_DB_PATH, path_buf, PATH_MAX) : NULL;

    sqlite3 *db = NULL;
    if (!app_db_host || tv_sqlite_open_ro(app_db_host, &db, &out->app_db_mode) != SQLITE_OK) {
        if (db) { sqlite3_close(db); db = NULL; }
    }
    free(path_buf);

    collected_game_t *games = (collected_game_t *)calloc(MAX_COLLECT_GAMES, sizeof(collected_game_t));
    if (!games) {
        if (db) sqlite3_close(db);
        return -1;
    }
    ps4_notif_list_t notifs;
    ps4_notif_load_for_uid((uint32_t)user, &notifs);
    size_t n_games = 0;
    uint16_t by_title[1024] = {0};
    out->glt_positive = out->concept_matched = out->concept_positive = -1;

    char table[64] = {0};
    out->scan_status = db ? "no_user_table" : "database_unavailable";
    if (db && find_iconinfo_table(db, out->uid_dec, out->uid_hex, table) == 0) {
        out->scan_status = "read_error";
        const char *seconds_col = "NULL";
        const char *glt_col = "NULL";
        const char *dates[3] = {"NULL", "NULL", "NULL"};
        const char *opt[3] = {"lastPlayedDateOnConsole", "lastPlayedDate", "lastAccessTime"};
        char sql[640];
        snprintf(sql, sizeof(sql), "PRAGMA table_info(\"%s\")", table);
        sqlite3_stmt *cols = NULL;
        if (sqlite3_prepare_v2(db, sql, -1, &cols, NULL) == SQLITE_OK) {
            while (sqlite3_step(cols) == SQLITE_ROW) {
                const char *f = (const char *)sqlite3_column_text(cols, 1);
                if (f && !strcasecmp(f, "playedTimeOnConsole")) {
                    seconds_col = "playedTimeOnConsole";
                    out->native_column = 1;
                }
                if (f && !strcasecmp(f, "gltTotalPlayedTime")) {
                    glt_col = "gltTotalPlayedTime";
                    out->glt_positive = 0;
                }
                for (int i = 0; f && i < 3; i++) {
                    if (strcasecmp(f, opt[i]) == 0) dates[i] = opt[i];
                }
            }
            sqlite3_finalize(cols);
        }

        snprintf(sql, sizeof(sql),
                 "SELECT titleId,titleName,%s,"
                 "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                 "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                 "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),%s "
                 "FROM \"%s\" ORDER BY titleId LIMIT %d",
                 seconds_col, dates[0], dates[1], dates[2], glt_col, table, MAX_SCAN_ROWS);
        sqlite3_stmt *rows = NULL;
        if (sqlite3_prepare_v2(db, sql, -1, &rows, NULL) == SQLITE_OK) {
            int step;
            while ((step = sqlite3_step(rows)) == SQLITE_ROW && n_games < MAX_COLLECT_GAMES) {
                const char *tid = (const char *)sqlite3_column_text(rows, 0);
                const char *tname = (const char *)sqlite3_column_text(rows, 1);
                sqlite3_int64 secs = scan_duration(rows);
                if (!tid || !is_valid_title_id(tid) || !is_game_name_allowed(tname)) continue;

                uint16_t *slot = title_slot(by_title, 1024, games, game_id, tid, 1);
                if (*slot) continue;

                collected_game_t *g = &games[n_games];
                memset(g, 0, sizeof(*g));
                snprintf(g->title_id, sizeof(g->title_id), "%s", tid);
                for (char *p = g->title_id; *p; p++) *p = (char)toupper((unsigned char)*p);
                snprintf(g->name, sizeof(g->name), "%s", tname);
                trim_text(g->name);
                if (g->name[0] == '\0') continue;
                *slot = (uint16_t)++n_games;
                snprintf(g->platform, sizeof(g->platform), "%s", strncmp(g->title_id, "CUSA", 4) == 0 ? "ps4" : "ps5");
                g->playtime_sec = (long long)secs;
                if (secs < 0) out->unknown_times++;
                if (out->glt_positive >= 0 && positive_counter(rows, 6)) ++out->glt_positive;
                // Preserve the previous coalesce order, but distinguish an
                // access fallback from a recorded play date for support.
                out->date_sources[n_games-1] = '-';
                for (int j = 0; j < 3; j++) {
                    const char *lp = (const char *)sqlite3_column_text(rows, 3+j);
                    if (!is_valid_iso_utc(lp)) continue;
                    snprintf(g->last_played, sizeof(g->last_played), "%s", lp);
                    out->date_sources[n_games-1] = "CPA"[j];
                    if (j == 2) ++out->access_dates;
                    break;
                }
                g->has_cover = has_cover_for_title(g->title_id);
                if (find_npwr_for_title(g->title_id, g->npwr) == 0) {
                    int archive_cover = 0;
                    collect_trophies_for_npwr(out->uid_hex, g->npwr, g->platform, &notifs, &g->trophies,
                                               g->has_cover ? NULL : &archive_cover);
                    if (archive_cover) g->has_cover = 1;
                    if (g->trophies.supported) out->trophy_games_count++;
                }
            }
            if (step == SQLITE_DONE || n_games == MAX_COLLECT_GAMES) {
                out->library_count = (int)n_games;
                out->scan_status = !n_games ? "empty" : out->unknown_times ? "missing_playtime" : "ok";
            }
            sqlite3_finalize(rows);
        }
        if (out->library_count) probe_concept_times(db, table, games, out, by_title);
    }
    /* A progressing native counter is authoritative. Clock and log estimates
       overlap, so never add their totals or use them to invent new games. */
    recover_activity_times(games, out, db, table, fw);
    if (db) sqlite3_close(db);
    for (int i = 0; i < out->library_count; ++i) {
        if (games[i].playtime_sec == 0) ++out->zero_times;
    }

    /* Add any unbound PS5 trophy sets from /user/home/<uid>/trophy2/nobackup/data/ */
    char *dir_logical = (char *)malloc(PATH_MAX);
    char *dir_host = (char *)malloc(PATH_MAX);
    DIR *t2d = NULL;
    if (dir_logical && dir_host) {
        snprintf(dir_logical, PATH_MAX, "/user/home/%s/trophy2/nobackup/data", out->uid_hex);
        t2d = opendir(rootpath(dir_logical, dir_host, PATH_MAX));
    }
    if (t2d) {
        collect_unbound_ps5(t2d, out, games, &n_games, &notifs);
        closedir(t2d);
    }

    /* Bind any missing PS4 npwr links via trophy.img block 0x200 and add unbound PS4 trophy sets. */
    DIR *t1d = NULL;
    if (dir_logical && dir_host) {
        snprintf(dir_logical, PATH_MAX, "/user/home/%s/trophy/data", out->uid_hex);
        t1d = opendir(rootpath(dir_logical, dir_host, PATH_MAX));
    }
    if (t1d) {
        struct dirent *nde;
        while ((nde = readdir(t1d)) != NULL) {
            if (!is_valid_npwr(nde->d_name)) continue;
            int seen = 0;
            for (size_t i = 0; i < n_games; i++) {
                if (strcmp(games[i].npwr, nde->d_name) == 0) { seen = 1; break; }
            }
            if (seen) continue;
            trophy_set_t ts = {0};
            char linked_tid[16] = {0};
            ps4_read_trophy_set(out->uid_hex, nde->d_name, &notifs, &ts, linked_tid);
            if (!ts.supported) {
                trophy_set_free(&ts);
                continue;
            }
            int attached = 0;
            if (linked_tid[0] != '\0') {
                for (size_t i = 0; i < n_games; i++) {
                    if (strcmp(games[i].title_id, linked_tid) == 0 && games[i].npwr[0] == '\0') {
                        memcpy(games[i].npwr, nde->d_name, 13);
                        games[i].trophies = ts;
                        out->trophy_games_count++;
                        attached = 1;
                        break;
                    }
                }
            }
            if (attached) continue;
            if (n_games >= MAX_COLLECT_GAMES) {
                trophy_set_free(&ts);
                continue;
            }
            int any_earned = 0;
            for (size_t j = 0; j < ts.count; j++) {
                if (ts.items[j].earned) { any_earned = 1; break; }
            }
            const char *raw_name = (ts.set_name && ts.set_name[0] != '\0') ? ts.set_name : (any_earned ? nde->d_name : NULL);
            if (!raw_name || (raw_name != nde->d_name && !is_game_name_allowed(raw_name))) {
                trophy_set_free(&ts);
                continue;
            }
            collected_game_t *g = &games[n_games++];
            memset(g, 0, sizeof(*g));
            memcpy(g->title_id, nde->d_name, 13);
            memcpy(g->npwr, nde->d_name, 13);
            snprintf(g->name, sizeof(g->name), "%s", raw_name);
            trim_text(g->name);
            snprintf(g->platform, sizeof(g->platform), "ps4");
            g->trophy_only = 1;
            g->has_cover = 0;
            g->trophies = ts;
            out->trophy_games_count++;
        }
        closedir(t1d);
    }
    free(dir_logical);
    free(dir_host);

    /* Also collect any remaining legacy trophy sets present only in notification2.db. */
    for (size_t ni = 0; ni < notifs.count && n_games < MAX_COLLECT_GAMES; ni++) {
        const ps4_notif_item_t *n = &notifs.items[ni];
        if (!n->is_legacy || !is_valid_npwr(n->npwr)) continue;
        int seen = 0;
        for (size_t i = 0; i < n_games; i++) {
            if (strcmp(games[i].npwr, n->npwr) == 0) { seen = 1; break; }
        }
        if (seen) continue;
        trophy_set_t ts = {0};
        if (ps4_read_trophy_set(out->uid_hex, n->npwr, &notifs, &ts, NULL) != 0 || !ts.supported) {
            trophy_set_free(&ts);
            continue;
        }
        const char *raw_name = (ts.set_name && ts.set_name[0] != '\0') ? ts.set_name : n->npwr;
        if (raw_name != n->npwr && !is_game_name_allowed(raw_name)) {
            trophy_set_free(&ts);
            continue;
        }
        collected_game_t *g = &games[n_games++];
        memset(g, 0, sizeof(*g));
        snprintf(g->title_id, sizeof(g->title_id), "%s", n->npwr);
        snprintf(g->npwr, sizeof(g->npwr), "%s", n->npwr);
        snprintf(g->name, sizeof(g->name), "%s", raw_name);
        trim_text(g->name);
        snprintf(g->platform, sizeof(g->platform), "ps4");
        g->trophy_only = 1;
        g->trophies = ts;
        out->trophy_games_count++;
    }
    ps4_notif_free(&notifs);

    char captured_iso[32] = "2026-12-02T00:00:00.000Z";
    struct tm tm_cap;
    if (gmtime_r(&out->captured_at, &tm_cap)) {
        strftime(captured_iso, sizeof(captured_iso), "%Y-%m-%dT%H:%M:%S.000Z", &tm_cap);
    }

    json_buf_t prof = {0}, art = {0};
    size_t player_data_start = 0;
    int encoded = 0;
    for (int detail_mode = 2; detail_mode >= 0; detail_mode--) {
        out->live_offset=out->live_len=0;
        int include_details = (detail_mode == 2);
        size_t max_days = detail_mode == 2 ? 400u : (detail_mode == 1 ? 180u : 90u);
        size_t max_sess = detail_mode == 2 ? 250u : (detail_mode == 1 ? 50u : 0u);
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
            if (g->estimated) jb_puts(&prof, ",\"playtimeEstimated\":true");
            if (g->playtime_sec < 0) jb_puts(&prof, ",\"playtimeSec\":null,\"lastPlayed\":");
            else jb_printf(&prof, ",\"playtimeSec\":%lld,\"lastPlayed\":", g->playtime_sec);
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
            if (!g->trophy_only && g->history.n_days > 0 && max_days > 0) {
                size_t start_d = g->history.n_days > max_days ? g->history.n_days - max_days : 0;
                jb_puts(&prof, ",\"dailyPlaytime\":[");
                for (size_t di = start_d; di < g->history.n_days; di++) {
                    if (di > start_d) jb_putc(&prof, ',');
                    jb_puts(&prof, "{\"date\":");
                    jb_str(&prof, g->history.days[di].date);
                    jb_printf(&prof, ",\"seconds\":%d}", g->history.days[di].duration_sec);
                }
                jb_putc(&prof, ']');
            }
            if (!g->trophy_only && g->history.n_sessions > 0 && max_sess > 0) {
                size_t cnt_s = g->history.n_sessions > max_sess ? max_sess : g->history.n_sessions;
                jb_puts(&prof, ",\"sessions\":[");
                int first_s = 1;
                for (size_t si = 0; si < cnt_s; si++) {
                    const activity_session_rec_t *sr = &g->history.sessions[si];
                    time_t ssec = (time_t)(sr->start_ms / 1000LL);
                    time_t esec = (time_t)(sr->end_ms / 1000LL);
                    struct tm stm, etm;
                    if (!gmtime_r(&ssec, &stm) || !gmtime_r(&esec, &etm)) continue;
                    char s_base[24], e_base[24];
                    if (strftime(s_base, sizeof(s_base), "%Y-%m-%dT%H:%M:%S", &stm) == 0 ||
                        strftime(e_base, sizeof(e_base), "%Y-%m-%dT%H:%M:%S", &etm) == 0) continue;
                    int sms = (int)(sr->start_ms % 1000LL);
                    int ems = (int)(sr->end_ms % 1000LL);
                    if (sms < 0) sms = 0;
                    if (ems < 0) ems = 0;
                    size_t begin=prof.len;
                    if (!first_s) jb_putc(&prof, ',');
                    first_s = 0;
                    jb_printf(&prof,
                        "{\"start\":\"%s.%03dZ\","
                        "\"end\":\"%s.%03dZ\","
                        "\"durationSec\":%d}",
                        s_base, sms, e_base, ems, sr->duration_sec);
                    /* Only the open tail can grow. Keep it on the local TV,
                       but send a session to the cloud only once it closes. */
                    if (g->live.end_ms && sr->end_ms==g->live.end_ms &&
                        sr->start_ms>=g->live.start_ms) {
                        out->live_offset=begin;
                        out->live_len=prof.len-begin;
                    }
                }
                jb_putc(&prof, ']');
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
        ps5stats_log("collector: payload exceeded budget (mode=%d), %s",
                     detail_mode, detail_mode > 0 ? "retrying compact mode" : "aborting");
        jb_free(&prof);
        jb_free(&art);
    }

    if (encoded && n_games) {
        out->cover_bindings = calloc(n_games, sizeof(*out->cover_bindings));
        if (!out->cover_bindings) {
            jb_free(&prof);
            jb_free(&art);
            encoded = 0;
        }
    }
    for (size_t i = 0; i < n_games; i++) {
        const collected_game_t *g = &games[i];
        if (encoded && !g->trophy_only && g->npwr[0] && !strcmp(g->platform, "ps5")) {
            tv_cover_binding_t *ref = &out->cover_bindings[out->cover_binding_count++];
            memcpy(ref->title_id, g->title_id, sizeof(ref->title_id));
            memcpy(ref->npwr, g->npwr, sizeof(ref->npwr));
        }
        trophy_set_free(&games[i].trophies);
        activity_history_free(&games[i].history, 1);
    }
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
    br_sha256_update(&hctx,&out->live_len,sizeof(out->live_len));
    if (out->clock_json) br_sha256_update(&hctx,out->clock_json,strlen(out->clock_json));
    if (out->upgrade_json) br_sha256_update(&hctx,out->upgrade_json,strlen(out->upgrade_json));
    br_sha256_out(&hctx, out->sha256);

    ps5stats_log("collector: scan=%s app_db=%s log_db=%s games=%d unknown=%d zero=%d activity=%s glt_pos=%d concept_pos=%d trophy_sets=%d json=%zu",
                 out->scan_status ? out->scan_status : "-",
                 out->app_db_mode ? out->app_db_mode : "-",
                 out->log_db_mode ? out->log_db_mode : "-",
                 out->library_count, out->unknown_times, out->zero_times,
                 out->activity_status ? out->activity_status : "-",
                 out->glt_positive, out->concept_positive,
                 out->trophy_games_count, out->profile_len);
    return 0;
}
