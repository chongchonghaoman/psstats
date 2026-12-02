#include "common.h"
#include "json.h"
#include "upload.h"

#include <assert.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static char g_captured_logs[65536];
static size_t g_captured_logs_len = 0;

void survey_log(const char *fmt, ...) {
    char msg[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    if (n <= 0) {
        return;
    }
    size_t ulen = (size_t)n;
    if (ulen >= sizeof(msg)) {
        ulen = sizeof(msg) - 1;
    }
    if (g_captured_logs_len + ulen + 2 < sizeof(g_captured_logs)) {
        memcpy(g_captured_logs + g_captured_logs_len, msg, ulen);
        g_captured_logs_len += ulen;
        g_captured_logs[g_captured_logs_len++] = '\n';
        g_captured_logs[g_captured_logs_len] = '\0';
    }
}

const char *survey_log_data(size_t *out_len) {
    if (out_len) *out_len = g_captured_logs_len;
    return g_captured_logs;
}

const char *rootpath(const char *abs_path, char *buf, size_t buflen) {
    const char *root = getenv("PS5STATS_ROOT");
    if (root && root[0] != '\0') {
        size_t rlen = strlen(root);
        while (rlen > 1 && root[rlen - 1] == '/') {
            rlen--;
        }
        if (abs_path[0] == '/') {
            snprintf(buf, buflen, "%.*s%s", (int)rlen, root, abs_path);
        } else {
            snprintf(buf, buflen, "%.*s/%s", (int)rlen, root, abs_path);
        }
        return buf;
    }
    return abs_path;
}

typedef struct stub_step {
    int transport_error;
    uint32_t sce_err;
    uint32_t ssl_verify_err;
    int status_code;
    const char *body;
} stub_step_t;

typedef struct stub_ctx {
    const stub_step_t *steps;
    size_t step_count;
    size_t call_idx;

    char last_upload_id[64];
    char *reassembled;
    size_t reassembled_len;
    size_t reassembled_cap;
    size_t parts_seen[16];
    size_t last_total_parts;

    unsigned int sleep_calls[16];
    size_t sleep_count;
} stub_ctx_t;

static void stub_reset(stub_ctx_t *ctx, const stub_step_t *steps, size_t step_count) {
    free(ctx->reassembled);
    memset(ctx, 0, sizeof(*ctx));
    ctx->steps = steps;
    ctx->step_count = step_count;
}

static int stub_transport(const upload_request_info_t *req, upload_response_info_t *resp, void *vctx) {
    stub_ctx_t *ctx = (stub_ctx_t *)vctx;
    assert(req != NULL);
    assert(resp != NULL);
    assert(req->total_parts >= 1 && req->total_parts <= 16);
    assert(req->part_index < req->total_parts);
    assert(strlen(req->upload_id) == 16);

    if (ctx->last_upload_id[0] == '\0') {
        snprintf(ctx->last_upload_id, sizeof(ctx->last_upload_id), "%s", req->upload_id);
        ctx->last_total_parts = req->total_parts;
    } else {
        assert(strcmp(ctx->last_upload_id, req->upload_id) == 0);
        assert(ctx->last_total_parts == req->total_parts);
    }

    assert(ctx->call_idx < ctx->step_count);
    const stub_step_t *st = &ctx->steps[ctx->call_idx++];
    memset(resp, 0, sizeof(*resp));
    resp->transport_error = st->transport_error;
    resp->sce_err = st->sce_err;
    resp->ssl_verify_err = st->ssl_verify_err;
    resp->status_code = st->status_code;
    if (st->body) {
        size_t blen = strlen(st->body);
        if (blen > sizeof(resp->body) - 1) blen = sizeof(resp->body) - 1;
        memcpy(resp->body, st->body, blen);
        resp->body[blen] = '\0';
        resp->body_len = blen;
    }

    int is_last = (req->part_index + 1 == req->total_parts);
    if (!resp->transport_error &&
        ((!is_last && (resp->status_code == 202 || resp->status_code == 200)) ||
         (is_last && (resp->status_code == 200 || resp->status_code == 201)))) {
        if (!ctx->parts_seen[req->part_index]) {
            ctx->parts_seen[req->part_index] = 1;
            if (ctx->reassembled_len + req->body_len + 1 > ctx->reassembled_cap) {
                size_t nc = (ctx->reassembled_len + req->body_len + 1) * 2;
                char *p = (char *)realloc(ctx->reassembled, nc);
                assert(p != NULL);
                ctx->reassembled = p;
                ctx->reassembled_cap = nc;
            }
            memcpy(ctx->reassembled + ctx->reassembled_len, req->body, req->body_len);
            ctx->reassembled_len += req->body_len;
            ctx->reassembled[ctx->reassembled_len] = '\0';
        }
    }

    return resp->transport_error ? -1 : 0;
}

static void stub_sleep(unsigned int seconds, void *vctx) {
    stub_ctx_t *ctx = (stub_ctx_t *)vctx;
    assert(ctx->sleep_count < 16);
    ctx->sleep_calls[ctx->sleep_count++] = seconds;
}

static void test_config_parsing(void) {
    upload_config_t cfg;
    char reason[128];

    const char *valid_json =
        "{\n"
        "  \"extra_ignored\": {\"nested\": [1, 2, true, null]},\n"
        "  \"url\": \"https://ps.metrolabs.mobi/api/ps5/upload\",\n"
        "  \"token\": \"secret_test_token_0123456789abcdef0123456789abcdef\",\n"
        "  \"insecure_tls\": true,\n"
        "  \"retries\": 99,\n"
        "  \"timeout_sec\": 0,\n"
        "  \"chunk_bytes\": 99999999\n"
        "}\n";
    assert(upload_parse_config(valid_json, strlen(valid_json), &cfg, reason, sizeof(reason)) == UPLOAD_CFG_OK);
    assert(strcmp(cfg.url, "https://ps.metrolabs.mobi/api/ps5/upload") == 0);
    assert(strcmp(cfg.token, "secret_test_token_0123456789abcdef0123456789abcdef") == 0);
    assert(cfg.insecure_tls == 1);
    assert(cfg.retries == UPLOAD_MAX_RETRIES);
    assert(cfg.timeout_sec == 1);
    assert(cfg.chunk_bytes == UPLOAD_MAX_CHUNK_BYTES);

    /* Case-insensitive host + explicit port on allowed host */
    const char *valid_port =
        "{\"url\":\"HTTPS://ps.metrolabs.mobi/api\",\"token\":\"tok\"}";
    assert(upload_parse_config(valid_port, strlen(valid_port), &cfg, reason, sizeof(reason)) == UPLOAD_CFG_INVALID);
    const char *valid_port2 =
        "{\"url\":\"https://PS.METROLABS.MOBI:443/api/ps5/upload\",\"token\":\"tok123\"}";
    assert(upload_parse_config(valid_port2, strlen(valid_port2), &cfg, reason, sizeof(reason)) == UPLOAD_CFG_OK);

    /* Foreign hosts refused */
    const char *bad_urls[] = {
        "{\"url\":\"https://evil.example/api/ps5/upload\",\"token\":\"abc\"}",
        "{\"url\":\"http://127.0.0.1:8080/upload\",\"token\":\"abc\"}",
        "{\"url\":\"https://localhost/upload\",\"token\":\"abc\"}",
        "{\"url\":\"https://ps.metrolabs.mobi@evil.example/upload\",\"token\":\"abc\"}",
        "{\"url\":\"https://notps.metrolabs.mobi/upload\",\"token\":\"abc\"}",
        "{\"url\":\"ftp://ps.metrolabs.mobi/upload\",\"token\":\"abc\"}",
    };
    for (size_t i = 0; i < sizeof(bad_urls) / sizeof(bad_urls[0]); i++) {
        assert(upload_parse_config(bad_urls[i], strlen(bad_urls[i]), &cfg, reason, sizeof(reason)) == UPLOAD_CFG_INVALID);
    }

    /* Malformed configs refused */
    const char *malformed[] = {
        "{",
        "[]",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":\"abc\"} trailing",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":123}",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":\"\"}",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":\"abc\",\"retries\":\"three\"}",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":\"abc\",\"insecure_tls\":1}",
        "{\"token\":\"abc\"}",
    };
    for (size_t i = 0; i < sizeof(malformed) / sizeof(malformed[0]); i++) {
        assert(upload_parse_config(malformed[i], strlen(malformed[i]), &cfg, reason, sizeof(reason)) == UPLOAD_CFG_INVALID);
    }
}

static void test_load_config_missing_and_oversize(void) {
    const char *root = getenv("PS5STATS_ROOT");
    assert(root != NULL && root[0] != '\0');

    upload_config_t cfg;
    char reason[128];

    /* Ensure missing upload.json returns UPLOAD_CFG_MISSING */
    char cfg_path[PATH_MAX];
    snprintf(cfg_path, sizeof(cfg_path), "%s/data/ps5stats/upload.json", root);
    unlink(cfg_path);
    assert(upload_load_config(&cfg, reason, sizeof(reason)) == UPLOAD_CFG_MISSING);

    /* Oversized upload.json (> 16 KiB) returns UPLOAD_CFG_INVALID */
    char dir_path[PATH_MAX];
    snprintf(dir_path, sizeof(dir_path), "%s/data", root);
    mkdir(dir_path, 0755);
    snprintf(dir_path, sizeof(dir_path), "%s/data/ps5stats", root);
    mkdir(dir_path, 0755);

    FILE *fp = fopen(cfg_path, "wb");
    assert(fp != NULL);
    fputs("{\"url\":\"https://ps.metrolabs.mobi/api/ps5/upload\",\"token\":\"abc\",\"pad\":\"", fp);
    for (size_t i = 0; i < 17000; i++) {
        fputc('a', fp);
    }
    fputs("\"}", fp);
    fclose(fp);

    assert(upload_load_config(&cfg, reason, sizeof(reason)) == UPLOAD_CFG_INVALID);
    unlink(cfg_path);
}

static void test_chunking_and_retries(void) {
    stub_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));

    upload_config_t cfg;
    upload_config_defaults(&cfg);
    snprintf(cfg.url, sizeof(cfg.url), "https://ps.metrolabs.mobi/api/ps5/upload");
    snprintf(cfg.token, sizeof(cfg.token), "secret_unit_test_token_never_logged_1234567890abcdef");
    cfg.retries = 3;
    cfg.chunk_bytes = UPLOAD_MIN_CHUNK_BYTES; /* 1 MiB */

    /* 1) Single-part upload with 2 retries (transport error -> 503 -> 200) */
    const stub_step_t steps1[] = {
        { 1, 0x80431001u, 0, 0, NULL },
        { 0, 0, 0, 503, "{\"ok\":false,\"error\":\"upstream_busy\"}" },
        { 0, 0, 0, 200, "{\"ok\":true,\"complete\":true,\"key\":\"survey/single.json\",\"bytes\":14,\"sha256\":\"aa\"}" }
    };
    stub_reset(&ctx, steps1, 3);
    upload_set_test_hooks(stub_transport, &ctx, stub_sleep, &ctx);

    upload_result_t res;
    const char *small_payload = "{\"hello\":\"ps5\"}";
    assert(upload_run_with_config(&cfg, small_payload, strlen(small_payload), &res) == 0);
    assert(res.ok == 1);
    assert(res.status == 200);
    assert(strcmp(res.key, "survey/single.json") == 0);
    assert(ctx.call_idx == 3);
    assert(ctx.sleep_count == 2);
    assert(ctx.sleep_calls[0] == 2 && ctx.sleep_calls[1] == 5);
    assert(strcmp(ctx.reassembled, small_payload) == 0);

    /* Ensure token never leaked to logs */
    assert(strstr(g_captured_logs, cfg.token) == NULL);
    assert(strstr(g_captured_logs, "token_len=") != NULL);

    /* 2) Non-retryable 401 -> zero retries */
    const stub_step_t steps_401[] = {
        { 0, 0, 0, 401, "{\"ok\":false,\"error\":\"unauthorized\"}" }
    };
    stub_reset(&ctx, steps_401, 1);
    assert(upload_run_with_config(&cfg, small_payload, strlen(small_payload), &res) != 0);
    assert(res.ok == 0);
    assert(res.status == 401);
    assert(strcmp(res.error, "unauthorized") == 0);
    assert(ctx.call_idx == 1);
    assert(ctx.sleep_count == 0);

    /* 3) Non-retryable 413/400/403 -> zero retries */
    int non_retry_codes[] = { 400, 403, 413 };
    for (size_t i = 0; i < 3; i++) {
        stub_step_t s = { 0, 0, 0, non_retry_codes[i], "{\"ok\":false,\"error\":\"client_err\"}" };
        stub_reset(&ctx, &s, 1);
        assert(upload_run_with_config(&cfg, small_payload, strlen(small_payload), &res) != 0);
        assert(res.status == non_retry_codes[i]);
        assert(ctx.call_idx == 1);
        assert(ctx.sleep_count == 0);
    }

    /* 4) Retryable 429 and retry exhaustion (retries=2 -> 3 attempts, backoffs 2s, 5s) */
    cfg.retries = 2;
    const stub_step_t steps_429[] = {
        { 0, 0, 0, 429, "{\"ok\":false,\"error\":\"rate_limited\"}" },
        { 0, 0, 0, 502, "{\"ok\":false,\"error\":\"bad_gateway\"}" },
        { 0, 0, 0, 500, "{\"ok\":false,\"error\":\"internal\"}" }
    };
    stub_reset(&ctx, steps_429, 3);
    assert(upload_run_with_config(&cfg, small_payload, strlen(small_payload), &res) != 0);
    assert(res.ok == 0);
    assert(res.status == 500);
    assert(ctx.call_idx == 3);
    assert(ctx.sleep_count == 2);
    assert(ctx.sleep_calls[0] == 2 && ctx.sleep_calls[1] == 5);

    /* 5) Multi-part chunking: 2.4 MiB split into 3 parts (1 MiB, 1 MiB, 0.4 MiB) */
    cfg.retries = 3;
    size_t big_len = 2 * UPLOAD_MIN_CHUNK_BYTES + 400000;
    char *big_buf = (char *)malloc(big_len);
    assert(big_buf != NULL);
    for (size_t i = 0; i < big_len; i++) {
        big_buf[i] = (char)('A' + (i % 26));
    }

    const stub_step_t steps_multi[] = {
        { 0, 0, 0, 202, "{\"ok\":true,\"complete\":false,\"received\":[0]}" },
        { 0, 0, 0, 503, "{\"ok\":false,\"error\":\"retry_part1\"}" },
        { 0, 0, 0, 202, "{\"ok\":true,\"complete\":false,\"received\":[0,1]}" },
        { 0, 0, 0, 200, "{\"ok\":true,\"complete\":true,\"key\":\"survey/multi.json\",\"bytes\":2497152,\"sha256\":\"bb\"}" }
    };
    stub_reset(&ctx, steps_multi, 4);
    assert(upload_run_with_config(&cfg, big_buf, big_len, &res) == 0);
    assert(res.ok == 1);
    assert(res.status == 200);
    assert(strcmp(res.key, "survey/multi.json") == 0);
    assert(ctx.call_idx == 4);
    assert(ctx.sleep_count == 1 && ctx.sleep_calls[0] == 2);
    assert(ctx.reassembled_len == big_len);
    assert(memcmp(ctx.reassembled, big_buf, big_len) == 0);
    free(big_buf);

    /* 6) > 16 parts must abort immediately without sending any request */
    size_t too_big_len = 16u * UPLOAD_MIN_CHUNK_BYTES + 1u;
    char *too_big_buf = (char *)malloc(too_big_len);
    assert(too_big_buf != NULL);
    memset(too_big_buf, ' ', too_big_len);
    stub_reset(&ctx, NULL, 0);
    assert(upload_run_with_config(&cfg, too_big_buf, too_big_len, &res) != 0);
    assert(res.ok == 0);
    assert(strcmp(res.error, "too_many_parts") == 0);
    assert(ctx.call_idx == 0);
    free(too_big_buf);

    /* 7) Format upload_result.json */
    char out_json[1024];
    size_t out_len = 0;
    upload_result_t rfmt;
    memset(&rfmt, 0, sizeof(rfmt));
    rfmt.ok = 1;
    rfmt.status = 200;
    rfmt.at = 1796112000LL;
    snprintf(rfmt.key, sizeof(rfmt.key), "survey/multi.json");
    assert(upload_format_result_json(&rfmt, out_json, sizeof(out_json), &out_len) == 0);
    assert(strstr(out_json, "\"ok\":true") != NULL);
    assert(strstr(out_json, "\"status\":200") != NULL);
    assert(strstr(out_json, "\"key\":\"survey/multi.json\"") != NULL);

    stub_reset(&ctx, NULL, 0);
}

int main(void) {
    test_config_parsing();
    test_load_config_missing_and_oversize();
    test_chunking_and_retries();
    printf("upload_unit_test: all assertions passed\n");
    return 0;
}
