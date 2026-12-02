#ifndef PS5STATS_STATE_H
#define PS5STATS_STATE_H

#include <stddef.h>
#include <stdint.h>

#define PS5STATS_STATE_MAX_BYTES   (4u * 1024u * 1024u)
#define PS5STATS_MAX_UPLOADED_HASH 20000u

typedef struct obj_chunk {
    char h[65];
    size_t n;
    int z;
} obj_chunk_t;

typedef struct obj_chunk_list {
    obj_chunk_t *items;
    size_t count;
    size_t cap;
} obj_chunk_list_t;

typedef struct state_file_entry {
    char *path;
    long long size;
    long long mtime;
    obj_chunk_list_t chunks;
} state_file_entry_t;

typedef struct state_hash_node {
    char h[65];
    size_t order_idx;
    struct state_hash_node *next;
} state_hash_node_t;

typedef struct state_cache {
    state_file_entry_t *files;
    size_t file_count;
    size_t file_cap;

    /* FIFO ring/array of uploaded hashes up to PS5STATS_MAX_UPLOADED_HASH */
    char (*uploaded)[65];
    size_t uploaded_count;
    size_t uploaded_cap;

    /* Open-addressing hash index for fast uploaded lookup (entries: index+1, 0=empty) */
    size_t *hash_buckets;
    size_t hash_bucket_cap;
} state_cache_t;

void chunk_list_init(obj_chunk_list_t *cl);
void chunk_list_free(obj_chunk_list_t *cl);
int chunk_list_add(obj_chunk_list_t *cl, const char *h, size_t n, int z);
int chunk_list_copy(obj_chunk_list_t *dst, const obj_chunk_list_t *src);

void state_cache_init(state_cache_t *sc);
void state_cache_free(state_cache_t *sc);

int state_cache_load(state_cache_t *sc);
int state_cache_parse(state_cache_t *sc, const char *json, size_t json_len);
int state_cache_save(const state_cache_t *sc);

const state_file_entry_t *state_cache_find_file(const state_cache_t *sc, const char *path);
int state_cache_put_file(state_cache_t *sc, const char *path, long long size, long long mtime, const obj_chunk_list_t *chunks);

int state_cache_has_uploaded(const state_cache_t *sc, const char *h);
int state_cache_mark_uploaded(state_cache_t *sc, const char *h);

#endif
