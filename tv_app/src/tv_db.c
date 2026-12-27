#include "tv_db.h"

#include <ctype.h>
#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

typedef struct {
    char raw_path[PATH_MAX];
    char sidecar[PATH_MAX + 16];
    char uri[PATH_MAX + 64];
} tv_db_paths_t;

typedef struct {
    int used;
    char raw_path[PATH_MAX];
    const char *mode;
} tv_db_mode_slot_t;

static pthread_mutex_t g_mode_mu = PTHREAD_MUTEX_INITIALIZER;
static tv_db_mode_slot_t g_mode_slots[8];
static size_t g_mode_next = 0;

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void extract_raw_path(const char *path_or_uri, char out[PATH_MAX]) {
    out[0] = '\0';
    if (!path_or_uri || !path_or_uri[0]) return;
    if (strncmp(path_or_uri, "file:", 5) == 0) {
        const char *p = path_or_uri + 5;
        const char *q = strchr(p, '?');
        const char *end = q ? q : p + strlen(p);
        size_t w = 0;
        while (p < end && w + 1 < PATH_MAX) {
            if (*p == '%' && p + 2 < end) {
                int hi = hex_val(p[1]);
                int lo = hex_val(p[2]);
                if (hi >= 0 && lo >= 0) {
                    out[w++] = (char)((hi << 4) | lo);
                    p += 3;
                    continue;
                }
            }
            out[w++] = *p++;
        }
        out[w] = '\0';
        return;
    }
    snprintf(out, PATH_MAX, "%s", path_or_uri);
}

static void record_mode(const char *raw_path, const char *mode) {
    if (!raw_path || !raw_path[0]) return;
    pthread_mutex_lock(&g_mode_mu);
    for (size_t i = 0; i < sizeof(g_mode_slots) / sizeof(g_mode_slots[0]); i++) {
        if (g_mode_slots[i].used && strcmp(g_mode_slots[i].raw_path, raw_path) == 0) {
            g_mode_slots[i].mode = mode;
            pthread_mutex_unlock(&g_mode_mu);
            return;
        }
    }
    size_t idx = g_mode_next % (sizeof(g_mode_slots) / sizeof(g_mode_slots[0]));
    g_mode_next++;
    g_mode_slots[idx].used = 1;
    snprintf(g_mode_slots[idx].raw_path, sizeof(g_mode_slots[idx].raw_path), "%s", raw_path);
    g_mode_slots[idx].mode = mode;
    pthread_mutex_unlock(&g_mode_mu);
}

void tv_sqlite_clear_mode(const char *path_or_uri) {
    char *raw_path = (char *)malloc(PATH_MAX);
    if (!raw_path) return;
    extract_raw_path(path_or_uri, raw_path);
    if (raw_path[0]) {
        pthread_mutex_lock(&g_mode_mu);
        for (size_t i = 0; i < sizeof(g_mode_slots) / sizeof(g_mode_slots[0]); i++) {
            if (g_mode_slots[i].used && strcmp(g_mode_slots[i].raw_path, raw_path) == 0) {
                g_mode_slots[i].used = 0;
                g_mode_slots[i].mode = NULL;
            }
        }
        pthread_mutex_unlock(&g_mode_mu);
    }
    free(raw_path);
}

const char *tv_sqlite_recorded_mode(const char *path_or_uri) {
    char *raw_path = (char *)malloc(PATH_MAX);
    if (!raw_path) return NULL;
    extract_raw_path(path_or_uri, raw_path);
    const char *mode = NULL;
    if (raw_path[0]) {
        pthread_mutex_lock(&g_mode_mu);
        for (size_t i = 0; i < sizeof(g_mode_slots) / sizeof(g_mode_slots[0]); i++) {
            if (g_mode_slots[i].used && strcmp(g_mode_slots[i].raw_path, raw_path) == 0) {
                mode = g_mode_slots[i].mode;
                break;
            }
        }
        pthread_mutex_unlock(&g_mode_mu);
    }
    free(raw_path);
    return mode;
}

