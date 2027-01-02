#include "cloud_sync.h"
#include "play_clock.h"
#include "bearssl_hash.h"
#include "cover_sync.h"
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

#define REPORT_CAP (512 + TV_MAX_LIBRARY)

typedef struct sync_ctx {
    tv_runtime_t *rt;
    pthread_mutex_t scan_mu;
    pthread_mutex_t mu;
    pthread_cond_t cond;
    unsigned owner;

    int linked;
    int pairing_active;
    char uid_hex[9];
    char token[PSSTATS_TOKEN_SIZE];
    char device_code[96];
    char user_code[16];
    time_t pair_expires_at;
    int poll_interval;
    time_t next_poll_at;

    int sync_requested;
    int has_synced_sha;
    unsigned failed_merges;
    int covers_synced;
    uint8_t last_synced_sha[32];
    uint8_t fields_digest[32];
    int has_fields;
    char last_report[REPORT_CAP];
    int last_report_held;
    long long last_sync_at;
    int last_sync_games;
    time_t next_auto_sync_at;
    char last_error[160];
    char pending_id[17], pending_ticket[33];
    int pending_seconds, sending_choice, choice_seconds, reselect;
} sync_ctx_t;

static sync_ctx_t g_sync;

/* Lock order: scan_mu (one SQLite reader), mu (binding), rt->mu (snapshot).
   No lock is held over an HTTP request. The public owner value is a generation,
   not the PS5 account ID. It invalidates actions from a stale TV page. */
static int current_locked(unsigned owner) {
    char now[9];
    return owner && owner == g_sync.owner && collector_current_user(now) == 0 &&
           !strcmp(now, g_sync.uid_hex);
}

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
    if (bearer) {
        pthread_mutex_lock(&g_sync.mu);
        int valid = g_sync.linked && !strcmp(bearer, g_sync.token) && current_locked(g_sync.owner);
        pthread_mutex_unlock(&g_sync.mu);
        if (!valid) {
            snprintf(err_buf, 160, "player_changed");
            return -1;
        }
    }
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

static void clear_pending_locked(void) {
    g_sync.pending_id[0]=g_sync.pending_ticket[0]=0;
    g_sync.pending_seconds=g_sync.sending_choice=g_sync.choice_seconds=0;
}

static void reset_owner_locked(const char *uid) {
    clear_pending_locked();
    g_sync.reselect=0;
    g_sync.owner++;
    if (!g_sync.owner) g_sync.owner++;
    memset(g_sync.device_code, 0, sizeof(g_sync.device_code));
    memset(g_sync.user_code, 0, sizeof(g_sync.user_code));
    memset(g_sync.token, 0, sizeof(g_sync.token));
    g_sync.pairing_active = 0;
    g_sync.last_report[0] = '\0';
    g_sync.failed_merges=0;
    g_sync.has_fields = 0;
    g_sync.has_synced_sha = 0;
    g_sync.covers_synced = 0;
    g_sync.last_sync_at = 0;
    g_sync.last_sync_games = 0;
    g_sync.last_error[0] = '\0';
    g_sync.next_auto_sync_at = time(NULL) + SYNC_INTERVAL_SEC;
    snprintf(g_sync.uid_hex, sizeof(g_sync.uid_hex), "%s", uid);
    load_token_file(uid, g_sync.token, &g_sync.linked);
    g_sync.sync_requested = g_sync.linked ? SYNC_NORMAL : SCAN_LOCAL;
    pthread_cond_broadcast(&g_sync.cond);
}

/* A failed or ambiguous read must never leave the previous profile on display
   or available for a pending sync. Leave each user's on-disk pairing intact. */
