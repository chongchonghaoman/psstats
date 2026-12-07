#include "cloud_sync.h"
#include "bearssl_hash.h"
#include "cJSON.h"
#include "collector.h"
#include "common.h"
#include "config.h"
#include "net.h"
#include "../../companion/psstats_companion.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef SYNC_INTERVAL_SEC
#define SYNC_INTERVAL_SEC (15u * 60u)
#endif

typedef struct sync_ctx {
    tv_runtime_t *rt;
    pthread_mutex_t mu;
    pthread_cond_t cond;

    int linked;
    int pairing_active;
    char uid_hex[9];
    char token[PSSTATS_TOKEN_SIZE];
    char device_code[96];
    char user_code[16];
    time_t pair_expires_at;
    int poll_interval;
    time_t next_poll_at;

    int rescan_requested;
    int sync_requested;
    int has_synced_sha;
    int covers_synced;
    uint8_t last_synced_sha[32];
    long long last_sync_at;
    int last_sync_games;
    time_t next_auto_sync_at;
    char last_error[160];
} sync_ctx_t;

static sync_ctx_t g_sync;

static void token_file_path(const char *uid_hex, char out[PATH_MAX]) {
    snprintf(out, PATH_MAX, "%s/device_%s.json", PSSTATS_TV_DATA_DIR, uid_hex);
}

static void save_token_file(const char *uid_hex, const char *token) {
    if (!uid_hex[0] || !psstats_valid_token(token)) return;
    tv_ensure_dir(PSSTATS_TV_DATA_DIR);
    char logical[PATH_MAX], host[PATH_MAX];
    token_file_path(uid_hex, logical);
    const char *path = rootpath(logical, host, sizeof(host));

    cJSON *obj = cJSON_CreateObject();
    if (!obj) return;
    cJSON_AddStringToObject(obj, "uid", uid_hex);
    cJSON_AddStringToObject(obj, "token", token);
    cJSON_AddNumberToObject(obj, "pairedAt", (double)time(NULL));
    char *json = cJSON_PrintUnformatted(obj);
    cJSON_Delete(obj);
    if (!json) return;

    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd >= 0) {
        size_t len = strlen(json);
        size_t off = 0;
        while (off < len) {
            ssize_t w = write(fd, json + off, len - off);
            if (w <= 0) break;
            off += (size_t)w;
        }
        close(fd);
    }
    memset(json, 0, strlen(json));
    cJSON_free(json);
}

static void delete_token_file(const char *uid_hex) {
    if (!uid_hex[0]) return;
    char logical[PATH_MAX], host[PATH_MAX];
    token_file_path(uid_hex, logical);
    (void)unlink(rootpath(logical, host, sizeof(host)));
}

static void load_token_file(const char *uid_hex, char out_token[PSSTATS_TOKEN_SIZE], int *out_linked) {
    out_token[0] = '\0';
    *out_linked = 0;
    if (!uid_hex[0]) return;
    char logical[PATH_MAX];
    token_file_path(uid_hex, logical);
    char *buf = NULL;
    size_t len = 0;
    if (ps5stats_read_file(logical, 4096, &buf, &len, NULL) != 0 || !buf) return;

    cJSON *obj = cJSON_ParseWithLength(buf, len);
    memset(buf, 0, len);
    free(buf);
    if (!obj) return;

    const char *uid = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, "uid"));
    const char *tok = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, "token"));
    if (uid && !strcmp(uid, uid_hex) && psstats_valid_token(tok)) {
        snprintf(out_token, PSSTATS_TOKEN_SIZE, "%s", tok);
        *out_linked = 1;
    }
    cJSON_Delete(obj);
}

static void build_endpoint_url(const char *path, char out[256]) {
#ifdef HOST_TEST
    const char *port = getenv("PS5STATS_PLAYER_TEST_PORT");
    if (port && port[0] != '\0') {
        snprintf(out, 256, "http://127.0.0.1:%s%s", port, path);
        return;
    }
#endif
    snprintf(out, 256, PSSTATS_ORIGIN "%s", path);
}

