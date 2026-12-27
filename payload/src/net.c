#include "net.h"
#include "common.h"
#include "json.h"
#include "trust_anchors.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#ifndef HOST_TEST
int sceRandomGetRandomNumber(void *buf, size_t size);

int sceNetInit(void);
int sceNetPoolCreate(const char *name, int size, int flags);
int sceNetPoolDestroy(int memid);
int sceNetResolverCreate(const char *name, int memid, int flags);
int sceNetResolverDestroy(int rid);
int sceNetResolverStartNtoa(int rid, const char *hostname, struct in_addr *addr, int timeout, int retry, int flags);

int sceSslInit(size_t pool_size);
int sceSslTerm(int ssl_ctx_id);

typedef int (*SceHttp2SslCallback)(int libssl_ctx_id, uint32_t verify_err, void *const ssl_cert[], int cert_num, void *user_arg);

int sceHttp2Init(int net_mem_id, int ssl_ctx_id, size_t pool_size, int max_concurrent);
int sceHttp2Term(int http_ctx_id);
int sceHttp2CreateTemplate(int http_ctx_id, const char *user_agent, int http_ver, int is_auto_proxy);
int sceHttp2DeleteTemplate(int tmpl_id);
int sceHttp2SetConnectTimeOut(int id, uint32_t usec);
int sceHttp2SetSendTimeOut(int id, uint32_t usec);
int sceHttp2SetRecvTimeOut(int id, uint32_t usec);
int sceHttp2SetResolveTimeOut(int id, uint32_t usec);
int sceHttp2SslDisableOption(int id, uint32_t ssl_flags);
int sceHttp2SetSslCallback(int id, SceHttp2SslCallback cb, void *user_arg);
int sceHttp2CreateRequestWithURL(int tmpl_id, const char *method, const char *url, uint64_t content_len);
int sceHttp2DeleteRequest(int req_id);
int sceHttp2AddRequestHeader(int id, const char *name, const char *value, uint32_t mode);
int sceHttp2SetRequestContentLength(int req_id, uint64_t content_len);
int sceHttp2SendRequest(int req_id, const void *post_data, size_t size);
int sceHttp2GetStatusCode(int req_id, int *status_code);
int sceHttp2ReadData(int req_id, void *data, size_t size);
#endif

static int g_insecure_fallback_used = 0;

static const br_x509_trust_anchor *g_anchors = PS5STATS_TRUST_ANCHORS;
static size_t g_anchors_num = PS5STATS_TRUST_ANCHORS_NUM;

#ifdef HOST_TEST
static net_test_transport_fn g_test_transport = NULL;
static void *g_test_transport_ctx = NULL;
static net_test_sleep_fn g_test_sleep = NULL;
static void *g_test_sleep_ctx = NULL;

void net_set_test_anchors(const br_x509_trust_anchor *tas, size_t num) {
    g_anchors = tas;
    g_anchors_num = num;
}

void net_set_test_hooks(net_test_transport_fn fn, void *ctx, net_test_sleep_fn sleep_fn, void *sleep_ctx) {
    g_test_transport = fn;
    g_test_transport_ctx = ctx;
    g_test_sleep = sleep_fn;
    g_test_sleep_ctx = sleep_ctx;
}
#endif

int net_insecure_fallback_used(void) {
    return g_insecure_fallback_used;
}

void net_reset_fallback_flag(void) {
    g_insecure_fallback_used = 0;
}

void net_response_free(net_response_t *resp) {
    if (!resp) {
        return;
    }
    free(resp->body);
    resp->body = NULL;
    resp->body_len = 0;
}

