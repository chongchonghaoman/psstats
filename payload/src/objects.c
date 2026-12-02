#include "objects.h"
#include "common.h"
#include "json.h"
#include "net.h"

#include "bearssl.h"
#include "miniz.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

void objects_sha256_hex(const void *data, size_t len, char out_hex[65]) {
    static const char hex[] = "0123456789abcdef";
    br_sha256_context ctx;
    unsigned char digest[32];
    br_sha256_init(&ctx);
    if (data && len > 0) {
        br_sha256_update(&ctx, data, len);
    }
    br_sha256_out(&ctx, digest);
    for (size_t i = 0; i < 32; i++) {
        out_hex[i * 2] = hex[(digest[i] >> 4) & 0x0f];
        out_hex[i * 2 + 1] = hex[digest[i] & 0x0f];
    }
    out_hex[64] = '\0';
}

int objects_is_all_zero(const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t i = 0;
    while (i < len && (((uintptr_t)(p + i)) & 7u) != 0) {
        if (p[i] != 0) return 0;
        i++;
    }
    while (i + 8 <= len) {
        uint64_t v = 0;
        memcpy(&v, p + i, 8);
        if (v != 0) return 0;
        i += 8;
    }
    while (i < len) {
        if (p[i] != 0) return 0;
        i++;
    }
    return 1;
}

int objects_compress_chunk(const uint8_t *raw, size_t raw_len, uint8_t **out_buf, size_t *out_len, const char **out_encoding) {
    *out_buf = NULL;
    *out_len = raw_len;
    *out_encoding = "identity";

    if (!raw || raw_len == 0) {
        return 0;
    }

    mz_ulong bound = mz_compressBound((mz_ulong)raw_len);
    uint8_t *comp = (uint8_t *)malloc((size_t)bound);
    if (!comp) {
        return 0; /* fall back to identity */
    }
    mz_ulong comp_len = bound;
    int zrc = mz_compress2(comp, &comp_len, raw, (mz_ulong)raw_len, 1);
    if (zrc != MZ_OK || (size_t)comp_len >= raw_len) {
        free(comp);
        return 0;
    }
    *out_buf = comp;
    *out_len = (size_t)comp_len;
    *out_encoding = "deflate";
    return 0;
}

/* Minimal JSON helpers for objects/check and object responses */
static const char *skip_ws(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    return p;
}

static const char *find_json_key(const char *json, size_t json_len, const char *key) {
    char needle[96];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    size_t nlen = strlen(needle);
    const char *end = json + json_len;
    for (const char *p = json; p + nlen < end; p++) {
        if (memcmp(p, needle, nlen) == 0) {
            const char *q = skip_ws(p + nlen, end);
            if (q < end && *q == ':') {
                return skip_ws(q + 1, end);
            }
        }
    }
    return NULL;
}

static void parse_check_response(
    const char *body,
    size_t body_len,
    const char (*hashes)[65],
    size_t count,
    int *out_missing,
    obj_upload_stats_t *stats
) {
    for (size_t i = 0; i < count; i++) {
        out_missing[i] = 0;
    }
    if (!body || body_len == 0) {
        return;
    }
    const char *end = body + body_len;
    const char *miss = find_json_key(body, body_len, "missing");
    if (miss && miss < end && *miss == '[') {
        const char *p = miss + 1;
        while (p < end) {
            p = skip_ws(p, end);
            if (p >= end || *p == ']') break;
            if (*p == '"') {
                p++;
                const char *s = p;
                while (p < end && *p != '"') p++;
                size_t slen = (size_t)(p - s);
                if (p < end && *p == '"') p++;
                if (slen == 64) {
                    for (size_t i = 0; i < count; i++) {
                        if (memcmp(hashes[i], s, 64) == 0) {
                            out_missing[i] = 1;
                        }
                    }
                }
            } else {
                p++;
            }
            p = skip_ws(p, end);
            if (p < end && *p == ',') p++;
        }
    }

    if (stats) {
        const char *quota = find_json_key(body, body_len, "quota");
        if (quota && quota < end && *quota == '{') {
            const char *qend = memchr(quota, '}', (size_t)(end - quota));
            if (qend) {
                size_t qlen = (size_t)(qend - quota + 1);
                const char *used_p = find_json_key(quota, qlen, "used");
                if (used_p && used_p < qend && isdigit((unsigned char)*used_p)) {
                    stats->quota_used = strtoll(used_p, NULL, 10);
                }
                const char *lim_p = find_json_key(quota, qlen, "limit");
                if (lim_p && lim_p < qend && isdigit((unsigned char)*lim_p)) {
                    stats->quota_limit = strtoll(lim_p, NULL, 10);
                }
            }
        }
    }
}

