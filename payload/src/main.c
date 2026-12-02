#include "collect_db.h"
#include "collect_meta.h"
#include "collect_saves.h"
#include "common.h"
#include "config.h"
#include "httpd.h"
#include "json.h"
#include "manifest.h"
#include "net.h"
#include "notify.h"
#include "player_sync.h"
#include "state.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int build_last_sync_json(
    int ok,
    long long at_unix,
    const char *tls_mode,
    int games,
    uint64_t uploaded_bytes,
    size_t skipped,
    const ps5stats_error_list_t *errors,
    json_buf_t *jb
) {
    if (jb_init(jb, 1024, 256u * 1024u) != 0) {
        return -1;
    }
    jb_putc(jb, '{');
    jb_puts(jb, "\"ok\":");
    jb_bool(jb, ok);
    jb_puts(jb, ",\"at\":");
    jb_int(jb, at_unix);
    jb_puts(jb, ",\"tls\":");
    jb_str(jb, tls_mode);
    jb_puts(jb, ",\"games\":");
    jb_int(jb, games);
    jb_puts(jb, ",\"uploaded_bytes\":");
    jb_uint(jb, (unsigned long long)uploaded_bytes);
    jb_puts(jb, ",\"skipped\":");
    jb_uint(jb, (unsigned long long)skipped);
    jb_puts(jb, ",\"errors\":[");
    if (errors) {
        for (size_t i = 0; i < errors->count; i++) {
            if (jb_near_limit(jb, 512)) break;
            if (i > 0) jb_putc(jb, ',');
            jb_puts(jb, "{\"path\":");
            jb_str(jb, errors->items[i].path);
            jb_puts(jb, ",\"error\":");
            jb_str(jb, errors->items[i].message);
            jb_puts(jb, ",\"errno\":");
            jb_int(jb, errors->items[i].errnum);
            jb_putc(jb, '}');
        }
    }
    jb_puts(jb, "]}\n");
    if (jb->oom || jb->truncated) {
        jb_free(jb);
        return -1;
    }
    return 0;
}

