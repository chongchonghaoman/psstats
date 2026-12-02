#include "state.h"
#include "common.h"
#include "json.h"

#include <ctype.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void chunk_list_init(obj_chunk_list_t *cl) {
    memset(cl, 0, sizeof(*cl));
}

void chunk_list_free(obj_chunk_list_t *cl) {
    if (!cl) return;
    free(cl->items);
    cl->items = NULL;
    cl->count = 0;
    cl->cap = 0;
}

int chunk_list_add(obj_chunk_list_t *cl, const char *h, size_t n, int z) {
    if (!cl || !h) return -1;
    if (cl->count == cl->cap) {
        size_t nc = cl->cap ? cl->cap * 2 : 8;
        obj_chunk_t *p = (obj_chunk_t *)realloc(cl->items, nc * sizeof(*p));
        if (!p) return -1;
        cl->items = p;
        cl->cap = nc;
    }
    obj_chunk_t *c = &cl->items[cl->count++];
    snprintf(c->h, sizeof(c->h), "%s", h);
    c->n = n;
    c->z = z ? 1 : 0;
    return 0;
}

int chunk_list_copy(obj_chunk_list_t *dst, const obj_chunk_list_t *src) {
    chunk_list_init(dst);
    if (!src || src->count == 0) {
        return 0;
    }
    dst->items = (obj_chunk_t *)malloc(src->count * sizeof(obj_chunk_t));
    if (!dst->items) return -1;
    memcpy(dst->items, src->items, src->count * sizeof(obj_chunk_t));
    dst->count = src->count;
    dst->cap = src->count;
    return 0;
}

static uint64_t fnv1a_64(const char *s) {
    uint64_t h = 14695981039346656037ULL;
    while (*s) {
        h ^= (unsigned char)*s++;
        h *= 1099511628211ULL;
    }
    return h;
}

static int rebuild_hash_index(state_cache_t *sc) {
    size_t want = 64;
    while (want < sc->uploaded_count * 2 + 16) {
        want *= 2;
    }
    size_t *b = (size_t *)calloc(want, sizeof(size_t));
    if (!b) return -1;
    size_t mask = want - 1;
    for (size_t i = 0; i < sc->uploaded_count; i++) {
        size_t slot = (size_t)fnv1a_64(sc->uploaded[i]) & mask;
        while (b[slot] != 0) {
            slot = (slot + 1) & mask;
        }
        b[slot] = i + 1;
    }
    free(sc->hash_buckets);
    sc->hash_buckets = b;
    sc->hash_bucket_cap = want;
    return 0;
}

void state_cache_init(state_cache_t *sc) {
    memset(sc, 0, sizeof(*sc));
}

void state_cache_free(state_cache_t *sc) {
    if (!sc) return;
    for (size_t i = 0; i < sc->file_count; i++) {
        free(sc->files[i].path);
        chunk_list_free(&sc->files[i].chunks);
    }
    free(sc->files);
    free(sc->uploaded);
    free(sc->hash_buckets);
    memset(sc, 0, sizeof(*sc));
}

int state_cache_has_uploaded(const state_cache_t *sc, const char *h) {
    if (!sc || !h || sc->uploaded_count == 0 || sc->hash_bucket_cap == 0) {
        return 0;
    }
    size_t mask = sc->hash_bucket_cap - 1;
    size_t slot = (size_t)fnv1a_64(h) & mask;
    while (sc->hash_buckets[slot] != 0) {
        size_t idx = sc->hash_buckets[slot] - 1;
        if (strcmp(sc->uploaded[idx], h) == 0) {
            return 1;
        }
        slot = (slot + 1) & mask;
    }
    return 0;
}