static int post_request(const char *path, const char *bearer,
                        const net_header_t *headers, size_t header_count,
                        const void *body, size_t body_len, int timeout_sec,
                        cJSON **out_json, int *out_status, char err_buf[160]) {
    *out_json = NULL;
    *out_status = -1;
    char url[256];
    build_endpoint_url(path, url);

    net_request_t req;
    memset(&req, 0, sizeof(req));
    req.method = "POST";
    req.url = url;
    req.token = bearer;
    req.body = body;
    req.body_len = body_len;
    req.headers = headers;
    req.header_count = header_count;
    req.timeout_sec = timeout_sec;

    net_response_t resp;
    memset(&resp, 0, sizeof(resp));
    int rc = net_http_request(&req, &resp);
    if (rc != 0) {
        snprintf(err_buf, 160, "%.159s", resp.error[0] ? resp.error : "network_error");
        net_response_free(&resp);
        return -1;
    }
    *out_status = resp.status_code;
    if (resp.body && resp.body_len > 0 && resp.body_len <= 65536) {
        *out_json = cJSON_ParseWithLength(resp.body, resp.body_len);
    }
    net_response_free(&resp);
    return 0;
}

static int post_json(const char *path, const char *bearer, const char *body, size_t body_len,
                     cJSON **out_json, int *out_status, char err_buf[160]) {
    const net_header_t headers[] = {{"Content-Type", "application/json"}};
    return post_request(path, bearer, headers, 1, body, body_len, 20, out_json, out_status, err_buf);
}

static void sha256_hex_bytes(const void *data, size_t len, char out_hex[65]) {
    static const char hex[] = "0123456789abcdef";
    uint8_t digest[32];
    br_sha256_context ctx;
    br_sha256_init(&ctx);
    br_sha256_update(&ctx, data, len);
    br_sha256_out(&ctx, digest);
    for (size_t i = 0; i < 32; i++) {
        out_hex[i * 2] = hex[(digest[i] >> 4) & 0x0f];
        out_hex[i * 2 + 1] = hex[digest[i] & 0x0f];
    }
    out_hex[64] = '\0';
}

void cloud_sync_init(tv_runtime_t *rt) {
    memset(&g_sync, 0, sizeof(g_sync));
    g_sync.rt = rt;
    pthread_mutex_init(&g_sync.mu, NULL);
    pthread_cond_init(&g_sync.cond, NULL);

    pthread_mutex_lock(&rt->mu);
    snprintf(g_sync.uid_hex, sizeof(g_sync.uid_hex), "%s", rt->snap.uid_hex);
    pthread_mutex_unlock(&rt->mu);

    load_token_file(g_sync.uid_hex, g_sync.token, &g_sync.linked);
    if (g_sync.linked) {
        g_sync.sync_requested = 1;
        ps5stats_log("cloud_sync: loaded saved pairing token for uid=%s", g_sync.uid_hex);
    }
}

void cloud_sync_shutdown(void) {
    pthread_mutex_lock(&g_sync.mu);
    pthread_cond_broadcast(&g_sync.cond);
    pthread_mutex_unlock(&g_sync.mu);
}

