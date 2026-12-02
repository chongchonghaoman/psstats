#ifndef PSSTATS_COMPANION_H
#define PSSTATS_COMPANION_H

#include <stddef.h>
#include <string.h>

#define PSSTATS_ORIGIN "https://ps.metrolabs.mobi"
#define PSSTATS_TOKEN_SIZE 103
#define PSSTATS_USER_SIZE 130

int psstats_run_pair_and_sync(void);
int psstats_local_get(const char *path, char **response, size_t *length);
int psstats_https_json(const char *method, const char *url, const char *bearer,
                       const char *body, char **response, size_t *length);
int psstats_tv_show(const char *fragment);
static inline int psstats_valid_token(const char *token) {
    return token && strlen(token) == PSSTATS_TOKEN_SIZE - 1 &&
           strncmp(token, "psd2.", 5) == 0 && token[37] == '.' &&
           strspn(token + 5, "0123456789abcdef") == 32 &&
           strspn(token + 38, "0123456789abcdef") == 64;
}
int psstats_load_binding(const char *user, char token[PSSTATS_TOKEN_SIZE]);
int psstats_save_binding(const char *user, const char *token);

#endif
