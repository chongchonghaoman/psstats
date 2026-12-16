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
    int64_t seconds;
    int64_t by_source[ACT_SOURCES];
    int sessions;
} activity_title_t;

const char *activity_read_totals(const char *immutable_uri, uint32_t uid,
                                 activity_title_t *titles, size_t count);

#endif