int cloud_sync_start_pairing(char out_code[16], int *out_expires_in, char out_err[160]) {
    out_code[0] = '\0';
    *out_expires_in = 0;
    out_err[0] = '\0';

    cJSON *reply = NULL;
    int status = -1;
    if (post_json("/api/device/start", NULL, "{}", 2, &reply, &status, out_err) != 0) {
        pthread_mutex_lock(&g_sync.mu);
        snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", out_err);
        pthread_mutex_unlock(&g_sync.mu);
        return -1;
    }

    const cJSON *ok_v = cJSON_GetObjectItemCaseSensitive(reply, "ok");
    const char *dc = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "deviceCode"));
    const char *uc = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "userCode"));
    const cJSON *exp_v = cJSON_GetObjectItemCaseSensitive(reply, "expiresIn");
    const cJSON *iv_v = cJSON_GetObjectItemCaseSensitive(reply, "interval");

    int valid = (status == 200 && cJSON_IsTrue(ok_v) &&
                 dc && strlen(dc) == 64 &&
                 uc && strlen(uc) == 8 && strspn(uc, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") == 8 &&
                 cJSON_IsNumber(exp_v) && exp_v->valueint > 0 && exp_v->valueint <= 600);
    if (!valid) {
        const char *err = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "error"));
        snprintf(out_err, 160, "%s", err ? err : "pair_start_failed");
        cJSON_Delete(reply);
        pthread_mutex_lock(&g_sync.mu);
        snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", out_err);
        pthread_mutex_unlock(&g_sync.mu);
        return -1;
    }

    int ttl = exp_v->valueint;
    int iv = (cJSON_IsNumber(iv_v) && iv_v->valueint >= 1 && iv_v->valueint <= 30) ? iv_v->valueint : 4;
    time_t now = time(NULL);

    pthread_mutex_lock(&g_sync.mu);
    snprintf(g_sync.device_code, sizeof(g_sync.device_code), "%s", dc);
    snprintf(g_sync.user_code, sizeof(g_sync.user_code), "%s", uc);
    g_sync.pair_expires_at = now + ttl;
    g_sync.poll_interval = iv;
    g_sync.next_poll_at = now + iv;
    g_sync.pairing_active = 1;
    g_sync.last_error[0] = '\0';
    pthread_cond_broadcast(&g_sync.cond);
    pthread_mutex_unlock(&g_sync.mu);

    snprintf(out_code, 16, "%s", uc);
    *out_expires_in = ttl;
    cJSON_Delete(reply);
    ps5stats_log("pairing started: code=%s ttl=%ds", out_code, ttl);
    return 0;
}

void cloud_sync_unlink(void) {
    pthread_mutex_lock(&g_sync.mu);
    delete_token_file(g_sync.uid_hex);
    memset(g_sync.token, 0, sizeof(g_sync.token));
    g_sync.linked = 0;
    g_sync.pairing_active = 0;
    g_sync.has_synced_sha = 0;
    g_sync.covers_synced = 0;
    g_sync.last_sync_at = 0;
    g_sync.last_sync_games = 0;
    g_sync.last_error[0] = '\0';
    pthread_mutex_unlock(&g_sync.mu);
    ps5stats_log("device unlinked locally");
}

void cloud_sync_trigger_rescan(int also_sync) {
    pthread_mutex_lock(&g_sync.mu);
    g_sync.rescan_requested = 1;
    if (also_sync) g_sync.sync_requested = 1;
    pthread_cond_broadcast(&g_sync.cond);
    pthread_mutex_unlock(&g_sync.mu);
}

void cloud_sync_get_status(cloud_sync_status_t *out) {
    memset(out, 0, sizeof(*out));
    pthread_mutex_lock(&g_sync.mu);
    time_t now = time(NULL);
    if (g_sync.pairing_active && g_sync.pair_expires_at <= now) {
        g_sync.pairing_active = 0;
    }
    if (g_sync.linked) snprintf(out->state, sizeof(out->state), "linked");
    else if (g_sync.pairing_active) snprintf(out->state, sizeof(out->state), "pairing");
    else snprintf(out->state, sizeof(out->state), "unpaired");

    out->linked = g_sync.linked;
    if (g_sync.pairing_active) {
        snprintf(out->code, sizeof(out->code), "%s", g_sync.user_code);
        out->expires_in = (int)(g_sync.pair_expires_at - now);
        if (out->expires_in < 0) out->expires_in = 0;
    }
    out->last_sync_at = g_sync.last_sync_at;
    out->last_sync_games = g_sync.last_sync_games;
    snprintf(out->last_error, sizeof(out->last_error), "%s", g_sync.last_error);
    pthread_mutex_unlock(&g_sync.mu);
}