const char *net_br_error_name(int err) {
    switch (err) {
        case BR_ERR_OK: return "BR_ERR_OK";
        case BR_ERR_BAD_PARAM: return "BR_ERR_BAD_PARAM";
        case BR_ERR_BAD_STATE: return "BR_ERR_BAD_STATE";
        case BR_ERR_UNSUPPORTED_VERSION: return "BR_ERR_UNSUPPORTED_VERSION";
        case BR_ERR_BAD_VERSION: return "BR_ERR_BAD_VERSION";
        case BR_ERR_BAD_LENGTH: return "BR_ERR_BAD_LENGTH";
        case BR_ERR_TOO_LARGE: return "BR_ERR_TOO_LARGE";
        case BR_ERR_BAD_MAC: return "BR_ERR_BAD_MAC";
        case BR_ERR_NO_RANDOM: return "BR_ERR_NO_RANDOM";
        case BR_ERR_UNKNOWN_TYPE: return "BR_ERR_UNKNOWN_TYPE";
        case BR_ERR_UNEXPECTED: return "BR_ERR_UNEXPECTED";
        case BR_ERR_BAD_CCS: return "BR_ERR_BAD_CCS";
        case BR_ERR_BAD_ALERT: return "BR_ERR_BAD_ALERT";
        case BR_ERR_BAD_HANDSHAKE: return "BR_ERR_BAD_HANDSHAKE";
        case BR_ERR_OVERSIZED_ID: return "BR_ERR_OVERSIZED_ID";
        case BR_ERR_BAD_CIPHER_SUITE: return "BR_ERR_BAD_CIPHER_SUITE";
        case BR_ERR_BAD_COMPRESSION: return "BR_ERR_BAD_COMPRESSION";
        case BR_ERR_BAD_FRAGLEN: return "BR_ERR_BAD_FRAGLEN";
        case BR_ERR_BAD_SECRENEG: return "BR_ERR_BAD_SECRENEG";
        case BR_ERR_EXTRA_EXTENSION: return "BR_ERR_EXTRA_EXTENSION";
        case BR_ERR_BAD_SNI: return "BR_ERR_BAD_SNI";
        case BR_ERR_BAD_HELLO_DONE: return "BR_ERR_BAD_HELLO_DONE";
        case BR_ERR_LIMIT_EXCEEDED: return "BR_ERR_LIMIT_EXCEEDED";
        case BR_ERR_BAD_FINISHED: return "BR_ERR_BAD_FINISHED";
        case BR_ERR_RESUME_MISMATCH: return "BR_ERR_RESUME_MISMATCH";
        case BR_ERR_INVALID_ALGORITHM: return "BR_ERR_INVALID_ALGORITHM";
        case BR_ERR_BAD_SIGNATURE: return "BR_ERR_BAD_SIGNATURE";
        case BR_ERR_WRONG_KEY_USAGE: return "BR_ERR_WRONG_KEY_USAGE";
        case BR_ERR_NO_CLIENT_AUTH: return "BR_ERR_NO_CLIENT_AUTH";
        case BR_ERR_IO: return "BR_ERR_IO";
        case BR_ERR_X509_OK: return "BR_ERR_X509_OK";
        case BR_ERR_X509_INVALID_VALUE: return "BR_ERR_X509_INVALID_VALUE";
        case BR_ERR_X509_TRUNCATED: return "BR_ERR_X509_TRUNCATED";
        case BR_ERR_X509_EMPTY_CHAIN: return "BR_ERR_X509_EMPTY_CHAIN";
        case BR_ERR_X509_INNER_TRUNC: return "BR_ERR_X509_INNER_TRUNC";
        case BR_ERR_X509_BAD_TAG_CLASS: return "BR_ERR_X509_BAD_TAG_CLASS";
        case BR_ERR_X509_BAD_TAG_VALUE: return "BR_ERR_X509_BAD_TAG_VALUE";
        case BR_ERR_X509_INDEFINITE_LENGTH: return "BR_ERR_X509_INDEFINITE_LENGTH";
        case BR_ERR_X509_EXTRA_ELEMENT: return "BR_ERR_X509_EXTRA_ELEMENT";
        case BR_ERR_X509_UNEXPECTED: return "BR_ERR_X509_UNEXPECTED";
        case BR_ERR_X509_NOT_CONSTRUCTED: return "BR_ERR_X509_NOT_CONSTRUCTED";
        case BR_ERR_X509_NOT_PRIMITIVE: return "BR_ERR_X509_NOT_PRIMITIVE";
        case BR_ERR_X509_PARTIAL_BYTE: return "BR_ERR_X509_PARTIAL_BYTE";
        case BR_ERR_X509_BAD_BOOLEAN: return "BR_ERR_X509_BAD_BOOLEAN";
        case BR_ERR_X509_OVERFLOW: return "BR_ERR_X509_OVERFLOW";
        case BR_ERR_X509_BAD_DN: return "BR_ERR_X509_BAD_DN";
        case BR_ERR_X509_BAD_TIME: return "BR_ERR_X509_BAD_TIME";
        case BR_ERR_X509_UNSUPPORTED: return "BR_ERR_X509_UNSUPPORTED";
        case BR_ERR_X509_LIMIT_EXCEEDED: return "BR_ERR_X509_LIMIT_EXCEEDED";
        case BR_ERR_X509_WRONG_KEY_TYPE: return "BR_ERR_X509_WRONG_KEY_TYPE";
        case BR_ERR_X509_BAD_SIGNATURE: return "BR_ERR_X509_BAD_SIGNATURE";
        case BR_ERR_X509_TIME_UNKNOWN: return "BR_ERR_X509_TIME_UNKNOWN";
        case BR_ERR_X509_EXPIRED: return "BR_ERR_X509_EXPIRED";
        case BR_ERR_X509_DN_MISMATCH: return "BR_ERR_X509_DN_MISMATCH";
        case BR_ERR_X509_BAD_SERVER_NAME: return "BR_ERR_X509_BAD_SERVER_NAME";
        case BR_ERR_X509_CRITICAL_EXTENSION: return "BR_ERR_X509_CRITICAL_EXTENSION";
        case BR_ERR_X509_NOT_CA: return "BR_ERR_X509_NOT_CA";
        case BR_ERR_X509_FORBIDDEN_KEY_USAGE: return "BR_ERR_X509_FORBIDDEN_KEY_USAGE";
        case BR_ERR_X509_WEAK_PUBLIC_KEY: return "BR_ERR_X509_WEAK_PUBLIC_KEY";
        case BR_ERR_X509_NOT_TRUSTED: return "BR_ERR_X509_NOT_TRUSTED";
        default:
            if (err >= BR_ERR_RECV_FATAL_ALERT && err < BR_ERR_RECV_FATAL_ALERT + 256) {
                return "BR_ERR_RECV_FATAL_ALERT";
            }
            if (err >= BR_ERR_SEND_FATAL_ALERT && err < BR_ERR_SEND_FATAL_ALERT + 256) {
                return "BR_ERR_SEND_FATAL_ALERT";
            }
            return "BR_ERR_UNKNOWN";
    }
}

static int get_random_seed(unsigned char *buf, size_t len) {
#ifndef HOST_TEST
    if (sceRandomGetRandomNumber(buf, len) == 0) {
        return 0;
    }
    return -1;
#else
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0) {
        return -1;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = read(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return -1;
        }
        if (n == 0) {
            close(fd);
            return -1;
        }
        off += (size_t)n;
    }
    close(fd);
    return 0;
#endif
}

static volatile int g_dns_lock = 0;
static volatile long long g_clock_offset_sec = 0;
static volatile int g_has_server_clock = 0;

time_t net_adjusted_time(void) {
    time_t now_ts = time(NULL);
    if (__atomic_load_n(&g_has_server_clock, __ATOMIC_ACQUIRE)) {
        long long off = __atomic_load_n(&g_clock_offset_sec, __ATOMIC_ACQUIRE);
        return (time_t)((long long)now_ts + off);
    }
    return now_ts;
}

