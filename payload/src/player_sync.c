#include "player_sync.h"
#include "net.h"
#include "notify.h"
#include "player_playtime.h"
#include "../../companion/device_link.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define MEMBER_SYNC_INTERVAL (15u * 60u)

#ifndef HOST_TEST
/* The user can still enter the code on their phone when the system browser
 * is unavailable in the current application session. */
extern int sceSystemServiceLaunchWebBrowser(const char *, void *) __attribute__((weak));
#endif

int psstats_tv_show(const char *fragment) {
    if (strlen(fragment) == 8 && strspn(fragment, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") == 8) {
        char message[128];
        snprintf(message, sizeof message, "PSStats: Open ps.metrolabs.mobi/#/connect on your phone. Code: %.4s %.4s", fragment, fragment + 4);
        notify_send(message);
    } else if (!strcmp(fragment, "session")) {
        notify_send("PSStats: Game time synced to your account. Changes sync every 15 minutes while PSStats is running.");
    } else if (!strcmp(fragment, "expired")) {
        notify_send("PSStats: The pairing code expired. Reopen PSStats to get a new code.");
    } else if (!strcmp(fragment, "error")) {
        notify_send("PSStats: Could not pair with ps.metrolabs.mobi.");
    } else {
        return -1;
    }
#ifndef HOST_TEST
    char url[96];
    snprintf(url, sizeof url, PSSTATS_ORIGIN "/console.html#%s", fragment);
    if (sceSystemServiceLaunchWebBrowser) (void)sceSystemServiceLaunchWebBrowser(url, NULL);
#endif
    return 0;
}

int psstats_https_json(const char *method, const char *url, const char *bearer,
                       const char *body, char **response, size_t *length) {
    *response = NULL;
    *length = 0;
    int sync = !strcmp(url, PSSTATS_ORIGIN "/api/device/sync");
    int pairing = !strcmp(url, PSSTATS_ORIGIN "/api/device/start") || !strcmp(url, PSSTATS_ORIGIN "/api/device/poll");
    if (strcmp(method, "POST") || !body || (!sync && !pairing)) return -1;
    if ((sync && !psstats_valid_token(bearer)) || (pairing && bearer)) return -1;
#ifdef HOST_TEST
    char loopback[128];
    const char *port = getenv("PS5STATS_PLAYER_TEST_PORT");
    if (port) {
        if (!*port || strlen(port) > 5 || strspn(port, "0123456789") != strlen(port) ||
            atoi(port) < 1 || atoi(port) > 65535) return -1;
        snprintf(loopback, sizeof loopback, "http://127.0.0.1:%s%s", port, url + strlen(PSSTATS_ORIGIN));
        url = loopback;
    }
#endif
    const net_header_t headers[] = {{"Content-Type", "application/json"}, {"X-PS5Stats-Sync", "playtime"}};
    const net_request_t req = {
        .method = method, .url = url, .token = bearer, .body = body, .body_len = strlen(body),
        .headers = headers, .header_count = sync ? 2 : 1, .timeout_sec = 15
    };
    net_response_t reply = {0};
    int rc;
    if (sync) {
        ps5stats_config_t retry;
        config_defaults(&retry);
        retry.retries = 2;
        rc = net_http_request_retry(&retry, &req, &reply);
    } else {
        rc = net_http_request(&req, &reply);
    }
    int status = rc == 0 ? reply.status_code : -1;
    if (status > 0 && reply.body_len <= 16384) {
        *length = reply.body_len;
        *response = reply.body;
        reply.body = NULL;
    }
    net_response_free(&reply);
    return status;
}

enum sync_result { PLAYER_SENT, PLAYER_UNCHANGED, PLAYER_SOURCE, PLAYER_CHANGED, PLAYER_REVOKED, PLAYER_SERVER };

static enum sync_result sync_playtime(const char *user, const char *token, unsigned char previous[32], int has_previous) {
    char captured_user[9], current_user[9];
    int identity = player_playtime_user(current_user);
    if (identity == -2 || (identity == 0 && strcmp(user, current_user))) return PLAYER_CHANGED;
    if (identity != 0) return PLAYER_SOURCE;
    json_buf_t document;
    int source = player_playtime_capture(captured_user, &document, time(NULL));
    if (source != 0) return source == -2 ? PLAYER_CHANGED : PLAYER_SOURCE;
    enum sync_result outcome = PLAYER_SOURCE;
    cJSON *snapshot = cJSON_ParseWithLengthOpts(document.data, document.len + 1, NULL, 1);
    const cJSON *games = cJSON_GetObjectItemCaseSensitive(snapshot, "games");
    const char *captured_at = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(snapshot, "capturedAt"));
    char *game_json = cJSON_IsArray(games) ? cJSON_PrintUnformatted(games) : NULL;
    unsigned char digest[32];
    if (!game_json || !captured_at || cJSON_GetArraySize(games) == 0) goto done;
    br_sha256_context hash;
    br_sha256_init(&hash);
    br_sha256_update(&hash, game_json, strlen(game_json));
    br_sha256_out(&hash, digest);
    if (strcmp(user, captured_user) || player_playtime_user(current_user) != 0 || strcmp(user, current_user)) {
        outcome = PLAYER_CHANGED;
        goto done;
    }
    if (has_previous && memcmp(previous, digest, sizeof digest) == 0) {
        outcome = PLAYER_UNCHANGED;
        goto done;
    }
    int status;
    cJSON *receipt = psstats_device_post("sync", token, document.data, &status);
    const cJSON *count = cJSON_GetObjectItemCaseSensitive(receipt, "games");
    const char *received_at = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(receipt, "capturedAt"));
    if (status == 200 && psstats_device_confirmed(receipt) && received_at && !strcmp(received_at, captured_at) &&
        cJSON_IsNumber(count) && count->valueint == count->valuedouble && count->valueint > 0 && count->valueint <= cJSON_GetArraySize(games)) {
        memcpy(previous, digest, sizeof digest);
        outcome = PLAYER_SENT;
    } else {
        outcome = status == 401 || status == 403 ? PLAYER_REVOKED : PLAYER_SERVER;
    }
    cJSON_Delete(receipt);
