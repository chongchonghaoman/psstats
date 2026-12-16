#include "time_fields.h"
#include "tv_app.h"
#include "bearssl_hash.h"
#include "json.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

/* The schema varies across firmware releases. Only database identifiers and
   typed observations pass this boundary. Never serialize SELECT * or log JSON. */
#define MAX_COLUMNS 96
#define MAX_ROWS 30000
#define MAX_BYTES (192 * 1024)
#define MAX_EVENTS_FIELDS 32

typedef struct {
    json_buf_t json;
    activity_title_t *games;
    int count, columns, limited;
    uint32_t uid;
    struct timespec deadline;
} probe_t;

static int expired(void *arg) {
    probe_t *p = arg;
    struct timespec now;
    return clock_gettime(CLOCK_MONOTONIC, &now) ||
           now.tv_sec > p->deadline.tv_sec ||
           (now.tv_sec == p->deadline.tv_sec && now.tv_nsec >= p->deadline.tv_nsec);
}

static int order_title(const void *l, const void *r) {
    return strcmp(((const activity_title_t *)l)->title_id, ((const activity_title_t *)r)->title_id);
}

static int game_index(const probe_t *p, sqlite3_stmt *s, int col) {
    const char *id = (const char *)sqlite3_column_text(s, col);
    if (!id || sqlite3_column_bytes(s, col) > 15 || strlen(id) != (size_t)sqlite3_column_bytes(s, col)) return -1;
    int low = 0, high = p->count;
    while (low < high) {
        int i = (low + high) / 2, cmp = strcasecmp(id, p->games[i].title_id);
        if (!cmp) return i;
        if (cmp < 0) high = i; else low = i + 1;
    }
    return -1;
}

static int contains(const char *name, const char *const *list) {
    for (int i = 0; list[i]; ++i) if (strstr(name, list[i])) return 1;
    return 0;
}

/* Mirror the positive and negative filters in server/lib/timeFields.js. */
static int identifier(const char *s, char normal[64]) {
    static const char *const blocked[] = {"user","account","owner","password","name","token","secret",
        "credential","email","address","serial","url","path","file","device","license","message",
        "purchase","install","network","cookie","auth","key","uuid","profile","ipaddr",NULL};
    if (!s || strlen(s) > 63 || !isalpha((unsigned char)s[strspn(s,"_")])) return 0;
    int len = 0, digits = 0;
    for (; *s; ++s) {
        unsigned char c = (unsigned char)*s;
        if (c == '_') continue;
        if (c > 127 || !isalnum(c)) return 0;
        digits = isdigit(c) ? digits + 1 : 0;
        if (digits >= 5) return 0;
        normal[len++] = (char)tolower(c);
    }
    normal[len] = 0;
    return !strcmp(normal,"usercontrolleractivetime") ||
           (!contains(normal, blocked) && !(len >= 2 && !strcmp(normal + len - 2, "id")));
}

static int time_field(const char *s) {
    static const char *const direct[] = {"duration","elapsed","runtime","playtime","playedtime",
        "playdate","dateplayed","fgtime","bgtime","activetime","foregroundtime","backgroundtime",
        "usagetime","totaltime","accumulatedtime","accumtime","runningtime","lastaccess",
        "lastinteract","timeplayed","timespent","timeingame","firstplayed","lastplayed","sessiontime",
        "playcount","timesplayed","playlength","playseconds","playminutes","playhours","playticks",
        "starttime","endtime","startdate","enddate","launchtime","launchcount","gametime",
        "timeused","lastuse","lastlaunch","lastsession","cumulativeuse","playperiod","playfrequency",NULL};
    static const char *const subject[] = {"play","game","session","active","activity","usage","running",
        "launch","foreground","background","cumulative","accum","total","access","interact","resume","suspend",NULL};
    static const char *const unit[] = {"time","duration","sec","min","hour","day","tick","date",
        "count","start","end","length","elapsed","stamp","index","millis","ms",NULL};
    char key[64];
    if (!identifier(s, key)) return 0;
    return contains(key, direct) || (contains(key, subject) && contains(key, unit)) ||
           !strcmp(key,"usetime") || !strcmp(key,"uptime");
}