static void extract_err_msg(const char *body, size_t body_len, char *out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!body || body_len == 0) return;
    const char *p = find_json_key(body, body_len, "error");
    const char *end = body + body_len;
    if (p && p < end && *p == '"') {
        p++;
        size_t w = 0;
        while (p < end && *p != '"' && w + 1 < cap) {
            out[w++] = *p++;
        }
        out[w] = '\0';
    }
}

int objects_check_hashes(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const char (*hashes)[65],
    size_t count,
    int *out_missing,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap
) {
    if (!cfg || !hashes || !out_missing) return OBJ_ERR_FAIL;
    for (size_t i = 0; i < count; i++) out_missing[i] = 0;
    if (count == 0) return OBJ_OK;

    char check_url[512];
    snprintf(check_url, sizeof(check_url), "%s/api/ps5/objects/check", cfg->url_parts.base_url);

    /* Deduplicate and filter against state_cache->uploaded, batching <= 500 */
    size_t offset = 0;
    while (offset < count) {
        char batch[500][65];
        size_t batch_src_idx[500];
        size_t bcount = 0;

        while (offset < count && bcount < 500) {
            const char *h = hashes[offset];
            if (sc && state_cache_has_uploaded(sc, h)) {
                if (stats) stats->dedup_hits++;
                offset++;
                continue;
            }
            int dup = 0;
            for (size_t k = 0; k < bcount; k++) {
                if (strcmp(batch[k], h) == 0) {
                    dup = 1;
                    break;
                }
            }
            if (!dup) {
                memcpy(batch[bcount], h, 65);
                batch_src_idx[bcount] = offset;
                bcount++;
            }
            offset++;
        }

        if (bcount == 0) {
            continue;
        }

        json_buf_t jb;
        if (jb_init(&jb, 4096, 128 * 1024) != 0) {
            snprintf(err_buf, err_cap, "oom");
            return OBJ_ERR_FAIL;
        }
        jb_puts(&jb, "{\"hashes\":[");
        for (size_t i = 0; i < bcount; i++) {
            if (i > 0) jb_putc(&jb, ',');
            jb_str(&jb, batch[i]);
        }
        jb_puts(&jb, "]}");
        if (jb.oom || jb.truncated) {
            jb_free(&jb);
            snprintf(err_buf, err_cap, "oom");
            return OBJ_ERR_FAIL;
        }

        net_header_t hdrs[] = {
            { "Content-Type", "application/json" }
        };
        net_request_t req;
        memset(&req, 0, sizeof(req));
        req.method = "POST";
        req.url = check_url;
        req.token = cfg->token;
        req.resolve_ip = cfg->resolve_ip;
        req.headers = hdrs;
        req.header_count = 1;
        req.body = jb.data;
        req.body_len = jb.len;
        req.timeout_sec = cfg->timeout_sec;
        req.insecure_tls = cfg->insecure_tls;

        net_response_t resp;
        memset(&resp, 0, sizeof(resp));
        int rc = net_http_request_retry(cfg, &req, &resp);
        jb_free(&jb);

        if (rc != 0 || resp.status_code != 200) {
            if (resp.status_code > 0) {
                char msg[128];
                extract_err_msg(resp.body, resp.body_len, msg, sizeof(msg));
                snprintf(err_buf, err_cap, "objects/check http_%d %s", resp.status_code, msg);
            } else {
                snprintf(err_buf, err_cap, "objects/check %s", resp.error);
            }
            net_response_free(&resp);
            return OBJ_ERR_FAIL;
        }

        int batch_missing[500];
        parse_check_response(resp.body, resp.body_len, batch, bcount, batch_missing, stats);
        net_response_free(&resp);

        for (size_t k = 0; k < bcount; k++) {
            if (!batch_missing[k]) {
                if (sc) (void)state_cache_mark_uploaded(sc, batch[k]);
                if (stats) stats->dedup_hits++;
            } else {
                for (size_t j = batch_src_idx[k]; j < count; j++) {
                    if (strcmp(hashes[j], batch[k]) == 0) {
                        out_missing[j] = 1;
                    }
                }
            }
        }
    }

    return OBJ_OK;
}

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
) {
    if (!cfg || !hash || !raw || raw_len == 0) return OBJ_ERR_FAIL;
    if (sc && state_cache_has_uploaded(sc, hash)) {
        if (stats) stats->dedup_hits++;
        return OBJ_OK;
    }

    uint8_t *comp_buf = NULL;
    size_t send_len = 0;
    const char *encoding = "identity";
    objects_compress_chunk(raw, raw_len, &comp_buf, &send_len, &encoding);
    const uint8_t *send_ptr = comp_buf ? comp_buf : raw;

    if (budget_limit_bytes > 0 && stats && stats->uploaded_bytes + send_len > budget_limit_bytes) {
        free(comp_buf);
        snprintf(err_buf, err_cap, "save_budget_exceeded");
        return OBJ_ERR_BUDGET;
    }

    if (send_len > 5u * 1024u * 1024u) {
        free(comp_buf);
        snprintf(err_buf, err_cap, "object_too_large");
        return OBJ_ERR_FAIL;
    }

    char obj_url[512];
    snprintf(obj_url, sizeof(obj_url), "%s/api/ps5/object", cfg->url_parts.base_url);

    char raw_sz_str[32];
    snprintf(raw_sz_str, sizeof(raw_sz_str), "%zu", raw_len);

    net_header_t hdrs[] = {
        { "Content-Type", "application/octet-stream" },
        { "X-Object-Sha256", hash },
        { "X-Object-Raw-Size", raw_sz_str },
        { "X-Object-Encoding", encoding }
    };

    net_request_t req;
    memset(&req, 0, sizeof(req));
    req.method = "POST";
    req.url = obj_url;
    req.token = cfg->token;
    req.resolve_ip = cfg->resolve_ip;
    req.headers = hdrs;
    req.header_count = 4;
    req.body = send_ptr;
    req.body_len = send_len;
    req.timeout_sec = cfg->timeout_sec;
    req.insecure_tls = cfg->insecure_tls;

    net_response_t resp;
    memset(&resp, 0, sizeof(resp));
    int rc = net_http_request_retry(cfg, &req, &resp);
    free(comp_buf);

    if (rc == 0 && resp.status_code == 200) {
        net_response_free(&resp);
        if (sc) (void)state_cache_mark_uploaded(sc, hash);
        if (stats) {
            stats->uploaded_objects++;
            stats->uploaded_bytes += send_len;
        }
        return OBJ_OK;
    }

    if (rc == 0 && resp.status_code == 507) {
        net_response_free(&resp);
        if (stats) stats->quota_exceeded = 1;
        snprintf(err_buf, err_cap, "quota_exceeded");
        ps5stats_log("objects: 507 quota_exceeded");
        return OBJ_ERR_QUOTA;
    }

    if (resp.status_code > 0) {
        char msg[128];
        extract_err_msg(resp.body, resp.body_len, msg, sizeof(msg));
        snprintf(err_buf, err_cap, "object http_%d %s", resp.status_code, msg);
    } else {
        snprintf(err_buf, err_cap, "object %s", resp.error);
    }
    net_response_free(&resp);
    return OBJ_ERR_FAIL;
}

