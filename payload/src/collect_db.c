#include "collect_db.h"
#include "json.h"
#include "sqlite3.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>

#define APP_DB_PATH        "/system_data/priv/mms/app.db"
#define SL2_LOG_DB_PATH    "/system_data/priv/system_logger2/nobackup/database/sl2_log.db"
#define APP_DB_ROW_CAP     5000
#define SESSIONS_ROW_CAP   50000
#define DB_TIMEOUT_SEC     25

void title_registry_init(title_registry_t *tr) {
    memset(tr, 0, sizeof(*tr));
}

void title_registry_free(title_registry_t *tr) {
    if (!tr) return;
    free(tr->items);
    memset(tr, 0, sizeof(*tr));
}

void title_registry_add(title_registry_t *tr, const char *title_id, const char *last_played_iso, int from_app_db) {
    if (!tr || !title_id || title_id[0] == '\0') return;
    if (strncasecmp(title_id, "NPXS", 4) == 0) return;

    for (size_t i = 0; i < tr->count; i++) {
        if (strcasecmp(tr->items[i].title_id, title_id) == 0) {
            if (from_app_db) tr->items[i].from_app_db = 1;
            if (last_played_iso && last_played_iso[0] != '\0') {
                if (tr->items[i].last_played_iso[0] == '\0' ||
                    strcmp(last_played_iso, tr->items[i].last_played_iso) > 0) {
                    snprintf(tr->items[i].last_played_iso, sizeof(tr->items[i].last_played_iso), "%s", last_played_iso);
                }
            }
            return;
        }
    }

    if (tr->count == tr->cap) {
        size_t nc = tr->cap ? tr->cap * 2 : 32;
        title_entry_t *p = (title_entry_t *)realloc(tr->items, nc * sizeof(*p));
        if (!p) return;
        tr->items = p;
        tr->cap = nc;
    }
    title_entry_t *e = &tr->items[tr->count++];
    memset(e, 0, sizeof(*e));
    snprintf(e->title_id, sizeof(e->title_id), "%s", title_id);
    if (last_played_iso && last_played_iso[0] != '\0') {
        snprintf(e->last_played_iso, sizeof(e->last_played_iso), "%s", last_played_iso);
    }
    e->from_app_db = from_app_db ? 1 : 0;
}

const char *title_registry_last_played(const title_registry_t *tr, const char *title_id) {
    if (!tr || !title_id) return "";
    for (size_t i = 0; i < tr->count; i++) {
        if (strcasecmp(tr->items[i].title_id, title_id) == 0) {
            return tr->items[i].last_played_iso;
        }
    }
    return "";
}

typedef struct progress_ctx {
    struct timespec deadline;
    int timed_out;
} progress_ctx_t;

static struct timespec now_mono(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        ts.tv_sec = time(NULL);
        ts.tv_nsec = 0;
    }
    return ts;
}

static void reset_deadline(progress_ctx_t *ctx, int seconds) {
    ctx->deadline = now_mono();
    ctx->deadline.tv_sec += seconds;
    ctx->timed_out = 0;
}

static int query_progress_cb(void *arg) {
    progress_ctx_t *ctx = (progress_ctx_t *)arg;
    struct timespec now = now_mono();
    if (now.tv_sec > ctx->deadline.tv_sec ||
        (now.tv_sec == ctx->deadline.tv_sec && now.tv_nsec >= ctx->deadline.tv_nsec)) {
        ctx->timed_out = 1;
        return 1;
    }
    return 0;
}

static void build_immutable_uri(const char *host_path, char *uri, size_t uri_len) {
    size_t pos = 0;
    const char *prefix = "file:";
    const char *suffix = "?immutable=1&mode=ro";
    size_t plen = strlen(prefix);
    size_t slen = strlen(suffix);
    if (uri_len <= plen + slen + 1) {
        if (uri_len > 0) uri[0] = '\0';
        return;
    }
    memcpy(uri, prefix, plen);
    pos = plen;
    for (const char *p = host_path; *p && pos + slen + 4 < uri_len; p++) {
        if (*p == '?' || *p == '#' || *p == '%') {
            int w = snprintf(uri + pos, uri_len - pos - slen, "%%%02X", (unsigned char)*p);
            if (w > 0) pos += (size_t)w;
        } else {
            uri[pos++] = *p;
        }
    }
    memcpy(uri + pos, suffix, slen + 1);
}

int ps5stats_open_readonly_db(const char *host_path, sqlite3 **db) {
    char uri[3 * PATH_MAX + 32];
    build_immutable_uri(host_path, uri, sizeof(uri));
    int rc = sqlite3_open_v2(uri, db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX, NULL);
    if (rc != SQLITE_OK) return rc;
    return sqlite3_exec(*db, "PRAGMA query_only=1;", NULL, NULL, NULL);
}