int state_cache_mark_uploaded(state_cache_t *sc, const char *h) {
    if (!sc || !h || strlen(h) != 64) {
        return -1;
    }
    if (state_cache_has_uploaded(sc, h)) {
        return 0;
    }
    if (sc->uploaded_count >= PS5STATS_MAX_UPLOADED_HASH) {
        /* Drop oldest entries beyond cap */
        size_t drop = (sc->uploaded_count - PS5STATS_MAX_UPLOADED_HASH) + 1;
        size_t rem = sc->uploaded_count - drop;
        memmove(sc->uploaded, sc->uploaded + drop, rem * sizeof(sc->uploaded[0]));
        sc->uploaded_count = rem;
        if (rebuild_hash_index(sc) != 0) {
            return -1;
        }
    }
    if (sc->uploaded_count == sc->uploaded_cap) {
        size_t nc = sc->uploaded_cap ? sc->uploaded_cap * 2 : 256;
        if (nc > PS5STATS_MAX_UPLOADED_HASH) nc = PS5STATS_MAX_UPLOADED_HASH;
        char (*p)[65] = (char (*)[65])realloc(sc->uploaded, nc * sizeof(*p));
        if (!p) return -1;
        sc->uploaded = p;
        sc->uploaded_cap = nc;
    }
    memcpy(sc->uploaded[sc->uploaded_count], h, 65);
    sc->uploaded_count++;

    if (sc->hash_bucket_cap == 0 || sc->uploaded_count * 2 >= sc->hash_bucket_cap) {
        return rebuild_hash_index(sc);
    }
    size_t mask = sc->hash_bucket_cap - 1;
    size_t slot = (size_t)fnv1a_64(h) & mask;
    while (sc->hash_buckets[slot] != 0) {
        slot = (slot + 1) & mask;
    }
    sc->hash_buckets[slot] = sc->uploaded_count;
    return 0;
}

const state_file_entry_t *state_cache_find_file(const state_cache_t *sc, const char *path) {
    if (!sc || !path) return NULL;
    for (size_t i = 0; i < sc->file_count; i++) {
        if (strcmp(sc->files[i].path, path) == 0) {
            return &sc->files[i];
        }
    }
    return NULL;
}

int state_cache_put_file(state_cache_t *sc, const char *path, long long size, long long mtime, const obj_chunk_list_t *chunks) {
    if (!sc || !path || !chunks) return -1;
    for (size_t i = 0; i < sc->file_count; i++) {
        if (strcmp(sc->files[i].path, path) == 0) {
            obj_chunk_list_t copy;
            if (chunk_list_copy(&copy, chunks) != 0) return -1;
            chunk_list_free(&sc->files[i].chunks);
            sc->files[i].chunks = copy;
            sc->files[i].size = size;
            sc->files[i].mtime = mtime;
            return 0;
        }
    }
    if (sc->file_count == sc->file_cap) {
        size_t nc = sc->file_cap ? sc->file_cap * 2 : 64;
        state_file_entry_t *p = (state_file_entry_t *)realloc(sc->files, nc * sizeof(*p));
        if (!p) return -1;
        sc->files = p;
        sc->file_cap = nc;
    }
    state_file_entry_t *e = &sc->files[sc->file_count];
    memset(e, 0, sizeof(*e));
    e->path = strdup(path);
    if (!e->path) return -1;
    if (chunk_list_copy(&e->chunks, chunks) != 0) {
        free(e->path);
        return -1;
    }
    e->size = size;
    e->mtime = mtime;
    sc->file_count++;
    return 0;
}

/* Minimal JSON parser for state.json */
typedef struct sp_cur {
    const char *p;
    const char *end;
} sp_cur_t;

static void sp_skip_ws(sp_cur_t *c) {
    while (c->p < c->end) {
        char ch = *c->p;
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') c->p++;
        else break;
    }
}

static int sp_hex_val(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + (ch - 'a');
    if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
    return -1;
}

