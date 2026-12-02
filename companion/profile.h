#ifndef PSSTATS_PROFILE_H
#define PSSTATS_PROFILE_H
#include <stddef.h>
/* Builds a PSStats profile from the active player's local game records. */
int psstats_collect_profile(char **json, size_t *len);
int psstats_read_user(char *key, size_t capacity);
int psstats_pack_id(const char *id);
#endif
