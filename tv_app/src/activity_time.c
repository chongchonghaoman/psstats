#include "activity_time.h"
#include "title_index.h"
#include "time_fields.h"
#include "tv_db.h"
#include "sqlite3.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define MAX_SESSIONS 30000 /* distinct session budget, not raw records */
#define BUCKETS 65536u
#define MAX_SESSION_SECONDS 86400
#define SHANGHAI_OFFSET_MS  (8LL * 3600LL * 1000LL)
#define DAY_MS              (86400LL * 1000LL)
#define MIN_HISTORY_MS      1356998400000LL /* 2013-01-01T00:00:00Z */
#define MAX_HISTORY_MS      4102444800000LL /* 2100-01-01T00:00:00Z */
#define READ_BUDGET_SEC 10
#define SESSION_FILTER "event_id IN ('ApplicationSessionStart','ApplicationSessionEnd'," \
                       "'ApplicationSessionEndBi','ApplicationSessionCrash') "
#define VALID_LOG "length(CAST(log AS BLOB)) BETWEEN 2 AND 65536 AND json_valid(log) "

/* A scan covers one UID only. Keep exact session IDs (including 17-digit
   RTC ticks which would lose precision in a floating point JSON parser). */
typedef struct {
    char id[129];
    int title;
    int type;
    int multi;
    int foreground; /* -1 absent, 0 explicitly idle or unusable */
    int personal;
    int source;
    int64_t date_ms;
    int precise_date;
} activity_event_t;

static int expired(void *ctx) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now)) return 1;
    const struct timespec *limit = ctx;
    return now.tv_sec > limit->tv_sec || (now.tv_sec == limit->tv_sec && now.tv_nsec >= limit->tv_nsec);
}

/* The user columns are outside the JSON. A license holder, the currently
   selected profile, or a title in someone's library cannot identify a row. */
int activity_user_slots(sqlite3 *db, const char *table, const char *slot[4]) {
    static const char *names[] = {"user_id0", "user_id1", "user_id2", "user_id3"};
    sqlite3_stmt *st = NULL;
    const char *sql = !strcmp(table, "tbl_pe") ? "PRAGMA table_info(tbl_pe)" : "PRAGMA table_info(tbl_log)";
    if (sqlite3_prepare_v2(db, sql, -1, &st, NULL) != SQLITE_OK) return -1;
    int result, mask = 0, single = 0;
    while ((result = sqlite3_step(st)) == SQLITE_ROW) {
        const char *column = (const char *)sqlite3_column_text(st, 1);
        if (!column) continue;
        if (!strcasecmp(column, "user_id")) single = 1;
        for (int i = 0; i < 4; ++i) {
            if (!strcasecmp(column, names[i])) {
                mask |= 1 << i;
                slot[i] = names[i];
            }
        }
    }
    sqlite3_finalize(st);
    if (result != SQLITE_DONE) return -1;
    if (!mask && single) { slot[0] = "user_id"; return 1; }
    return mask;
}

/* Bind this player's local numeric ID before selecting any log fields.
   Only the fixed column names above can be substituted. */
static int prepare_events(sqlite3 *db, const char *slot[4], uint32_t uid, sqlite3_stmt **out) {
    char sql[2304];
    int len = snprintf(sql, sizeof(sql),
        "SELECT event_id, round(unixepoch(created_date,'auto','subsec')*1000),"
        "%s,%s,%s,%s,"
        "json_extract(log,'$.appTitleId'),json_extract(log,'$.appSessionId'),"
        "json_extract(log,'$.appCategoryType'),json_type(log,'$.fgTime'),"
        "json_array_length(log,'$.fgTime'),"
        "json_extract(log,'$.fgTime[0]'),json_extract(log,'$.fgTime[1]'),"
        "json_extract(log,'$.fgTime[2]'),json_extract(log,'$.fgTime[3]'),"
        "json_extract(log,'$.totalFgTime'),json_extract(log,'$.fgTime'),"
        "json_type(log,'$.appSessionId'),"
        "typeof(created_date) IN ('integer','real') OR instr(created_date,':')>0 "
        "FROM tbl_log WHERE " SESSION_FILTER
        "AND CAST(?1 AS INTEGER) IN (%s,%s,%s,%s) "
        "AND " VALID_LOG,
        slot[0],slot[1],slot[2],slot[3],slot[0],slot[1],slot[2],slot[3]);
    if (len <= 0 || (size_t)len >= sizeof(sql)) return -1;
    if (sqlite3_prepare_v2(db, sql, -1, out, NULL) != SQLITE_OK) return -1;
    return sqlite3_bind_int64(*out, 1, uid) == SQLITE_OK ? 0 : -1;
}

