#include "common.h"
#include "config.h"
#include "net.h"
#include "trust_anchors.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    net_request_t req;
    memset(&req, 0, sizeof(req));
    req.method = "GET";
    req.url = "https://ps.metrolabs.mobi/api/ps5/health";
    req.timeout_sec = 15;
    req.insecure_tls = 0;

    net_response_t resp;
    net_set_test_anchors(PS5STATS_TRUST_ANCHORS, PS5STATS_TRUST_ANCHORS_NUM);
    int rc = net_http_request(&req, &resp);
    printf("Pinned TLS health check: rc=%d status=%d err=%s body=%s\n",
           rc, resp.status_code, resp.error, resp.body ? resp.body : "");
    assert(rc == 0);
    assert(resp.status_code == 200);
    assert(resp.body != NULL && resp.body_len > 0);
    net_response_free(&resp);

    /* Empty trust-anchor set MUST fail with an X.509 error (BR_ERR_X509_* in 32..63). */
    net_set_test_anchors(NULL, 0);
    rc = net_http_request(&req, &resp);
    printf("Empty trust-anchor check: rc=%d tls_error=%d br_err=%d (%s) err=%s\n",
           rc, resp.tls_error, resp.br_err, net_br_error_name(resp.br_err), resp.error);
    assert(rc != 0);
    assert(resp.transport_error == 1);
    assert(resp.tls_error == 1);
    assert(resp.br_err >= 32 && resp.br_err <= 63);
    net_response_free(&resp);

    /* Restore anchors */
    net_set_test_anchors(PS5STATS_TRUST_ANCHORS, PS5STATS_TRUST_ANCHORS_NUM);
    printf("tls_smoke_test: passed\n");
    return 0;
}
