#include "update_fetch.h"

#include "net.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define UPDATE_MANIFEST_URL \
    "https://ps.metrolabs.mobi/updates/psstats-connect/stable.manifest"
#define UPDATE_ELF_PREFIX \
    "https://ps.metrolabs.mobi/updates/psstats-connect/"
#define UPDATE_ELF_SUFFIX "/psstats-connect.elf"
#define UPDATE_RANGE_SIZE ((size_t)262144u)

static int update_url(char *out, size_t cap, const char *suffix, uint32_t build)
{
#ifdef HOST_TEST
    const char *port = getenv("PSSTATS_TEST_UPDATE_PORT");
    unsigned long p;
    char *end;

    /* HOST_TEST is offline unless the explicit localhost fixture is enabled. */
    if (!port || !*port) return -1;
    p = strtoul(port, &end, 10);
    if (*end != '\0' || p == 0 || p > 65535u) return -1;
    if (build == 0) {
        return snprintf(out, cap, "http://127.0.0.1:%lu/updates/psstats-connect/%s",
                        p, suffix) < (int)cap ? 0 : -1;
    }
    return snprintf(out, cap, "http://127.0.0.1:%lu/updates/psstats-connect/%lu%s",
                    p, (unsigned long)build, suffix) < (int)cap ? 0 : -1;
#else
    if (build == 0)
        return snprintf(out, cap, "%s%s", UPDATE_ELF_PREFIX, suffix) < (int)cap ? 0 : -1;
    return snprintf(out, cap, "%s%lu%s", UPDATE_ELF_PREFIX,
                    (unsigned long)build, suffix) < (int)cap ? 0 : -1;
#endif
}

static int fetch(const char *url, const char *range, void *buf, size_t cap,
                 int expected_status, size_t *out_len)
{
    net_header_t headers[2]={{"Accept-Encoding","identity"},{NULL,NULL}};
    net_request_t req;
    net_response_t resp;
    int rc;

    memset(&req, 0, sizeof(req));
    req.method = "GET";
    req.url = url;
    req.token = NULL;
    req.headers = headers;
    req.header_count = range ? 2u : 1u;
    req.timeout_sec = 5;
    req.insecure_tls = 0;
    if (range) {
        headers[1].name = "Range";
        headers[1].value = range;
    }
    memset(&resp, 0, sizeof(resp));
    rc = net_http_request(&req, &resp);
    if (rc != 0 || resp.used_insecure_fallback || resp.status_code != expected_status || resp.body_len > cap ||
        (range && resp.body_len != cap)) {
        net_response_free(&resp);
        return -1;
    }
    if (resp.body_len && (!resp.body || !buf)) {
        net_response_free(&resp);
        return -1;
    }
    if (resp.body_len) memcpy(buf, resp.body, resp.body_len);
    if (out_len) *out_len = resp.body_len;
    net_response_free(&resp);
    return 0;
}

int update_fetch_manifest(void *buf, size_t capacity, size_t *len)
{
    if (!buf || !len || capacity == 0) return -1;
#ifdef HOST_TEST
    {
        char url[256];
        if (update_url(url, sizeof(url), "stable.manifest", 0) != 0) return -1;
        return fetch(url, NULL, buf, capacity, 200, len);
    }
#else
    return fetch(UPDATE_MANIFEST_URL, NULL, buf, capacity, 200, len);
#endif
}

int update_fetch_part(uint32_t build, size_t offset, size_t len, size_t total, void *buf)
{
    char url[256];
    char range[96];
    size_t expected;

    if (!buf || build == 0 || len == 0 || len > UPDATE_RANGE_SIZE ||
        offset > total || len > total - offset) return -1;
    expected = len;
    if (snprintf(range, sizeof(range), "bytes=%zu-%zu", offset, offset + len - 1) < 0 ||
        strlen(range) >= sizeof(range))
        return -1;
    if (update_url(url, sizeof(url), UPDATE_ELF_SUFFIX, build) != 0) return -1;
    return fetch(url, range, buf, expected, 206, NULL);
}