/* Reject duplicate, malformed or ambiguous participant fields. A free
   controller slot can be NULL, 0, -1, 0xffffffff or the system ID 255. */
int activity_player_slot(sqlite3_stmt *row, uint32_t uid, int *multi) {
    int found = -1, participants = 0;
    for (int i = 0; i < 4; i++) {
        int type = sqlite3_column_type(row, 2 + i);
        if (type == SQLITE_NULL) continue;
        if (type == SQLITE_TEXT) {
            const char *s = (const char *)sqlite3_column_text(row, 2 + i);
            int size = sqlite3_column_bytes(row, 2 + i);
            if (s && size == 2 && !strcmp(s, "-1")) continue;
            if (!s || size < 1 || size > 10 || strspn(s, "0123456789") != (size_t)size) return -1;
        } else if (type != SQLITE_INTEGER) return -1;
        sqlite3_int64 id = sqlite3_column_int64(row, 2 + i);
        if (id == 0 || id == -1 || id == 255 || id == UINT32_MAX) continue;
        if (id < 0 || id > UINT32_MAX) return -1;
        ++participants;
        if (id == uid) {
            if (found >= 0) return -1;
            found = i;
        }
    }
    *multi = participants > 1;
    return found;
}

static int seconds_at(sqlite3_stmt *row, int col) {
    int type = sqlite3_column_type(row, col);
    if (type == SQLITE_NULL) return -1;
    if (type != SQLITE_INTEGER) return 0;
    sqlite3_int64 value = sqlite3_column_int64(row, col);
    return value > 0 && value <= MAX_SESSION_SECONDS ? (int)value : 0;
}

static const char *field(sqlite3_stmt *row, int col) {
    const char *s = (const char *)sqlite3_column_text(row, col);
    return s && strlen(s) == (size_t)sqlite3_column_bytes(row, col) ? s : "";
}

/* The shared-session pass must resolve IDs exactly like the first pass.
   Activity records are case-sensitive even when the icon table is not. */
typedef struct {
    const activity_title_t *titles;
    size_t count;
    uint16_t slots[1024];
} activity_index_t;

static const char *activity_id(const void *rows, size_t i) {
    return ((const activity_title_t *)rows)[i].title_id;
}
static int find_title(activity_index_t *index, const char *title) {
    if (index->count <= 512)
        return (int)*title_slot(index->slots,1024,index->titles,activity_id,title,0) - 1;
    for (size_t i = 0; i < index->count; ++i)
        if (!strcmp(title,index->titles[i].title_id)) return (int)i;
    return -1;
}