int objects_ship_buffer(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    const void *buf,
    size_t len,
    obj_chunk_list_t *out_chunks,
    obj_upload_stats_t *stats,
    char *err_buf,
    size_t err_cap
) {
    chunk_list_init(out_chunks);
    if (len == 0) {
        return OBJ_OK;
    }
    if (!cfg || !buf) return OBJ_ERR_FAIL;

    size_t chunk_sz = cfg->chunk_bytes;
    if (chunk_sz < PS5STATS_MIN_CHUNK_BYTES) chunk_sz = PS5STATS_MIN_CHUNK_BYTES;
    if (chunk_sz > PS5STATS_MAX_CHUNK_BYTES) chunk_sz = PS5STATS_MAX_CHUNK_BYTES;

    size_t n_chunks = (len + chunk_sz - 1) / chunk_sz;
    char (*nz_hashes)[65] = (char (*)[65])calloc(n_chunks, 65);
    size_t *nz_chunk_idx = (size_t *)calloc(n_chunks, sizeof(size_t));
    int *nz_missing = (int *)calloc(n_chunks, sizeof(int));
    if (!nz_hashes || !nz_chunk_idx || !nz_missing) {
        free(nz_hashes);
        free(nz_chunk_idx);
        free(nz_missing);
        snprintf(err_buf, err_cap, "oom");
        return OBJ_ERR_FAIL;
    }

    size_t nz_count = 0;
    const uint8_t *p = (const uint8_t *)buf;
    for (size_t i = 0; i < n_chunks; i++) {
        size_t off = i * chunk_sz;
        size_t clen = (len - off < chunk_sz) ? (len - off) : chunk_sz;
        char h[65];
        objects_sha256_hex(p + off, clen, h);
        int is_z = objects_is_all_zero(p + off, clen);
        if (chunk_list_add(out_chunks, h, clen, is_z) != 0) {
            free(nz_hashes); free(nz_chunk_idx); free(nz_missing);
            chunk_list_free(out_chunks);
            snprintf(err_buf, err_cap, "oom");
            return OBJ_ERR_FAIL;
        }
        if (is_z) {
            if (stats) stats->zero_chunks++;
        } else {
            memcpy(nz_hashes[nz_count], h, 65);
            nz_chunk_idx[nz_count] = i;
            nz_count++;
        }
    }

    int rc = OBJ_OK;
    if (nz_count > 0) {
        rc = objects_check_hashes(cfg, sc, nz_hashes, nz_count, nz_missing, stats, err_buf, err_cap);
        if (rc == OBJ_OK) {
            for (size_t k = 0; k < nz_count; k++) {
                if (!nz_missing[k]) continue;
                size_t ci = nz_chunk_idx[k];
                size_t off = ci * chunk_sz;
                size_t clen = out_chunks->items[ci].n;
                rc = objects_upload_one(cfg, sc, nz_hashes[k], p + off, clen, 0, stats, err_buf, err_cap);
                if (rc != OBJ_OK) {
                    break;
                }
            }
        }
    }

    free(nz_hashes);
    free(nz_chunk_idx);
    free(nz_missing);
    return rc;
}

