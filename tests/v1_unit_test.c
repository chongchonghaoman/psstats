#include "common.h"
#include "config.h"
#include "net.h"
#include "objects.h"
#include "state.h"

#include "miniz.h"

#include <assert.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct stub_step {
    int transport_error;
    int status_code;
    const char *body;
} stub_step_t;

typedef struct stub_ctx {
    const stub_step_t *steps;
    size_t step_count;
    size_t idx;
    unsigned int sleeps[16];
    size_t sleep_count;
} stub_ctx_t;

static int stub_transport(const net_request_t *req, net_response_t *resp, void *vctx) {
    (void)req;
    stub_ctx_t *ctx = (stub_ctx_t *)vctx;
    assert(ctx->idx < ctx->step_count);
    const stub_step_t *st = &ctx->steps[ctx->idx++];
    memset(resp, 0, sizeof(*resp));
    resp->transport_error = st->transport_error;
    resp->status_code = st->status_code;
    if (st->body) {
        resp->body = strdup(st->body);
        resp->body_len = strlen(st->body);
    }
    return st->transport_error ? -1 : 0;
}

static void stub_sleep(unsigned int sec, void *vctx) {
    stub_ctx_t *ctx = (stub_ctx_t *)vctx;
    assert(ctx->sleep_count < 16);
    ctx->sleeps[ctx->sleep_count++] = sec;
}

