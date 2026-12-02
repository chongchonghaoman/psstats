#include "common.h"
#include "tv_app.h"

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
static char g_log_buf[MAX_LOG_BYTES];
static size_t g_log_len = 0;

const char *rootpath(const char *abs_path, char *buf, size_t buflen) {
#ifdef HOST_TEST
    const char *root = getenv("PS5STATS_ROOT");
    if (root && root[0] != '\0') {
        size_t rlen = strlen(root);
        while (rlen > 1 && root[rlen - 1] == '/') {
            rlen--;
        }
        if (abs_path[0] == '/') {
            snprintf(buf, buflen, "%.*s%s", (int)rlen, root, abs_path);
        } else {
            snprintf(buf, buflen, "%.*s/%s", (int)rlen, root, abs_path);
        }
        return buf;
    }
#else
    (void)buf;
    (void)buflen;
#endif
    return abs_path;
}

void tv_ensure_dir(const char *logical_dir) {
    char host_buf[PATH_MAX];
    const char *host_dir = rootpath(logical_dir, host_buf, sizeof(host_buf));
    char tmp[PATH_MAX];
    size_t len = strlen(host_dir);
    if (len == 0 || len >= sizeof(tmp)) {
        return;
    }
    memcpy(tmp, host_dir, len + 1);
    while (len > 1 && tmp[len - 1] == '/') {
        tmp[--len] = '\0';
    }
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(tmp, 0755);
            *p = '/';
        }
    }
    (void)mkdir(tmp, 0755);
}

int ps5stats_write_file(const char *logical_path, const char *data, size_t len, int append) {
    if (!logical_path) {
        errno = EINVAL;
        return -1;
    }
    if (strncmp(logical_path, PSSTATS_TV_DATA_DIR "/", strlen(PSSTATS_TV_DATA_DIR "/")) != 0) {
        errno = EACCES;
        return -1;
    }
    tv_ensure_dir(PSSTATS_TV_DATA_DIR);

    char host_buf[PATH_MAX];
    const char *host_path = rootpath(logical_path, host_buf, sizeof(host_buf));
    int flags = O_WRONLY | O_CREAT | (append ? O_APPEND : O_TRUNC);
    int fd = open(host_path, flags, 0644);
    if (fd < 0) {
        return -1;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, data + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            int saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        off += (size_t)n;
    }
    close(fd);
    return 0;
}

int ps5stats_read_file(const char *logical_path, size_t max_bytes, char **out_buf, size_t *out_len, int *out_errno) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (out_errno) *out_errno = 0;
    if (!logical_path || !out_buf) {
        if (out_errno) *out_errno = EINVAL;
        return -1;
    }

    char host_buf[PATH_MAX];
    const char *host_path = rootpath(logical_path, host_buf, sizeof(host_buf));
    int fd = open(host_path, O_RDONLY);
    if (fd < 0) {
        if (out_errno) *out_errno = errno;
        return -1;
    }
    struct stat st;
    if (fstat(fd, &st) != 0) {
        int e = errno;
        close(fd);
        if (out_errno) *out_errno = e;
        return -1;
    }
    if (max_bytes > 0 && st.st_size > (off_t)max_bytes) {
        close(fd);
        if (out_errno) *out_errno = EFBIG;
        return -1;
    }
    size_t cap = (st.st_size > 0) ? (size_t)st.st_size + 1 : 4096;
    char *buf = (char *)malloc(cap);
    if (!buf) {
        close(fd);
        if (out_errno) *out_errno = ENOMEM;
        return -1;
    }
    size_t total = 0;
    for (;;) {
        if (total + 1 >= cap) {
            size_t new_cap = cap * 2;
            if (max_bytes > 0 && new_cap > max_bytes + 2) new_cap = max_bytes + 2;
            if (new_cap <= cap) {
                free(buf);
                close(fd);
                if (out_errno) *out_errno = EFBIG;
                return -1;
            }
            char *p = (char *)realloc(buf, new_cap);
            if (!p) {
                free(buf);
                close(fd);
                if (out_errno) *out_errno = ENOMEM;
                return -1;
            }
            buf = p;
            cap = new_cap;
        }
        ssize_t n = read(fd, buf + total, cap - 1 - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            free(buf);
            close(fd);
            if (out_errno) *out_errno = e;
            return -1;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    close(fd);
    buf[total] = '\0';
    *out_buf = buf;
    if (out_len) *out_len = total;
    return 0;
}

void ps5stats_log(const char *fmt, ...) {
    char msg[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    if (n < 0) return;

    char line[1152];
    int ln = snprintf(line, sizeof(line), "[%lld] %s\n", (long long)time(NULL), msg);
    if (ln <= 0) return;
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
    if (!getenv("PS5STATS_ROOT")) return;
#endif
    (void)ps5stats_write_file(PSSTATS_TV_LOG_PATH, line, uln, 1);
}

const char *ps5stats_log_data(size_t *out_len) {
    if (out_len) {
        pthread_mutex_lock(&g_log_mu);
        *out_len = g_log_len;
        pthread_mutex_unlock(&g_log_mu);
    }
    return g_log_buf;
}

size_t tv_log_copy(char *dst, size_t cap) {
    if (!dst || cap == 0) return 0;
    pthread_mutex_lock(&g_log_mu);
    size_t n = g_log_len < cap - 1 ? g_log_len : cap - 1;
    if (n > 0) memcpy(dst, g_log_buf, n);
    dst[n] = '\0';
    pthread_mutex_unlock(&g_log_mu);
    return n;
}

void error_list_init(ps5stats_error_list_t *el) {
    if (el) memset(el, 0, sizeof(*el));
}

void error_list_free(ps5stats_error_list_t *el) {
    if (!el) return;
    for (size_t i = 0; i < el->count; i++) {
        free(el->items[i].path);
        free(el->items[i].message);
    }
    free(el->items);
    memset(el, 0, sizeof(*el));
}

void error_list_add(ps5stats_error_list_t *el, const char *path, const char *msg, int errnum) {
    if (!el) return;
    if (el->count == el->cap) {
        size_t nc = el->cap ? el->cap * 2 : 16;
        ps5stats_error_t *p = (ps5stats_error_t *)realloc(el->items, nc * sizeof(*p));
        if (!p) return;
        el->items = p;
        el->cap = nc;
    }
    ps5stats_error_t *e = &el->items[el->count++];
    e->path = path ? strdup(path) : NULL;
    e->message = msg ? strdup(msg) : NULL;
    e->errnum = errnum;
}

#ifndef HOST_TEST
typedef struct notify_request {
    char useless1[45];
    char message[3075];
} notify_request_t;

int sceKernelSendNotificationRequest(int device, notify_request_t *req, size_t size, int blocking);
#endif

void tv_notify(const char *msg) {
    if (!msg) return;
#ifdef HOST_TEST
    printf("[NOTIFY] %s\n", msg);
#else
    notify_request_t req;
    memset(&req, 0, sizeof(req));
    snprintf(req.message, sizeof(req.message), "%s", msg);
    (void)sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
#endif
}

void tv_get_local_ipv4(char *buf, size_t len) {
    if (!buf || len == 0) return;
    snprintf(buf, len, "127.0.0.1");
    struct ifaddrs *ifap = NULL;
    if (getifaddrs(&ifap) != 0 || !ifap) return;
    for (struct ifaddrs *ifa = ifap; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) continue;
        if (ifa->ifa_flags & IFF_LOOPBACK) continue;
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