static int read_exact_at(int fd, off_t off, uint8_t *buf, size_t want, int *out_errno) {
    if (lseek(fd, off, SEEK_SET) < 0) {
        if (out_errno) *out_errno = errno;
        return -1;
    }
    size_t got = 0;
    while (got < want) {
        ssize_t n = read(fd, buf + got, want - got);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (out_errno) *out_errno = errno;
            return -1;
        }
        if (n == 0) {
            if (out_errno) *out_errno = EIO;
            return -1;
        }
        got += (size_t)n;
    }
    return 0;
}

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
) {
    chunk_list_init(out_chunks);
    if (out_size) *out_size = 0;
    if (out_mtime) *out_mtime = 0;
    if (out_errno) *out_errno = 0;
    if (err_buf && err_cap > 0) err_buf[0] = '\0';

    if (!cfg || !logical_path) {
        if (out_errno) *out_errno = EINVAL;
        return OBJ_ERR_FAIL;
    }

    char host_buf[PATH_MAX];
    const char *host_path = rootpath(logical_path, host_buf, sizeof(host_buf));

    size_t chunk_sz = cfg->chunk_bytes;
    if (chunk_sz < PS5STATS_MIN_CHUNK_BYTES) chunk_sz = PS5STATS_MIN_CHUNK_BYTES;
    if (chunk_sz > PS5STATS_MAX_CHUNK_BYTES) chunk_sz = PS5STATS_MAX_CHUNK_BYTES;

    int max_attempts = check_consistency ? 2 : 1;
    for (int attempt = 0; attempt < max_attempts; attempt++) {
        chunk_list_free(out_chunks);
        chunk_list_init(out_chunks);

        int fd = open(host_path, O_RDONLY);
        if (fd < 0) {
            int e = errno;
            if (out_errno) *out_errno = e;
            snprintf(err_buf, err_cap, "%s", strerror(e));
            return OBJ_ERR_FAIL;
        }

        struct stat st_before;
        if (fstat(fd, &st_before) != 0) {
            int e = errno;
            close(fd);
            if (out_errno) *out_errno = e;
            snprintf(err_buf, err_cap, "%s", strerror(e));
            return OBJ_ERR_FAIL;
        }

        long long sz = (long long)st_before.st_size;
        long long mt = (long long)st_before.st_mtime;
        if (out_size) *out_size = sz;
        if (out_mtime) *out_mtime = mt;

        if (sz == 0) {
            close(fd);
            if (sc) (void)state_cache_put_file(sc, logical_path, sz, mt, out_chunks);
            return OBJ_OK;
        }

        /* Cache hit check: unchanged size+mtime and all chunks already uploaded */
        if (sc) {
            const state_file_entry_t *fe = state_cache_find_file(sc, logical_path);
            if (fe && fe->size == sz && fe->mtime == mt) {
                int all_known = 1;
                for (size_t i = 0; i < fe->chunks.count; i++) {
                    if (!fe->chunks.items[i].z && !state_cache_has_uploaded(sc, fe->chunks.items[i].h)) {
                        all_known = 0;
                        break;
                    }
                }
                if (all_known) {
                    close(fd);
                    if (chunk_list_copy(out_chunks, &fe->chunks) != 0) {
                        snprintf(err_buf, err_cap, "oom");
                        return OBJ_ERR_FAIL;
                    }
                    for (size_t i = 0; i < out_chunks->count; i++) {
                        if (out_chunks->items[i].z) {
                            if (stats) stats->zero_chunks++;
                        } else {
                            if (stats) stats->dedup_hits++;
                        }
                    }
                    return OBJ_OK;
                }
            }
        }

        uint8_t *buf = (uint8_t *)malloc(chunk_sz);
        if (!buf) {
            close(fd);
            snprintf(err_buf, err_cap, "oom");
            return OBJ_ERR_FAIL;
        }

        /* Pass 1: stream chunk hashes */
        size_t total_read = 0;
        size_t last_chunk_len = 0;
        int read_err = 0;
        while (total_read < (size_t)sz) {
            size_t want = ((size_t)sz - total_read < chunk_sz) ? ((size_t)sz - total_read) : chunk_sz;
            size_t got = 0;
            while (got < want) {
                ssize_t n = read(fd, buf + got, want - got);
                if (n < 0) {
                    if (errno == EINTR) continue;
                    read_err = errno;
                    break;
                }
                if (n == 0) {
                    break;
                }
                got += (size_t)n;
            }
            if (read_err != 0) break;
            if (got == 0) break;

            char h[65];
            objects_sha256_hex(buf, got, h);
            int is_z = objects_is_all_zero(buf, got);
            if (chunk_list_add(out_chunks, h, got, is_z) != 0) {
                free(buf);
                close(fd);
                snprintf(err_buf, err_cap, "oom");
                return OBJ_ERR_FAIL;
            }
            last_chunk_len = got;
            total_read += got;
        }

        if (read_err != 0) {
            free(buf);
            close(fd);
            if (out_errno) *out_errno = read_err;
            snprintf(err_buf, err_cap, "%s", strerror(read_err));
            return OBJ_ERR_FAIL;
        }

        if (check_consistency) {
            struct stat st_after;
            if (fstat(fd, &st_after) != 0 ||
                st_after.st_size != st_before.st_size ||
                st_after.st_mtime != st_before.st_mtime ||
                total_read != (size_t)st_before.st_size) {
                free(buf);
                close(fd);
                if (attempt + 1 < max_attempts) {
                    ps5stats_log("objects: %s changed during read, retrying", logical_path);
                    continue;
                }
                snprintf(err_buf, err_cap, "changed_during_read");
                return OBJ_ERR_CHANGED;
            }
        }

        size_t n_chunks = out_chunks->count;
        char (*nz_hashes)[65] = (char (*)[65])calloc(n_chunks ? n_chunks : 1, 65);
        size_t *nz_idx = (size_t *)calloc(n_chunks ? n_chunks : 1, sizeof(size_t));
        int *nz_missing = (int *)calloc(n_chunks ? n_chunks : 1, sizeof(int));
        if (!nz_hashes || !nz_idx || !nz_missing) {
            free(nz_hashes); free(nz_idx); free(nz_missing);
            free(buf);
            close(fd);
            snprintf(err_buf, err_cap, "oom");
            return OBJ_ERR_FAIL;
        }

        size_t nz_count = 0;
        for (size_t i = 0; i < n_chunks; i++) {
            if (out_chunks->items[i].z) {
                if (stats) stats->zero_chunks++;
            } else {
                memcpy(nz_hashes[nz_count], out_chunks->items[i].h, 65);
                nz_idx[nz_count] = i;
                nz_count++;
            }
        }

        int rc = OBJ_OK;
        if (nz_count > 0) {
            rc = objects_check_hashes(cfg, sc, nz_hashes, nz_count, nz_missing, stats, err_buf, err_cap);
            if (rc == OBJ_OK) {
                for (size_t k = 0; k < nz_count; k++) {
                    if (!nz_missing[k]) continue;
                    size_t ci = nz_idx[k];
                    size_t clen = out_chunks->items[ci].n;
                    /* Reuse buf directly if this was a single-chunk file */
                    if (!(n_chunks == 1 && clen == last_chunk_len)) {
                        int re = 0;
                        if (read_exact_at(fd, (off_t)(ci * chunk_sz), buf, clen, &re) != 0) {
                            if (out_errno) *out_errno = re;
                            snprintf(err_buf, err_cap, "%s", strerror(re));
                            rc = OBJ_ERR_FAIL;
                            break;
                        }
                    }
                    rc = objects_upload_one(cfg, sc, nz_hashes[k], buf, clen, budget_limit_bytes, stats, err_buf, err_cap);
                    if (rc != OBJ_OK) {
                        break;
                    }
                }
            }
        }

        if (rc == OBJ_OK && check_consistency) {
            struct stat st_end;
            if (fstat(fd, &st_end) != 0 ||
                st_end.st_size != st_before.st_size ||
                st_end.st_mtime != st_before.st_mtime) {
                free(nz_hashes); free(nz_idx); free(nz_missing);
                free(buf);
                close(fd);
                if (attempt + 1 < max_attempts) {
                    continue;
                }
                snprintf(err_buf, err_cap, "changed_during_read");
                return OBJ_ERR_CHANGED;
            }
        }

        free(nz_hashes);
        free(nz_idx);
        free(nz_missing);
        free(buf);
        close(fd);

        if (rc == OBJ_OK && sc) {
            (void)state_cache_put_file(sc, logical_path, sz, mt, out_chunks);
        }
        return rc;
    }

    return OBJ_ERR_CHANGED;
}