static void test_config(void) {
    ps5stats_config_t cfg;
    char reason[128];

    const char *valid =
        "{\"url\":\"https://ps.metrolabs.mobi/api/ps5/upload\","
        "\"token\":\"secret_test_token_0123456789abcdef\","
        "\"insecure_tls\":false,"
        "\"retries\":99,"
        "\"timeout_sec\":0,"
        "\"chunk_bytes\":99999999,"
        "\"backup_saves\":true,"
        "\"save_budget_mb\":500,"
        "\"exclude_titles\":[\"PPSA99999\",\"CUSA12345\"],"
        "\"local_http\":false,"
        "\"resolve_ip\":\"1.2.3.4\","
        "\"extra\":{\"ignored\":123}}";
    assert(config_parse(valid, strlen(valid), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_OK);
    assert(strcmp(cfg.url_parts.base_url, "https://ps.metrolabs.mobi") == 0);
    assert(strcmp(cfg.url_parts.path, "/api/ps5/upload") == 0);
    assert(cfg.url_parts.port == 443);
    assert(cfg.retries == PS5STATS_MAX_RETRIES);
    assert(cfg.timeout_sec == 1);
    assert(cfg.chunk_bytes == PS5STATS_MAX_CHUNK_BYTES);
    assert(cfg.backup_saves == 1);
    assert(cfg.stats_only == 0);
    assert(cfg.save_budget_mb == 500);
    assert(cfg.local_http == 0);
    assert(strcmp(cfg.resolve_ip, "1.2.3.4") == 0);
    assert(cfg.exclude_count == 2);
    assert(config_is_title_excluded(&cfg, "ppsa99999") == 1);
    assert(config_is_title_excluded(&cfg, "PPSA00001") == 0);

    const char *stats = "{\"url\":\"https://ps.metrolabs.mobi/api/ps5/upload\",\"token\":\"fixture\",\"stats_only\":true,\"backup_saves\":true}";
    assert(config_parse(stats, strlen(stats), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_OK);
    assert(cfg.stats_only && !cfg.backup_saves);

    const char *player = "{\"mode\":\"player\"}";
    assert(config_parse(player, strlen(player), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_OK);
    assert(cfg.player_mode && !cfg.token[0]);
    const char *bad_mode = "{\"mode\":\"playr\"}";
    assert(config_parse(bad_mode, strlen(bad_mode), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_INVALID);

    /* Reject foreign hosts */
    const char *bad_hosts[] = {
        "{\"url\":\"https://evil.example/api/ps5/upload\",\"token\":\"abc\"}",
        "{\"url\":\"https://ps.metrolabs.mobi@evil.example/u\",\"token\":\"abc\"}",
        "{\"url\":\"ftp://ps.metrolabs.mobi/u\",\"token\":\"abc\"}",
        "{\"url\":\"https://ps.metrolabs.mobi/u\",\"token\":\"abc\",\"resolve_ip\":\"not_an_ip\"}",
    };
    for (size_t i = 0; i < sizeof(bad_hosts) / sizeof(bad_hosts[0]); i++) {
        assert(config_parse(bad_hosts[i], strlen(bad_hosts[i]), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_INVALID);
    }

    /* HOST_TEST allows 127.0.0.1 with explicit port */
    const char *local = "{\"url\":\"http://127.0.0.1:18080/api/ps5/upload\",\"token\":\"abc\"}";
    assert(config_parse(local, strlen(local), &cfg, reason, sizeof(reason)) == PS5STATS_CFG_OK);
    assert(strcmp(cfg.url_parts.base_url, "http://127.0.0.1:18080") == 0);
    assert(cfg.url_parts.port == 18080);

    /* Missing upload.json */
    assert(config_load(&cfg, reason, sizeof(reason)) == PS5STATS_CFG_MISSING);
}

static void test_chunker_and_compression(void) {
    uint8_t zeros[4096];
    memset(zeros, 0, sizeof(zeros));
    assert(objects_is_all_zero(zeros, sizeof(zeros)) == 1);
    zeros[3000] = 1;
    assert(objects_is_all_zero(zeros, sizeof(zeros)) == 0);

    char hex[65];
    objects_sha256_hex("abc", 3, hex);
    assert(strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") == 0);

    /* Repetitive buffer -> deflate */
    uint8_t rep[4096];
    memset(rep, 'A', sizeof(rep));
    uint8_t *comp = NULL;
    size_t comp_len = 0;
    const char *enc = NULL;
    assert(objects_compress_chunk(rep, sizeof(rep), &comp, &comp_len, &enc) == 0);
    assert(strcmp(enc, "deflate") == 0);
    assert(comp != NULL && comp_len < sizeof(rep));

    /* Verify zlib format inflates back to raw */
    uint8_t dec[4096];
    mz_ulong dec_len = sizeof(dec);
    assert(mz_uncompress(dec, &dec_len, comp, (mz_ulong)comp_len) == MZ_OK);
    assert(dec_len == sizeof(rep));
    assert(memcmp(dec, rep, sizeof(rep)) == 0);
    free(comp);

    /* Tiny incompressible buffer -> identity */
    uint8_t tiny[4] = { 1, 2, 3, 4 };
    comp = NULL;
    assert(objects_compress_chunk(tiny, sizeof(tiny), &comp, &comp_len, &enc) == 0);
    assert(strcmp(enc, "identity") == 0);
    assert(comp == NULL && comp_len == sizeof(tiny));
}

static void test_state_cache(void) {
    state_cache_t sc;
    state_cache_init(&sc);

    obj_chunk_list_t cl;
    chunk_list_init(&cl);
    char h1[65], h2[65];
    objects_sha256_hex("hello", 5, h1);
    objects_sha256_hex("world", 5, h2);
    assert(chunk_list_add(&cl, h1, 5, 0) == 0);
    assert(chunk_list_add(&cl, h2, 5, 1) == 0);
    assert(state_cache_put_file(&sc, "/user/appmeta/PPSA00001/icon0.png", 10, 1796000000, &cl) == 0);
    chunk_list_free(&cl);

    assert(state_cache_mark_uploaded(&sc, h1) == 0);
    assert(state_cache_has_uploaded(&sc, h1) == 1);
    assert(state_cache_has_uploaded(&sc, h2) == 0);

    assert(state_cache_save(&sc) == 0);
    state_cache_free(&sc);

    state_cache_t sc2;
    assert(state_cache_load(&sc2) == 0);
    const state_file_entry_t *fe = state_cache_find_file(&sc2, "/user/appmeta/PPSA00001/icon0.png");
    assert(fe != NULL);
    assert(fe->size == 10 && fe->mtime == 1796000000);
    assert(fe->chunks.count == 2);
    assert(strcmp(fe->chunks.items[0].h, h1) == 0 && fe->chunks.items[0].z == 0);
    assert(strcmp(fe->chunks.items[1].h, h2) == 0 && fe->chunks.items[1].z == 1);
    assert(state_cache_has_uploaded(&sc2, h1) == 1);

    /* Verify 20000 uploaded hash cap evicts oldest */
    for (int i = 0; i < 20005; i++) {
        char buf[32];
        snprintf(buf, sizeof(buf), "item_%d", i);
        char hx[65];
        objects_sha256_hex(buf, strlen(buf), hx);
        assert(state_cache_mark_uploaded(&sc2, hx) == 0);
    }
    assert(sc2.uploaded_count == PS5STATS_MAX_UPLOADED_HASH);
    assert(state_cache_has_uploaded(&sc2, h1) == 0); /* oldest evicted */

    /* Corrupt state.json recovers cleanly */
    assert(ps5stats_write_file(PS5STATS_STATE_PATH, "{broken", 7, 0) == 0);
    state_cache_free(&sc2);
    assert(state_cache_load(&sc2) != 0);
    assert(sc2.file_count == 0 && sc2.uploaded_count == 0);
    state_cache_free(&sc2);
}

static void test_net_retries(void) {
    ps5stats_config_t cfg;
    config_defaults(&cfg);
    cfg.retries = 3;

    net_request_t req;
    memset(&req, 0, sizeof(req));
    req.method = "POST";
    req.url = "https://ps.metrolabs.mobi/api/ps5/objects/check";
    req.token = "secret_unit_token_never_logged";

    /* 429 -> 503 -> 200 (backoffs 2s, 5s) */
    const stub_step_t steps1[] = {
        { 0, 429, "{\"error\":\"rate_limited\"}" },
        { 0, 503, "{\"error\":\"busy\"}" },
        { 0, 200, "{\"ok\":true,\"missing\":[]}" }
    };
    stub_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.steps = steps1;
    ctx.step_count = 3;
    net_set_test_hooks(stub_transport, &ctx, stub_sleep, &ctx);

    net_response_t resp;
    memset(&resp, 0, sizeof(resp));
    assert(net_http_request_retry(&cfg, &req, &resp) == 0);
    assert(resp.status_code == 200);
    assert(ctx.idx == 3);
    assert(ctx.sleep_count == 2);
    assert(ctx.sleeps[0] == 2 && ctx.sleeps[1] == 5);
    net_response_free(&resp);

    /* 401 -> no retry */
    const stub_step_t steps2[] = {
        { 0, 401, "{\"error\":\"unauthorized\"}" }
    };
    memset(&ctx, 0, sizeof(ctx));
    ctx.steps = steps2;
    ctx.step_count = 1;
    assert(net_http_request_retry(&cfg, &req, &resp) == 0);
    assert(resp.status_code == 401);
    assert(ctx.idx == 1);
    assert(ctx.sleep_count == 0);
    net_response_free(&resp);

    net_set_test_hooks(NULL, NULL, NULL, NULL);
}

int main(void) {
    test_config();
    test_chunker_and_compression();
    test_state_cache();
    test_net_retries();
    printf("v1_unit_test: all assertions passed\n");
    return 0;
}