static int sp_parse_string_alloc(sp_cur_t *c, char **out, size_t max_len) {
    sp_skip_ws(c);
    if (c->p >= c->end || *c->p != '"') return -1;
    c->p++;
    size_t cap = 64;
    size_t w = 0;
    char *buf = out ? (char *)malloc(cap) : NULL;
    if (out && !buf) return -1;

    while (c->p < c->end) {
        unsigned char ch = (unsigned char)*c->p++;
        if (ch == '"') {
            if (buf) buf[w] = '\0';
            if (out) *out = buf;
            return 0;
        }
        if (ch < 0x20) { free(buf); return -1; }
        unsigned char tmp[3];
        size_t tlen = 0;
        if (ch == '\\') {
            if (c->p >= c->end) { free(buf); return -1; }
            char esc = *c->p++;
            if (esc == '"' || esc == '\\' || esc == '/') { tmp[0] = (unsigned char)esc; tlen = 1; }
            else if (esc == 'b') { tmp[0] = '\b'; tlen = 1; }
            else if (esc == 'f') { tmp[0] = '\f'; tlen = 1; }
            else if (esc == 'n') { tmp[0] = '\n'; tlen = 1; }
            else if (esc == 'r') { tmp[0] = '\r'; tlen = 1; }
            else if (esc == 't') { tmp[0] = '\t'; tlen = 1; }
            else if (esc == 'u') {
                if (c->end - c->p < 4) { free(buf); return -1; }
                int cp = 0;
                for (int i = 0; i < 4; i++) {
                    int hv = sp_hex_val(c->p[i]);
                    if (hv < 0) { free(buf); return -1; }
                    cp = (cp << 4) | hv;
                }
                c->p += 4;
                if (cp < 0x80) { tmp[0] = (unsigned char)cp; tlen = 1; }
                else if (cp < 0x800) {
                    tmp[0] = (unsigned char)(0xC0 | (cp >> 6));
                    tmp[1] = (unsigned char)(0x80 | (cp & 0x3F));
                    tlen = 2;
                } else {
                    tmp[0] = (unsigned char)(0xE0 | (cp >> 12));
                    tmp[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
                    tmp[2] = (unsigned char)(0x80 | (cp & 0x3F));
                    tlen = 3;
                }
            } else { free(buf); return -1; }
        } else {
            tmp[0] = ch;
            tlen = 1;
        }
        if (buf) {
            if (w + tlen >= max_len) { free(buf); return -1; }
            if (w + tlen + 1 > cap) {
                while (cap < w + tlen + 1) cap *= 2;
                char *p = (char *)realloc(buf, cap);
                if (!p) { free(buf); return -1; }
                buf = p;
            }
            memcpy(buf + w, tmp, tlen);
            w += tlen;
        }
    }
    free(buf);
    return -1;
}

static int sp_parse_int(sp_cur_t *c, long long *out) {
    sp_skip_ws(c);
    if (c->p >= c->end) return -1;
    const char *start = c->p;
    if (*c->p == '-') c->p++;
    if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
    while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
    size_t len = (size_t)(c->p - start);
    if (len >= 32) return -1;
    char tmp[32];
    memcpy(tmp, start, len);
    tmp[len] = '\0';
    char *ep = NULL;
    long long v = strtoll(tmp, &ep, 10);
    if (ep != tmp + len) return -1;
    *out = v;
    return 0;
}

static int sp_skip_value(sp_cur_t *c, int depth) {
    if (depth > 16) return -1;
    sp_skip_ws(c);
    if (c->p >= c->end) return -1;
    char ch = *c->p;
    if (ch == '"') return sp_parse_string_alloc(c, NULL, 1024 * 1024);
    if (ch == '{') {
        c->p++;
        sp_skip_ws(c);
        if (c->p < c->end && *c->p == '}') { c->p++; return 0; }
        while (1) {
            if (sp_parse_string_alloc(c, NULL, 4096) != 0) return -1;
            sp_skip_ws(c);
            if (c->p >= c->end || *c->p != ':') return -1;
            c->p++;
            if (sp_skip_value(c, depth + 1) != 0) return -1;
            sp_skip_ws(c);
            if (c->p >= c->end) return -1;
            if (*c->p == '}') { c->p++; return 0; }
            if (*c->p != ',') return -1;
            c->p++;
        }
    }
    if (ch == '[') {
        c->p++;
        sp_skip_ws(c);
        if (c->p < c->end && *c->p == ']') { c->p++; return 0; }
        while (1) {
            if (sp_skip_value(c, depth + 1) != 0) return -1;
            sp_skip_ws(c);
            if (c->p >= c->end) return -1;
            if (*c->p == ']') { c->p++; return 0; }
            if (*c->p != ',') return -1;
            c->p++;
        }
    }
    if (c->end - c->p >= 4 && strncmp(c->p, "true", 4) == 0) { c->p += 4; return 0; }
    if (c->end - c->p >= 5 && strncmp(c->p, "false", 5) == 0) { c->p += 5; return 0; }
    if (c->end - c->p >= 4 && strncmp(c->p, "null", 4) == 0) { c->p += 4; return 0; }
    if (ch == '-' || isdigit((unsigned char)ch)) {
        if (ch == '-') c->p++;
        if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
        while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
        if (c->p < c->end && *c->p == '.') {
            c->p++;
            while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
        }
        return 0;
    }
    return -1;
}

static int sp_parse_chunk_obj(sp_cur_t *c, obj_chunk_list_t *cl) {
    sp_skip_ws(c);
    if (c->p >= c->end || *c->p != '{') return -1;
    c->p++;
    char h[65] = {0};
    long long n = 0;
    long long z = 0;

    sp_skip_ws(c);
    if (c->p < c->end && *c->p == '}') { c->p++; return -1; }
    while (1) {
        char *key = NULL;
        if (sp_parse_string_alloc(c, &key, 64) != 0) return -1;
        sp_skip_ws(c);
        if (c->p >= c->end || *c->p != ':') { free(key); return -1; }
        c->p++;
        if (strcmp(key, "h") == 0) {
            char *hv = NULL;
            if (sp_parse_string_alloc(c, &hv, 128) != 0) { free(key); return -1; }
            snprintf(h, sizeof(h), "%s", hv);
            free(hv);
        } else if (strcmp(key, "n") == 0) {
            if (sp_parse_int(c, &n) != 0) { free(key); return -1; }
        } else if (strcmp(key, "z") == 0) {
            if (sp_parse_int(c, &z) != 0) { free(key); return -1; }
        } else {
            if (sp_skip_value(c, 0) != 0) { free(key); return -1; }
        }
        free(key);
        sp_skip_ws(c);
        if (c->p >= c->end) return -1;
        if (*c->p == '}') { c->p++; break; }
        if (*c->p != ',') return -1;
        c->p++;
    }
    if (strlen(h) != 64 || n < 0) return -1;
    return chunk_list_add(cl, h, (size_t)n, (int)z);
}

static int sp_parse_file_entry(sp_cur_t *c, state_cache_t *sc, const char *path) {
    sp_skip_ws(c);
    if (c->p >= c->end || *c->p != '{') return -1;
    c->p++;
    long long size = -1;
    long long mtime = 0;
    obj_chunk_list_t chunks;
    chunk_list_init(&chunks);

    sp_skip_ws(c);
    if (c->p < c->end && *c->p == '}') { c->p++; return 0; }
    while (1) {
        char *key = NULL;
        if (sp_parse_string_alloc(c, &key, 64) != 0) { chunk_list_free(&chunks); return -1; }
        sp_skip_ws(c);
        if (c->p >= c->end || *c->p != ':') { free(key); chunk_list_free(&chunks); return -1; }
        c->p++;
        if (strcmp(key, "size") == 0) {
            if (sp_parse_int(c, &size) != 0) { free(key); chunk_list_free(&chunks); return -1; }
        } else if (strcmp(key, "mtime") == 0) {
            if (sp_parse_int(c, &mtime) != 0) { free(key); chunk_list_free(&chunks); return -1; }
        } else if (strcmp(key, "chunks") == 0) {
            sp_skip_ws(c);
            if (c->p >= c->end || *c->p != '[') { free(key); chunk_list_free(&chunks); return -1; }
            c->p++;
            sp_skip_ws(c);
            if (c->p < c->end && *c->p == ']') {
                c->p++;
            } else {
                while (1) {
                    if (sp_parse_chunk_obj(c, &chunks) != 0) { free(key); chunk_list_free(&chunks); return -1; }
                    sp_skip_ws(c);
                    if (c->p >= c->end) { free(key); chunk_list_free(&chunks); return -1; }
                    if (*c->p == ']') { c->p++; break; }
                    if (*c->p != ',') { free(key); chunk_list_free(&chunks); return -1; }
                    c->p++;
                }
            }
        } else {
            if (sp_skip_value(c, 0) != 0) { free(key); chunk_list_free(&chunks); return -1; }
        }
        free(key);
        sp_skip_ws(c);
        if (c->p >= c->end) { chunk_list_free(&chunks); return -1; }
        if (*c->p == '}') { c->p++; break; }
        if (*c->p != ',') { chunk_list_free(&chunks); return -1; }
        c->p++;
    }
    if (size >= 0) {
        (void)state_cache_put_file(sc, path, size, mtime, &chunks);
    }
    chunk_list_free(&chunks);
    return 0;
}

int state_cache_parse(state_cache_t *sc, const char *json, size_t json_len) {
    state_cache_free(sc);
    state_cache_init(sc);
    if (!json || json_len == 0) return -1;

    sp_cur_t cur = { json, json + json_len };
    sp_skip_ws(&cur);
    if (cur.p >= cur.end || *cur.p != '{') return -1;
    cur.p++;
    sp_skip_ws(&cur);
    if (cur.p < cur.end && *cur.p == '}') { cur.p++; return 0; }

    while (1) {
        char *key = NULL;
        if (sp_parse_string_alloc(&cur, &key, 128) != 0) goto fail;
        sp_skip_ws(&cur);
        if (cur.p >= cur.end || *cur.p != ':') { free(key); goto fail; }
        cur.p++;

        if (strcmp(key, "files") == 0) {
            sp_skip_ws(&cur);
            if (cur.p >= cur.end || *cur.p != '{') { free(key); goto fail; }
            cur.p++;
            sp_skip_ws(&cur);
            if (cur.p < cur.end && *cur.p == '}') {
                cur.p++;
            } else {
                while (1) {
                    char *fpath = NULL;
                    if (sp_parse_string_alloc(&cur, &fpath, 4096) != 0) { free(key); goto fail; }
                    sp_skip_ws(&cur);
                    if (cur.p >= cur.end || *cur.p != ':') { free(fpath); free(key); goto fail; }
                    cur.p++;
                    if (sp_parse_file_entry(&cur, sc, fpath) != 0) { free(fpath); free(key); goto fail; }
                    free(fpath);
                    sp_skip_ws(&cur);
                    if (cur.p >= cur.end) { free(key); goto fail; }
                    if (*cur.p == '}') { cur.p++; break; }
                    if (*cur.p != ',') { free(key); goto fail; }
                    cur.p++;
                }
            }
        } else if (strcmp(key, "uploaded") == 0) {
            sp_skip_ws(&cur);
            if (cur.p >= cur.end || *cur.p != '[') { free(key); goto fail; }
            cur.p++;
            sp_skip_ws(&cur);
            if (cur.p < cur.end && *cur.p == ']') {
                cur.p++;
            } else {
                while (1) {
                    char *hv = NULL;
                    if (sp_parse_string_alloc(&cur, &hv, 128) != 0) { free(key); goto fail; }
                    if (strlen(hv) == 64) {
                        (void)state_cache_mark_uploaded(sc, hv);
                    }
                    free(hv);
                    sp_skip_ws(&cur);
                    if (cur.p >= cur.end) { free(key); goto fail; }
                    if (*cur.p == ']') { cur.p++; break; }
                    if (*cur.p != ',') { free(key); goto fail; }
                    cur.p++;
                }
            }
        } else {
            if (sp_skip_value(&cur, 0) != 0) { free(key); goto fail; }
        }
        free(key);
        sp_skip_ws(&cur);
        if (cur.p >= cur.end) goto fail;
        if (*cur.p == '}') { cur.p++; break; }
        if (*cur.p != ',') goto fail;
        cur.p++;
    }
    return 0;

fail:
    state_cache_free(sc);
    state_cache_init(sc);
    return -1;
}

int state_cache_load(state_cache_t *sc) {
    state_cache_init(sc);
    char *buf = NULL;
    size_t len = 0;
    int err = 0;
    if (ps5stats_read_file(PS5STATS_STATE_PATH, PS5STATS_STATE_MAX_BYTES, &buf, &len, &err) != 0) {
        if (err != ENOENT) {
            ps5stats_log("state: unable to read %s (%s), starting fresh", PS5STATS_STATE_PATH, strerror(err));
        }
        return 0;
    }
    if (state_cache_parse(sc, buf, len) != 0) {
        ps5stats_log("state: corrupt %s, starting fresh", PS5STATS_STATE_PATH);
        free(buf);
        return -1;
    }
    free(buf);
    return 0;
}

static int serialize_state(const state_cache_t *sc, size_t file_start, size_t uploaded_start, json_buf_t *jb) {
    if (jb_init(jb, 65536, PS5STATS_STATE_MAX_BYTES) != 0) {
        return -1;
    }
    jb_puts(jb, "{\"files\":{");
    int first_f = 1;
    for (size_t i = file_start; i < sc->file_count; i++) {
        if (jb_near_limit(jb, 16384)) {
            jb_free(jb);
            return 1; /* needs trimming */
        }
        const state_file_entry_t *fe = &sc->files[i];
        jb_key(jb, &first_f, fe->path);
        jb_printf(jb, "{\"size\":%lld,\"mtime\":%lld,\"chunks\":[", fe->size, fe->mtime);
        for (size_t c = 0; c < fe->chunks.count; c++) {
            if (jb_near_limit(jb, 512)) {
                jb_free(jb);
                return 1;
            }
            if (c > 0) jb_putc(jb, ',');
            jb_printf(jb, "{\"h\":\"%s\",\"n\":%zu,\"z\":%d}",
                      fe->chunks.items[c].h, fe->chunks.items[c].n, fe->chunks.items[c].z);
        }
        jb_puts(jb, "]}");
    }
    jb_puts(jb, "},\"uploaded\":[");
    int first_u = 1;
    for (size_t i = uploaded_start; i < sc->uploaded_count; i++) {
        if (jb_near_limit(jb, 128)) {
            jb_free(jb);
            return 1;
        }
        jb_comma(jb, &first_u);
        jb_str(jb, sc->uploaded[i]);
    }
    jb_puts(jb, "]}\n");
    if (jb->oom || jb->truncated) {
        jb_free(jb);
        return 1;
    }
    return 0;
}

int state_cache_save(const state_cache_t *sc) {
    if (!sc) return -1;
    size_t uploaded_start = 0;
    if (sc->uploaded_count > PS5STATS_MAX_UPLOADED_HASH) {
        uploaded_start = sc->uploaded_count - PS5STATS_MAX_UPLOADED_HASH;
    }
    size_t file_start = 0;

    json_buf_t jb;
    int rc = serialize_state(sc, file_start, uploaded_start, &jb);
    while (rc == 1) {
        /* Trim oldest entries if serialized size approaches 4 MiB cap */
        if (uploaded_start < sc->uploaded_count) {
            size_t step = (sc->uploaded_count - uploaded_start + 3) / 4;
            uploaded_start += step;
        } else if (file_start < sc->file_count) {
            size_t step = (sc->file_count - file_start + 3) / 4;
            file_start += step;
        } else {
            return -1;
        }
        rc = serialize_state(sc, file_start, uploaded_start, &jb);
    }
    if (rc != 0) {
        return -1;
    }
    int wrc = ps5stats_write_file(PS5STATS_STATE_PATH, jb.data, jb.len, 0);
    jb_free(&jb);
    return wrc;
}