static int refresh_player(int force, unsigned expected, int mode) {
    tv_runtime_t *rt = g_sync.rt;
    pthread_mutex_lock(&g_sync.scan_mu);
    char uid[9];
    collector_current_user(uid);
    pthread_mutex_lock(&g_sync.mu);
    int changed=strcmp(g_sync.uid_hex,uid)!=0;
    if (!force && !changed && !g_sync.reselect) {
        pthread_mutex_unlock(&g_sync.mu);
        pthread_mutex_unlock(&g_sync.scan_mu);
        return 0;
    }
    char selected[PSSTATS_TOKEN_SIZE]={0};
    int loaded=0;
    if (changed) load_token_file(uid,selected,&loaded);
    else if (g_sync.linked) snprintf(selected,sizeof(selected),"%s",g_sync.token);
    unsigned generation=g_sync.owner;
    pthread_mutex_unlock(&g_sync.mu);
    tv_snapshot_t fresh = {0};
    char after[9];
    if (!uid[0] || play_clock_account((uint32_t)strtoul(uid,NULL,16),selected,loaded) ||
        collector_collect_profile(&fresh, rt->fw_version) != 0 ||
        strcmp(uid, fresh.uid_hex) || collector_current_user(after) != 0 || strcmp(uid, after)) {
        tv_snapshot_free(&fresh);
    }
    pthread_mutex_lock(&g_sync.mu);
    if (generation!=g_sync.owner) {
        tv_snapshot_free(&fresh);
        pthread_mutex_unlock(&g_sync.mu);
        pthread_mutex_unlock(&g_sync.scan_mu);
        return -1;
    }
    pthread_mutex_lock(&rt->mu);
    if (strcmp(g_sync.uid_hex, fresh.uid_hex)) reset_owner_locked(fresh.uid_hex);
    g_sync.reselect=strcmp(selected,g_sync.token)!=0;
    memset(selected,0,sizeof(selected));
    tv_snapshot_free(&rt->snap);
    rt->snap = fresh;
    int result = fresh.uid_hex[0] ? fresh.library_count : -1;
    /* Game close and local refresh both schedule the authenticated merge.
       Empty/unreadable libraries can only produce a diagnostic. */
    if (mode == SCAN_LOCAL && expected && current_locked(expected) && g_sync.linked &&
        !g_sync.sync_requested) {
        g_sync.sync_requested = SYNC_CHANGED;
        pthread_cond_broadcast(&g_sync.cond);
    }
    if (mode != SCAN_LOCAL) {
        if (!current_locked(expected) || !g_sync.linked || !fresh.library_count) {
            result = -1;
        } else {
            g_sync.sync_requested = mode;
            pthread_cond_broadcast(&g_sync.cond);
        }
    }
    pthread_mutex_unlock(&rt->mu);
    pthread_mutex_unlock(&g_sync.mu);
    pthread_mutex_unlock(&g_sync.scan_mu);
    return result;
}

int cloud_sync_rescan(unsigned owner, int mode) {
    return refresh_player(1, owner, mode);
}

int cloud_sync_confirm(unsigned owner,const char *ticket,int seconds) {
    pthread_mutex_lock(&g_sync.mu);
    int valid=current_locked(owner) && g_sync.linked && !g_sync.pairing_active && !g_sync.reselect &&
        !g_sync.sending_choice && g_sync.pending_ticket[0] && !strcmp(g_sync.pending_ticket,ticket) &&
        seconds>=0 && seconds<=g_sync.pending_seconds;
    if (valid) {
        g_sync.sending_choice=1;
        g_sync.choice_seconds=seconds;
        g_sync.sync_requested=SYNC_NORMAL;
        pthread_cond_broadcast(&g_sync.cond);
    }
    pthread_mutex_unlock(&g_sync.mu);
    return valid ? 0 : -1;
}

void cloud_sync_init(tv_runtime_t *rt) {
    memset(&g_sync, 0, sizeof(g_sync));
    g_sync.rt = rt;
    g_sync.owner = (unsigned)time(NULL) | 1u;
    pthread_mutex_init(&g_sync.scan_mu, NULL);
    pthread_mutex_init(&g_sync.mu, NULL);
    pthread_cond_init(&g_sync.cond, NULL);
    refresh_player(1, 0, SCAN_LOCAL);
}