static const char *affinity(const char *type) {
    if (!type || !*type) return "unknown";
    char s[64];
    snprintf(s, sizeof(s), "%.63s", type);
    for (char *c = s; *c; c++) *c = (char)tolower((unsigned char)*c);
    if (strstr(s,"int")) return "integer";
    if (strstr(s,"char") || strstr(s,"text") || strstr(s,"clob")) return "text";
    if (strstr(s,"real") || strstr(s,"floa") || strstr(s,"doub")) return "real";
    if (strstr(s,"blob")) return "blob";
    if (strstr(s,"date") || strstr(s,"time")) return "date";
    return "numeric";
}

/* Do not coerce a NULL, text junk or a missing join into a genuine zero.
   Retain decimal digits as strings, including counters beyond JS safe integers. */
static void observation(sqlite3_stmt *st, char out[36]) {
    int type = sqlite3_column_type(st, 1);
    strcpy(out, "?");
    if (type == SQLITE_NULL) { out[0] = 0; return; }
    if (type == SQLITE_BLOB || sqlite3_column_bytes(st, 1) > 32) return;
    const char *s = (const char *)sqlite3_column_text(st, 1);
    int n = sqlite3_column_bytes(st, 1);
    if (!s || n < 1 || n > 32 || strlen(s) != (size_t)n) return;
    const char *v = s + (*s == '-' || *s == '+');
    size_t digits = strspn(v, "0123456789");
    if (digits && digits <= 20) {
        v += digits;
        if (*v == '.' && v[1]) v += 1 + strspn(v + 1, "0123456789");
        if ((*v == 'e' || *v == 'E') && v[1]) {
            ++v;
            if (*v == '-' || *v == '+') ++v;
            size_t e = strspn(v, "0123456789");
            if (!e || e > 3) return;
            v += e;
        }
        if (!*v) { memcpy(out, s, (size_t)n + 1); return; }
    }
    if (n < 10 || s[4] != '-' || s[7] != '-' || strspn(s,"0123456789") != 4 ||
        strspn(s+5,"0123456789") != 2 || strspn(s+8,"0123456789") != 2) return;
    if (n > 10 && ((s[10] != 'T' && s[10] != ' ') || n < 16 ||
        strspn(s+11,"0123456789:.+-Z") != (size_t)n-11)) return;
    memcpy(out, s, (size_t)n + 1);
}

static int begin_column(json_buf_t *b, const char *table, const char *name,
                        const char *type, const char *scope) {
    if (jb_init(b, 256, MAX_BYTES)) return -1;
    jb_printf(b,"{\"table\":\"%s\",\"name\":\"%s\",\"type\":\"%s\",\"scope\":\"%s\"",
              table, name, type, scope);
    return 0;
}

static void finish_column(probe_t *p, json_buf_t *b) {
    jb_putc(b, '}');
    if (b->oom || b->truncated || p->columns >= MAX_COLUMNS || jb_near_limit(&p->json, b->len + 256)) {
        p->limited = 1;
    } else {
        if (p->columns++) jb_putc(&p->json, ',');
        jb_raw(&p->json, b->data, b->len);
    }
    jb_free(b);
}

typedef struct { int used; char sample[4][36]; } cell_t;

