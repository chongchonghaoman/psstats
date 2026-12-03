#ifndef PS5STATS_NET_H
#define PS5STATS_NET_H

#include "config.h"
#include "bearssl.h"

#include <stddef.h>
#include <stdint.h>
#include <time.h>

#define PS5STATS_MAX_HTTP_RESP (1024u * 1024u)

typedef struct net_header {
    const char *name;
    const char *value;
} net_header_t;

typedef struct net_request {
    const char *method;
    const char *url;
    const char *token;
    const char *resolve_ip;
    const net_header_t *headers;
    size_t header_count;
    const void *body;
    size_t body_len;
    int timeout_sec;
    int insecure_tls;
} net_request_t;

typedef struct net_response {
    int transport_error;
    int tls_error;
    int br_err;
    int used_insecure_fallback;
    int status_code;
    char *body;
    size_t body_len;
    char error[256];
} net_response_t;

void net_response_free(net_response_t *resp);

/* Single HTTP/HTTPS request (pinned BearSSL primary, optional insecure fallback on PS5). */
int net_http_request(const net_request_t *req, net_response_t *resp);

/* Request with SPEC_v1 §2.2 retries (backoff 2,5,10s on transport error / 5xx / 429; no retry on 4xx). */
int net_http_request_retry(const ps5stats_config_t *cfg, const net_request_t *req, net_response_t *resp);

/* Returns 1 if insecure fallback was used in any request during this run. */
int net_insecure_fallback_used(void);
void net_reset_fallback_flag(void);

const char *net_br_error_name(int err);
time_t net_adjusted_time(void);

#ifdef HOST_TEST
typedef int (*net_test_transport_fn)(const net_request_t *req, net_response_t *resp, void *ctx);
typedef void (*net_test_sleep_fn)(unsigned int sec, void *ctx);
void net_set_test_anchors(const br_x509_trust_anchor *tas, size_t num);
void net_set_test_hooks(net_test_transport_fn fn, void *ctx, net_test_sleep_fn sleep_fn, void *sleep_ctx);
#endif

#endif
