#ifndef PSSTATS_TIME_FIELDS_H
#define PSSTATS_TIME_FIELDS_H

#include "activity_time.h"
#include "sqlite3.h"

/* Only the current player's own, validated library is eligible. */
char *time_fields_collect(sqlite3 *db, const char *icon_table, const char *log_uri,
                          uint32_t uid, uint32_t fw, activity_title_t *titles, int count,
                          const char *activity_status);

/* Shared with the session reader so diagnostic scans apply the same UID rules. */
int activity_user_slots(sqlite3 *db, const char *table, const char *slot[4]);
int activity_player_slot(sqlite3_stmt *row, uint32_t uid, int *multi);
#endif
