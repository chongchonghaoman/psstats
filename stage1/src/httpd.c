#include "httpd.h"
#include "stage1_assets.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static int send_all(int fd, const void *buf, size_t len) {
    const char *p = (const char *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, p + off, len - off, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static void send_response(int cfd, int status, const char *reason, const char *ctype,
                          const void *body, size_t body_len) {
    char hdr[512];
    int hlen = snprintf(
        hdr, sizeof(hdr),
        "HTTP/1.0 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %llu\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n"
        "\r\n",
        status, reason, ctype, (unsigned long long)body_len);
    if (hlen <= 0 || (size_t)hlen >= sizeof(hdr)) {
        return;
    }
    if (send_all(cfd, hdr, (size_t)hlen) != 0) {
        return;
    }
    if (body && body_len > 0) {
        (void)send_all(cfd, body, body_len);
    }
}

static int loopback_get(int port, const char *path, char *resp, size_t cap) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }

    struct timeval tv = {.tv_sec = 1, .tv_usec = 0};
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((uint16_t)port);

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }

    char req[256];
    int rlen = snprintf(req, sizeof(req),
                        "GET %s HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                        path);
    if (rlen <= 0 || (size_t)rlen >= sizeof(req) || send_all(fd, req, (size_t)rlen) != 0) {
        close(fd);
        return -1;
    }

    size_t total = 0;
    while (total + 1 < cap) {
        ssize_t n = recv(fd, resp + total, cap - 1 - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
    }
    resp[total] = '\0';
    close(fd);
    return 0;
}

static void stop_previous_stage1(int port) {
    char buf[1024];
    if (loopback_get(port, "/health", buf, sizeof(buf)) != 0) {
        return;
    }
    if (strstr(buf, "\"app\":\"psstats\"") == NULL || strstr(buf, "\"stage\":1") == NULL) {
        return;
    }
    stage1_log("detected previous psstats stage1 on port %d, requesting /quit", port);
    (void)loopback_get(port, "/quit", buf, sizeof(buf));
    for (int i = 0; i < 10; i++) {
        struct timespec ts = {.tv_sec = 0, .tv_nsec = 50000000L};
        nanosleep(&ts, NULL);
        if (loopback_get(port, "/health", buf, sizeof(buf)) != 0) {
            break;
        }
    }
}

int stage1_httpd_listen(int *out_port) {
    int base_port = PSSTATS_STAGE1_PORT;
#ifdef HOST_TEST
    const char *env_port = getenv("PS5STATS_HTTP_PORT");
    if (env_port && env_port[0] != '\0') {
        int p = atoi(env_port);
        if (p > 0 && p < 65530) {
            base_port = p;
        }
    }
#endif

    stop_previous_stage1(base_port);

    for (int offset = 0; offset < 3; offset++) {
        int port = base_port + offset;
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) {
            stage1_log("httpd socket() failed: %s", strerror(errno));
            return -1;
        }

        int yes = 1;
        (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

        struct sockaddr_in addr;
        memset(&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
        addr.sin_port = htons((uint16_t)port);

        if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
            if (listen(fd, 16) == 0) {
                if (out_port) *out_port = port;
                return fd;
            }
            stage1_log("httpd listen() on port %d failed: %s", port, strerror(errno));
            close(fd);
            return -1;
        }

        stage1_log("httpd bind() on port %d failed: %s", port, strerror(errno));
        close(fd);
    }

    return -1;
}

static long monotonic_sec(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) {
        return (long)ts.tv_sec;
    }
    return (long)time(NULL);
}

