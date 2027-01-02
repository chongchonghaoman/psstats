#include "activity_time.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

#define M(x) ((int64_t)(x) * 1000)

int main(void) {
    activity_history_t h = {0};
    /* A ten minute log ending at 16:10 UTC, already in its day bucket. */
    h.sessions = (activity_session_rec_t *)malloc(sizeof(*h.sessions));
    h.cap_sessions = 1;
    h.sessions[0] = (activity_session_rec_t){M(1798732800), M(1798733400), 600};
    h.n_sessions = 1;
    h.days = (activity_day_t *)malloc(sizeof(*h.days));
    h.cap_days = h.n_days = 1;
    memcpy(h.days[0].date, "2027-01-01", 11);
    h.days[0].duration_sec = 600;

    /* Full overlap, partial overlap, and two disjoint intervals in reverse order. */
    activity_session_rec_t spans[] = {
        {M(1798732800), M(1798733400), 600},
        {M(1798733800), M(1798733900), 100},
        {M(1798733100), M(1798733700), 600},
        {M(1798733800), M(1798733900), 100}, /* replay */
    };
    activity_merge_clock(&h, spans, sizeof(spans) / sizeof(spans[0]));
    /* Only the 300s tail and a disjoint 100s interval are new. */
    assert(h.n_sessions == 3);
    assert(h.sessions[0].duration_sec == 100);
    assert(h.sessions[1].duration_sec == 300);
    assert(h.sessions[2].duration_sec == 600);
    /* Existing day entry is incremented, never duplicated. */
    assert(h.n_days == 1 && h.days[0].duration_sec == 1000);

    activity_history_free(&h, 1);
    h = (activity_history_t){0};
    /* Crosses UTC+8 midnight: 8 seconds on the old local day, 12 on the new. */
    activity_session_rec_t midnight = {M(1798732792), M(1798732812), 20};
    activity_merge_clock(&h, &midnight, 1);
    assert(h.n_days == 2);
    assert(h.days[0].duration_sec == 8 && h.days[1].duration_sec == 12);
    activity_history_free(&h, 1);

    h = (activity_history_t){0};
    /* Invalid dates never enter the calendar. The total is in the ledger. */
    activity_session_rec_t invalid = {0, 0, 17};
    activity_merge_clock(&h, &invalid, 1);
    assert(h.n_sessions == 0 && h.n_days == 0);
    activity_history_free(&h, 1);
    return 0;
}
