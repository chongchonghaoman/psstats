#ifndef PSSTATS_COVER_SYNC_H
#define PSSTATS_COVER_SYNC_H

#include "cJSON.h"
#include "net.h"

typedef int (*cover_post_fn)(const char *, const char *, const net_header_t *, size_t,
                             const void *, size_t, int, cJSON **, int *, char [160]);
int sync_missing_covers(const char *token, const char *profile_json, size_t profile_len,
                        int *out_auth_error, cover_post_fn post);

#endif
