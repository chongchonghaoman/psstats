#ifndef PS5STATS_MANIFEST_H
#define PS5STATS_MANIFEST_H

#include "common.h"
#include "config.h"
#include "json.h"
#include "objects.h"
#include "state.h"

#include <stddef.h>
#include <stdint.h>

typedef struct manifest_user {
    char uid[64];
    char name[128];
} manifest_user_t;

typedef struct manifest_file {
    char *path;
    char kind[32];
    char uid[64];
    char title_id[32];
    char npwr[32];
    char entry[64];
    long long size;
    long long mtime;
    char status[32];
    char *error;
    obj_chunk_list_t chunks;
} manifest_file_t;

typedef struct manifest_ucp_entry {
    char name[33];
    uint64_t size;
} manifest_ucp_entry_t;

typedef struct manifest_ucp_toc {
    char npwr[32];
    manifest_ucp_entry_t *entries;
    size_t count;
    size_t cap;
} manifest_ucp_toc_t;

typedef struct manifest_skipped {
    char *item;
    char reason[64];
} manifest_skipped_t;

typedef struct manifest {
    char phase[16];
    long long generated_at_unix;
    char fw[32];
    char fw_hex[16];
    int big_app_running;

    manifest_user_t *users;
    size_t user_count;
    size_t user_cap;

    manifest_file_t *files;
    size_t file_count;
    size_t file_cap;

    manifest_ucp_toc_t *ucp_tocs;
    size_t ucp_toc_count;
    size_t ucp_toc_cap;

    manifest_skipped_t *skipped;
    size_t skipped_count;
    size_t skipped_cap;

    obj_upload_stats_t stats;
    size_t errors_count;
} manifest_t;

void manifest_init(manifest_t *m, const char *phase);
void manifest_free(manifest_t *m);

int manifest_add_user(manifest_t *m, const char *uid, const char *name);
manifest_file_t *manifest_add_file(
    manifest_t *m,
    const char *path,
    const char *kind,
    const char *uid,
    const char *title_id,
    const char *npwr,
    const char *entry,
    long long size,
    long long mtime,
    const char *status,
    const char *error,
    const obj_chunk_list_t *chunks
);
int manifest_add_ucp_toc_entry(manifest_t *m, const char *npwr, const char *name, uint64_t size);
int manifest_add_skipped(manifest_t *m, const char *item, const char *reason);

int manifest_serialize(const manifest_t *m, json_buf_t *jb);
int manifest_upload(const ps5stats_config_t *cfg, const manifest_t *m, int *out_ingest_games, char *err_buf, size_t err_cap);

#endif