int main(void) {
    ps5stats_config_t cfg;
    char cfg_reason[128] = {0};
    ps5stats_cfg_status_t cfg_st = config_load(&cfg, cfg_reason, sizeof(cfg_reason));
    if (cfg_st == PS5STATS_CFG_MISSING || (cfg_st == PS5STATS_CFG_OK && cfg.player_mode)) {
        memset(&cfg, 0, sizeof(cfg));
        return player_sync_run();
    }

    (void)ps5stats_write_file(PS5STATS_LOG_PATH, "", 0, 0);
    ps5stats_log("ps5stats %s starting", PS5STATS_VERSION);
    if (cfg_st != PS5STATS_CFG_OK) {
        ps5stats_log("config error (%s)", cfg_reason[0] ? cfg_reason : "missing");
        notify_send("PSStats: The upload.json configuration is invalid.");
        return 0;
    }

    int skip_http = !cfg.local_http;
#ifdef HOST_TEST
    const char *no_http = getenv("PS5STATS_NO_HTTP");
    if (no_http && strcmp(no_http, "1") == 0) {
        skip_http = 1;
    }
#endif

    int http_port = HTTPD_DEFAULT_PORT;
    int listen_fd = -1;
    if (!skip_http) {
        listen_fd = httpd_listen(&http_port);
        if (listen_fd < 0) {
            ps5stats_log("HTTP server failed to bind ports %d..%d, exiting",
                         HTTPD_DEFAULT_PORT, HTTPD_DEFAULT_PORT + 2);
            memset(&cfg, 0, sizeof(cfg));
            return 0;
        }
    }

    net_reset_fallback_flag();
    notify_send("ps5stats: \xE5\xBC\x80\xE5\xA7\x8B\xE5\x90\x8C\xE6\xAD\xA5\xE2\x80\xA6");

    ps5stats_error_list_t errors;
    error_list_init(&errors);

    state_cache_t sc;
    state_cache_load(&sc);

    title_registry_t titles;
    title_registry_init(&titles);

    /* Phase 1: meta */
    manifest_t meta_m;
    manifest_init(&meta_m, "meta");

    collect_app_db(&cfg, &sc, &meta_m, &titles, &errors);
    collect_sessions(&cfg, &sc, &meta_m, &errors);
    collect_users_and_trophies(&cfg, &sc, &meta_m, &titles, &errors);
    collect_appmeta(&cfg, &sc, &meta_m, &titles, &errors);
    collect_ucp_trophies(&cfg, &sc, &meta_m, &errors);
    meta_m.errors_count = errors.count;

    if (state_cache_save(&sc) != 0) {
        ps5stats_log("state: failed to save state.json after meta phase");
    }

    char meta_err[256] = {0};
    int ingest_games = -1;
    int meta_ok = (manifest_upload(&cfg, &meta_m, &ingest_games, meta_err, sizeof(meta_err)) == 0);
    int games_count = (ingest_games >= 0) ? ingest_games : (int)titles.count;

    uint64_t total_uploaded_bytes = meta_m.stats.uploaded_bytes;
    size_t total_skipped = meta_m.skipped_count;

    if (meta_ok) {
        char nbuf[256];
        snprintf(nbuf, sizeof(nbuf),
                 "ps5stats: \xE6\xB8\xB8\xE6\x88\x8F/\xE6\x97\xB6\xE9\x95\xBF/\xE5\xA5\x96\xE6\x9D\xAF\xE5\xB7\xB2\xE5\x90\x8C\xE6\xAD\xA5 (%d \xE4\xB8\xAA\xE6\xB8\xB8\xE6\x88\x8F)",
                 games_count);
        notify_send(nbuf);
    } else {
        error_list_add(&errors, "sync:meta", meta_err, 0);
        char nbuf[256];
        snprintf(nbuf, sizeof(nbuf), "ps5stats: \xE5\x90\x8C\xE6\xAD\xA5\xE5\xA4\xB1\xE8\xB4\xA5 (%s)", meta_err);
        notify_send(nbuf);
    }

    /* Phase 2: saves */
    int saves_ok = 1;
    if (meta_ok && cfg.backup_saves) {
        manifest_t saves_m;
        manifest_init(&saves_m, "saves");

        collect_saves(&cfg, &sc, &saves_m, &titles, &errors);
        saves_m.errors_count = errors.count;
        total_uploaded_bytes += saves_m.stats.uploaded_bytes;
        total_skipped += saves_m.skipped_count;

        if (state_cache_save(&sc) != 0) {
            ps5stats_log("state: failed to save state.json after saves phase");
        }

        if (saves_m.file_count > 0) {
            char saves_err[256] = {0};
            if (manifest_upload(&cfg, &saves_m, NULL, saves_err, sizeof(saves_err)) == 0) {
                double mb = (double)saves_m.stats.uploaded_bytes / (1024.0 * 1024.0);
                char nbuf[256];
                snprintf(nbuf, sizeof(nbuf),
                         "ps5stats: \xE5\xAD\x98\xE6\xA1\xA3\xE5\xA4\x87\xE4\xBB\xBD\xE5\xAE\x8C\xE6\x88\x90 +%.1f MB (\xE8\xB7\xB3\xE8\xBF\x87 %zu)",
                         mb, saves_m.skipped_count);
                notify_send(nbuf);
            } else {
                saves_ok = 0;
                error_list_add(&errors, "sync:saves", saves_err, 0);
                char nbuf[256];
                snprintf(nbuf, sizeof(nbuf), "ps5stats: \xE5\xAD\x98\xE6\xA1\xA3\xE5\xA4\x87\xE4\xBB\xBD\xE5\xA4\xB1\xE8\xB4\xA5 (%s)", saves_err);
                notify_send(nbuf);
            }
        } else {
            notify_send("ps5stats: \xE5\xAD\x98\xE6\xA1\xA3\xE5\xA4\x87\xE4\xBB\xBD\xE5\xAE\x8C\xE6\x88\x90 +0.0 MB (\xE8\xB7\xB3\xE8\xBF\x87 0)");
        }
        manifest_free(&saves_m);
    }

    int overall_ok = (meta_ok && saves_ok) ? 1 : 0;
    const char *tls_mode = net_insecure_fallback_used() ? "insecure_fallback" : "pinned";

    json_buf_t last_jb;
    if (build_last_sync_json(overall_ok, (long long)time(NULL), tls_mode, games_count,
                             total_uploaded_bytes, total_skipped, &errors, &last_jb) == 0) {
        if (ps5stats_write_file(PS5STATS_LAST_SYNC_PATH, last_jb.data, last_jb.len, 0) != 0) {
            ps5stats_log("failed to write %s", PS5STATS_LAST_SYNC_PATH);
        }
    } else {
        jb_init(&last_jb, 256, 4096);
        jb_puts(&last_jb, "{\"ok\":false}\n");
    }

    manifest_free(&meta_m);
    title_registry_free(&titles);
    state_cache_free(&sc);
    memset(&cfg, 0, sizeof(cfg));

    if (listen_fd >= 0) {
        char ip[64];
        get_local_ipv4(ip, sizeof(ip));
        ps5stats_log("HTTP server listening on 0.0.0.0:%d (http://%s:%d/status)", http_port, ip, http_port);
        httpd_serve(listen_fd, last_jb.data, last_jb.len);
    }

    jb_free(&last_jb);
    error_list_free(&errors);
    return 0;
}
