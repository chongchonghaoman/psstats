#ifndef PSSTATS_TV_APP_H
#define PSSTATS_TV_APP_H

#include <pthread.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>

#define PSSTATS_TV_VERSION      "0.2.0"
#define PSSTATS_TV_PORT         7788
#define PSSTATS_TV_TIMEOUT_SEC  1800
#define PSSTATS_TILE_ID         "PSST00001"
#define PSSTATS_TV_DATA_DIR     "/data/ps5stats"
#define PSSTATS_TV_LOG_PATH     "/data/ps5stats/psstats.log"

typedef struct tv_snapshot {
    char uid_hex[9];
    char uid_dec[16];
    char profile_name[128];
    char *profile_json;
    size_t profile_len;
    char *artwork_json;
    size_t artwork_len;
    uint8_t sha256[32];
    int games_count;
    int trophy_games_count;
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
