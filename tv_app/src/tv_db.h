#ifndef PSSTATS_TV_DB_H
#define PSSTATS_TV_DB_H

#include "sqlite3.h"

/* Open a read-only SQLite database safely.
 * Accepts either a filesystem path or a file:<path>?... URI.
 * Uses normal SQLITE_OPEN_READONLY when an active -wal or -journal sidecar
 * exists so uncheckpointed writes are visible immediately, and falls back to
 * ?immutable=1&mode=ro when unavailable or when no live sidecar exists
 * (avoiding creating -shm/-wal files alongside static databases).
 */
int tv_sqlite_open_ro(const char *path_or_uri, sqlite3 **out_db, const char **out_mode);
void tv_sqlite_clear_mode(const char *path_or_uri);
const char *tv_sqlite_recorded_mode(const char *path_or_uri);

#endif
