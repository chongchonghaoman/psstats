#include "json.h"

#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int jb_init(json_buf_t *jb, size_t init_cap, size_t max_bytes) {
    memset(jb, 0, sizeof(*jb));
    if (init_cap < 256) {
        init_cap = 256;
    }
    jb->data = (char *)malloc(init_cap);
    if (!jb->data) {
        jb->oom = 1;
        return -1;
    }
    jb->cap = init_cap;
    jb->max_bytes = max_bytes;
    jb->data[0] = '\0';
    return 0;
}

void jb_free(json_buf_t *jb) {
    if (!jb) {
        return;
    }
    free(jb->data);
    jb->data = NULL;
    jb->len = 0;
    jb->cap = 0;
}

int jb_near_limit(const json_buf_t *jb, size_t reserve_bytes) {
    if (!jb || jb->oom || jb->truncated) {
        return 1;
    }
    if (jb->max_bytes > 0 && jb->len + reserve_bytes >= jb->max_bytes) {
        return 1;
    }
    return 0;
}

static int jb_ensure(json_buf_t *jb, size_t extra) {
    if (jb->oom) {
        return 0;
    }
    if (jb->max_bytes > 0 && (extra > jb->max_bytes || jb->len + extra > jb->max_bytes)) {
        jb->truncated = 1;
        return 0;
    }
    size_t needed = jb->len + extra + 1;
    if (needed <= jb->cap) {
        return 1;
    }
    size_t new_cap = jb->cap ? jb->cap : 256;
    while (new_cap < needed) {
        if (new_cap > SIZE_MAX / 2) {
            new_cap = needed;
            break;
        }
        new_cap *= 2;
    }
    if (jb->max_bytes > 0 && new_cap > jb->max_bytes + 1) {
        new_cap = jb->max_bytes + 1;
    }
    if (new_cap < needed) {
        jb->truncated = 1;
        return 0;
    }
    char *p = (char *)realloc(jb->data, new_cap);
    if (!p) {
        jb->oom = 1;
        return 0;
    }
    jb->data = p;
    jb->cap = new_cap;
    return 1;
}

void jb_raw(json_buf_t *jb, const char *s, size_t n) {
    if (!s || n == 0) {
        return;
    }
    if (!jb_ensure(jb, n)) {
        return;
    }
    memcpy(jb->data + jb->len, s, n);
    jb->len += n;
    jb->data[jb->len] = '\0';
}

void jb_puts(json_buf_t *jb, const char *s) {
    if (!s) {
        return;
    }
    jb_raw(jb, s, strlen(s));
}

void jb_putc(json_buf_t *jb, char c) {
    if (!jb_ensure(jb, 1)) {
        return;
    }
    jb->data[jb->len++] = c;
    jb->data[jb->len] = '\0';
}

void jb_printf(json_buf_t *jb, const char *fmt, ...) {
    va_list ap, ap2;
    va_start(ap, fmt);
    va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n < 0) {
        va_end(ap2);
        return;
    }
    if (!jb_ensure(jb, (size_t)n)) {
        va_end(ap2);
        return;
    }
    vsnprintf(jb->data + jb->len, (size_t)n + 1, fmt, ap2);
    va_end(ap2);
    jb->len += (size_t)n;
}

static size_t utf8_seq_len(const unsigned char *p, size_t avail) {
    if (avail == 0) {
        return 0;
    }
    unsigned char b0 = p[0];
    if (b0 < 0x80) {
        return 1;
    }
    if ((b0 & 0xE0) == 0xC0) {
        if (avail < 2 || b0 < 0xC2) {
            return 0;
        }
        if ((p[1] & 0xC0) != 0x80) {
            return 0;
        }
        return 2;
    }
    if ((b0 & 0xF0) == 0xE0) {
        if (avail < 3) {
            return 0;
        }
        unsigned char b1 = p[1], b2 = p[2];
        if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80) {
            return 0;
        }
        if (b0 == 0xE0 && b1 < 0xA0) {
            return 0;
        }
        if (b0 == 0xED && b1 >= 0xA0) {
            return 0;
        }
        return 3;
    }
    if ((b0 & 0xF8) == 0xF0) {
        if (avail < 4 || b0 > 0xF4) {
            return 0;
        }
        unsigned char b1 = p[1], b2 = p[2], b3 = p[3];
        if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80 || (b3 & 0xC0) != 0x80) {
            return 0;
        }
        if (b0 == 0xF0 && b1 < 0x90) {
            return 0;
        }
        if (b0 == 0xF4 && b1 > 0x8F) {
            return 0;
        }
        return 4;
    }
    return 0;
}

void jb_str_n(json_buf_t *jb, const char *s, size_t max_bytes) {
    if (!s) {
        jb_puts(jb, "null");
        return;
    }
    jb_putc(jb, '"');
    const unsigned char *p = (const unsigned char *)s;
    size_t slen = strlen(s);
    size_t limit = (max_bytes != (size_t)-1 && slen > max_bytes) ? max_bytes : slen;
    size_t i = 0;

    while (i < limit) {
        unsigned char c = p[i];
        if (c < 0x80) {
            switch (c) {
                case '"':  jb_puts(jb, "\\\""); break;
                case '\\': jb_puts(jb, "\\\\"); break;
                case '\b': jb_puts(jb, "\\b"); break;
                case '\f': jb_puts(jb, "\\f"); break;
                case '\n': jb_puts(jb, "\\n"); break;
                case '\r': jb_puts(jb, "\\r"); break;
                case '\t': jb_puts(jb, "\\t"); break;
                default:
                    if (c < 0x20 || c == 0x7f) {
                        jb_printf(jb, "\\u%04x", (unsigned int)c);
                    } else {
                        jb_putc(jb, (char)c);
                    }
                    break;
            }
            i++;
        } else {
            size_t seq = utf8_seq_len(p + i, slen - i);
            if (seq > 0) {
                if (i + seq > limit) {
                    break;
                }
                jb_raw(jb, (const char *)(p + i), seq);
                i += seq;
            } else {
                jb_puts(jb, "\\ufffd");
                i++;
            }
        }
    }
    jb_putc(jb, '"');
}

void jb_str(json_buf_t *jb, const char *s) {
    jb_str_n(jb, s, (size_t)-1);
}

void jb_int(json_buf_t *jb, long long v) {
    jb_printf(jb, "%lld", v);
}

void jb_uint(json_buf_t *jb, unsigned long long v) {
    jb_printf(jb, "%llu", v);
}

void jb_bool(json_buf_t *jb, int v) {
    jb_puts(jb, v ? "true" : "false");
}

void jb_null(json_buf_t *jb) {
    jb_puts(jb, "null");
}

void jb_comma(json_buf_t *jb, int *first) {
    if (*first) {
        *first = 0;
    } else {
        jb_putc(jb, ',');
    }
}

void jb_key(json_buf_t *jb, int *first, const char *key) {
    jb_comma(jb, first);
    jb_str(jb, key);
    jb_putc(jb, ':');
}
