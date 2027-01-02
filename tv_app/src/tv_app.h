#ifndef PSSTATS_TV_APP_H
#define PSSTATS_TV_APP_H

#include <pthread.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>

#define PSSTATS_TV_VERSION      "0.3.5"
#define PSSTATS_TV_BUILD        30505
#define PSSTATS_TV_PORT         7788
#define TV_MAX_LIBRARY          500
#define PSSTATS_TILE_ID         "PSST00001"
#define PSSTATS_TV_DATA_DIR     "/data/ps5stats"
#define PSSTATS_TV_LOG_PATH     "/data/ps5stats/psstats.log"

typedef struct tv_cover_binding {
    char title_id[16], npwr[16];
} tv_cover_binding_t;

typedef struct tv_snapshot {
    char uid_hex[9];
    char uid_dec[16];
    char profile_name[128];
    char *profile_json;
    char *time_fields; /* Support upload only, never serialized into the profile. */
    char *clock_json; /* Cumulative per-title samples, only for authenticated merge. */
    char *upgrade_json; /* Frozen pre-upgrade counters, scoped to a registered account. */
    size_t profile_len;
    size_t live_offset, live_len;
    char *artwork_json;
    size_t artwork_len;
    tv_cover_binding_t *cover_bindings;
    size_t cover_binding_count;
    uint8_t sha256[32];
    int games_count;
    int trophy_games_count;
    int library_count;
    int native_column;
    int zero_times;
    int glt_positive;
    int concept_matched;
    int concept_positive;
    int access_dates;
    char date_sources[TV_MAX_LIBRARY + 1];
    int unknown_times;
    int activity_games;
    int timer_native, timer_clock, timer_log;
    int64_t timer_seconds;
    uint64_t timer_revision;
    int activity_sessions;
    const char *activity_status;
    const char *scan_status; /* Static diagnostic code, no player identifiers. */
    const char *app_db_mode;
    const char *log_db_mode;
    time_t captured_at;
} tv_snapshot_t;

typedef struct tv_runtime {
    int port;
    int listen_fd;
    long pid;
    uint32_t fw_version;
    int netctl_rc;
    int usersvc_rc;
    int browser_rc;
    int tile_rc;
    time_t started_at;
    char ip[64];
    volatile sig_atomic_t stop_requested;
    pthread_mutex_t mu;
    tv_snapshot_t snap;
} tv_runtime_t;

void tv_snapshot_free(tv_snapshot_t *snap);
void tv_notify(const char *msg);
void tv_get_local_ipv4(char *buf, size_t len);
size_t tv_log_copy(char *dst, size_t cap);
void tv_ensure_dir(const char *logical_dir);

#endif
