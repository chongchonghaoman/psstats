#include "psstats_companion.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef PSSTATS_BINDINGS_DIR
#define PSSTATS_BINDINGS_DIR "/data/psstats-connect"
#endif

/* Encode the local profile id, so it cannot supply any part of a path. */
static int binding_path(const char *user, char *path, size_t capacity) {
    static const char hex[] = "0123456789abcdef";
    size_t n = strlen(user), prefix = strlen(PSSTATS_BINDINGS_DIR) + 1;
    if (!n || n >= PSSTATS_USER_SIZE || prefix + 2 * n + 1 > capacity || 2 * n > 250) return -1;
    memcpy(path, PSSTATS_BINDINGS_DIR "/", prefix);
    for (size_t i = 0; i < n; ++i) {
        unsigned char byte = (unsigned char)user[i];
        path[prefix + 2*i] = hex[byte >> 4];
        path[prefix + 2*i + 1] = hex[byte & 15];
    }
    path[prefix + 2*n] = 0;
    return 0;
}

int psstats_load_binding(const char *user, char token[PSSTATS_TOKEN_SIZE]) {
    char path[360];
    struct stat info;
    token[0] = 0;
    if (binding_path(user, path, sizeof path)) return -1;
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return -1;
    ssize_t n = -1;
    if (!fstat(fd, &info) && S_ISREG(info.st_mode) && info.st_size == PSSTATS_TOKEN_SIZE-1) {
        do { n = read(fd, token, PSSTATS_TOKEN_SIZE-1); } while (n < 0 && errno == EINTR);
    }
    close(fd);
    token[PSSTATS_TOKEN_SIZE-1] = 0;
    if (n == PSSTATS_TOKEN_SIZE-1 && psstats_valid_token(token)) return 0;
    token[0] = 0;
    return -1;
}

int psstats_save_binding(const char *user, const char *token) {
    char path[360], temp[360];
    struct stat dir;
    if (!psstats_valid_token(token) || binding_path(user, path, sizeof path)) return -1;
    if (mkdir(PSSTATS_BINDINGS_DIR, 0700) && errno != EEXIST) return -1;
    if (lstat(PSSTATS_BINDINGS_DIR, &dir) || !S_ISDIR(dir.st_mode)) return -1;
    int fd = -1;
    const long created = (long)time(NULL);
    for (int attempt = 0; attempt < 16 && fd < 0; ++attempt) {
        snprintf(temp, sizeof temp, PSSTATS_BINDINGS_DIR "/.pair-%ld-%ld-%d", (long)getpid(), created, attempt);
        fd = open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (fd < 0 && errno != EEXIST) break;
    }
    if (fd < 0) return -1;
    size_t done = 0, length = strlen(token);
    while (done < length) {
        ssize_t count = write(fd, token + done, length - done);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        done += (size_t)count;
    }
    int ok = done == length && fsync(fd) == 0;
    if (close(fd)) ok = 0;
    if (ok && rename(temp, path) == 0) return 0;
    unlink(temp);
    return -1;
}