static void perform_poll_step(void) {
    char dcode[96];
    int iv = 4;
    pthread_mutex_lock(&g_sync.mu);
    if (!g_sync.pairing_active) {
        pthread_mutex_unlock(&g_sync.mu);
        return;
    }
    if (time(NULL) >= g_sync.pair_expires_at) {
        g_sync.pairing_active = 0;
        snprintf(g_sync.last_error, sizeof(g_sync.last_error), "配对码已过期");
        pthread_mutex_unlock(&g_sync.mu);
        return;
    }
    snprintf(dcode, sizeof(dcode), "%s", g_sync.device_code);
    iv = g_sync.poll_interval;
    pthread_mutex_unlock(&g_sync.mu);

    char body[160];
    snprintf(body, sizeof(body), "{\"deviceCode\":\"%s\"}", dcode);
    cJSON *reply = NULL;
    int status = -1;
    char err[160] = {0};
    int rc = post_json("/api/device/poll", NULL, body, strlen(body), &reply, &status, err);

    pthread_mutex_lock(&g_sync.mu);
    if (rc == 0 && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok"))) {
        const char *tok = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "token"));
        if (psstats_valid_token(tok)) {
            snprintf(g_sync.token, sizeof(g_sync.token), "%s", tok);
            g_sync.linked = 1;
            g_sync.pairing_active = 0;
            g_sync.has_synced_sha = 0;
            g_sync.covers_synced = 0;
            g_sync.sync_requested = 1;
            g_sync.last_error[0] = '\0';
            save_token_file(g_sync.uid_hex, g_sync.token);
            ps5stats_log("pairing approved! syncing profile...");
            tv_notify("PSStats: Account linked, syncing...");
        }
    } else if (status == 404 || status == 409) {
        g_sync.pairing_active = 0;
        snprintf(g_sync.last_error, sizeof(g_sync.last_error), "配对码已失效，请重新生成");
    } else {
        if (status == 429 && iv < 20) g_sync.poll_interval = iv + 4;
        g_sync.next_poll_at = time(NULL) + g_sync.poll_interval;
    }
    pthread_mutex_unlock(&g_sync.mu);
    cJSON_Delete(reply);
}

static void clear_linked_state_locked(const char *msg) {
    delete_token_file(g_sync.uid_hex);
    memset(g_sync.token, 0, sizeof(g_sync.token));
    g_sync.linked = 0;
    g_sync.has_synced_sha = 0;
    g_sync.covers_synced = 0;
    snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", msg);
}

static int sync_missing_covers(const char *token, const char *profile_json, size_t profile_len, int *out_auth_error) {
    *out_auth_error = 0;
    cJSON *prof = cJSON_ParseWithLength(profile_json, profile_len);
    if (!prof) return -1;

    cJSON *games = cJSON_GetObjectItemCaseSensitive(prof, "games");
    if (!cJSON_IsArray(games)) {
        cJSON_Delete(prof);
        return 0;
    }

    cJSON *req_obj = cJSON_CreateObject();
    cJSON *covers_arr = req_obj ? cJSON_AddArrayToObject(req_obj, "covers") : NULL;
    if (!req_obj || !covers_arr) {
        cJSON_Delete(req_obj);
        cJSON_Delete(prof);
        return -1;
    }

    size_t local_cnt = 0;
    const cJSON *g = NULL;
    cJSON_ArrayForEach(g, games) {
        if (local_cnt >= 500) break;
        const char *tid = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(g, "titleId"));
        if (!tid || !tid[0]) continue;
        uint8_t *img = NULL;
        size_t ilen = 0;
        if (collector_read_cover(tid, &img, &ilen) != 0 || !img) continue;
        if (ilen == 0 || ilen > 2u * 1024u * 1024u) {
            free(img);
            continue;
        }
        char hex[65];
        sha256_hex_bytes(img, ilen, hex);
        free(img);

        cJSON *entry = cJSON_CreateObject();
        if (entry) {
            cJSON_AddStringToObject(entry, "titleId", tid);
            cJSON_AddStringToObject(entry, "sha256", hex);
            cJSON_AddItemToArray(covers_arr, entry);
            local_cnt++;
        }
    }
    cJSON_Delete(prof);

    if (local_cnt == 0) {
        cJSON_Delete(req_obj);
        return 0;
    }

    char *check_body = cJSON_PrintUnformatted(req_obj);
    cJSON_Delete(req_obj);
    if (!check_body) return -1;

    cJSON *check_reply = NULL;
    int status = -1;
    char err[160] = {0};
    int rc = post_json("/api/device/cover/check", token, check_body, strlen(check_body), &check_reply, &status, err);
    cJSON_free(check_body);

    if (rc != 0 || status != 200 || !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(check_reply, "ok"))) {
        if (status == 401 || status == 403) *out_auth_error = 1;
        ps5stats_log("cloud_sync: cover check failed status=%d err=%s", status, err);
        cJSON_Delete(check_reply);
        return -1;
    }

    const cJSON *missing = cJSON_GetObjectItemCaseSensitive(check_reply, "missing");
    int any_err = 0;
    int uploaded = 0;
    const cJSON *item = NULL;
    cJSON_ArrayForEach(item, missing) {
        const char *tid = cJSON_GetStringValue(item);
        if (!tid || !tid[0]) continue;
        uint8_t *img = NULL;
        size_t ilen = 0;
        if (collector_read_cover(tid, &img, &ilen) != 0 || !img) continue;
        if (ilen == 0 || ilen > 2u * 1024u * 1024u) {
            free(img);
            continue;
        }
        char hex[65];
        sha256_hex_bytes(img, ilen, hex);
        const net_header_t hdrs[] = {
            {"Content-Type", "application/octet-stream"},
            {"X-Ps5stats-Title-Id", tid},
            {"X-Object-Sha256", hex},
        };
        cJSON *up_reply = NULL;
        int up_status = -1;
        char up_err[160] = {0};
        int up_rc = post_request("/api/device/cover", token, hdrs, 3, img, ilen, 30, &up_reply, &up_status, up_err);
        free(img);

        int ok = (up_rc == 0 && up_status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(up_reply, "ok")));
        cJSON_Delete(up_reply);
        if (ok) {
            uploaded++;
        } else {
            any_err = 1;
            ps5stats_log("cloud_sync: cover upload failed tid=%s status=%d err=%s", tid, up_status, up_err);
            if (up_status == 401 || up_status == 403) {
                *out_auth_error = 1;
                break;
            }
        }
    }

    cJSON_Delete(check_reply);
    ps5stats_log("cloud_sync: covers checked=%zu uploaded=%d ok=%d", local_cnt, uploaded, !any_err);
    return any_err ? -1 : 0;
}