static void quote_ident(const char *ident, char *out, size_t out_len) {
    size_t pos = 0;
    if (out_len < 3) {
        if (out_len > 0) out[0] = '\0';
        return;
    }
    out[pos++] = '"';
    for (const char *p = ident ? ident : ""; *p && pos + 3 < out_len; p++) {
        if (*p == '"') {
            out[pos++] = '"';
            out[pos++] = '"';
        } else {
            out[pos++] = *p;
        }
    }
    out[pos++] = '"';
    out[pos] = '\0';
}

static sqlite3 *open_db_ro(
    const char *logical_path,
    progress_ctx_t *pctx,
    struct stat *out_st,
    char *err_buf,
    size_t err_cap,
    ps5stats_error_list_t *errors
) {
    err_buf[0] = '\0';
    char host_buf[PATH_MAX];
    const char *host_path = rootpath(logical_path, host_buf, sizeof(host_buf));

    if (lstat(host_path, out_st) != 0) {
        int err = errno;
        snprintf(err_buf, err_cap, "%s", strerror(err));
        error_list_add(errors, logical_path, err_buf, err);
        return NULL;
    }

    sqlite3 *db = NULL;
    int rc = ps5stats_open_readonly_db(host_path, &db);
    if (rc != SQLITE_OK || !db) {
        const char *msg = db ? sqlite3_errmsg(db) : sqlite3_errstr(rc);
        snprintf(err_buf, err_cap, "%s", msg ? msg : "failed to open read-only database");
        error_list_add(errors, logical_path, err_buf, rc);
        if (db) sqlite3_close(db);
        return NULL;
    }

    sqlite3_busy_timeout(db, 3000);
    reset_deadline(pctx, DB_TIMEOUT_SEC);
    sqlite3_progress_handler(db, 10000, query_progress_cb, pctx);

    return db;
}

static void write_col_val(json_buf_t *jb, sqlite3_stmt *stmt, int col) {
    int ctype = sqlite3_column_type(stmt, col);
    switch (ctype) {
        case SQLITE_NULL:
            jb_null(jb);
            break;
        case SQLITE_INTEGER:
            jb_int(jb, (long long)sqlite3_column_int64(stmt, col));
            break;
        case SQLITE_FLOAT:
            jb_printf(jb, "%.15g", sqlite3_column_double(stmt, col));
            break;
        case SQLITE_TEXT: {
            const char *txt = (const char *)sqlite3_column_text(stmt, col);
            jb_str(jb, txt ? txt : "");
            break;
        }
        case SQLITE_BLOB: {
            int blen = sqlite3_column_bytes(stmt, col);
            char bdesc[64];
            snprintf(bdesc, sizeof(bdesc), "[blob %d bytes]", blen);
            jb_str(jb, bdesc);
            break;
        }
        default:
            jb_null(jb);
            break;
    }
}

static int want_app_db_table(const char *name) {
    if (!name) return 0;
    if (strcasecmp(name, "tbl_contentinfo") == 0) return 1;
    if (strncasecmp(name, "tbl_iconinfo_", 13) == 0) return 1;
    if (strncasecmp(name, "tbl_concepticoninfo_", 20) == 0) return 1;
    if (strcasecmp(name, "tbl_conceptmetadata") == 0) return 1;
    return 0;
}