static void measure(probe_t *p, sqlite3 *db, const char *table, const char *alias,
                    const char *name, const char *type, const char *id, const char *owner, int personal) {
    int scoped = p->count && id && (personal || owner);
    const char *scope = scoped ? (personal ? "member" : "uid") : "schema";
    json_buf_t col;
    if (begin_column(&col, alias, name, type, scope)) { p->limited = 1; return; }
    if (!scoped) { finish_column(p, &col); return; }
    char sql[512], where[200] = "";
    if (owner) snprintf(where, sizeof(where), " WHERE \"%s\" = ?1 AND typeof(\"%s\") IN ('integer','text')",owner,owner);
    snprintf(sql, sizeof(sql), "SELECT \"%s\",\"%s\" FROM \"%s\"%s LIMIT %d",id,name,table,where,MAX_ROWS+1);
    sqlite3_stmt *st = NULL;
    cell_t *cells = calloc((size_t)p->count, sizeof(*cells));
    int rc = cells ? sqlite3_prepare_v2(db, sql, -1, &st, NULL) : SQLITE_NOMEM;
    if (rc == SQLITE_OK && owner) rc = sqlite3_bind_int64(st,1,p->uid);
    int rows = 0, duplicates = 0;
    while (rc == SQLITE_OK && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (++rows > MAX_ROWS || (rows % 256 == 0 && expired(p))) { rc = SQLITE_INTERRUPT; break; }
        rc = SQLITE_OK;
        int idx = game_index(p, st, 0);
        if (idx < 0) continue;
        cell_t *cell = cells + idx;
        if (cell->used) ++duplicates;
        char value[36];
        observation(st, value);
        int j = 0;
        while (j < cell->used && strcmp(cell->sample[j], value)) ++j;
        if (j != cell->used) continue;
        if (j == 4) { p->limited = 1; continue; }
        strcpy(cell->sample[cell->used++], value);
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) {
        p->limited = 1;
        jb_free(&col);
        if (!begin_column(&col, alias, name, type, "schema")) finish_column(p, &col);
        free(cells);
        return;
    }
    jb_printf(&col,",\"duplicates\":%d,\"values\":[",duplicates);
    for (int i = 0; i < p->count; i++) {
        cell_t *c = cells + i;
        if (i) jb_putc(&col, ',');
        if (!c->used) jb_str(&col, "-");
        if (c->used > 1) jb_putc(&col, '[');
        for (int j = 0; j < c->used; ++j) {
            if (j) jb_putc(&col, ',');
            if (*c->sample[j]) jb_str(&col, c->sample[j]); else jb_null(&col);
        }
        if (c->used > 1) jb_putc(&col, ']');
    }
    jb_putc(&col, ']');
    free(cells);
    finish_column(p, &col);
}

static void app_table(probe_t *p, sqlite3 *db, const char *table, const char *suffix) {
    if (strncasecmp(table,"tbl_",4) || strlen(table) >= 64) return;
    char alias[64], normalized[64];
    strcpy(alias, table+4);
    char *end = strrchr(alias, '_');
    int personal = end && suffix && !strcasecmp(end+1,suffix);
    if (personal) *end = 0;
    else if (end && strlen(end+1) >= 8 && strspn(end+1,"0123456789abcdefABCDEF") == strlen(end+1)) return;
    if (!identifier(alias, normalized)) return;
    if (!strcasecmp(alias, "log") || !strcasecmp(alias, "pe") || !strcasecmp(alias,"derived")) return;
    char sql[128];
    snprintf(sql, sizeof(sql), "SELECT * FROM \"%s\" LIMIT 0",table);
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &st, NULL) != SQLITE_OK) { p->limited = 1; return; }
    const char *id = NULL, *owner = NULL;
    int owners = 0;
    int count = sqlite3_column_count(st);
    for (int i = 0; i < count; ++i) {
        const char *s = sqlite3_column_name(st, i);
        if (!s) continue;
        if (!strcasecmp(s,"titleId") || !strcasecmp(s,"title_id")) id = s;
        if (!id && (!strcasecmp(s,"primaryTitleId") || !strcasecmp(s,"appTitleId") ||
                    !strcasecmp(s,"primary_title_id") || !strcasecmp(s,"app_title_id"))) id = s;
        if (!strcasecmp(s,"userId") || !strcasecmp(s,"user_id") || !strcasecmp(s,"uid")) {
            owner = s;
            owners++;
        } else if (!strncasecmp(s,"user_id",7) || !strncasecmp(s,"userId",6)) owners++;
    }
    if (owners > 1 || (owners && !owner)) id = NULL;
    for (int i = 0; i < count; ++i) {
        const char *name = sqlite3_column_name(st, i);
        if (!time_field(name)) continue;
        if (p->columns >= MAX_COLUMNS || expired(p)) { p->limited = 1; break; }
        measure(p,db,table,alias,name,affinity(sqlite3_column_decltype(st,i)),id,owner,personal);
    }
    sqlite3_finalize(st);
}

