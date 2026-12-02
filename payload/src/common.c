#include "common.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef HOST_TEST
#include <ps5/klog.h>
#endif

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

static int ensure_data_dir(void) {
    char host_buf[PATH_MAX];
    const char *host_dir = rootpath(PS5STATS_DATA_DIR, host_buf, sizeof(host_buf));
    char tmp[PATH_MAX];
    size_t len = strlen(host_dir);
    if (len == 0 || len >= sizeof(tmp)) {
        errno = ENAMETOOLONG;
        return -1;
    }
    memcpy(tmp, host_dir, len + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(tmp, 0755);
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST) {
        return -1;
    }
    return 0;
}

/* Single file writer allowed in v1 payload (SPEC_v1 §0). */
int ps5stats_write_file(const char *logical_path, const char *data, size_t len, int append) {
    if (!logical_path) {
        errno = EINVAL;
        return -1;
    }
    if (strcmp(logical_path, PS5STATS_LOG_PATH) != 0 &&
        strcmp(logical_path, PS5STATS_STATE_PATH) != 0 &&
        strcmp(logical_path, PS5STATS_LAST_SYNC_PATH) != 0) {
        errno = EACCES;
        return -1;
    }
    if (ensure_data_dir() != 0) {
        return -1;
    }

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
            if (errno == EINTR) {
                continue;
            }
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
            if (max_bytes > 0 && new_cap > max_bytes + 2) {
                new_cap = max_bytes + 2;
            }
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
            if (errno == EINTR) {
                continue;
            }
            int e = errno;
            free(buf);
            close(fd);
            if (out_errno) *out_errno = e;
            return -1;
        }
        if (n == 0) {
            break;
        }
        total += (size_t)n;
        if (max_bytes > 0 && total > max_bytes) {
            free(buf);
            close(fd);
            if (out_errno) *out_errno = EFBIG;
            return -1;
        }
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
    if (n < 0) {
        return;
    }

    char line[1152];
    time_t now = time(NULL);
    int ln = snprintf(line, sizeof(line), "[%lld] %s\n", (long long)now, msg);
    if (ln <= 0) {
        return;
    }
    size_t uln = (size_t)ln;
    if (uln >= sizeof(line)) {
        uln = sizeof(line) - 1;
        line[uln - 1] = '\n';
    }

    fwrite(line, 1, uln, stdout);
    fflush(stdout);
#ifndef HOST_TEST
    klog_printf("ps5stats: %s\n", msg);
#endif

    if (g_log_len + uln < sizeof(g_log_buf)) {
        memcpy(g_log_buf + g_log_len, line, uln);
        g_log_len += uln;
        g_log_buf[g_log_len] = '\0';
    }

    (void)ps5stats_write_file(PS5STATS_LOG_PATH, line, uln, 1);
}

const char *ps5stats_log_data(size_t *out_len) {
    if (out_len) {
        *out_len = g_log_len;
    }
    return g_log_buf;
}

void error_list_init(ps5stats_error_list_t *el) {
    memset(el, 0, sizeof(*el));
}

void error_list_free(ps5stats_error_list_t *el) {
    if (!el) {
        return;
    }
    for (size_t i = 0; i < el->count; i++) {
        free(el->items[i].path);
        free(el->items[i].message);
    }
    free(el->items);
    el->items = NULL;
    el->count = 0;
    el->cap = 0;
}

void error_list_add(ps5stats_error_list_t *el, const char *path, const char *msg, int errnum) {
    if (!el || el->count >= 4096) {
        return;
    }
    if (el->count == el->cap) {
        size_t new_cap = el->cap ? el->cap * 2 : 32;
        ps5stats_error_t *p = (ps5stats_error_t *)realloc(el->items, new_cap * sizeof(*p));
        if (!p) {
            return;
        }
        el->items = p;
        el->cap = new_cap;
    }
    ps5stats_error_t *e = &el->items[el->count];
    e->path = strdup(path ? path : "");
    e->message = strdup(msg ? msg : "");
    e->errnum = errnum;
    if (!e->path || !e->message) {
        free(e->path);
        free(e->message);
        return;
    }
    el->count++;
}