static void build_immutable_file_uri(const char *raw_path, char out[PATH_MAX + 64]) {
    size_t w = 0;
    const char *prefix = "file:";
    size_t cap = PATH_MAX + 64;
    for (const char *p = prefix; *p && w + 1 < cap; p++) out[w++] = *p;
    for (const char *p = raw_path; *p; p++) {
        if (*p == '%' || *p == '?' || *p == '#') {
            if (w + 3 >= cap) break;
            static const char hex[] = "0123456789ABCDEF";
            unsigned char c = (unsigned char)*p;
            out[w++] = '%';
            out[w++] = hex[(c >> 4) & 0xf];
            out[w++] = hex[c & 0xf];
        } else {
            if (w + 1 >= cap) break;
            out[w++] = *p;
        }
    }
    const char *suffix = "?immutable=1&mode=ro";
    for (const char *p = suffix; *p && w + 1 < cap; p++) out[w++] = *p;
    out[w] = '\0';
}

int tv_sqlite_open_ro(const char *path_or_uri, sqlite3 **out_db, const char **out_mode) {
    if (out_db) *out_db = NULL;
    if (out_mode) *out_mode = "unavailable";
    if (!out_db) return SQLITE_MISUSE;

    tv_db_paths_t *p = (tv_db_paths_t *)calloc(1, sizeof(*p));
    if (!p) return SQLITE_NOMEM;

    extract_raw_path(path_or_uri, p->raw_path);
    if (!p->raw_path[0]) {
        free(p);
        return SQLITE_CANTOPEN;
    }

    struct stat db_st;
    if (stat(p->raw_path, &db_st) != 0 || !S_ISREG(db_st.st_mode)) {
        record_mode(p->raw_path, "unavailable");
        free(p);
        return SQLITE_CANTOPEN;
    }

    struct stat wst, jst;
    int has_live_wal = 0;
    int has_live_jrn = 0;
    if (snprintf(p->sidecar, sizeof(p->sidecar), "%s-wal", p->raw_path) < (int)sizeof(p->sidecar) &&
        stat(p->sidecar, &wst) == 0 && wst.st_size > 0) {
        has_live_wal = 1;
    }
    if (snprintf(p->sidecar, sizeof(p->sidecar), "%s-journal", p->raw_path) < (int)sizeof(p->sidecar) &&
        stat(p->sidecar, &jst) == 0 && jst.st_size > 0) {
        has_live_jrn = 1;
    }

    if (has_live_wal || has_live_jrn) {
        sqlite3 *db = NULL;
        if (sqlite3_open_v2(p->raw_path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, NULL) == SQLITE_OK && db) {
            sqlite3_busy_timeout(db, 1500);
            if (sqlite3_exec(db, "PRAGMA query_only=1", NULL, NULL, NULL) == SQLITE_OK) {
                sqlite3_stmt *probe = NULL;
                if (sqlite3_prepare_v2(db, "SELECT 1 FROM sqlite_master LIMIT 1", -1, &probe, NULL) == SQLITE_OK) {
                    int step = sqlite3_step(probe);
                    sqlite3_finalize(probe);
                    if (step == SQLITE_ROW || step == SQLITE_DONE) {
                        *out_db = db;
                        if (out_mode) *out_mode = "live";
                        record_mode(p->raw_path, "live");
                        free(p);
                        return SQLITE_OK;
                    }
                }
            }
        }
        if (db) sqlite3_close(db);
    }

    build_immutable_file_uri(p->raw_path, p->uri);
    sqlite3 *imm = NULL;
    int rc = sqlite3_open_v2(p->uri, &imm, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX, NULL);
    if (rc == SQLITE_OK && imm) {
        *out_db = imm;
        if (out_mode) *out_mode = "immutable";
        record_mode(p->raw_path, "immutable");
        free(p);
        return SQLITE_OK;
    }
    if (imm) sqlite3_close(imm);
    record_mode(p->raw_path, "unavailable");
    free(p);
    return rc == SQLITE_OK ? SQLITE_CANTOPEN : rc;
}