int collect_app_db(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    title_registry_t *titles,
    ps5stats_error_list_t *errors
) {
    struct stat st;
    memset(&st, 0, sizeof(st));
    char err_buf[256] = {0};
    progress_ctx_t pctx;
    sqlite3 *db = open_db_ro(APP_DB_PATH, &pctx, &st, err_buf, sizeof(err_buf), errors);
    if (!db) {
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          0, 0, "error", err_buf, NULL);
        return -1;
    }

    char **tbls = NULL;
    size_t tbl_count = 0, tbl_cap = 0;

    reset_deadline(&pctx, DB_TIMEOUT_SEC);
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name", -1, &stmt, NULL);
    if (rc != SQLITE_OK) {
        snprintf(err_buf, sizeof(err_buf), "%s", sqlite3_errmsg(db));
        error_list_add(errors, APP_DB_PATH, err_buf, rc);
        sqlite3_close(db);
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          (long long)st.st_size, (long long)st.st_mtime, "error", err_buf, NULL);
        return -1;
    }
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        const char *name = (const char *)sqlite3_column_text(stmt, 0);
        if (want_app_db_table(name)) {
            if (tbl_count == tbl_cap) {
                size_t nc = tbl_cap ? tbl_cap * 2 : 8;
                char **p = (char **)realloc(tbls, nc * sizeof(char *));
                if (p) { tbls = p; tbl_cap = nc; }
            }
            if (tbl_count < tbl_cap) {
                char *dup = strdup(name);
                if (dup) tbls[tbl_count++] = dup;
            }
        }
    }
    sqlite3_finalize(stmt);

    json_buf_t jb;
    if (jb_init(&jb, 65536, 16u * 1024u * 1024u) != 0) {
        for (size_t i = 0; i < tbl_count; i++) free(tbls[i]);
        free(tbls);
        sqlite3_close(db);
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          0, 0, "error", "oom", NULL);
        return -1;
    }

    jb_puts(&jb, "{\"tables\":{");
    int first_tbl = 1;
    for (size_t t = 0; t < tbl_count; t++) {
        char qtbl[256];
        quote_ident(tbls[t], qtbl, sizeof(qtbl));
        char sql[320];
        snprintf(sql, sizeof(sql), "SELECT * FROM %s LIMIT %d", qtbl, APP_DB_ROW_CAP);

        reset_deadline(&pctx, DB_TIMEOUT_SEC);
        sqlite3_stmt *rstmt = NULL;
        rc = sqlite3_prepare_v2(db, sql, -1, &rstmt, NULL);
        if (rc != SQLITE_OK) {
            error_list_add(errors, APP_DB_PATH, sqlite3_errmsg(db), rc);
            continue;
        }

        jb_key(&jb, &first_tbl, tbls[t]);
        jb_putc(&jb, '[');

        int ncols = sqlite3_column_count(rstmt);
        int col_title = -1;
        int col_primary_title = -1;
        int col_lp1 = -1;
        int col_lp2 = -1;
        int col_lp3 = -1;
        for (int c = 0; c < ncols; c++) {
            const char *cn = sqlite3_column_name(rstmt, c);
            if (!cn) continue;
            if (strcasecmp(cn, "titleId") == 0) col_title = c;
            else if (strcasecmp(cn, "primaryTitleId") == 0) col_primary_title = c;
            else if (strcasecmp(cn, "lastPlayedDateOnConsole") == 0) col_lp1 = c;
            else if (strcasecmp(cn, "lastPlayedDate") == 0) col_lp2 = c;
            else if (strcasecmp(cn, "lastAccessTime") == 0) col_lp3 = c;
        }

        int first_row = 1;
        while ((rc = sqlite3_step(rstmt)) == SQLITE_ROW) {
            if (jb_near_limit(&jb, 4096)) break;
            jb_comma(&jb, &first_row);
            jb_putc(&jb, '{');
            int first_col = 1;
            for (int c = 0; c < ncols; c++) {
                const char *cn = sqlite3_column_name(rstmt, c);
                if (!cn) continue;
                jb_key(&jb, &first_col, cn);
                write_col_val(&jb, rstmt, c);
            }
            jb_putc(&jb, '}');

            if (titles) {
                const char *tid = NULL;
                if (col_title >= 0) tid = (const char *)sqlite3_column_text(rstmt, col_title);
                else if (col_primary_title >= 0) tid = (const char *)sqlite3_column_text(rstmt, col_primary_title);
                if (tid && tid[0] != '\0') {
                    const char *lp = NULL;
                    if (col_lp1 >= 0) lp = (const char *)sqlite3_column_text(rstmt, col_lp1);
                    if ((!lp || !lp[0]) && col_lp2 >= 0) lp = (const char *)sqlite3_column_text(rstmt, col_lp2);
                    if ((!lp || !lp[0]) && col_lp3 >= 0) lp = (const char *)sqlite3_column_text(rstmt, col_lp3);
                    title_registry_add(titles, tid, lp, 1);
                }
            }
        }
        if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
            error_list_add(errors, APP_DB_PATH, sqlite3_errmsg(db), rc);
        }
        sqlite3_finalize(rstmt);
        jb_putc(&jb, ']');
    }
    jb_puts(&jb, "}}\n");

    for (size_t i = 0; i < tbl_count; i++) free(tbls[i]);
    free(tbls);
    sqlite3_close(db);

    if (jb.oom || jb.truncated) {
        jb_free(&jb);
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          0, 0, "error", "app_db_json_overflow", NULL);
        return -1;
    }

    obj_chunk_list_t chunks;
    char ship_err[256] = {0};
    int s_rc = objects_ship_buffer(cfg, sc, jb.data, jb.len, &chunks, &m->stats, ship_err, sizeof(ship_err));
    if (s_rc == OBJ_OK) {
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          (long long)jb.len, (long long)st.st_mtime, "ok", NULL, &chunks);
    } else {
        error_list_add(errors, "virtual:app_db.json", ship_err, s_rc);
        manifest_add_file(m, "virtual:app_db.json", "app_db_rows", NULL, NULL, NULL, NULL,
                          (long long)jb.len, (long long)st.st_mtime, "error", ship_err, NULL);
    }
    chunk_list_free(&chunks);
    jb_free(&jb);
    return (s_rc == OBJ_OK) ? 0 : -1;
}