static void perform_sync_step(int force) {
    tv_runtime_t *rt = g_sync.rt;
    char token[PSSTATS_TOKEN_SIZE];
    int has_prev = 0;
    int covers_done = 0;
    uint8_t prev_sha[32];

    pthread_mutex_lock(&g_sync.mu);
    if (!g_sync.linked || !psstats_valid_token(g_sync.token)) {
        pthread_mutex_unlock(&g_sync.mu);
        return;
    }
    snprintf(token, sizeof(token), "%s", g_sync.token);
    has_prev = g_sync.has_synced_sha;
    covers_done = g_sync.covers_synced;
    memcpy(prev_sha, g_sync.last_synced_sha, 32);
    pthread_mutex_unlock(&g_sync.mu);

    char *payload = NULL;
    size_t payload_len = 0;
    uint8_t sha[32];
    int games_cnt = 0;

    pthread_mutex_lock(&rt->mu);
    /* A resident process may rescan after another PS5 user takes the foreground.
       The loaded device token belongs to the user selected at startup. */
    if (strcmp(rt->snap.uid_hex, g_sync.uid_hex) == 0 &&
        rt->snap.profile_json && rt->snap.profile_len > 0 && rt->snap.games_count > 0) {
        payload = (char *)malloc(rt->snap.profile_len + 1);
        if (payload) {
            memcpy(payload, rt->snap.profile_json, rt->snap.profile_len + 1);
            payload_len = rt->snap.profile_len;
            memcpy(sha, rt->snap.sha256, 32);
            games_cnt = rt->snap.games_count;
        }
    }
    pthread_mutex_unlock(&rt->mu);

    if (!payload) {
        memset(token, 0, sizeof(token));
        return;
    }

    int profile_changed = force || !has_prev || memcmp(prev_sha, sha, 32) != 0;
    int need_covers = !covers_done || profile_changed;
    if (!profile_changed && !need_covers) {
        memset(token, 0, sizeof(token));
        free(payload);
        return;
    }

    int profile_ok = !profile_changed;
    if (profile_changed) {
        cJSON *reply = NULL;
        int status = -1;
        char err[160] = {0};
        int rc = post_json("/api/device/sync", token, payload, payload_len, &reply, &status, err);

        pthread_mutex_lock(&g_sync.mu);
        if (rc == 0 && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok"))) {
            memcpy(g_sync.last_synced_sha, sha, 32);
            g_sync.has_synced_sha = 1;
            g_sync.covers_synced = 0;
            g_sync.last_sync_at = (long long)net_adjusted_time();
            g_sync.last_sync_games = games_cnt;
            g_sync.last_error[0] = '\0';
            profile_ok = 1;
            ps5stats_log("cloud_sync: synced %d games (with trophies)", games_cnt);
            tv_notify("PSStats: Synced games & trophies");
        } else if (status == 401 || status == 403) {
            clear_linked_state_locked("连接已在手机端解绑");
            ps5stats_log("cloud_sync: token revoked (%d)", status);
        } else {
            const char *srv_err = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "error"));
            snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s",
                     srv_err ? srv_err : (err[0] ? err : "同步失败"));
            if (!g_sync.has_synced_sha) {
                time_t retry_in = (time_t)(SYNC_INTERVAL_SEC < 20 ? SYNC_INTERVAL_SEC : 20);
                time_t soon = time(NULL) + retry_in;
                if (soon < g_sync.next_auto_sync_at || g_sync.next_auto_sync_at == 0) {
                    g_sync.next_auto_sync_at = soon;
                }
            }
            ps5stats_log("cloud_sync: sync failed status=%d err=%s", status, g_sync.last_error);
        }
        pthread_mutex_unlock(&g_sync.mu);
        cJSON_Delete(reply);
    }

    if (profile_ok && need_covers) {
        int cover_auth_err = 0;
        int cover_rc = sync_missing_covers(token, payload, payload_len, &cover_auth_err);
        pthread_mutex_lock(&g_sync.mu);
        if (cover_auth_err) {
            clear_linked_state_locked("连接已在手机端解绑");
        } else if (cover_rc == 0) {
            g_sync.covers_synced = 1;
        }
        pthread_mutex_unlock(&g_sync.mu);
    }

    memset(token, 0, sizeof(token));
    free(payload);
}