static const char *scan_app(probe_t *p, sqlite3 *db, const char *icon_table) {
    if (!db) return "unavailable";
    const char *suffix = *icon_table ? icon_table + strlen("tbl_iconinfo_") : NULL;
    const char *sql = "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_%' "
        "ORDER BY CASE WHEN name=?1 COLLATE NOCASE THEN 0 WHEN name LIKE 'tbl_concepticoninfo_%' "
        "THEN 1 ELSE 2 END,name LIMIT 257";
    sqlite3_stmt *st = NULL;
    sqlite3_progress_handler(db,2000,expired,p);
    int rc = sqlite3_prepare_v2(db,sql,-1,&st,NULL);
    if (rc == SQLITE_OK) rc = sqlite3_bind_text(st,1,icon_table,-1,SQLITE_STATIC);
    int n = 0;
    while (rc == SQLITE_OK && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (++n > 256 || expired(p)) { rc = SQLITE_INTERRUPT; break; }
        const char *s = (const char *)sqlite3_column_text(st,0);
        if (s && strlen(s) == (size_t)sqlite3_column_bytes(st,0)) app_table(p, db, s, suffix);
        rc = SQLITE_OK;
    }
    sqlite3_finalize(st);
    sqlite3_progress_handler(db,0,NULL,NULL);
    if (rc != SQLITE_DONE) { p->limited = 1; return "limited"; }
    return suffix ? "ok" : "no_table";
}

typedef struct {
    char name[64], type[12];
    int hits[TV_MAX_LIBRARY];
} event_field_t;

/* Report a histogram of matching session keys per game. Even a log row owned
   by one person can contain aggregate measurements for a shared session.
   Only the separate, attribution-checked reader supplies session seconds. */