static long long days_from_civil_utc(int y, int m, int d) {
    y -= (m <= 2) ? 1 : 0;
    long long era = (y >= 0 ? y : y - 399) / 400;
    long long yoe = (long long)y - era * 400;
    long long doy = (153LL * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    long long doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097LL + doe - 719468LL;
}

static void record_server_date_header(const char *val, size_t vlen) {
    /* RFC 1123: "Thu, 03 Dec 2026 12:10:00 GMT" */
    if (!val || vlen < 24 || vlen > 63) return;
    char buf[64];
    memcpy(buf, val, vlen);
    buf[vlen] = '\0';

    const char *comma = strchr(buf, ',');
    const char *s = comma ? comma + 1 : buf;
    while (*s == ' ' || *s == '\t') s++;
    if (strlen(s) < 20) return;

    char mon_s[4] = {0};
    int day = 0, year = 0, hh = 0, mm = 0, ss = 0;
    if (sscanf(s, "%d %3s %d %d:%d:%d", &day, mon_s, &year, &hh, &mm, &ss) != 6) return;
    if (year < 2020 || year > 2100 || day < 1 || day > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 60) {
        return;
    }

    static const char *const months[12] = {"Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"};
    int mon = 0;
    for (int i = 0; i < 12; i++) {
        if (strcasecmp(mon_s, months[i]) == 0) {
            mon = i + 1;
            break;
        }
    }
    if (mon == 0) return;

    long long srv_unix = days_from_civil_utc(year, mon, day) * 86400LL +
                         (long long)hh * 3600LL + (long long)mm * 60LL + (long long)ss;
    long long local_unix = (long long)time(NULL);
    long long diff = srv_unix - local_unix;
    long long abs_diff = (diff >= 0) ? diff : -diff;
    __atomic_store_n(&g_clock_offset_sec, (abs_diff > 60) ? diff : 0LL, __ATOMIC_RELEASE);
    __atomic_store_n(&g_has_server_clock, 1, __ATOMIC_RELEASE);
}

typedef struct dns_cache_entry {
    char host[128];
    struct in_addr addr;
    time_t expires_at;
} dns_cache_entry_t;

static dns_cache_entry_t g_dns_cache[4];

static void dns_lock(void) {
    while (__atomic_test_and_set(&g_dns_lock, __ATOMIC_ACQUIRE)) {}
}

static void dns_unlock(void) {
    __atomic_clear(&g_dns_lock, __ATOMIC_RELEASE);
}

static int dns_cache_lookup(const char *host, struct in_addr *out_addr) {
    time_t now = time(NULL);
    int found = 0;
    dns_lock();
    for (size_t i = 0; i < 4; i++) {
        if (g_dns_cache[i].host[0] != '\0' &&
            strcmp(g_dns_cache[i].host, host) == 0 &&
            now < g_dns_cache[i].expires_at) {
            *out_addr = g_dns_cache[i].addr;
            found = 1;
            break;
        }
    }
    dns_unlock();
    return found;
}

static void dns_cache_store(const char *host, struct in_addr addr) {
    if (!host || strlen(host) >= sizeof(g_dns_cache[0].host) || addr.s_addr == 0) return;
    time_t exp = time(NULL) + 300;
    dns_lock();
    size_t slot = 0;
    time_t oldest = g_dns_cache[0].expires_at;
    for (size_t i = 0; i < 4; i++) {
        if (strcmp(g_dns_cache[i].host, host) == 0 || g_dns_cache[i].host[0] == '\0') {
            slot = i;
            break;
        }
        if (g_dns_cache[i].expires_at < oldest) {
            oldest = g_dns_cache[i].expires_at;
            slot = i;
        }
    }
    snprintf(g_dns_cache[slot].host, sizeof(g_dns_cache[slot].host), "%s", host);
    g_dns_cache[slot].addr = addr;
    g_dns_cache[slot].expires_at = exp;
    dns_unlock();
}

static void dns_cache_evict(const char *host) {
    dns_lock();
    for (size_t i = 0; i < 4; i++) {
        if (strcmp(g_dns_cache[i].host, host) == 0) {
            g_dns_cache[i].host[0] = '\0';
        }
    }
    dns_unlock();
}

static int dns_skip_name(const uint8_t *pkt, size_t len, size_t *off) {
    size_t pos = *off;
    int hops = 0;
    while (pos < len) {
        uint8_t b = pkt[pos];
        if (b == 0) {
            *off = pos + 1;
            return 0;
        }
        if ((b & 0xC0u) == 0xC0u) {
            if (pos + 1 >= len) return -1;
            *off = pos + 2;
            return 0;
        }
        if ((b & 0xC0u) != 0) return -1;
        if (pos + 1 + (size_t)b >= len) return -1;
        pos += 1 + (size_t)b;
        if (++hops > 128) return -1;
    }
    return -1;
}

static int udp_dns_query_one(const char *server_ip, const char *host, struct in_addr *out_addr) {
    size_t hlen = strlen(host);
    if (hlen == 0 || hlen > 250) return -1;

    uint8_t pkt[512];
    unsigned char rnd[2];
    if (get_random_seed(rnd, sizeof(rnd)) != 0) {
        rnd[0] = 0x5A;
        rnd[1] = 0x3C;
    }
    memset(pkt, 0, sizeof(pkt));
    pkt[0] = rnd[0];
    pkt[1] = rnd[1];
    pkt[2] = 0x01; /* RD=1 */
    pkt[3] = 0x00;
    pkt[4] = 0x00;
    pkt[5] = 0x01; /* QDCOUNT=1 */

    size_t pos = 12;
    const char *lbl = host;
    while (*lbl) {
        const char *dot = strchr(lbl, '.');
        size_t llen = dot ? (size_t)(dot - lbl) : strlen(lbl);
        if (llen == 0 || llen > 63 || pos + 1 + llen + 5 >= sizeof(pkt)) return -1;
        pkt[pos++] = (uint8_t)llen;
        memcpy(pkt + pos, lbl, llen);
        pos += llen;
        if (!dot) break;
        lbl = dot + 1;
    }
    pkt[pos++] = 0x00;
    pkt[pos++] = 0x00; pkt[pos++] = 0x01; /* QTYPE=A */
    pkt[pos++] = 0x00; pkt[pos++] = 0x01; /* QCLASS=IN */

    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -1;

    struct timeval tv = {.tv_sec = 1, .tv_usec = 500000};
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons(53);
    if (inet_pton(AF_INET, server_ip, &dst.sin_addr) != 1) {
        close(fd);
        return -1;
    }

    if (connect(fd, (struct sockaddr *)&dst, sizeof(dst)) != 0 ||
        send(fd, pkt, pos, 0) != (ssize_t)pos) {
        close(fd);
        return -1;
    }

    uint8_t resp[512];
    ssize_t rlen = recv(fd, resp, sizeof(resp), 0);
    close(fd);
    if (rlen < 12) return -1;

    if (resp[0] != pkt[0] || resp[1] != pkt[1]) return -1;
    if ((resp[2] & 0x80u) == 0 || (resp[3] & 0x0Fu) != 0) return -1;
    uint16_t qd = (uint16_t)(((uint16_t)resp[4] << 8) | resp[5]);
    uint16_t an = (uint16_t)(((uint16_t)resp[6] << 8) | resp[7]);
    if (an == 0) return -1;

    size_t off = 12;
    for (uint16_t i = 0; i < qd; i++) {
        if (dns_skip_name(resp, (size_t)rlen, &off) != 0 || off + 4 > (size_t)rlen) return -1;
        off += 4;
    }
    for (uint16_t i = 0; i < an; i++) {
        if (dns_skip_name(resp, (size_t)rlen, &off) != 0 || off + 10 > (size_t)rlen) return -1;
        uint16_t rtype = (uint16_t)(((uint16_t)resp[off] << 8) | resp[off + 1]);
        uint16_t rclass = (uint16_t)(((uint16_t)resp[off + 2] << 8) | resp[off + 3]);
        uint16_t rdlen = (uint16_t)(((uint16_t)resp[off + 8] << 8) | resp[off + 9]);
        off += 10;
        if (off + rdlen > (size_t)rlen) return -1;
        if (rtype == 1 && rclass == 1 && rdlen == 4) {
            struct in_addr cand;
            memcpy(&cand.s_addr, resp + off, 4);
            if (cand.s_addr != 0 && (ntohl(cand.s_addr) >> 24) != 127) {
                *out_addr = cand;
                return 0;
            }
        }
        off += rdlen;
    }
    return -1;
}

static int http_dns_fetch(const char *server_ip, const char *req_path, char *body_out, size_t body_cap) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;

    struct timeval tv = {.tv_sec = 2, .tv_usec = 0};
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons(80);
    if (inet_pton(AF_INET, server_ip, &dst.sin_addr) != 1 ||
        connect(fd, (struct sockaddr *)&dst, sizeof(dst)) != 0) {
        close(fd);
        return -1;
    }

    char req[384];
    int rlen = snprintf(req, sizeof(req),
                        "GET %s HTTP/1.0\r\nHost: %s\r\nConnection: close\r\n\r\n",
                        req_path, server_ip);
    if (rlen <= 0 || (size_t)rlen >= sizeof(req) || send(fd, req, (size_t)rlen, MSG_NOSIGNAL) != (ssize_t)rlen) {
        close(fd);
        return -1;
    }

    char raw[4096];
    size_t total = 0;
    while (total + 1 < sizeof(raw)) {
        ssize_t n = recv(fd, raw + total, sizeof(raw) - 1 - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
    }
    close(fd);
    raw[total] = '\0';

    const char *sep = strstr(raw, "\r\n\r\n");
    if (!sep || strncmp(raw, "HTTP/1.", 7) != 0 || strstr(raw, "200") == NULL || strstr(raw, "200") > sep) {
        return -1;
    }
    for (const char *hp = raw; hp < sep;) {
        const char *nl = strstr(hp, "\r\n");
        if (!nl || nl > sep) break;
        if ((size_t)(nl - hp) > 5 && strncasecmp(hp, "Date:", 5) == 0) {
            const char *dv = hp + 5;
            while (dv < nl && (*dv == ' ' || *dv == '\t')) dv++;
            record_server_date_header(dv, (size_t)(nl - dv));
            break;
        }
        hp = nl + 2;
    }
    const char *body = sep + 4;
    snprintf(body_out, body_cap, "%s", body);
    return 0;
}

static int parse_ipv4_candidate(const char *s, size_t max_len, struct in_addr *out_addr) {
    char tok[32];
    size_t n = 0;
    while (n < max_len && n + 1 < sizeof(tok) &&
           (isdigit((unsigned char)s[n]) || s[n] == '.')) {
        tok[n] = s[n];
        n++;
    }
    if (n < 7) return -1;
    tok[n] = '\0';
    struct in_addr cand;
    if (inet_pton(AF_INET, tok, &cand) != 1) return -1;
    if (cand.s_addr == 0 || (ntohl(cand.s_addr) >> 24) == 127) return -1;
    *out_addr = cand;
    return 0;
}

static int http_dns_resolve(const char *host, struct in_addr *out_addr) {
    char path[300];
    char body[2048];

    /* DNSPod HTTP DNS: plaintext "ip1;ip2" */
    snprintf(path, sizeof(path), "/d?dn=%s", host);
    if (http_dns_fetch("119.29.29.29", path, body, sizeof(body)) == 0) {
        const char *p = body;
        while (*p) {
            if (parse_ipv4_candidate(p, strlen(p), out_addr) == 0) return 0;
            const char *next = strpbrk(p, ";,\r\n");
            if (!next) break;
            p = next + 1;
        }
    }

    /* AliDNS HTTP JSON DNS */
    snprintf(path, sizeof(path), "/resolve?name=%s&type=1", host);
    if (http_dns_fetch("223.5.5.5", path, body, sizeof(body)) == 0) {
        const char *p = body;
        while ((p = strstr(p, "\"data\":\"")) != NULL) {
            p += 8;
            if (parse_ipv4_candidate(p, strlen(p), out_addr) == 0) return 0;
        }
    }
    return -1;
}

static int resolve_host_ipv4(const char *host, int timeout_sec, struct in_addr *out_addr, char *err_buf, size_t err_cap) {
    if (dns_cache_lookup(host, out_addr)) {
        return 0;
    }

    int sys_ok = 0;
    int sys_rc = 0;
#ifndef HOST_TEST
    if (sceNetInit() == 0) {
        int pool_id = sceNetPoolCreate("ps5stats_dns", 32 * 1024, 0);
        if (pool_id >= 0) {
            int rid = sceNetResolverCreate("ps5stats_res", pool_id, 0);
            if (rid >= 0) {
                int to_us = (timeout_sec > 0 && timeout_sec < 3 ? timeout_sec : 3) * 1000000;
                sys_rc = sceNetResolverStartNtoa(rid, host, out_addr, to_us, 1, 0);
                if (sys_rc == 0 && out_addr->s_addr != 0 && (ntohl(out_addr->s_addr) >> 24) != 127) {
                    sys_ok = 1;
                }
                sceNetResolverDestroy(rid);
            } else {
                sys_rc = rid;
            }
            sceNetPoolDestroy(pool_id);
        } else {
            sys_rc = pool_id;
        }
    }
#else
    (void)timeout_sec;
    const char *skip_sys = getenv("PS5STATS_SKIP_SYS_DNS");
    if (!skip_sys || strcmp(skip_sys, "1") != 0) {
        struct addrinfo hints, *res = NULL;
        memset(&hints, 0, sizeof(hints));
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_STREAM;
        int gai = getaddrinfo(host, NULL, &hints, &res);
        if (gai == 0 && res) {
            struct sockaddr_in *s4 = (struct sockaddr_in *)res->ai_addr;
            if (s4->sin_addr.s_addr != 0 && (ntohl(s4->sin_addr.s_addr) >> 24) != 127) {
                *out_addr = s4->sin_addr;
                sys_ok = 1;
            }
        }
        if (res) freeaddrinfo(res);
        sys_rc = gai;
    } else {
        sys_rc = -1;
    }
#endif
    if (sys_ok) {
        dns_cache_store(host, *out_addr);
        return 0;
    }

    /* System DNS is often pointed at 127.0.0.1/127.0.0.2 or update-blocking DNS on modded PS5s.
     * Fall back inside this process ONLY for ps.metrolabs.mobi without altering any console
     * DNS settings, so Sony/PSN blocklists remain completely untouched. */
    if (strcasecmp(host, "ps.metrolabs.mobi") == 0) {
        static const char *const public_dns[] = {"223.5.5.5", "119.29.29.29", "1.1.1.1", "8.8.8.8"};
        for (size_t i = 0; i < sizeof(public_dns) / sizeof(*public_dns); i++) {
            if (udp_dns_query_one(public_dns[i], host, out_addr) == 0) {
                ps5stats_log("dns: system rc=0x%08x, resolved %s via UDP %s", (unsigned)sys_rc, host, public_dns[i]);
                dns_cache_store(host, *out_addr);
                return 0;
            }
        }

        if (http_dns_resolve(host, out_addr) == 0) {
            ps5stats_log("dns: system rc=0x%08x, resolved %s via HTTP DNS", (unsigned)sys_rc, host);
            dns_cache_store(host, *out_addr);
            return 0;
        }
    }

#ifndef HOST_TEST
    snprintf(err_buf, err_cap, "dns_0x%08x", (unsigned)sys_rc);
#else
    snprintf(err_buf, err_cap, "dns_failed_%d", sys_rc);
#endif
    return -1;
}

static int resolve_and_connect(const char *host, uint16_t port, const char *resolve_ip, int timeout_sec, char *err_buf, size_t err_cap) {
    struct sockaddr_in sin;
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_port = htons(port);

    int used_cache = 0;
    if (resolve_ip && resolve_ip[0] != '\0') {
        if (inet_pton(AF_INET, resolve_ip, &sin.sin_addr) != 1) {
            snprintf(err_buf, err_cap, "invalid resolve_ip");
            return -1;
        }
    } else if (inet_pton(AF_INET, host, &sin.sin_addr) == 1) {
        /* literal IPv4 */
    } else {
        used_cache = dns_cache_lookup(host, &sin.sin_addr);
        if (!used_cache && resolve_host_ipv4(host, timeout_sec, &sin.sin_addr, err_buf, err_cap) != 0) {
            return -1;
        }
    }

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        snprintf(err_buf, err_cap, "socket: %s", strerror(errno));
        return -1;
    }

    struct timeval tv;
    tv.tv_sec = (timeout_sec > 0) ? timeout_sec : 30;
    tv.tv_usec = 0;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    if (connect(fd, (struct sockaddr *)&sin, sizeof(sin)) != 0) {
        int conn_err = errno;
        close(fd);
        if (used_cache) {
            dns_cache_evict(host);
            if (resolve_host_ipv4(host, timeout_sec, &sin.sin_addr, err_buf, err_cap) == 0) {
                fd = socket(AF_INET, SOCK_STREAM, 0);
                if (fd >= 0) {
                    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
                    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
                    if (connect(fd, (struct sockaddr *)&sin, sizeof(sin)) == 0) {
                        return fd;
                    }
                    conn_err = errno;
                    close(fd);
                }
            }
        }
        snprintf(err_buf, err_cap, "connect: %s", strerror(conn_err));
        return -1;
    }

    return fd;
}

