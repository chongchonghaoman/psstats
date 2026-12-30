#ifndef PSSTATS_TV_COLLECTOR_H
#define PSSTATS_TV_COLLECTOR_H

#include "tv_app.h"

int collector_current_user(char uid_hex[9]);
int collector_foreground_user(char uid_hex[9]);
int collector_collect_profile(tv_snapshot_t *out, uint32_t fw);
enum { COVER_ABSENT = 1, COVER_READ_ERROR = -1, COVER_TOO_LARGE = -2 };
int collector_read_cover(const char *title_id, const char *fallback_npwr, uint8_t **out_buf, size_t *out_len);

#endif
