#include "device_link.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* Shared account protocol. The calling application supplies its HTTPS transport
 * and its own presentation of the short verification code. */
cJSON *psstats_device_post(const char *action, const char *token, const char *body, int *status) {
    char url[96];
    char *data = NULL;
    size_t length = 0;
    snprintf(url, sizeof url, PSSTATS_ORIGIN "/api/device/%s", action);
    *status = psstats_https_json("POST", url, token, body, &data, &length);
    cJSON *result = NULL;
    if (*status > 0 && data && length && length <= 16384 && !memchr(data, 0, length))
        result = cJSON_ParseWithLengthOpts(data, length + 1, NULL, 1);
    free(data);
    return result;
}

int psstats_device_confirmed(const cJSON *reply) {
    return cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok"));
}

static const char *string_field(const cJSON *obj, const char *field) {
    return cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, field));
}

static int seconds_field(const cJSON *obj, const char *field, int max) {
    const cJSON *n = cJSON_GetObjectItemCaseSensitive(obj, field);
    if (!cJSON_IsNumber(n) || n->valuedouble != n->valueint || n->valueint < 1 || n->valueint > max)
        return 0;
    return n->valueint;
}

int psstats_pair_device(char token[PSSTATS_TOKEN_SIZE]) {
    int status;
    token[0] = 0;
    cJSON *result = psstats_device_post("start", NULL, "{}", &status);
    const char *device = string_field(result, "deviceCode");
    const char *code = string_field(result, "userCode");
    const char *link = string_field(result, "verificationUrl");
    int ttl = seconds_field(result, "expiresIn", 600);
    int interval = seconds_field(result, "interval", 60);
    char expected[120], body[96];
    int ok = status == 200 && psstats_device_confirmed(result) && ttl && interval &&
             device && strlen(device) == 64 && strspn(device, "0123456789abcdef") == 64 &&
             code && strlen(code) == 8 && strspn(code, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") == 8 && link;
    if (ok) {
        snprintf(expected, sizeof expected, PSSTATS_ORIGIN "/#/connect/%s", code);
        snprintf(body, sizeof body, "{\"deviceCode\":\"%s\"}", device);
        ok = !strcmp(link, expected) && psstats_tv_show(code) == 0;
    }
    cJSON_Delete(result);
    if (!ok) {
        psstats_tv_show("error");
        return -1;
    }
    time_t end = time(NULL) + ttl;
    while (time(NULL) < end) {
        sleep((unsigned)interval);
        if (time(NULL) >= end) break;
        result = psstats_device_post("poll", NULL, body, &status);
        const char *issued = string_field(result, "token");
        if (status == 200 && psstats_device_confirmed(result) && psstats_valid_token(issued)) {
            memcpy(token, issued, PSSTATS_TOKEN_SIZE);
            cJSON_Delete(result);
            return 0;
        }
        cJSON_Delete(result);
        if (status == 404) break;
        if (status != 202 && status != 429 && status > 0 && status < 500) {
            psstats_tv_show("error");
            return -1;
        }
        if (status != 202 && interval < 30) interval += 4;
    }
    psstats_tv_show("expired");
    return -1;
}