void cloud_sync_shutdown(void) {
    pthread_mutex_lock(&g_sync.mu);
    pthread_cond_broadcast(&g_sync.cond);
    pthread_mutex_unlock(&g_sync.mu);
}

int cloud_sync_start_pairing(unsigned owner, char out_code[16], int *out_expires_in, char out_err[160]) {
    out_code[0] = '\0';
    *out_expires_in = 0;
    out_err[0] = '\0';
    pthread_mutex_lock(&g_sync.mu);
    int allowed = current_locked(owner);
    if (allowed) g_sync.pairing_active = 0;
    pthread_mutex_unlock(&g_sync.mu);
    if (!allowed) {
        snprintf(out_err, 160, "player_changed");
        return -1;
    }

    cJSON *reply = NULL;
    int status = -1;
    if (post_json("/api/device/start", NULL, "{}", 2, &reply, &status, out_err) != 0) {
        pthread_mutex_lock(&g_sync.mu);
        if (current_locked(owner)) snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", out_err);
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
        if (current_locked(owner)) snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", out_err);
        pthread_mutex_unlock(&g_sync.mu);
        return -1;
    }

    int ttl = exp_v->valueint;
    int iv = (cJSON_IsNumber(iv_v) && iv_v->valueint >= 1 && iv_v->valueint <= 30) ? iv_v->valueint : 4;
    time_t now = time(NULL);

    pthread_mutex_lock(&g_sync.mu);
    if (!current_locked(owner)) {
        pthread_mutex_unlock(&g_sync.mu);
        cJSON_Delete(reply);
        snprintf(out_err, 160, "player_changed");
        return -1;
    }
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
    ps5stats_log("pairing started: ttl=%ds", ttl);
    return 0;
}

int cloud_sync_unlink(unsigned owner) {
    pthread_mutex_lock(&g_sync.mu);
    if (!current_locked(owner)) {
        pthread_mutex_unlock(&g_sync.mu);
        return -1;
    }
    delete_token_file(g_sync.uid_hex);
    clear_pending_locked();
    g_sync.reselect=1;
    g_sync.has_fields = 0;
    g_sync.owner++;
    g_sync.sync_requested = 0;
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
    return 0;
}

void cloud_sync_lock_state(cloud_sync_status_t *out) {
    refresh_player(0, 0, SCAN_LOCAL);
    memset(out, 0, sizeof(*out));
    pthread_mutex_lock(&g_sync.mu);
    pthread_mutex_lock(&g_sync.rt->mu);
    out->owner = g_sync.owner;
    time_t now = time(NULL);
    if (g_sync.pairing_active && g_sync.pair_expires_at <= now) {
        g_sync.pairing_active = 0;
    }
    if (g_sync.pairing_active) snprintf(out->state, sizeof(out->state), "pairing");
    else if (g_sync.linked) snprintf(out->state, sizeof(out->state), "linked");
    else snprintf(out->state, sizeof(out->state), "unpaired");

    out->linked = g_sync.linked;
    const tv_snapshot_t *snap=&g_sync.rt->snap;
    uint64_t current=play_clock_revision(&out->clock_unsaved);
    out->sync_pending=g_sync.linked && snap->library_count>0 &&
        (!g_sync.has_synced_sha || current!=snap->timer_revision ||
         memcmp(snap->sha256,g_sync.last_synced_sha,32)!=0);
    if (g_sync.pairing_active) {
        snprintf(out->code, sizeof(out->code), "%s", g_sync.user_code);
        out->expires_in = (int)(g_sync.pair_expires_at - now);
        if (out->expires_in < 0) out->expires_in = 0;
    }
    out->last_sync_at = g_sync.last_sync_at;
    out->last_sync_games = g_sync.last_sync_games;
    snprintf(out->pending_id,sizeof(out->pending_id),"%s",g_sync.pending_id);
    snprintf(out->pending_ticket,sizeof(out->pending_ticket),"%s",g_sync.pending_ticket);
    out->pending_seconds=g_sync.pending_seconds;
    out->sending_choice=g_sync.sending_choice;
    snprintf(out->last_error, sizeof(out->last_error), "%s", g_sync.last_error);
    pthread_mutex_unlock(&g_sync.mu);
}

