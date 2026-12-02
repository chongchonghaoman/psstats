#include "httpd.h"
#include "common.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static int send_all(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, buf + off, len - off, MSG_NOSIGNAL);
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
                          const char *body, size_t body_len) {
    char hdr[512];
    int hlen = snprintf(
        hdr, sizeof(hdr),
        "HTTP/1.0 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %llu\r\n"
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

int httpd_listen(int *out_port) {
    int base_port = HTTPD_DEFAULT_PORT;
#ifdef HOST_TEST
    const char *env_port = getenv("PS5STATS_HTTP_PORT");
    if (env_port && env_port[0] != '\0') {
        int p = atoi(env_port);
        if (p > 0 && p < 65530) {
            base_port = p;
        }
    }
#endif

    for (int offset = 0; offset < 3; offset++) {
        int port = base_port + offset;
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) {
            ps5stats_log("httpd socket() failed: %s", strerror(errno));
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
            if (listen(fd, 8) == 0) {
                if (out_port) *out_port = port;
                return fd;
            }
            ps5stats_log("httpd listen() on port %d failed: %s", port, strerror(errno));
            close(fd);
            return -1;
        }

        ps5stats_log("httpd bind() on port %d failed: %s", port, strerror(errno));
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

void httpd_serve(int listen_fd, const char *status_json, size_t status_len) {
    if (listen_fd < 0) {
        return;
    }

    signal(SIGPIPE, SIG_IGN);

    int timeout_sec = HTTPD_TIMEOUT_SEC;
#ifdef HOST_TEST
    const char *env_to = getenv("PS5STATS_HTTP_TIMEOUT");
    if (env_to && env_to[0] != '\0') {
        int t = atoi(env_to);
        if (t > 0) timeout_sec = t;
    }
#endif

    long deadline = monotonic_sec() + timeout_sec;
    int quit = 0;

    while (!quit) {
        long now = monotonic_sec();
        long rem = deadline - now;
        if (rem <= 0) {
            ps5stats_log("HTTP server timeout (%d s) reached, exiting", timeout_sec);
            break;
        }

        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(listen_fd, &rfds);

        struct timeval tv;
        tv.tv_sec = rem;
        tv.tv_usec = 0;

        int sel = select(listen_fd + 1, &rfds, NULL, NULL, &tv);
        if (sel < 0) {
            if (errno == EINTR) continue;
            ps5stats_log("httpd select() error: %s", strerror(errno));
            break;
        }
        if (sel == 0) {
            ps5stats_log("HTTP server timeout (%d s) reached, exiting", timeout_sec);
            break;
        }

        struct sockaddr_in peer;
        socklen_t plen = sizeof(peer);
        int cfd = accept(listen_fd, (struct sockaddr *)&peer, &plen);
        if (cfd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
            ps5stats_log("httpd accept() error: %s", strerror(errno));
            break;
        }

        struct timeval io_tv;
        io_tv.tv_sec = 5;
        io_tv.tv_usec = 0;
        (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &io_tv, sizeof(io_tv));
        (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &io_tv, sizeof(io_tv));

        char req[4096];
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
        char path[512] = {0};
        if (sscanf(req, "%15s %511s", method, path) == 2 && strcmp(method, "GET") == 0) {
            char *q = strchr(path, '?');
            if (q) *q = '\0';
            if (strcmp(path, "/status") == 0 || strcmp(path, "/") == 0) {
                static const char empty_status[] = "{}\n";
                const char *body = (status_json && status_len > 0) ? status_json : empty_status;
                size_t blen = (status_json && status_len > 0) ? status_len : (sizeof(empty_status) - 1);
                send_response(cfd, 200, "OK", "application/json; charset=utf-8", body, blen);
            } else if (strcmp(path, "/log") == 0) {
                size_t log_len = 0;
                const char *log_data = ps5stats_log_data(&log_len);
                send_response(cfd, 200, "OK", "text/plain; charset=utf-8",
                              log_data ? log_data : "", log_len);
            } else if (strcmp(path, "/quit") == 0) {
                static const char bye[] = "bye\n";
                send_response(cfd, 200, "OK", "text/plain; charset=utf-8", bye, sizeof(bye) - 1);
                ps5stats_log("received /quit, exiting");
                quit = 1;
            } else {
                static const char nf[] = "404 Not Found\n";
                send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
            }
        } else {
            static const char nf[] = "404 Not Found\n";
            send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
        }

        close(cfd);
    }

    close(listen_fd);
}