static int read_event(sqlite3_stmt *row, uint32_t uid, activity_index_t *index,
                      activity_event_t *event) {
    int slot = activity_player_slot(row, uid, &event->multi);
    if (slot < 0) return 0;
    const char *category = field(row, 8);
    size_t n = strlen(category);
    if (!strcasecmp(category, "non_game") ||
        (strcasecmp(category, "game") && (n < 5 || strcasecmp(category + n - 5, "_game")))) return 0;
    const char *title = field(row, 6);
    event->title = find_title(index,title);
    if (event->title < 0) return 0;
    const char *type = field(row, 17);
    if (strcmp(type, "text") && strcmp(type, "integer")) return 0;
    if (sqlite3_column_type(row, 7) == SQLITE_FLOAT) return 0;
    const char *session = field(row, 7);
    if (!*session || strlen(session) >= sizeof(event->id)) return 0;
    memcpy(event->id, session, strlen(session) + 1);
    const char *kind = field(row, 0);
    event->type = !strcmp(kind, "ApplicationSessionStart") ? 0 :
                  !strcmp(kind, "ApplicationSessionEnd") ? 3 :
                  !strcmp(kind, "ApplicationSessionEndBi") ? 2 : 1;
    event->date_ms = sqlite3_column_int64(row, 1);
    event->precise_date = sqlite3_column_int(row,18);
    event->foreground = -1;
    event->personal = 0;
    if (!event->type) return 1;

    const char *fg = field(row, 9);
    if (!strcmp(fg, "array")) {
        int length = sqlite3_column_int(row, 10);
        if (length > 4 || (length && slot >= length)) {
            event->multi = 1;
            return 1;
        }
        if (length > 1) event->multi = 1;
        if (slot < length) {
            event->foreground = seconds_at(row, 11 + slot);
            event->personal = event->foreground >= 0;
        }
    }
    if (!event->personal && !event->multi) {
        event->foreground = seconds_at(row, 15);
        event->source = ACT_TOTAL_FG;
        if (event->foreground < 0 && !strcmp(fg, "integer")) {
            event->foreground = seconds_at(row, 16);
            event->source = ACT_SCALAR;
        }
    }
    return 1;
}

/* Collapse duplicate End, EndBi and Crash as rows arrive. Keep separate
   sources per player and session until the cross-user check is finished. */
typedef struct {
    char id[129];
    int title, priority, multi, personal, total, source, precise_end;
    int64_t start, end;
} session_t;
typedef struct {
    activity_index_t index;
    uint16_t bucket[BUCKETS];
    session_t *items;
    size_t used, capacity;
} sessions_t;

static session_t *session_key(sessions_t *s, int title, const char *id, int create) {
    uint32_t h = 2166136261u ^ (unsigned)title;
    for (const unsigned char *p = (const unsigned char *)id; *p; ++p) h = (h ^ *p) * 16777619u;
    uint16_t *ref = &s->bucket[h % BUCKETS];
    while (*ref) {
        session_t *found = &s->items[*ref-1];
        if (found->title == title && !strcmp(found->id,id)) return found;
        ref = &s->bucket[++h % BUCKETS];
    }
    if (!create || s->used >= MAX_SESSIONS) return NULL;
    if (s->used == s->capacity) {
        size_t next = s->capacity ? s->capacity*2 : 128;
        if (next > MAX_SESSIONS) next = MAX_SESSIONS;
        session_t *new_items = realloc(s->items,next*sizeof(*new_items));
        if (!new_items) return NULL;
        s->items = new_items;
        s->capacity = next;
    }
    session_t *item = &s->items[s->used++];
    *ref = (uint16_t)s->used;
    *item = (session_t){.title=title,.personal=-1,.total=-1,.source=ACT_TOTAL_FG};
    strcpy(item->id,id);
    return item;
}

/* A switch can leave Start attributed to A and End attributed to B. Never
   infer wall/total time for such a session. Compare only title/session keys,
   without selecting any other user's IDs, playtimes, or raw log payloads. */
static int mark_shared_keys(sqlite3 *db, const char *slot[4], uint32_t uid,
                            sessions_t *sessions) {
    char sql[1024];
    int len = snprintf(sql, sizeof(sql),
        "SELECT json_extract(log,'$.appTitleId'),json_extract(log,'$.appSessionId') "
        "FROM tbl_log WHERE " SESSION_FILTER
        "AND NOT coalesce(CAST(?1 AS INTEGER) IN (%s,%s,%s,%s),0) AND " VALID_LOG,
        slot[0], slot[1], slot[2], slot[3]);
    sqlite3_stmt *rows = NULL;
    if (len <= 0 || (size_t)len >= sizeof(sql) ||
        sqlite3_prepare_v2(db, sql, -1, &rows, NULL) != SQLITE_OK) return SQLITE_ERROR;
    int rc = sqlite3_bind_int64(rows, 1, uid);
    while (rc == SQLITE_OK && (rc = sqlite3_step(rows)) == SQLITE_ROW) {
        rc = SQLITE_OK;
        const char *title = field(rows, 0), *session = field(rows, 1);
        if (!session[0] || strlen(session) >= sizeof(sessions->items[0].id)) continue;
        int i = find_title(&sessions->index,title);
        if (i < 0) continue;
        session_t *found = session_key(sessions,i,session,0);
        if (found) found->multi = 1;
    }
    sqlite3_finalize(rows);
    return rc;
}

