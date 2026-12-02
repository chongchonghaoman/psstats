#ifndef PS5STATS_PLAYER_PLAYTIME_H
#define PS5STATS_PLAYER_PLAYTIME_H

#include <time.h>
#include "json.h"

/* Returns the sole locally identifiable account, or -2 when ambiguous. */
int player_playtime_user(char local_user[9]);
/* Captures a bounded, user-scoped ps5stats.playtime/1 document. */
int player_playtime_capture(char local_user[9], json_buf_t *document, time_t captured_at);

#endif
