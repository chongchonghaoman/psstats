#include "psstats_companion.h"
#include "profile.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int sceNetInit(void);
int sceNetPoolCreate(const char *, int, int);
int sceNetPoolDestroy(int);
int sceSslInit(size_t);
int sceSslTerm(int);
int sceHttp2Init(int, int, size_t, int);
int sceHttp2Term(int);
int sceHttp2CreateTemplate(int, const char *, int, int);
int sceHttp2DeleteTemplate(int);
int sceHttp2SetAutoRedirect(int, int);
int sceHttp2SetConnectTimeOut(int, unsigned);
int sceHttp2SetSendTimeOut(int, unsigned);
int sceHttp2SetRecvTimeOut(int, unsigned);
int sceHttp2SetResolveTimeOut(int, unsigned);
int sceHttp2CreateRequestWithURL(int, const char *, const char *, uint64_t);
int sceHttp2DeleteRequest(int);
int sceHttp2AddRequestHeader(int, const char *, const char *, unsigned);
int sceHttp2SendRequest(int, const void *, size_t);
int sceHttp2GetStatusCode(int, int *);
int sceHttp2ReadData(int, void *, size_t);
int sceUserServiceInitialize(void *);
int sceUserServiceTerminate(void);
int sceSystemServiceLaunchWebBrowser(const char *, void *);

static int pool = -1, ssl = -1, http = -1, net_ready, user_ready;

static void close_network(void) {
    if (http >= 0) sceHttp2Term(http);
    if (ssl >= 0) sceSslTerm(ssl);
    if (pool >= 0) sceNetPoolDestroy(pool);
    http = ssl = pool = -1;
}

static int open_network(void) {
    if (http >= 0) return 0;
    if (!net_ready) {
        if (sceNetInit() < 0) return -1;
        net_ready = 1;
        atexit(close_network);
    }
    pool = sceNetPoolCreate("psstats-connect", 64*1024, 0);
    if (pool >= 0) ssl = sceSslInit(512*1024);
    if (ssl >= 0) http = sceHttp2Init(pool, ssl, 512*1024, 1);
    if (http >= 0) return 0;
    close_network();
    return -1;
}

/* Keep redirects off for both the scoped cloud credential and the loopback source. */
static int request(const char *method, const char *url, const char *token, const char *body,
                   int local, char **response, size_t *length) {
    const size_t limit = local ? 8u*1024*1024 : 16u*1024;
    const unsigned timeout = local ? 8000000u : 20000000u;
    size_t used = 0, capacity = 0, body_length = body ? strlen(body) : 0;
    int tmpl = -1, req = -1, status = -1, result = -1;
    char *bytes = NULL, auth[PSSTATS_TOKEN_SIZE+8], block[8192];
    *response = NULL;
    *length = 0;
    if (open_network()) return -1;
    tmpl = sceHttp2CreateTemplate(http, "PSStats-Connect/1.0", 3, local ? 0 : 1);
    if (tmpl < 0 || sceHttp2SetAutoRedirect(tmpl, 0) < 0) goto done;
    sceHttp2SetConnectTimeOut(tmpl, timeout);
    sceHttp2SetSendTimeOut(tmpl, timeout);
    sceHttp2SetRecvTimeOut(tmpl, timeout);
    sceHttp2SetResolveTimeOut(tmpl, timeout);
    req = sceHttp2CreateRequestWithURL(tmpl, method, url, body_length);
    if (req < 0) goto done;
    if (body && sceHttp2AddRequestHeader(req, "Content-Type", "application/json", 0) < 0) goto done;
    if (token) {
        snprintf(auth, sizeof auth, "Bearer %s", token);
        if (sceHttp2AddRequestHeader(req, "Authorization", auth, 0) < 0) goto done;
    }
    if (sceHttp2SendRequest(req, body, body_length) < 0 || sceHttp2GetStatusCode(req, &status) < 0) goto done;
    for (;;) {
        int n = sceHttp2ReadData(req, block, sizeof block);
        if (n < 0 || (size_t)n > limit-used) goto done;
        if (!n) break;
        if (used + (size_t)n + 1 > capacity) {
            capacity = capacity ? capacity*2 : sizeof block+1;
            if (capacity < used + (size_t)n + 1) capacity = used + (size_t)n + 1;
            if (capacity > limit+1) capacity = limit+1;
            char *grown = realloc(bytes, capacity);
            if (!grown) goto done;
            bytes = grown;
        }
        memcpy(bytes+used, block, (size_t)n);
        used += (size_t)n;
    }
    if (!bytes && !(bytes = malloc(1))) goto done;
    bytes[used] = 0;
    *response = bytes;
    *length = used;
    bytes = NULL;
    result = status;
done:
    free(bytes);
    if (req >= 0) sceHttp2DeleteRequest(req);
    if (tmpl >= 0) sceHttp2DeleteTemplate(tmpl);
    return result;
}

int psstats_https_json(const char *method, const char *url, const char *token, const char *body,
                       char **response, size_t *length) {
    if (strcmp(method, "POST") || !body) return -1;
    if (!strcmp(url, PSSTATS_ORIGIN "/api/device/sync")) {
        if (!psstats_valid_token(token)) return -1;
    } else if (token || (strcmp(url, PSSTATS_ORIGIN "/api/device/start") &&
                          strcmp(url, PSSTATS_ORIGIN "/api/device/poll"))) return -1;
    return request(method, url, token, body, 0, response, length);
}

static int allowed_local(const char *path) {
    const char prefix[] = "/api/v1/trophy-sets/";
    if (!strcmp(path, "/api/v1/health") || !strcmp(path, "/api/v1/profile") || !strcmp(path, "/api/v1/games")) return 1;
    if (strncmp(path, prefix, sizeof prefix-1)) return 0;
    const char *pack = path + sizeof prefix-1;
    if (strlen(pack) < 12 || (pack[12] && strcmp(pack+12, "/trophies"))) return 0;
    char id[13];
    memcpy(id, pack, 12);
    id[12] = 0;
    return psstats_pack_id(id);
}

int psstats_local_get(const char *path, char **response, size_t *length) {
    char url[120];
    if (!allowed_local(path)) return -1;
    snprintf(url, sizeof url, "http://127.0.0.1:7777%s", path);
    if (request("GET", url, NULL, NULL, 1, response, length) == 200) return 0;
    free(*response);
    *response = NULL;
    *length = 0;
    return -1;
}

static void end_user_service(void) { sceUserServiceTerminate(); }

int psstats_tv_show(const char *fragment) {
    const char *states[] = {"linked","synced","session","source","expired","error"};
    int valid = strlen(fragment) == 8 && strspn(fragment, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") == 8;
    for (size_t i = 0; !valid && i < sizeof states/sizeof *states; i++)
        valid = !strcmp(fragment, states[i]);
    if (!valid) return -1;
    if (!user_ready) {
        if (sceUserServiceInitialize(NULL) >= 0) atexit(end_user_service);
        user_ready = 1;
    }
    char url[96];
    snprintf(url, sizeof url, PSSTATS_ORIGIN "/console.html#%s", fragment);
    return sceSystemServiceLaunchWebBrowser(url, NULL) < 0 ? -1 : 0;
}