static int64_t rtc_start_ms(const char *id) {
    if (strlen(id) != 17 || strspn(id, "0123456789") != 17) return 0;
    int64_t tick = strtoll(id, NULL, 10);
    if (tick <= 62135596800000000LL || tick > 70000000000000000LL) return 0;
    return (tick - 62135596800000000LL) / 1000;
}

/* A single session may have End, EndBi and Crash records. Use at most one
   duration. A precise player slot outranks any whole-process measurement. */
static void accumulate(session_t *s, const activity_event_t *e) {
    s->multi |= e->multi;
    if (!e->type) {
        if (e->date_ms > 0 && (!s->start || e->date_ms < s->start)) s->start = e->date_ms;
        return;
    }
    if (e->type > s->priority || (e->type == s->priority && e->date_ms > s->end)) {
        s->priority = e->type;
        s->end = e->date_ms;
        s->precise_end=e->precise_date;
    }
    int *best = e->personal ? &s->personal : &s->total;
    if (e->foreground > *best) {
        *best = e->foreground;
        if (!e->personal) s->source = e->source;
    }
}

static int session_seconds(const session_t *s, int *source) {
    if (!s->priority || (s->multi && s->personal < 0)) return 0;
    int64_t start = s->start ? s->start : rtc_start_ms(s->id);
    int64_t elapsed = start && s->end > start ? (s->end - start + 500) / 1000 : 0;
    int seconds = s->personal >= 0 ? s->personal : s->total;
    if (seconds >= 0) {
        *source = s->personal >= 0 ? ACT_SLOT : s->source;
        return elapsed && seconds > elapsed + 300 ? 0 : seconds;
    }
    *source = s->start ? ACT_ELAPSED : ACT_RTC;
    return !s->multi && elapsed > 0 && elapsed <= MAX_SESSION_SECONDS ? (int)elapsed : 0;
}

static int cmp_day_asc(const void *a, const void *b) {
    const activity_day_t *da = (const activity_day_t *)a;
    const activity_day_t *db = (const activity_day_t *)b;
    return strcmp(da->date, db->date);
}

static int cmp_session_desc(const void *a, const void *b) {
    const activity_session_rec_t *sa = (const activity_session_rec_t *)a;
    const activity_session_rec_t *sb = (const activity_session_rec_t *)b;
    if (sa->end_ms != sb->end_ms) return sa->end_ms < sb->end_ms ? 1 : -1;
    if (sa->start_ms != sb->start_ms) return sa->start_ms < sb->start_ms ? 1 : -1;
    return 0;
}

static void format_shanghai_day(int64_t day_start_utc_ms, char out[11]) {
    time_t t = (time_t)((day_start_utc_ms + SHANGHAI_OFFSET_MS) / 1000LL);
    struct tm tm_utc;
    if (!gmtime_r(&t, &tm_utc) || strftime(out, 11, "%Y-%m-%d", &tm_utc) == 0) {
        out[0] = '\0';
    }
}

static void add_history_day(activity_history_t *h, const char date[11], int seg_sec) {
    if (!h || !date[0] || seg_sec <= 0) return;
    for (size_t i = 0; i < h->n_days; i++) {
        if (strcmp(h->days[i].date, date) == 0) {
            int sum = h->days[i].duration_sec + seg_sec;
            h->days[i].duration_sec = sum > MAX_SESSION_SECONDS ? MAX_SESSION_SECONDS : sum;
            return;
        }
    }
    if (h->n_days == h->cap_days) {
        size_t nc = h->cap_days ? h->cap_days * 2 : 16;
        activity_day_t *p = (activity_day_t *)realloc(h->days, nc * sizeof(*p));
        if (!p) return;
        h->days = p;
        h->cap_days = nc;
    }
    activity_day_t *d = &h->days[h->n_days++];
    memcpy(d->date, date, 11);
    d->duration_sec = seg_sec > MAX_SESSION_SECONDS ? MAX_SESSION_SECONDS : seg_sec;
}