static void handle_client(int cfd, stage1_runtime_t *rt, int *quit) {
    struct timeval io_tv = {.tv_sec = 5, .tv_usec = 0};
    (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &io_tv, sizeof(io_tv));
    (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &io_tv, sizeof(io_tv));

    char req[2048];
    size_t total = 0;
    while (total + 1 < sizeof(req)) {
        ssize_t n = recv(cfd, req + total, sizeof(req) - 1 - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
        req[total] = '\0';
        if (strstr(req, "\r\n\r\n") != NULL || strstr(req, "\n\n") != NULL) break;
    }
    req[total] = '\0';

    char method[16] = {0};
    char path[256] = {0};
    if (sscanf(req, "%15s %255s", method, path) != 2 || strcmp(method, "GET") != 0) {
        static const char nf[] = "404 Not Found\n";
        send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
        return;
    }

    char *q = strchr(path, '?');
    if (q) *q = '\0';

    if (strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) {
        send_response(cfd, 200, "OK", "text/html; charset=utf-8",
                      stage1_index_html, stage1_index_html_len);
    } else if (strcmp(path, "/icon.png") == 0) {
        send_response(cfd, 200, "OK", "image/png",
                      stage1_icon_png, stage1_icon_png_len);
    } else if (strcmp(path, "/health") == 0) {
        char health[1024];
        pthread_mutex_lock(&rt->mu);
        int port = rt->port;
        long pid = rt->pid;
        uint32_t fw = rt->fw_version;
        int netctl_rc = rt->netctl_rc;
        int usersvc_rc = rt->usersvc_rc;
        int browser_rc = rt->browser_rc;
        int tile_rc = rt->tile_rc;
        long long uptime = (long long)(time(NULL) - rt->started_at);
        char ip[64];
        snprintf(ip, sizeof(ip), "%s", rt->ip);
        pthread_mutex_unlock(&rt->mu);

        if (uptime < 0) uptime = 0;
        int n = snprintf(
            health, sizeof(health),
            "{\"app\":\"psstats\",\"stage\":1,\"version\":\"%s\","
            "\"port\":%d,\"ip\":\"%s\",\"pid\":%ld,\"fw\":\"0x%08x\","
            "\"netctl_rc\":%d,\"usersvc_rc\":%d,\"browser_rc\":%d,\"tile_rc\":%d,"
            "\"tile_id\":\"%s\",\"uptime_sec\":%lld}\n",
            PSSTATS_STAGE1_VERSION, port, ip, pid, fw,
            netctl_rc, usersvc_rc, browser_rc, tile_rc, PSSTATS_TILE_ID, uptime);
        if (n > 0 && (size_t)n < sizeof(health)) {
            send_response(cfd, 200, "OK", "application/json; charset=utf-8", health, (size_t)n);
        }
    } else if (strcmp(path, "/log") == 0) {
        char *log_copy = (char *)malloc(PSSTATS_MAX_LOG_BYTES);
        if (log_copy) {
            size_t len = stage1_log_copy(log_copy, PSSTATS_MAX_LOG_BYTES);
            send_response(cfd, 200, "OK", "text/plain; charset=utf-8", log_copy, len);
            free(log_copy);
        } else {
            static const char oom[] = "out of memory\n";
            send_response(cfd, 500, "Internal Server Error", "text/plain; charset=utf-8", oom, sizeof(oom) - 1);
        }
    } else if (strcmp(path, "/quit") == 0) {
        static const char bye[] = "{\"ok\":true,\"stopping\":true}\n";
        send_response(cfd, 200, "OK", "application/json; charset=utf-8", bye, sizeof(bye) - 1);
        stage1_log("received /quit, stopping stage1 server");
        *quit = 1;
    } else {
        static const char nf[] = "404 Not Found\n";
        send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
    }
}

void *stage1_httpd_thread(void *arg) {
    stage1_runtime_t *rt = (stage1_runtime_t *)arg;
    if (!rt || rt->listen_fd < 0) {
        return NULL;
    }

    int timeout_sec = PSSTATS_STAGE1_TIMEOUT_SEC;
#ifdef HOST_TEST
    const char *env_to = getenv("PS5STATS_HTTP_TIMEOUT");
    if (env_to && env_to[0] != '\0') {
        int t = atoi(env_to);
        if (t > 0) timeout_sec = t;
    }
#endif

    long deadline = monotonic_sec() + timeout_sec;
    int quit = 0;

    while (!quit && !rt->stop_requested) {
        long rem = deadline - monotonic_sec();
        if (rem <= 0) {
            stage1_log("HTTP server timeout (%d s) reached, exiting", timeout_sec);
            break;
        }

        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(rt->listen_fd, &rfds);

        struct timeval tv;
        tv.tv_sec = rem > 1 ? 1 : rem;
        tv.tv_usec = 0;

        int sel = select(rt->listen_fd + 1, &rfds, NULL, NULL, &tv);
        if (sel < 0) {
            if (errno == EINTR) continue;
            stage1_log("httpd select() error: %s", strerror(errno));
            break;
        }
        if (sel == 0) {
            continue;
        }

        struct sockaddr_in peer;
        socklen_t plen = sizeof(peer);
        int cfd = accept(rt->listen_fd, (struct sockaddr *)&peer, &plen);
        if (cfd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
            stage1_log("httpd accept() error: %s", strerror(errno));
            break;
        }

        handle_client(cfd, rt, &quit);
        close(cfd);
    }

    close(rt->listen_fd);
    rt->listen_fd = -1;
    return NULL;
}