static const char *scan_log(probe_t *p, sqlite3 *db, const char *table) {
    if (!db) return "unavailable";
    if (!p->count) return "no_library";
    if (clock_gettime(CLOCK_MONOTONIC,&p->deadline)) return "error";
    p->deadline.tv_sec += 10;
    const char *slot[4] = {"NULL","NULL","NULL","NULL"};
    int mask = activity_user_slots(db,table,slot);
    if (mask <= 0) {
        sqlite3_stmt *exists = NULL;
        int ok = sqlite3_prepare_v2(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 COLLATE NOCASE",
                                   -1,&exists,NULL) == SQLITE_OK && sqlite3_bind_text(exists,1,table,-1,SQLITE_STATIC) == SQLITE_OK &&
                 sqlite3_step(exists) == SQLITE_ROW;
        sqlite3_finalize(exists);
        return ok ? "no_user_fields" : "unavailable";
    }
    /* Budget each source independently. Expand JSON only for a verified game
       and player. A wide event no longer consumes hundreds of session slots. */
    char sql[1200];
    int size = snprintf(sql,sizeof(sql),
        "SELECT json_extract(log,'$.appTitleId'),json_extract(log,'$.appCategoryType'),"
        "%s,%s,%s,%s,log FROM %s "
        "WHERE event_id IN ('ApplicationSessionStart','ApplicationSessionEnd','ApplicationSessionEndBi','ApplicationSessionCrash') "
        "AND CAST(?1 AS INTEGER) IN (%s,%s,%s,%s) AND length(CAST(log AS BLOB)) BETWEEN 2 AND 65536 "
        "AND json_valid(log)",slot[0],slot[1],slot[2],slot[3],table,slot[0],slot[1],slot[2],slot[3]);
    sqlite3_stmt *st = NULL, *keys = NULL;
    if (size < 0 || (size_t)size >= sizeof(sql) || sqlite3_prepare_v2(db,sql,-1,&st,NULL) != SQLITE_OK) return "error";
    int rc = sqlite3_prepare_v2(db,"SELECT key,type FROM json_tree(?1) WHERE typeof(key)='text'",-1,&keys,NULL);
    event_field_t *fields = calloc(MAX_EVENTS_FIELDS, sizeof(*fields));
    /* Most JSON keys repeat in every event. Cache negative classifications
       as well, and compare the actual string before using a cached answer. */
    typedef struct { char name[64]; int index; } key_entry_t;
    key_entry_t *cache = calloc(512, sizeof(*cache));
    int used = 0;
    size_t rows = 0;
    if (!fields || !cache) rc = SQLITE_NOMEM;
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st,1,p->uid);
    while (rc == SQLITE_OK && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (++rows % 64 == 0 && expired(p)) { rc = SQLITE_INTERRUPT; break; }
        rc = SQLITE_OK;
        int multi;
        if (activity_player_slot(st,p->uid,&multi) < 0) continue;
        const char *category = (const char *)sqlite3_column_text(st,1);
        if (!category || sqlite3_column_bytes(st,1) > 64) continue;
        size_t len = strlen(category);
        if (len != (size_t)sqlite3_column_bytes(st,1) || !strcasecmp(category,"non_game") ||
            (strcasecmp(category,"game") && (len < 5 || strcasecmp(category + len - 5, "_game")))) continue;
        int idx = game_index(p,st,0);
        if (idx < 0) continue;
        rc = sqlite3_bind_value(keys,1,sqlite3_column_value(st,6));
        if (rc != SQLITE_OK) break;
        while ((rc = sqlite3_step(keys)) == SQLITE_ROW) {
            int n = sqlite3_column_bytes(keys,0);
            const char *name = (const char *)sqlite3_column_text(keys,0);
            if (!name || n <= 0 || n > 63 || strlen(name) != (size_t)n) continue;
            uint32_t hash = 2166136261u;
            for (int i = 0; i < n; i++) hash = (hash ^ (unsigned char)name[i]) * 16777619u;
            key_entry_t *entry = &cache[hash % 512];
            if (strcmp(entry->name,name)) {
                strcpy(entry->name,name);
                entry->index = -1;
                if (time_field(name)) {
                    int f = 0;
                    while (f < used && strcasecmp(fields[f].name,name)) f++;
                    if (f == used) {
                        if (used == MAX_EVENTS_FIELDS) { p->limited = 1; continue; }
                        strcpy(fields[f].name,name);
                        ++used;
                    }
                    entry->index = f;
                }
            }
            if (entry->index < 0) continue;
            event_field_t *f = &fields[entry->index];
            const char *type = (const char *)sqlite3_column_text(keys,1);
            if (!type) { rc = SQLITE_NOMEM; break; }
            if (!*f->type) snprintf(f->type,sizeof(f->type),"%.10s",type);
            else if (strcmp(f->type,type)) strcpy(f->type,"mixed");
            if (f->hits[idx] < 300000) f->hits[idx]++;
            else p->limited = 1;
        }
        sqlite3_reset(keys);
        if (rc != SQLITE_DONE) break;
        rc = SQLITE_OK;
    }
    sqlite3_finalize(keys);
    sqlite3_finalize(st);
    free(cache);
    /* Only diagnostic counts may be partial, with the limit explicitly set.
       The separate accounting reader never publishes a partial time total. */
    if (rc == SQLITE_DONE || rc == SQLITE_INTERRUPT) {
        for (int i = 0; i < used; ++i) {
            json_buf_t b;
            if (!*fields[i].type) continue;
            if (begin_column(&b,table+4,fields[i].name,fields[i].type,"events")) { p->limited = 1; break; }
            jb_puts(&b,",\"values\":[");
            for (int j = 0; j < p->count; ++j) jb_printf(&b,"%s%d",j ? "," : "",fields[i].hits[j]);
            jb_putc(&b,']');
            finish_column(p,&b);
        }
    }
    free(fields);
    if (rc == SQLITE_INTERRUPT) { p->limited = 1; return "limited"; }
    return rc == SQLITE_DONE ? "ok" : "error";
}

static void add_totals(probe_t *p, const char *name, int source) {
    json_buf_t b;
    if (begin_column(&b,"derived",name,"integer","derived")) {
        p->limited = 1; return;
    }
    jb_puts(&b,",\"values\":[");
    for (int i = 0; i < p->count; ++i) {
        if (i) jb_putc(&b,',');
        if (!p->games[i].sessions) jb_null(&b);
        else if (source >= 0) jb_int(&b, p->games[i].by_source[source]);
        else jb_int(&b, source == -1 ? p->games[i].sessions : p->games[i].seconds);
    }
    jb_putc(&b,']');
    finish_column(p,&b);
}