static int add_history_session(activity_history_t *h, int64_t start_ms, int64_t end_ms, int sec) {
    if (!h || sec <= 0) return 0;
    if (h->n_sessions == h->cap_sessions) {
        size_t nc = h->cap_sessions ? h->cap_sessions * 2 : 16;
        activity_session_rec_t *p = (activity_session_rec_t *)realloc(h->sessions, nc * sizeof(*p));
        if (!p) return 0;
        h->sessions = p;
        h->cap_sessions = nc;
    }
    h->sessions[h->n_sessions++] = (activity_session_rec_t){
        .start_ms = start_ms,
        .end_ms = end_ms,
        .duration_sec = sec > MAX_SESSION_SECONDS ? MAX_SESSION_SECONDS : sec
    };
    return 1;
}

static void record_session_history(activity_history_t *h, const session_t *s, int seconds) {
    if (!h || seconds <= 0) return;
    int64_t end_ms = s->end;
    if (end_ms < MIN_HISTORY_MS || end_ms > MAX_HISTORY_MS) return;

    int64_t start_ms = s->start ? s->start : rtc_start_ms(s->id);
    int64_t sec_capped = seconds > MAX_SESSION_SECONDS ? MAX_SESSION_SECONDS : seconds;
    if (start_ms < MIN_HISTORY_MS || start_ms > end_ms) {
        start_ms = end_ms - sec_capped * 1000LL;
    }
    if (start_ms < MIN_HISTORY_MS) return;

    if (!add_history_session(h, start_ms, end_ms, (int)sec_capped)) return;

    int64_t span_ms = end_ms - start_ms;
    int64_t cursor_ms = start_ms;
    int remaining = (int)sec_capped;
    int steps = 0;
    while (cursor_ms < end_ms && remaining > 0 && steps++ < 4) {
        int64_t shifted = cursor_ms + SHANGHAI_OFFSET_MS;
        int64_t day_idx = shifted >= 0 ? shifted / DAY_MS : -((-shifted + DAY_MS - 1) / DAY_MS);
        int64_t day_start = day_idx * DAY_MS - SHANGHAI_OFFSET_MS;
        int64_t next_day = day_start + DAY_MS;
        int64_t seg_end = end_ms < next_day ? end_ms : next_day;
        int seg_sec;
        if (seg_end >= end_ms || span_ms <= 0) {
            seg_sec = remaining;
        } else {
            seg_sec = (int)(((int64_t)sec_capped * (seg_end - cursor_ms) + span_ms / 2) / span_ms);
            if (seg_sec < 0) seg_sec = 0;
            if (seg_sec > remaining) seg_sec = remaining;
        }
        if (seg_sec > 0) {
            char date_str[11];
            format_shanghai_day(day_start, date_str);
            add_history_day(h, date_str, seg_sec);
        }
        remaining -= seg_sec;
        cursor_ms = next_day;
    }
}

static void add_clock_segment(activity_history_t *h, int64_t start_ms, int64_t end_ms,
                              int seconds) {
    if (!h || seconds <= 0) return;
    if (seconds > MAX_SESSION_SECONDS) seconds = MAX_SESSION_SECONDS;
    if (!add_history_session(h, start_ms, end_ms, seconds)) return;
    /* A local span with an unusable wall clock is still useful as a total, but
       must not be assigned to an invented calendar date. */
    if (start_ms < MIN_HISTORY_MS || end_ms < start_ms || end_ms > MAX_HISTORY_MS) return;
    int64_t span = end_ms - start_ms;
    if (span <= 0) return;
    int64_t cursor = start_ms;
    int remaining = seconds;
    int steps = 0;
    while (cursor < end_ms && remaining > 0 && steps++ < 4) {
        int64_t shifted = cursor + SHANGHAI_OFFSET_MS;
        int64_t day_idx = shifted >= 0 ? shifted / DAY_MS : -((-shifted + DAY_MS - 1) / DAY_MS);
        int64_t day_start = day_idx * DAY_MS - SHANGHAI_OFFSET_MS;
        int64_t next_day = day_start + DAY_MS;
        int64_t seg_end = end_ms < next_day ? end_ms : next_day;
        int seg = seg_end >= end_ms ? remaining : (int)(((int64_t)seconds * (seg_end-cursor) + span/2) / span);
        if (seg < 0) seg = 0;
        if (seg > remaining) seg = remaining;
        if (seg) {
            char date[11];
            format_shanghai_day(day_start, date);
            add_history_day(h, date, seg);
        }
        remaining -= seg;
        cursor = next_day;
    }
}

