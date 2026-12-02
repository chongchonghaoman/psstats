#ifndef PS5STATS_COMMON_H
#define PS5STATS_COMMON_H

#include <stddef.h>
#include <stdint.h>

#define PS5STATS_VERSION        "1.0.0"
#define PS5STATS_SYNC_SCHEMA    "ps5stats.sync/1"

#define PS5STATS_DATA_DIR       "/data/ps5stats"
#define PS5STATS_CONFIG_PATH    "/data/ps5stats/upload.json"
#define PS5STATS_LOG_PATH       "/data/ps5stats/ps5stats.log"
#define PS5STATS_STATE_PATH     "/data/ps5stats/state.json"
#define PS5STATS_LAST_SYNC_PATH "/data/ps5stats/last_sync.json"

#define MAX_LOG_BYTES           (512u * 1024u)

typedef struct ps5stats_error {
    char *path;
    char *message;
    int errnum;
} ps5stats_error_t;

typedef struct ps5stats_error_list {
    ps5stats_error_t *items;
    size_t count;
    size_t cap;
} ps5stats_error_list_t;

void error_list_init(ps5stats_error_list_t *el);
void error_list_free(ps5stats_error_list_t *el);
void error_list_add(ps5stats_error_list_t *el, const char *path, const char *msg, int errnum);

const char *rootpath(const char *abs_path, char *buf, size_t buflen);
int ps5stats_write_file(const char *logical_path, const char *data, size_t len, int append);
int ps5stats_read_file(const char *logical_path, size_t max_bytes, char **out_buf, size_t *out_len, int *out_errno);

void ps5stats_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
const char *ps5stats_log_data(size_t *out_len);

#endif