void *cloud_sync_thread(void *arg) {
    (void)arg;
    tv_runtime_t *rt = g_sync.rt;

    pthread_mutex_lock(&g_sync.mu);
    g_sync.next_auto_sync_at = time(NULL) + SYNC_INTERVAL_SEC;
    pthread_mutex_unlock(&g_sync.mu);

    while (!rt->stop_requested) {
        int do_rescan = 0, do_sync = 0, do_poll = 0, force_sync = 0;
        time_t now = time(NULL);

        pthread_mutex_lock(&g_sync.mu);
        if (g_sync.rescan_requested) {
            do_rescan = 1;
            g_sync.rescan_requested = 0;
        }
        if (g_sync.sync_requested) {
            do_sync = 1;
            force_sync = 1;
            g_sync.sync_requested = 0;
        }
        if (g_sync.pairing_active && now >= g_sync.next_poll_at) {
            do_poll = 1;
        }
        if (g_sync.linked && now >= g_sync.next_auto_sync_at) {
            do_rescan = 1;
            do_sync = 1;
            g_sync.next_auto_sync_at = now + SYNC_INTERVAL_SEC;
        }
        pthread_mutex_unlock(&g_sync.mu);

        if (do_rescan) {
            tv_snapshot_t next_snap;
            if (collector_collect_profile(&next_snap) == 0) {
                pthread_mutex_lock(&rt->mu);
                tv_snapshot_free(&rt->snap);
                rt->snap = next_snap;
                pthread_mutex_unlock(&rt->mu);
            }
        }
        if (do_poll) {
            perform_poll_step();
        }
        if (do_sync) {
            perform_sync_step(force_sync);
        }

        pthread_mutex_lock(&g_sync.mu);
        if (!rt->stop_requested && !g_sync.rescan_requested && !g_sync.sync_requested) {
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += 1;
            (void)pthread_cond_timedwait(&g_sync.cond, &g_sync.mu, &ts);
        }
        pthread_mutex_unlock(&g_sync.mu);
    }
    return NULL;
}