typedef struct { int64_t start, end; } interval_t;

static int by_start(const void *a, const void *b) {
    const interval_t *x = a, *y = b;
    return (x->start > y->start) - (x->start < y->start);
}

void activity_merge_clock(activity_history_t *h, const activity_session_rec_t *spans,
                          size_t count) {
    if (!h || !spans || !count) return;
    interval_t *covered = NULL;
    size_t capacity = 0;
    for (size_t i = 0; i < count; ++i) {
        const activity_session_rec_t *in = &spans[i];
        if (in->duration_sec <= 0) continue;
        int sec = in->duration_sec > MAX_SESSION_SECONDS ? MAX_SESSION_SECONDS : in->duration_sec;
        int64_t a = in->start_ms, b = in->end_ms;
        /* Without trustworthy endpoints there is no safe overlap test. Keep
           the measured total, but deliberately omit daily attribution. */
        if (a < MIN_HISTORY_MS || b<=a || b>MAX_HISTORY_MS) continue;
        int64_t span = b - a;
        /* Collect only intersecting ranges. Process each gap once, including
           gaps left by prior clock spans in this same batch. */
        size_t n = 0;
        for (size_t j = 0; j < h->n_sessions; ++j) {
            const activity_session_rec_t *old = &h->sessions[j];
            if (old->end_ms <= a || old->start_ms >= b || old->start_ms < MIN_HISTORY_MS ||
                old->end_ms < old->start_ms || old->end_ms > MAX_HISTORY_MS) continue;
            if (n == capacity) {
                size_t next = capacity ? capacity * 2 : 8;
                interval_t *p = realloc(covered, next * sizeof(*p));
                if (!p) goto done; /* Never credit a partially checked span. */
                covered = p;
                capacity = next;
            }
            covered[n++] = (interval_t){old->start_ms,old->end_ms};
        }
        if (n > 1) qsort(covered,n,sizeof(*covered),by_start);
        int64_t left = a;
        for (size_t j = 0; j <= n && left < b; ++j) {
            int64_t right = j < n ? covered[j].start : b;
            if (right > left) {
                int part = (int)(((int64_t)sec*(right-a))/span - ((int64_t)sec*(left-a))/span);
                if (part > 0) add_clock_segment(h, left, right, part);
            }
            if (j < n && covered[j].end > left) left = covered[j].end;
        }
    }
done:
    free(covered);
    if (h->n_sessions>1) qsort(h->sessions,h->n_sessions,sizeof(*h->sessions),cmp_session_desc);
    if (h->n_days>1) qsort(h->days,h->n_days,sizeof(*h->days),cmp_day_asc);
}

void activity_history_free(activity_history_t *histories, size_t count) {
    if (!histories) return;
    for (size_t i = 0; i < count; i++) {
        free(histories[i].days);
        free(histories[i].sessions);
        memset(&histories[i], 0, sizeof(histories[i]));
    }
}