done:
    cJSON_free(game_json);
    cJSON_Delete(snapshot);
    jb_free(&document);
    return outcome;
}

int player_sync_run(void) {
    char user[9], token[PSSTATS_TOKEN_SIZE] = {0};
    json_buf_t preview;
    int source = player_playtime_capture(user, &preview, time(NULL));
    if (source != 0) {
        notify_send(source == -2 ? "PSStats: Several local players were found. No data was sent."
                                 : "PSStats: No readable game time was found for this player.");
        return 1;
    }
    jb_free(&preview);
    if (psstats_pair_device(token) != 0) return 1;
    unsigned char previous[32] = {0};
    int synced = 0, rc = 1;
    for (;;) {
        enum sync_result result = sync_playtime(user, token, previous, synced);
        if (result == PLAYER_CHANGED || result == PLAYER_REVOKED) {
            notify_send(result == PLAYER_CHANGED ? "PSStats: The local player changed. Sync stopped."
                                                 : "PSStats: This device was unlinked. Sync stopped.");
            break;
        }
        if (result == PLAYER_SENT && !synced) {
            synced = 1;
            psstats_tv_show("session");
        } else if (!synced) {
            notify_send(result == PLAYER_SOURCE ? "PSStats: No readable game time was found for this player."
                                                : "PSStats: The server did not confirm the sync.");
            break;
        }
        unsigned wait = MEMBER_SYNC_INTERVAL;
#ifdef HOST_TEST
        const char *once = getenv("PS5STATS_PLAYER_ONCE");
        if (once && !strcmp(once, "1")) { rc = 0; break; }
        if (getenv("PS5STATS_PLAYER_TEST_PORT") && getenv("PS5STATS_PLAYER_FAST_CLOCK")) wait = 1;
#endif
        sleep(wait);
    }
    volatile char *secret = token;
    for (size_t i = 0; i < sizeof token; i++) secret[i] = 0;
    return rc;
}