static void perform_poll_step(void) {
    char dcode[96];
    int iv = 4;
    pthread_mutex_lock(&g_sync.mu);
    unsigned owner = g_sync.owner;
    if (!g_sync.pairing_active || !current_locked(owner)) {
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
    if (!g_sync.pairing_active || !current_locked(owner) ||
        strcmp(dcode, g_sync.device_code) || time(NULL) >= g_sync.pair_expires_at) {
        pthread_mutex_unlock(&g_sync.mu);
        cJSON_Delete(reply);
        return;
    }
    if (rc == 0 && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok"))) {
        const char *tok = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "token"));
        if (psstats_valid_token(tok)) {
            clear_pending_locked();
            g_sync.reselect=1;
            snprintf(g_sync.token, sizeof(g_sync.token), "%s", tok);
            g_sync.linked = 1;
            g_sync.pairing_active = 0;
            g_sync.last_report[0] = '\0';
            g_sync.has_fields = 0;
            g_sync.has_synced_sha = 0;
            g_sync.covers_synced = 0;
            g_sync.last_sync_at = 0;
            g_sync.last_sync_games = 0;
            g_sync.owner++;
            g_sync.sync_requested = SYNC_NORMAL;
            g_sync.last_error[0] = '\0';
            save_token_file(g_sync.uid_hex, g_sync.token);
            ps5stats_log("pairing approved! syncing profile...");
            tv_notify("PSStats: Account linked");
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
    clear_pending_locked();
    g_sync.reselect=1;
    delete_token_file(g_sync.uid_hex);
    memset(g_sync.token, 0, sizeof(g_sync.token));
    g_sync.linked = 0;
    g_sync.has_synced_sha = 0;
    g_sync.covers_synced = 0;
    snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s", msg);
}

/* This allowlist is deliberately smaller than /health. Both strings below
   are fixed scan status codes, never values read from a player's database. */
static int scan_report(const tv_snapshot_t *s, uint32_t fw, int held, char report[REPORT_CAP]) {
    if (!s->scan_status || !s->activity_status) return 0;
    int n = snprintf(report, REPORT_CAP,
        "{\"schema\":\"psstats.diagnostics/1\",\"version\":\"" PSSTATS_TV_VERSION "\","
        "\"fw\":\"0x%08x\",\"scan\":\"%s\",\"library\":%d,\"native_column\":%s,"
        "\"activity\":\"%s\",\"activity_games\":%d,\"activity_sessions\":%d,"
        "\"glt_positive\":%d,\"concept_matched\":%d,\"concept_positive\":%d,\"access_dates\":%d,"
        "\"unknown_times\":%d,\"zero_times\":%d%s%s%s}",
        (unsigned)fw, s->scan_status, s->library_count, s->native_column ? "true" : "false",
        s->activity_status, s->activity_games, s->activity_sessions,
        s->glt_positive, s->concept_matched, s->concept_positive, s->access_dates,
        s->unknown_times, s->zero_times,
        held ? "" : ",\"date_sources\":\"", held ? "" : s->date_sources, held ? "" : "\"");
    if (n <= 0 || n >= REPORT_CAP) { report[0] = '\0'; return 0; }
    return n;
}

static void post_held_report(unsigned owner, const char *token, const char *report) {
    cJSON *reply = NULL;
    int status = -1;
    char err[160] = {0};
    int rc = post_json("/api/device/diagnostics", token, report, strlen(report), &reply, &status, err);
    pthread_mutex_lock(&g_sync.mu);
    if (rc == 0 && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok")) &&
        current_locked(owner) && g_sync.linked && !strcmp(g_sync.token, token)) {
        snprintf(g_sync.last_report, REPORT_CAP, "%s", report);
        g_sync.last_report_held = 1;
    }
    pthread_mutex_unlock(&g_sync.mu);
    cJSON_Delete(reply);
}

/* Independent of permission to replace a profile. A newer scan or a different
   pairing must never inherit the last uploader's token or deduplication state. */
static void post_time_fields(unsigned owner) {
    tv_runtime_t *rt = g_sync.rt;
    char token[PSSTATS_TOKEN_SIZE] = {0}, *copy = NULL;
    unsigned char digest[32];
    pthread_mutex_lock(&g_sync.mu);
    if (current_locked(owner) && g_sync.linked && !g_sync.reselect && !g_sync.pairing_active && psstats_valid_token(g_sync.token)) {
        pthread_mutex_lock(&rt->mu);
        const char *body = rt->snap.time_fields;
        if (body && !strcmp(rt->snap.uid_hex, g_sync.uid_hex)) {
            br_sha256_context hash;
            br_sha256_init(&hash);
            br_sha256_update(&hash, body, strlen(body));
            br_sha256_out(&hash, digest);
            if (!g_sync.has_fields || memcmp(digest, g_sync.fields_digest, sizeof(digest))) {
                copy = strdup(body);
                if (copy) snprintf(token, sizeof(token), "%s", g_sync.token);
            }
        }
        pthread_mutex_unlock(&rt->mu);
    }
    pthread_mutex_unlock(&g_sync.mu);
    if (!copy) return;
    cJSON *reply = NULL;
    int status = -1;
    char err[160] = {0};
    int rc = post_json("/api/device/diagnostics", token, copy, strlen(copy), &reply, &status, err);
    free(copy);
    pthread_mutex_lock(&g_sync.mu);
    if (!rc && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok")) &&
        current_locked(owner) && g_sync.linked && !strcmp(g_sync.token, token)) {
        memcpy(g_sync.fields_digest, digest, sizeof(digest));
        g_sync.has_fields = 1;
    }
    pthread_mutex_unlock(&g_sync.mu);
    memset(token, 0, sizeof(token));
    cJSON_Delete(reply);
}

static void perform_sync_step(unsigned owner, int mode) {
    tv_runtime_t *rt = g_sync.rt;
    char token[PSSTATS_TOKEN_SIZE];
    int has_prev = 0;
    int covers_done = 0;
    uint8_t prev_sha[32];

    pthread_mutex_lock(&g_sync.mu);
    if (!g_sync.linked || g_sync.reselect || g_sync.pairing_active || !current_locked(owner) || !psstats_valid_token(g_sync.token)) {
        pthread_mutex_unlock(&g_sync.mu);
        return;
    }
    snprintf(token, sizeof(token), "%s", g_sync.token);
    has_prev = g_sync.has_synced_sha;
    covers_done = g_sync.covers_synced;
    memcpy(prev_sha, g_sync.last_synced_sha, 32);

    char *payload = NULL;
    size_t payload_len = 0;
    uint8_t sha[32];
    int games_cnt = 0;
    char report[REPORT_CAP] = {0};
    int send_held = 0, report_changed = 0;
    int choosing=g_sync.sending_choice;
    char timer_header[96];

    pthread_mutex_lock(&rt->mu);
    int matching = !strcmp(rt->snap.uid_hex, g_sync.uid_hex) && rt->snap.profile_json && rt->snap.profile_len;
    int held = !rt->snap.library_count;
    int report_len = matching ? scan_report(&rt->snap, rt->fw_version, held, report) : 0;
    report_changed = report_len && strcmp(report, g_sync.last_report);
    send_held = held && report_len && (!g_sync.last_report_held || report_changed);
    if (matching && !held && report_len) {
        snprintf(timer_header,sizeof(timer_header),"1,%d,%d,%d,%d,%lld",
                 play_clock_health(),rt->snap.timer_clock,rt->snap.timer_log,
                 rt->snap.timer_native,(long long)rt->snap.timer_seconds);
        // Append only to the outgoing copy. The TV profile and its local
        // state endpoint never gain a copy of the private support report.
        const char *clock = rt->snap.clock_json ? rt->snap.clock_json : "{}";
        static const char key[] = ",\"clockV1\":";
        static const char diag[] = ",\"diagnostics\":";
        const char *up_key=rt->snap.upgrade_json ? ",\"clockV2\":" : "";
        const char *up=rt->snap.upgrade_json ? rt->snap.upgrade_json : "";
        char decision[128]={0};
        if (choosing && *up) snprintf(decision,sizeof(decision),
            ",\"decision\":{\"ticket\":\"%s\",\"seconds\":%d}",g_sync.pending_ticket,g_sync.choice_seconds);
        size_t extra = sizeof(key)-1 + strlen(clock) + sizeof(diag)-1 + (size_t)report_len +
                       strlen(up_key)+strlen(up)+strlen(decision);
        payload = (char *)malloc(rt->snap.profile_len + extra + 1);
        if (payload) {
            memcpy(payload, rt->snap.profile_json, rt->snap.profile_len + 1);
            payload_len = rt->snap.profile_len;
            /* Older servers key sessions by both endpoints. Replacing a
               growing end time would create a second session at every scan.
               Daily and cumulative seconds are already safe to send live. */
            size_t pos=rt->snap.live_offset, len=rt->snap.live_len;
            if (len && pos<payload_len && len<payload_len-pos) {
                if (payload[pos]=='{' && payload[pos+len]==',') ++len;
                memmove(payload+pos,payload+pos+len,payload_len-pos-len+1);
                payload_len-=len;
            }
            snprintf(payload + payload_len - 1,extra+2,"%s%s%s%s%s%s%s}",key,clock,up_key,up,decision,diag,report);
            payload_len += extra;
            memcpy(sha, rt->snap.sha256, 32);
            games_cnt = rt->snap.library_count;
        }
    }
    pthread_mutex_unlock(&rt->mu);
    pthread_mutex_unlock(&g_sync.mu);

    if (!payload) {
        if (send_held) post_held_report(owner, token, report);
        memset(token, 0, sizeof(token));
        return;
    }

    int profile_changed = choosing || mode == SYNC_NORMAL || !has_prev || report_changed || memcmp(prev_sha, sha, 32) != 0;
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
        /* Never fall back to /sync. An older server replaces the entire library. */
        const net_header_t headers[]={{"Content-Type","application/json"},{"X-PSStats-Timer",timer_header}};
        int rc = post_request("/api/device/merge",token,headers,2,payload,payload_len,20,&reply,&status,err);

        pthread_mutex_lock(&g_sync.mu);
        if (!current_locked(owner) || !g_sync.linked || strcmp(g_sync.token, token)) {
            pthread_mutex_unlock(&g_sync.mu);
            cJSON_Delete(reply);
            memset(token, 0, sizeof(token));
            free(payload);
            return;
        }
        if (rc == 0 && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok")) &&
            cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "merged"))) {
            memcpy(g_sync.last_synced_sha, sha, 32);
            snprintf(g_sync.last_report, REPORT_CAP, "%s", report);
            g_sync.last_report_held = 0;
            g_sync.has_synced_sha = 1;
            g_sync.failed_merges=0;
            g_sync.covers_synced = 0;
            g_sync.last_sync_at = (long long)net_adjusted_time();
            g_sync.last_sync_games = games_cnt;
            g_sync.last_error[0] = '\0';
            if (choosing || !g_sync.sending_choice) {
                clear_pending_locked();
                const cJSON *offer=cJSON_GetObjectItemCaseSensitive(reply,"review");
                const char *ticket=cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(offer,"ticket"));
                const char *id=cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(offer,"titleId"));
                const cJSON *seconds=cJSON_GetObjectItemCaseSensitive(offer,"seconds");
                if (ticket && strlen(ticket)==32 && strspn(ticket,"0123456789abcdef")==32 &&
                    id && strlen(id)<=16 && strspn(id,"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")==strlen(id) &&
                    cJSON_IsNumber(seconds) && seconds->valueint>0 && seconds->valueint<=1000000000) {
                    snprintf(g_sync.pending_id,sizeof(g_sync.pending_id),"%s",id);
                    snprintf(g_sync.pending_ticket,sizeof(g_sync.pending_ticket),"%s",ticket);
                    g_sync.pending_seconds=seconds->valueint;
                }
            }
            profile_ok = 1;
            ps5stats_log("cloud_sync: synced %d games (with trophies)", games_cnt);
        } else if (status == 401 || status == 403) {
            clear_linked_state_locked("连接已在手机端解绑");
            ps5stats_log("cloud_sync: token revoked (%d)", status);
        } else {
            const char *srv_err = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "error"));
            snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s",
                     srv_err ? srv_err : (err[0] ? err : "同步失败"));
            if (status <= 0 || status == 409 || status == 429 || status >= 500) {
                unsigned delay=20u<<g_sync.failed_merges;
                if (g_sync.failed_merges<4) ++g_sync.failed_merges;
                if (delay>300u) delay=300u;
                time_t retry_in = (time_t)(SYNC_INTERVAL_SEC < delay ? SYNC_INTERVAL_SEC : delay);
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
        int cover_rc = sync_missing_covers(token, payload, payload_len, &cover_auth_err, post_request);
        pthread_mutex_lock(&g_sync.mu);
        if (current_locked(owner) && g_sync.linked && strcmp(g_sync.token, token) == 0) {
            if (cover_auth_err) {
                clear_linked_state_locked("连接已在手机端解绑");
            } else {
                g_sync.covers_synced = (cover_rc == 0);
                snprintf(g_sync.last_error, sizeof(g_sync.last_error), "%s",
                         cover_rc == 0 ? "" : "部分封面未同步，下次检查时重试");
            }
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
        refresh_player(0, 0, SCAN_LOCAL);
        uint32_t scan_uid = play_clock_scan_owner();
        int do_rescan = 0, do_sync = 0, do_poll = 0;
        time_t now = time(NULL);

        pthread_mutex_lock(&g_sync.mu);
        unsigned owner = g_sync.owner;
        int clock_refresh = scan_uid && scan_uid == strtoul(g_sync.uid_hex,NULL,16);
        int mode = g_sync.sync_requested;
        if (g_sync.sync_requested) {
            do_sync = 1;
            g_sync.sync_requested = 0;
        }
        if (g_sync.pairing_active && now >= g_sync.next_poll_at) {
            do_poll = 1;
        }
        if (g_sync.linked && now >= g_sync.next_auto_sync_at) {
            do_rescan = !do_sync;
            do_sync = 1;
            g_sync.next_auto_sync_at = now + SYNC_INTERVAL_SEC;
        }
        pthread_mutex_unlock(&g_sync.mu);

        if (do_rescan) {
            refresh_player(1, 0, SCAN_LOCAL);
        } else if (clock_refresh) {
            /* The queued merge is scoped to this owner's generation. */
            refresh_player(1, owner, SCAN_LOCAL);
        }
        if (do_poll) {
            perform_poll_step();
        }
        if (do_sync) {
            post_time_fields(owner);
            perform_sync_step(owner, mode);
        }

        pthread_mutex_lock(&g_sync.mu);
        if (!rt->stop_requested && !g_sync.sync_requested) {
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += 1;
            (void)pthread_cond_timedwait(&g_sync.cond, &g_sync.mu, &ts);
        }
        pthread_mutex_unlock(&g_sync.mu);
    }
    return NULL;
}