/* Use the existing private numeric-column format. These are separate from
   log-derived seconds and are never an additional component of that total. */
static void clock_columns(probe_t *p) {
    static const char *const names[] = {"foregroundTimeMs","playtimeEstimateSeconds","sessionCount"};
    for (int j = 0; j < 3 && p->count; j++) {
        json_buf_t b;
        if (begin_column(&b,"playclock",names[j],"integer","member")) { p->limited=1; break; }
        jb_puts(&b,",\"duplicates\":0,\"values\":[");
        for (int i=0; i<p->count; i++) {
            const activity_title_t *t = &p->games[i];
            if (i) jb_putc(&b,',');
            int64_t v = !j ? t->foreground_ms : j==1 ? t->clock_seconds : t->clock_sessions;
            if (!t->clock_ready && !v) jb_null(&b);
            else jb_printf(&b,"\"%lld\"",(long long)v);
        }
        jb_putc(&b,']');
        finish_column(p,&b);
    }
}

char *time_fields_collect(sqlite3 *db, const char *icon_table, const char *log_uri,
                          uint32_t uid, uint32_t fw, activity_title_t *titles, int count,
                          const char *activity_status) {
    probe_t p = {.games=titles, .count=count, .uid=uid, .limited=count == TV_MAX_LIBRARY};
    if (clock_gettime(CLOCK_MONOTONIC,&p.deadline) || jb_init(&p.json,4096,MAX_BYTES)) return NULL;
    p.deadline.tv_sec += 3;
    /* No title list in the diagnostic. Only a matching profile can label slots. */
    qsort(titles, (size_t)count, sizeof(*titles), order_title);
    br_sha256_context h;
    uint8_t digest[32];
    br_sha256_init(&h);
    for (int i = 0; i < count; ++i) {
        br_sha256_update(&h,titles[i].title_id,strlen(titles[i].title_id));
        br_sha256_update(&h,"\n",1);
    }
    br_sha256_out(&h,digest);
    jb_printf(&p.json,"{\"schema\":\"psstats.time-fields/1\",\"version\":\"" PSSTATS_TV_VERSION
              "\",\"fw\":\"0x%08x\",\"library\":%d,\"libraryHash\":\"",(unsigned)fw,count);
    for (int i = 0; i < 32; ++i) jb_printf(&p.json,"%02x",(unsigned)digest[i]);
    jb_printf(&p.json,"\",\"activity\":\"%s\",\"columns\":[",activity_status);
    clock_columns(&p);
    if (!strcmp(activity_status,"ok") || !strcmp(activity_status,"no_matches")) {
        add_totals(&p,"sessionSeconds",-2);
        add_totals(&p,"sessionCount",-1);
        add_totals(&p,"sessionSlotSeconds",ACT_SLOT);
        add_totals(&p,"sessionScalarSeconds",ACT_SCALAR);
        add_totals(&p,"sessionTotalFgSeconds",ACT_TOTAL_FG);
        add_totals(&p,"sessionElapsedSeconds",ACT_ELAPSED);
        add_totals(&p,"sessionRtcSeconds",ACT_RTC);
    }
    const char *app = scan_app(&p,db,icon_table);
    sqlite3 *logs = NULL;
    int flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX;
    if (sqlite3_open_v2(log_uri,&logs,flags,NULL) != SQLITE_OK ||
        sqlite3_exec(logs,"PRAGMA query_only=1",NULL,NULL,NULL) != SQLITE_OK) {
        if (logs) sqlite3_close(logs);
        logs = NULL;
    }
    if (logs) sqlite3_progress_handler(logs,2000,expired,&p);
    const char *log = scan_log(&p,logs,"tbl_log");
    const char *pe = scan_log(&p,logs,"tbl_pe");
    if (logs) sqlite3_close(logs);
    jb_printf(&p.json,"],\"app\":\"%s\",\"log\":\"%s\",\"pe\":\"%s\",\"limited\":%s}",
              app,log,pe,p.limited ? "true" : "false");
    if (p.json.oom || p.json.truncated) { jb_free(&p.json); return NULL; }
    return p.json.data;
}
