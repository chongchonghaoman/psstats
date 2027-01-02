#ifndef PSSTATS_ACTIVITY_TIME_H
#define PSSTATS_ACTIVITY_TIME_H

#include <stddef.h>
#include <stdint.h>

enum { ACT_SLOT, ACT_SCALAR, ACT_TOTAL_FG, ACT_ELAPSED, ACT_RTC, ACT_SOURCES };

/* Callers supply only titles from one verified local player's library.
   Only per-title totals leave the reader, never the log or its identifiers. */
typedef struct {
    const char *title_id;
    int64_t native_seconds;
    int64_t clock_seconds;
    int64_t foreground_ms;
    int64_t legacy_ms;
    int clock_sessions;
    int clock_ready;
    int use_clock; /* The verified native counter is missing or stalled. */
    int saved_history;
    int64_t seconds;
    /* Greatest trustworthy end timestamp among adopted system-log sessions.
       Zero means no log session; -1 means a usable session lacked a safe time. */
    int64_t latest_log_end_ms;
    int64_t by_source[ACT_SOURCES];
    int sessions;
} activity_title_t;

typedef struct {
    char date[11]; /* YYYY-MM-DD in Asia/Shanghai (UTC+8) */
    int duration_sec;
} activity_day_t;

typedef struct {
    int64_t start_ms;
    int64_t end_ms;
    int duration_sec;
} activity_session_rec_t;

typedef struct {
    activity_day_t *days;
    size_t n_days;
    size_t cap_days;
    activity_session_rec_t *sessions;
    size_t n_sessions;
    size_t cap_sessions;
} activity_history_t;

const char *activity_read_totals(const char *immutable_uri, uint32_t uid,
                                 activity_title_t *titles, size_t count);
const char *activity_read_all(const char *immutable_uri, uint32_t uid,
                              activity_title_t *titles, size_t recover_count,
                              size_t total_count, activity_history_t *histories);
void activity_history_free(activity_history_t *histories, size_t count);

/* Merge locally persisted foreground spans into the already-read log history.
   Spans are consumed in observation order; overlapping/replayed time is added
   once, and invalid dates never create fabricated daily buckets. */
void activity_merge_clock(activity_history_t *h, const activity_session_rec_t *spans,
                          size_t count);

#endif