int collect_sessions(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    ps5stats_error_list_t *errors
) {
    struct stat st;
    memset(&st, 0, sizeof(st));
    char err_buf[256] = {0};
    progress_ctx_t pctx;
    sqlite3 *db = open_db_ro(SL2_LOG_DB_PATH, &pctx, &st, err_buf, sizeof(err_buf), errors);
    if (!db) {
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          0, 0, "error", err_buf, NULL);
        return -1;
    }

    /* Detect record_id vs fallback id/rowid column */
    int has_record_id = 0;
    int has_id = 0;
    sqlite3_stmt *cstmt = NULL;
    reset_deadline(&pctx, DB_TIMEOUT_SEC);
    if (sqlite3_prepare_v2(db, "PRAGMA table_info(\"tbl_log\")", -1, &cstmt, NULL) == SQLITE_OK) {
        while (sqlite3_step(cstmt) == SQLITE_ROW) {
            const char *cname = (const char *)sqlite3_column_text(cstmt, 1);
            if (cname && strcasecmp(cname, "record_id") == 0) has_record_id = 1;
            if (cname && strcasecmp(cname, "id") == 0) has_id = 1;
        }
        sqlite3_finalize(cstmt);
    }

    const char *id_col = has_record_id ? "record_id" : (has_id ? "id" : "rowid");
    char sql[512];
    snprintf(sql, sizeof(sql),
             "SELECT %s, event_id, created_date, log FROM tbl_log "
             "WHERE event_id IN ('ApplicationSessionStart','ApplicationSessionEnd','ApplicationSessionEndBi','ApplicationSessionCrash') "
             "ORDER BY %s DESC LIMIT %d",
             id_col, id_col, SESSIONS_ROW_CAP);

    reset_deadline(&pctx, DB_TIMEOUT_SEC);
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) {
        snprintf(err_buf, sizeof(err_buf), "%s", sqlite3_errmsg(db));
        error_list_add(errors, SL2_LOG_DB_PATH, err_buf, rc);
        sqlite3_close(db);
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          (long long)st.st_size, (long long)st.st_mtime, "error", err_buf, NULL);
        return -1;
    }

    json_buf_t jb;
    if (jb_init(&jb, 65536, 32u * 1024u * 1024u) != 0) {
        sqlite3_finalize(stmt);
        sqlite3_close(db);
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          0, 0, "error", "oom", NULL);
        return -1;
    }

    jb_puts(&jb, "{\"rows\":[");
    int first_row = 1;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (jb_near_limit(&jb, 8192)) break;
        jb_comma(&jb, &first_row);
        jb_puts(&jb, "{\"record_id\":");
        write_col_val(&jb, stmt, 0);
        jb_puts(&jb, ",\"event_id\":");
        write_col_val(&jb, stmt, 1);
        jb_puts(&jb, ",\"created_date\":");
        write_col_val(&jb, stmt, 2);
        jb_puts(&jb, ",\"log\":");
        write_col_val(&jb, stmt, 3);
        jb_putc(&jb, '}');
    }
    if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
        error_list_add(errors, SL2_LOG_DB_PATH, sqlite3_errmsg(db), rc);
    }
    sqlite3_finalize(stmt);
    sqlite3_close(db);

    jb_puts(&jb, "]}\n");
    if (jb.oom || jb.truncated) {
        jb_free(&jb);
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          0, 0, "error", "sessions_json_overflow", NULL);
        return -1;
    }

    obj_chunk_list_t chunks;
    char ship_err[256] = {0};
    int s_rc = objects_ship_buffer(cfg, sc, jb.data, jb.len, &chunks, &m->stats, ship_err, sizeof(ship_err));
    if (s_rc == OBJ_OK) {
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          (long long)jb.len, (long long)st.st_mtime, "ok", NULL, &chunks);
    } else {
        error_list_add(errors, "virtual:sessions.json", ship_err, s_rc);
        manifest_add_file(m, "virtual:sessions.json", "sessions", NULL, NULL, NULL, NULL,
                          (long long)jb.len, (long long)st.st_mtime, "error", ship_err, NULL);
    }
    chunk_list_free(&chunks);
    jb_free(&jb);
    return (s_rc == OBJ_OK) ? 0 : -1;
}
