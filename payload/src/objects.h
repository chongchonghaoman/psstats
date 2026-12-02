#ifndef PS5STATS_OBJECTS_H
#define PS5STATS_OBJECTS_H

#include "config.h"
#include "state.h"

#include <stddef.h>
#include <stdint.h>

#define OBJ_OK           0
#define OBJ_ERR_FAIL    -1
#define OBJ_ERR_QUOTA   -2
#define OBJ_ERR_CHANGED -3
#define OBJ_ERR_BUDGET  -4

typedef struct obj_upload_stats {
    uint64_t uploaded_objects;
    uint64_t uploaded_bytes;
    uint64_t dedup_hits;
    uint64_t zero_chunks;
    int quota_exceeded;
    long long quota_used;
    long long quota_limit;
} obj_upload_stats_t;

void objects_sha256_hex(const void *data, size_t len, char out_hex[65]);
int objects_is_all_zero(const void *data, size_t len);
int objects_compress_chunk(const uint8_t *raw, size_t raw_len, uint8_t **out_buf, size_t *out_len, const char **out_encoding);

int objects_check_hashes(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const char (*hashes)[65],
    size_t count,
    int *out_missing,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap
);

int objects_upload_one(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const char *hash,
    const uint8_t *raw,
    size_t raw_len,
    size_t budget_limit_bytes,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap
);

int objects_ship_buffer(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const void *buf,
    size_t len,
    obj_chunk_list_t *out_chunks,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap
);

int objects_ship_file(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const char *logical_path,
    int check_consistency,
    size_t budget_limit_bytes,
    long long *out_size,
    long long *out_mtime,
    obj_chunk_list_t *out_chunks,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap,
    int *out_errno
);

#endif
