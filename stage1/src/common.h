#ifndef PSSTATS_STAGE1_COMMON_H
#define PSSTATS_STAGE1_COMMON_H

#include <pthread.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>

#define PSSTATS_STAGE1_VERSION     "0.1.1-stage1"
#define PSSTATS_STAGE1_PORT        7788
#define PSSTATS_STAGE1_TIMEOUT_SEC 1800
#define PSSTATS_TILE_ID            "PSST00001"

#define PSSTATS_DATA_DIR           "/data/ps5stats"
#define PSSTATS_STAGE1_LOG_PATH    "/data/ps5stats/stage1.log"
#define PSSTATS_MAX_LOG_BYTES      (128u * 1024u)

typedef struct stage1_runtime {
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
} stage1_runtime_t;

void stage1_log_init(void);
void stage1_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
size_t stage1_log_copy(char *dst, size_t cap);

#endif
