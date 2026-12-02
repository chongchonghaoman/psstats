#ifndef PS5STATS_JSON_H
#define PS5STATS_JSON_H

#include <stddef.h>

typedef struct json_buf {
    char *data;
    size_t len;
    size_t cap;
    size_t max_bytes;
    int truncated;
    int oom;
} json_buf_t;

int jb_init(json_buf_t *jb, size_t init_cap, size_t max_bytes);
void jb_free(json_buf_t *jb);

int jb_near_limit(const json_buf_t *jb, size_t reserve_bytes);

void jb_raw(json_buf_t *jb, const char *s, size_t n);
void jb_puts(json_buf_t *jb, const char *s);
void jb_putc(json_buf_t *jb, char c);
void jb_printf(json_buf_t *jb, const char *fmt, ...) __attribute__((format(printf, 2, 3)));

void jb_str(json_buf_t *jb, const char *s);
void jb_str_n(json_buf_t *jb, const char *s, size_t max_bytes);
void jb_int(json_buf_t *jb, long long v);
void jb_uint(json_buf_t *jb, unsigned long long v);
void jb_bool(json_buf_t *jb, int v);
void jb_null(json_buf_t *jb);

void jb_comma(json_buf_t *jb, int *first);
void jb_key(json_buf_t *jb, int *first, const char *key);

#endif