const char *activity_read_all(const char *uri, uint32_t uid, activity_title_t *titles,
                              size_t recover_count, size_t total_count,
                              activity_history_t *histories) {
    if (!total_count) return "not_needed";
    if (recover_count > total_count) recover_count = total_count;
    if (!uid || uid == 255 || uid == UINT32_MAX) return "no_user";
    sqlite3 *db = NULL;
    sqlite3_stmt *rows = NULL;
    sessions_t *sessions = NULL;
    const char *status = "unavailable";
    const char *slots[4] = {"NULL", "NULL", "NULL", "NULL"};
    if (tv_sqlite_open_ro(uri, &db, NULL) != SQLITE_OK) goto done;
    status = "read_error";
    struct timespec deadline;
    if (clock_gettime(CLOCK_MONOTONIC, &deadline)) goto done;
    deadline.tv_sec += READ_BUDGET_SEC;
    sqlite3_progress_handler(db, 2000, expired, &deadline);
    if (sqlite3_exec(db, "PRAGMA query_only=1", NULL, NULL, NULL) != SQLITE_OK) goto done;
    int mask = activity_user_slots(db, "tbl_log", slots);
    if (mask < 0) goto done;
    if (!mask) { status = "no_user_fields"; goto done; }
    if (prepare_events(db, slots, uid, &rows) != 0) goto done;

    int rc;
    sessions = calloc(1,sizeof(*sessions));
    if (!sessions) goto done;
    sessions->index.titles = titles;
    sessions->index.count = total_count;
    if (total_count <= 512) {
        for (size_t i = 0; i < total_count; ++i) {
            uint16_t *slot = title_slot(sessions->index.slots,1024,titles,activity_id,titles[i].title_id,0);
            if (!*slot) *slot = (uint16_t)(i+1);
        }
    }
    size_t seen = 0;
    while ((rc = sqlite3_step(rows)) == SQLITE_ROW) {
        if (++seen % 256 == 0 && expired(&deadline)) { status = "limited"; goto done; }
        activity_event_t event = {0};
        if (!read_event(rows, uid, &sessions->index, &event)) continue;
        session_t *session = session_key(sessions,event.title,event.id,1);
        if (!session) { status = "limited"; goto done; }
        accumulate(session,&event);
    }
    if (rc == SQLITE_INTERRUPT) status = "limited";
    if (rc != SQLITE_DONE) goto done; /* Never publish a partially read log. */
    for (size_t i = 0; i < sessions->used; ++i) {
        const session_t *s = &sessions->items[i];
        if (!s->priority || s->personal >= 0 || s->multi) continue;
        rc = mark_shared_keys(db, slots, uid, sessions);
        if (rc == SQLITE_INTERRUPT) status = "limited";
        if (rc != SQLITE_DONE) goto done;
        break;
    }
    status = "no_matches";
    for (size_t i = 0; i < sessions->used; ++i) {
        const session_t *s = &sessions->items[i];
        int source = 0;
        int seconds = session_seconds(s, &source);
        if (seconds > 0) {
            if ((size_t)s->title < recover_count) {
                activity_title_t *title = &titles[s->title];
                title->seconds += seconds;
                title->by_source[source] += seconds;
                title->sessions++;
                status = "ok";
            }
            if (histories) {
                record_session_history(&histories[s->title], s, seconds);
            }
            activity_title_t *title = &titles[s->title];
            if (s->precise_end && s->end >= MIN_HISTORY_MS && s->end <= MAX_HISTORY_MS) {
                if (title->latest_log_end_ms >= 0 && s->end > title->latest_log_end_ms)
                    title->latest_log_end_ms = s->end;
            } else {
                title->latest_log_end_ms = -1;
            }
        }
    }
    if (histories) {
        for (size_t i = 0; i < total_count; i++) {
            if (histories[i].n_days > 1) {
                qsort(histories[i].days, histories[i].n_days, sizeof(activity_day_t), cmp_day_asc);
            }
            if (histories[i].n_sessions > 1) {
                qsort(histories[i].sessions, histories[i].n_sessions, sizeof(activity_session_rec_t), cmp_session_desc);
            }
        }
    }
done:
    if (sessions) { free(sessions->items); free(sessions); }
    sqlite3_finalize(rows);
    if (db) sqlite3_close(db);
    return status;
}

const char *activity_read_totals(const char *uri, uint32_t uid, activity_title_t *titles, size_t count) {
    return activity_read_all(uri, uid, titles, count, count, NULL);
}