typedef struct sock_io_ctx {
    int fd;
    int last_errno;
    int eof;
} sock_io_ctx_t;

static int raw_sock_read(void *ctx, unsigned char *buf, size_t len) {
    sock_io_ctx_t *s = (sock_io_ctx_t *)ctx;
    for (;;) {
        ssize_t n = recv(s->fd, buf, len, 0);
        if (n > 0) {
            return (int)n;
        }
        if (n == 0) {
            s->eof = 1;
            return -1;
        }
        if (errno == EINTR) {
            continue;
        }
        s->last_errno = errno;
        return -1;
    }
}

static int raw_sock_write(void *ctx, const unsigned char *buf, size_t len) {
    sock_io_ctx_t *s = (sock_io_ctx_t *)ctx;
    for (;;) {
        ssize_t n = send(s->fd, buf, len, MSG_NOSIGNAL);
        if (n > 0) {
            return (int)n;
        }
        if (n == 0) {
            return -1;
        }
        if (errno == EINTR) {
            continue;
        }
        s->last_errno = errno;
        return -1;
    }
}

typedef struct transport_stream {
    int use_tls;
    sock_io_ctx_t sock;
    br_sslio_context *ioc;
} transport_stream_t;

static int stream_write_all(transport_stream_t *ts, const void *data, size_t len) {
    if (len == 0) {
        return 0;
    }
    if (ts->use_tls) {
        return br_sslio_write_all(ts->ioc, data, len);
    }
    const unsigned char *p = (const unsigned char *)data;
    size_t off = 0;
    while (off < len) {
        int n = raw_sock_write(&ts->sock, p + off, len - off);
        if (n <= 0) {
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}

static int stream_flush(transport_stream_t *ts) {
    if (ts->use_tls) {
        return br_sslio_flush(ts->ioc);
    }
    return 0;
}

static int stream_read(transport_stream_t *ts, void *buf, size_t len) {
    if (ts->use_tls) {
        return br_sslio_read(ts->ioc, buf, len);
    }
    return raw_sock_read(&ts->sock, (unsigned char *)buf, len);
}

static int decode_chunked_body(const char *src, size_t src_len, char **out, size_t *out_len) {
    char *dst = (char *)malloc(src_len + 1);
    if (!dst) {
        return -1;
    }
    size_t pos = 0;
    size_t w = 0;
    while (pos < src_len) {
        size_t line_start = pos;
        while (pos + 1 < src_len && !(src[pos] == '\r' && src[pos + 1] == '\n')) {
            pos++;
        }
        if (pos + 1 >= src_len) {
            free(dst);
            return -1;
        }
        size_t line_len = pos - line_start;
        pos += 2;
        if (line_len == 0 || line_len > 32) {
            free(dst);
            return -1;
        }
        char hexbuf[33];
        memcpy(hexbuf, src + line_start, line_len);
        hexbuf[line_len] = '\0';
        char *semi = strchr(hexbuf, ';');
        if (semi) *semi = '\0';
        char *ep = NULL;
        unsigned long chunk_len = strtoul(hexbuf, &ep, 16);
        if (ep == hexbuf) {
            free(dst);
            return -1;
        }
        if (chunk_len == 0) {
            dst[w] = '\0';
            *out = dst;
            *out_len = w;
            return 0;
        }
        if (chunk_len > src_len - pos) {
            free(dst);
            return -1;
        }
        memcpy(dst + w, src + pos, chunk_len);
        w += chunk_len;
        pos += chunk_len;
        if (pos + 1 >= src_len || src[pos] != '\r' || src[pos + 1] != '\n') {
            free(dst);
            return -1;
        }
        pos += 2;
    }
    free(dst);
    return -1;
}

static int ci_strstr(const char *hay, size_t hay_len, const char *needle) {
    size_t nlen = strlen(needle);
    if (nlen == 0 || hay_len < nlen) {
        return 0;
    }
    for (size_t i = 0; i + nlen <= hay_len; i++) {
        size_t j = 0;
        while (j < nlen && tolower((unsigned char)hay[i + j]) == tolower((unsigned char)needle[j])) {
            j++;
        }
        if (j == nlen) {
            return 1;
        }
    }
    return 0;
}

static int parse_http_headers(
    const char *hdr_buf,
    size_t hdr_len,
    int record_date,
    int *out_status,
    long long *out_content_length,
    int *out_chunked
) {
    *out_status = 0;
    *out_content_length = -1;
    *out_chunked = 0;

    const char *line_end = NULL;
    for (size_t i = 0; i + 1 < hdr_len; i++) {
        if (hdr_buf[i] == '\r' && hdr_buf[i + 1] == '\n') {
            line_end = hdr_buf + i;
            break;
        }
    }
    if (!line_end) {
        return -1;
    }

    size_t sl_len = (size_t)(line_end - hdr_buf);
    if (sl_len < 12 || strncmp(hdr_buf, "HTTP/1.", 7) != 0) {
        return -1;
    }
    const char *sp = memchr(hdr_buf, ' ', sl_len);
    if (!sp || (size_t)(line_end - sp) < 4) {
        return -1;
    }
    while (sp < line_end && *sp == ' ') sp++;
    if (sp + 3 > line_end || !isdigit((unsigned char)sp[0]) || !isdigit((unsigned char)sp[1]) || !isdigit((unsigned char)sp[2])) {
        return -1;
    }
    *out_status = (sp[0] - '0') * 100 + (sp[1] - '0') * 10 + (sp[2] - '0');

    const char *p = line_end + 2;
    const char *end = hdr_buf + hdr_len;
    while (p < end) {
        const char *next = NULL;
        for (const char *q = p; q + 1 < end; q++) {
            if (q[0] == '\r' && q[1] == '\n') {
                next = q;
                break;
            }
        }
        if (!next) {
            next = end;
        }
        if (next == p) {
            break;
        }
        size_t l = (size_t)(next - p);
        const char *colon = memchr(p, ':', l);
        if (colon) {
            size_t klen = (size_t)(colon - p);
            const char *val = colon + 1;
            while (val < next && (*val == ' ' || *val == '\t')) val++;
            size_t vlen = (size_t)(next - val);
            if (klen == 14 && strncasecmp(p, "Content-Length", 14) == 0) {
                char tmp[32];
                if (vlen > 0 && vlen < sizeof(tmp)) {
                    memcpy(tmp, val, vlen);
                    tmp[vlen] = '\0';
                    char *ep = NULL;
                    long long cl = strtoll(tmp, &ep, 10);
                    if (ep != tmp && cl >= 0) {
                        *out_content_length = cl;
                    }
                }
            } else if (klen == 17 && strncasecmp(p, "Transfer-Encoding", 17) == 0) {
                if (ci_strstr(val, vlen, "chunked")) {
                    *out_chunked = 1;
                }
            } else if (record_date && klen == 4 && strncasecmp(p, "Date", 4) == 0) {
                record_server_date_header(val, vlen);
            }
        }
        p = (next + 2 <= end) ? (next + 2) : end;
    }

    return 0;
}

static int perform_http_primary(const net_request_t *req, const ps5stats_url_parts_t *up, net_response_t *resp) {
    signal(SIGPIPE, SIG_IGN);

    int use_tls = (strcmp(up->scheme, "https") == 0);
    int fd = resolve_and_connect(up->host, up->port, req->resolve_ip, req->timeout_sec, resp->error, sizeof(resp->error));
    if (fd < 0) {
        resp->transport_error = 1;
        return -1;
    }

    typedef struct {
        br_ssl_client_context sc;
        br_x509_minimal_context xc;
        br_sslio_context ioc;
    } net_tls_ctx_t;
    net_tls_ctx_t *tls = NULL;
    unsigned char *iobuf = NULL;

    transport_stream_t ts;
    memset(&ts, 0, sizeof(ts));
    ts.use_tls = use_tls;
    ts.sock.fd = fd;

    if (use_tls) {
        unsigned char seed[32];
        if (get_random_seed(seed, sizeof(seed)) != 0) {
            snprintf(resp->error, sizeof(resp->error), "rng_seed_failed");
            resp->transport_error = 1;
            close(fd);
            return -1;
        }
        tls = (net_tls_ctx_t *)calloc(1, sizeof(*tls));
        iobuf = (unsigned char *)malloc(BR_SSL_BUFSIZE_BIDI);
        if (!tls || !iobuf) {
            free(tls);
            free(iobuf);
            snprintf(resp->error, sizeof(resp->error), "oom");
            resp->transport_error = 1;
            close(fd);
            return -1;
        }

        br_ssl_client_init_full(&tls->sc, &tls->xc, g_anchors, g_anchors_num);
        {
            time_t raw_ts = time(NULL);
            time_t eff_ts = net_adjusted_time();
            int has_srv = __atomic_load_n(&g_has_server_clock, __ATOMIC_ACQUIRE);
            if (eff_ts < (time_t)1767225600LL) {
                /* Guard against uncalibrated / CMOS-reset console clocks (< 2026-01-01) triggering BR_ERR_X509_EXPIRED. */
                eff_ts = (time_t)1796256000LL; /* 2026-12-03 00:00:00 UTC */
                has_srv = 1;
                ps5stats_log("tls: console clock %lld < 2026, using build floor", (long long)raw_ts);
            }
            if (has_srv && eff_ts > 0) {
                uint64_t u_ts = (uint64_t)eff_ts;
                br_x509_minimal_set_time(&tls->xc, (uint32_t)(u_ts / 86400u) + 719528u, (uint32_t)(u_ts % 86400u));
            }
        }
        br_ssl_engine_set_versions(&tls->sc.eng, BR_TLS12, BR_TLS12);
        br_ssl_engine_inject_entropy(&tls->sc.eng, seed, sizeof(seed));
        memset(seed, 0, sizeof(seed));
        br_ssl_engine_set_buffer(&tls->sc.eng, iobuf, BR_SSL_BUFSIZE_BIDI, 1);

        if (!br_ssl_client_reset(&tls->sc, up->host, 0)) {
            int err = br_ssl_engine_last_error(&tls->sc.eng);
            ps5stats_log("tls: br_ssl error %d (%s)", err, net_br_error_name(err));
            snprintf(resp->error, sizeof(resp->error), "br_ssl_%d", err);
            resp->transport_error = 1;
            resp->tls_error = 1;
            resp->br_err = err;
            free(tls);
            free(iobuf);
            close(fd);
            return -1;
        }
        br_sslio_init(&tls->ioc, &tls->sc.eng, raw_sock_read, &ts.sock, raw_sock_write, &ts.sock);
        ts.ioc = &tls->ioc;
    }

    json_buf_t hdr;
    if (jb_init(&hdr, 1024, 16384) != 0) {
        snprintf(resp->error, sizeof(resp->error), "oom");
        resp->transport_error = 1;
        free(tls);
        free(iobuf);
        close(fd);
        return -1;
    }

    int default_port = use_tls ? 443 : 80;
    if (up->port == default_port) {
        jb_printf(&hdr, "%s %s HTTP/1.1\r\nHost: %s\r\n", req->method, up->path, up->host);
    } else {
        jb_printf(&hdr, "%s %s HTTP/1.1\r\nHost: %s:%u\r\n", req->method, up->path, up->host, (unsigned)up->port);
    }
    jb_puts(&hdr, "User-Agent: ps5stats/" PS5STATS_VERSION "\r\n");
    jb_puts(&hdr, "X-PS5-Version: " PS5STATS_VERSION "\r\n");
    jb_puts(&hdr, "Connection: close\r\n");
    if (req->token && req->token[0] != '\0') {
        jb_printf(&hdr, "Authorization: Bearer %s\r\n", req->token);
    }
    for (size_t i = 0; i < req->header_count; i++) {
        if (req->headers[i].name && req->headers[i].value) {
            jb_printf(&hdr, "%s: %s\r\n", req->headers[i].name, req->headers[i].value);
        }
    }
    if (req->body_len > 0 || strcasecmp(req->method, "POST") == 0) {
        jb_printf(&hdr, "Content-Length: %zu\r\n", req->body_len);
    }
    jb_puts(&hdr, "\r\n");

    int io_err = 0;
    if (hdr.oom || hdr.truncated) {
        io_err = -1;
    } else if (stream_write_all(&ts, hdr.data, hdr.len) != 0) {
        io_err = -1;
    } else if (req->body && req->body_len > 0 && stream_write_all(&ts, req->body, req->body_len) != 0) {
        io_err = -1;
    } else if (stream_flush(&ts) != 0) {
        io_err = -1;
    }

    /* Scrub Authorization header buffer immediately after write. */
    if (hdr.data && hdr.len > 0) {
        memset(hdr.data, 0, hdr.len);
    }
    jb_free(&hdr);

    if (io_err != 0) {
        if (use_tls) {
            int err = br_ssl_engine_last_error(&tls->sc.eng);
            if (err >= 32 && err <= 63) {
                ps5stats_log("x509 error %d (%s)", err, net_br_error_name(err));
            }
            ps5stats_log("tls: br_ssl error %d (%s)", err, net_br_error_name(err));
            resp->br_err = err;
            resp->tls_error = (err != 0);
            snprintf(resp->error, sizeof(resp->error), "tls_%d_%s", err, net_br_error_name(err));
        } else {
            snprintf(resp->error, sizeof(resp->error), "send_error");
        }
        resp->transport_error = 1;
        free(tls);
        free(iobuf);
        close(fd);
        return -1;
    }

    /* Read response headers + body up to 1 MiB + header allowance. */
    size_t cap = 8192;
    size_t max_total = PS5STATS_MAX_HTTP_RESP + 32768u;
    char *raw = (char *)malloc(cap);
    if (!raw) {
        snprintf(resp->error, sizeof(resp->error), "oom");
        resp->transport_error = 1;
        free(tls);
        free(iobuf);
        close(fd);
        return -1;
    }

    size_t total = 0;
    size_t hdr_end_off = 0;
    int headers_done = 0;
    int status_code = 0;
    long long content_length = -1;
    int chunked = 0;

    for (;;) {
        if (headers_done && content_length >= 0) {
            size_t body_got = total - hdr_end_off;
            if (body_got >= (size_t)content_length) {
                break;
            }
        }
        if (total + 1 >= cap) {
            if (cap >= max_total) {
                break;
            }
            size_t nc = cap * 2;
            if (nc > max_total) nc = max_total;
            char *p = (char *)realloc(raw, nc);
            if (!p) {
                free(raw);
                snprintf(resp->error, sizeof(resp->error), "oom");
                resp->transport_error = 1;
                free(tls);
                free(iobuf);
                close(fd);
                return -1;
            }
            raw = p;
            cap = nc;
        }
        int n = stream_read(&ts, raw + total, cap - 1 - total);
        if (n <= 0) {
            break;
        }
        total += (size_t)n;
        raw[total] = '\0';

        if (!headers_done) {
            for (size_t i = 0; i + 3 < total; i++) {
                if (raw[i] == '\r' && raw[i + 1] == '\n' && raw[i + 2] == '\r' && raw[i + 3] == '\n') {
                    hdr_end_off = i + 4;
                    headers_done = 1;
                    int rec_date = (strcasecmp(up->host, "ps.metrolabs.mobi") == 0);
                    if (parse_http_headers(raw, i + 2, rec_date, &status_code, &content_length, &chunked) != 0) {
                        free(raw);
                        snprintf(resp->error, sizeof(resp->error), "bad_http_response");
                        resp->transport_error = 1;
                        free(tls);
                        free(iobuf);
                        close(fd);
                        return -1;
                    }
                    break;
                }
            }
            if (!headers_done && total >= 32768u) {
                free(raw);
                snprintf(resp->error, sizeof(resp->error), "http_headers_too_large");
                resp->transport_error = 1;
                free(tls);
                free(iobuf);
                close(fd);
                return -1;
            }
        }
    }

    if (use_tls) {
        int err = br_ssl_engine_last_error(&tls->sc.eng);
        if (!headers_done) {
            if (err >= 32 && err <= 63) {
                ps5stats_log("x509 error %d (%s)", err, net_br_error_name(err));
            }
            ps5stats_log("tls: br_ssl error %d (%s)", err, net_br_error_name(err));
            resp->br_err = err;
            resp->tls_error = (err != 0);
            snprintf(resp->error, sizeof(resp->error), "tls_%d_%s", err, net_br_error_name(err));
            resp->transport_error = 1;
            free(raw);
            free(tls);
            free(iobuf);
            close(fd);
            return -1;
        }
        if (err == BR_ERR_OK) {
            (void)br_sslio_close(&tls->ioc);
        }
    }

    free(tls);
    free(iobuf);
    close(fd);

    if (!headers_done) {
        snprintf(resp->error, sizeof(resp->error), "incomplete_http_response");
        resp->transport_error = 1;
        free(raw);
        return -1;
    }

    resp->status_code = status_code;
    size_t raw_body_len = total - hdr_end_off;
    if (content_length >= 0 && (size_t)content_length < raw_body_len) {
        raw_body_len = (size_t)content_length;
    }
    if (raw_body_len > PS5STATS_MAX_HTTP_RESP) {
        raw_body_len = PS5STATS_MAX_HTTP_RESP;
    }

    if (chunked) {
        if (decode_chunked_body(raw + hdr_end_off, raw_body_len, &resp->body, &resp->body_len) != 0) {
            snprintf(resp->error, sizeof(resp->error), "bad_chunked_body");
            resp->transport_error = 1;
            free(raw);
            return -1;
        }
    } else {
        resp->body = (char *)malloc(raw_body_len + 1);
        if (!resp->body) {
            snprintf(resp->error, sizeof(resp->error), "oom");
            resp->transport_error = 1;
            free(raw);
            return -1;
        }
        if (raw_body_len > 0) {
            memcpy(resp->body, raw + hdr_end_off, raw_body_len);
        }
        resp->body[raw_body_len] = '\0';
        resp->body_len = raw_body_len;
    }

    free(raw);
    return 0;
}

#ifndef HOST_TEST
static int fallback_ssl_cb(int libssl_ctx_id, uint32_t verify_err, void *const ssl_cert[], int cert_num, void *user_arg) {
    (void)libssl_ctx_id;
    (void)verify_err;
    (void)ssl_cert;
    (void)cert_num;
    (void)user_arg;
    return 0;
}

static int perform_scehttp2_insecure(const net_request_t *req, net_response_t *resp) {
    int net_pool_id = -1;
    int ssl_ctx_id = -1;
    int http_ctx_id = -1;
    int tmpl_id = -1;
    int req_id = -1;
    int rc = 0;

    if (sceNetInit() < 0) {
        snprintf(resp->error, sizeof(resp->error), "sceNetInit");
        resp->transport_error = 1;
        return -1;
    }
    net_pool_id = sceNetPoolCreate("ps5stats_fb", 32 * 1024, 0);
    ssl_ctx_id = sceSslInit(256 * 1024);
    if (net_pool_id < 0 || ssl_ctx_id < 0) {
        snprintf(resp->error, sizeof(resp->error), "sceSslInit_0x%08x", (unsigned)ssl_ctx_id);
        goto fail;
    }
    http_ctx_id = sceHttp2Init(net_pool_id, ssl_ctx_id, 256 * 1024, 1);
    if (http_ctx_id < 0) {
        snprintf(resp->error, sizeof(resp->error), "sceHttp2Init_0x%08x", (unsigned)http_ctx_id);
        goto fail;
    }
    tmpl_id = sceHttp2CreateTemplate(http_ctx_id, "ps5stats/" PS5STATS_VERSION, 3, 1);
    if (tmpl_id < 0) {
        snprintf(resp->error, sizeof(resp->error), "sceHttp2CreateTemplate_0x%08x", (unsigned)tmpl_id);
        goto fail;
    }

    uint32_t timeout_us = (uint32_t)(req->timeout_sec > 0 ? req->timeout_sec : 30) * 1000000u;
    (void)sceHttp2SetConnectTimeOut(tmpl_id, timeout_us);
    (void)sceHttp2SetSendTimeOut(tmpl_id, timeout_us);
    (void)sceHttp2SetRecvTimeOut(tmpl_id, timeout_us);
    (void)sceHttp2SetResolveTimeOut(tmpl_id, timeout_us);
    (void)sceHttp2SetSslCallback(tmpl_id, fallback_ssl_cb, NULL);
    (void)sceHttp2SslDisableOption(tmpl_id, 0x01u | 0x04u | 0x08u | 0x10u | 0x20u);

    req_id = sceHttp2CreateRequestWithURL(tmpl_id, req->method, req->url, (uint64_t)req->body_len);
    if (req_id < 0) {
        snprintf(resp->error, sizeof(resp->error), "sceHttp2CreateRequest_0x%08x", (unsigned)req_id);
        goto fail;
    }

    if (req->token && req->token[0] != '\0') {
        char auth[320];
        snprintf(auth, sizeof(auth), "Bearer %s", req->token);
        rc = sceHttp2AddRequestHeader(req_id, "Authorization", auth, 0);
        memset(auth, 0, sizeof(auth));
        if (rc < 0) goto fail_rc;
    }
    rc = sceHttp2AddRequestHeader(req_id, "X-PS5-Version", PS5STATS_VERSION, 0);
    if (rc < 0) goto fail_rc;
    for (size_t i = 0; i < req->header_count; i++) {
        if (req->headers[i].name && req->headers[i].value) {
            rc = sceHttp2AddRequestHeader(req_id, req->headers[i].name, req->headers[i].value, 0);
            if (rc < 0) goto fail_rc;
        }
    }
    if (req->body_len > 0 || strcasecmp(req->method, "POST") == 0) {
        rc = sceHttp2SetRequestContentLength(req_id, (uint64_t)req->body_len);
        if (rc < 0) goto fail_rc;
    }

    rc = sceHttp2SendRequest(req_id, req->body, req->body_len);
    if (rc < 0) goto fail_rc;

    int status = 0;
    rc = sceHttp2GetStatusCode(req_id, &status);
    if (rc < 0) goto fail_rc;
    resp->status_code = status;

    size_t cap = 4096;
    char *buf = (char *)malloc(cap);
    if (!buf) {
        snprintf(resp->error, sizeof(resp->error), "oom");
        goto fail;
    }
    size_t total = 0;
    while (total < PS5STATS_MAX_HTTP_RESP) {
        if (total + 1 >= cap) {
            size_t nc = cap * 2;
            if (nc > PS5STATS_MAX_HTTP_RESP + 1) nc = PS5STATS_MAX_HTTP_RESP + 1;
            char *p = (char *)realloc(buf, nc);
            if (!p) {
                free(buf);
                snprintf(resp->error, sizeof(resp->error), "oom");
                goto fail;
            }
            buf = p;
            cap = nc;
        }
        int rd = sceHttp2ReadData(req_id, buf + total, cap - 1 - total);
        if (rd <= 0) break;
        total += (size_t)rd;
    }
    buf[total] = '\0';
    resp->body = buf;
    resp->body_len = total;
    resp->used_insecure_fallback = 1;
    g_insecure_fallback_used = 1;

    sceHttp2DeleteRequest(req_id);
    sceHttp2DeleteTemplate(tmpl_id);
    sceHttp2Term(http_ctx_id);
    sceSslTerm(ssl_ctx_id);
    sceNetPoolDestroy(net_pool_id);
    return 0;

fail_rc:
    snprintf(resp->error, sizeof(resp->error), "sceHttp2_0x%08x", (unsigned)rc);
fail:
    resp->transport_error = 1;
    if (req_id >= 0) sceHttp2DeleteRequest(req_id);
    if (tmpl_id >= 0) sceHttp2DeleteTemplate(tmpl_id);
    if (http_ctx_id >= 0) sceHttp2Term(http_ctx_id);
    if (ssl_ctx_id >= 0) sceSslTerm(ssl_ctx_id);
    if (net_pool_id >= 0) sceNetPoolDestroy(net_pool_id);
    return -1;
}
#endif

int net_http_request(const net_request_t *req, net_response_t *resp) {
    memset(resp, 0, sizeof(*resp));
    if (!req || !req->method || !req->url) {
        snprintf(resp->error, sizeof(resp->error), "invalid_request");
        resp->transport_error = 1;
        return -1;
    }

    ps5stats_url_parts_t up;
    if (config_parse_url(req->url, &up, resp->error, sizeof(resp->error)) != 0) {
        resp->transport_error = 1;
        return -1;
    }

#ifdef HOST_TEST
    if (g_test_transport) {
        return g_test_transport(req, resp, g_test_transport_ctx);
    }
#endif

    if (perform_http_primary(req, &up, resp) == 0) {
        return 0;
    }

    if (req->insecure_tls && resp->tls_error) {
        char prev_err[256];
        snprintf(prev_err, sizeof(prev_err), "%s", resp->error);
#ifndef HOST_TEST
        ps5stats_log("WARNING insecure fallback used (reason %s)", prev_err);
        net_response_free(resp);
        memset(resp, 0, sizeof(*resp));
        return perform_scehttp2_insecure(req, resp);
#else
        ps5stats_log("WARNING insecure fallback requested (reason %s), not available on host", prev_err);
#endif
    }

    return -1;
}

static void net_sleep_sec(unsigned int sec) {
#ifdef HOST_TEST
    if (g_test_sleep) {
        g_test_sleep(sec, g_test_sleep_ctx);
        return;
    }
#endif
    if (sec > 0) {
        sleep(sec);
    }
}

int net_http_request_retry(const ps5stats_config_t *cfg, const net_request_t *req, net_response_t *resp) {
    static const unsigned int backoff_sec[PS5STATS_MAX_RETRIES] = { 2, 5, 10, 15, 20 };
    int retries = cfg ? cfg->retries : PS5STATS_DEFAULT_RETRIES;
    if (retries < 0) retries = 0;
    if (retries > PS5STATS_MAX_RETRIES) retries = PS5STATS_MAX_RETRIES;

    for (int attempt = 0; attempt <= retries; attempt++) {
        net_response_free(resp);
        if (net_http_request(req, resp) == 0) {
            if (resp->status_code == 429 || resp->status_code >= 500) {
                if (attempt >= retries) {
                    return 0;
                }
            } else {
                return 0;
            }
        } else {
            if (attempt >= retries) {
                return -1;
            }
        }

        unsigned int wait_s = backoff_sec[attempt < PS5STATS_MAX_RETRIES ? attempt : (PS5STATS_MAX_RETRIES - 1)];
        ps5stats_log("net: retrying %s %s in %us (attempt %d/%d)",
                     req->method, req->url, wait_s, attempt + 1, retries);
        net_sleep_sec(wait_s);
    }
    return -1;
}
