#include "notify.h"
#include "common.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <limits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_log_buf[PSSTATS_MAX_LOG_BYTES];
static size_t g_log_len = 0;

const char *stage1_resolve_path(const char *abs_path, char *buf, size_t buflen) {
#ifdef HOST_TEST
    const char *root = getenv("PS5STATS_ROOT");
    if (root && root[0] != '\0') {
        size_t rlen = strlen(root);
        while (rlen > 1 && root[rlen - 1] == '/') {
            rlen--;
        }
        snprintf(buf, buflen, "%.*s%s", (int)rlen, root, abs_path);
        return buf;
    }
#else
    (void)buf;
    (void)buflen;
#endif
    return abs_path;
}

static void ensure_data_dir(void) {
    char buf[PATH_MAX];
    const char *dir = stage1_resolve_path(PSSTATS_DATA_DIR, buf, sizeof(buf));
    char tmp[PATH_MAX];
    size_t len = strlen(dir);
    if (len == 0 || len >= sizeof(tmp)) {
        return;
    }
    memcpy(tmp, dir, len + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(tmp, 0755);
            *p = '/';
        }
    }
    (void)mkdir(tmp, 0755);
}

void stage1_log_init(void) {
#ifdef HOST_TEST
    if (!getenv("PS5STATS_ROOT")) {
        return;
    }
#endif
    ensure_data_dir();
    char buf[PATH_MAX];
    const char *path = stage1_resolve_path(PSSTATS_STAGE1_LOG_PATH, buf, sizeof(buf));
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) {
        close(fd);
    }
}

void stage1_log(const char *fmt, ...) {
    char msg[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    if (n < 0) {
        return;
    }

    char line[1152];
    int ln = snprintf(line, sizeof(line), "[%lld] %s\n", (long long)time(NULL), msg);
    if (ln <= 0) {
        return;
    }
    size_t uln = (size_t)ln;
    if (uln >= sizeof(line)) {
        uln = sizeof(line) - 1;
        line[uln - 1] = '\n';
    }

    pthread_mutex_lock(&g_log_mu);
    if (g_log_len + uln < sizeof(g_log_buf)) {
        memcpy(g_log_buf + g_log_len, line, uln);
        g_log_len += uln;
        g_log_buf[g_log_len] = '\0';
    }
    pthread_mutex_unlock(&g_log_mu);

#ifdef HOST_TEST
    if (!getenv("PS5STATS_ROOT")) {
        return;
    }
#endif
    char buf[PATH_MAX];
    const char *path = stage1_resolve_path(PSSTATS_STAGE1_LOG_PATH, buf, sizeof(buf));
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd >= 0) {
        size_t off = 0;
        while (off < uln) {
            ssize_t w = write(fd, line + off, uln - off);
            if (w <= 0) {
                if (w < 0 && errno == EINTR) continue;
                break;
            }
            off += (size_t)w;
        }
        close(fd);
    }
}

size_t stage1_log_copy(char *dst, size_t cap) {
    if (!dst || cap == 0) {
        return 0;
    }
    pthread_mutex_lock(&g_log_mu);
    size_t n = g_log_len < cap - 1 ? g_log_len : cap - 1;
    if (n > 0) {
        memcpy(dst, g_log_buf, n);
    }
    dst[n] = '\0';
    pthread_mutex_unlock(&g_log_mu);
    return n;
}

#ifndef HOST_TEST
typedef struct notify_request {
    char useless1[45];
    char message[3075];
} notify_request_t;

int sceKernelSendNotificationRequest(int device, notify_request_t *req, size_t size, int blocking);
#endif

void notify_send(const char *msg) {
    if (!msg) {
        return;
    }
#ifdef HOST_TEST
    printf("[NOTIFY] %s\n", msg);
#else
    notify_request_t req;
    memset(&req, 0, sizeof(req));
    snprintf(req.message, sizeof(req.message), "%s", msg);
    (void)sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
#endif
}

void get_local_ipv4(char *buf, size_t len) {
    if (!buf || len == 0) {
        return;
    }
    snprintf(buf, len, "127.0.0.1");

    struct ifaddrs *ifap = NULL;
    if (getifaddrs(&ifap) != 0 || !ifap) {
        return;
    }

    for (struct ifaddrs *ifa = ifap; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) {
            continue;
        }
        if (ifa->ifa_flags & IFF_LOOPBACK) {
            continue;
        }
        struct sockaddr_in *sin = (struct sockaddr_in *)ifa->ifa_addr;
        char ip[INET_ADDRSTRLEN];
        if (inet_ntop(AF_INET, &sin->sin_addr, ip, sizeof(ip)) != NULL) {
            if (strcmp(ip, "0.0.0.0") != 0 && strncmp(ip, "127.", 4) != 0) {
                snprintf(buf, len, "%s", ip);
                break;
            }
        }
    }

    freeifaddrs(ifap);
}
