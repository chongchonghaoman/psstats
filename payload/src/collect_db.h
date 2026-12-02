#ifndef PS5STATS_COLLECT_DB_H
#define PS5STATS_COLLECT_DB_H

#include "common.h"
#include "config.h"
#include "manifest.h"
#include "objects.h"
#include "state.h"

#include <stddef.h>

struct sqlite3;
/* The caller closes any returned handle, including on error. */
int ps5stats_open_readonly_db(const char *host_path, struct sqlite3 **db);

typedef struct title_entry {
    char title_id[32];
    char last_played_iso[64];
    int from_app_db;
} title_entry_t;

typedef struct title_registry {
    title_entry_t *items;
    size_t count;
    size_t cap;
} title_registry_t;

void title_registry_init(title_registry_t *tr);
void title_registry_free(title_registry_t *tr);
void title_registry_add(title_registry_t *tr, const char *title_id, const char *last_played_iso, int from_app_db);
const char *title_registry_last_played(const title_registry_t *tr, const char *title_id);

int collect_app_db(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    title_registry_t *titles,
    ps5stats_error_list_t *errors
);

int collect_sessions(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    ps5stats_error_list_t *errors
);

#endif
