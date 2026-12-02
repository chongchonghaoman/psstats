#ifndef PSSTATS_TV_COLLECTOR_H
#define PSSTATS_TV_COLLECTOR_H

#include "tv_app.h"

int collector_collect_profile(tv_snapshot_t *out);
int collector_read_cover(const char *title_id, uint8_t **out_buf, size_t *out_len);

#endif
