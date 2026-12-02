#ifndef PS5STATS_COLLECT_META_H
#define PS5STATS_COLLECT_META_H

#include "collect_db.h"
#include "common.h"
#include "config.h"
#include "manifest.h"
#include "state.h"

void collect_read_username(const char *uid, char *out, size_t cap);

int collect_users_and_trophies(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    title_registry_t *titles,
    ps5stats_error_list_t *errors
);

int collect_appmeta(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const title_registry_t *titles,
    ps5stats_error_list_t *errors
);

int collect_ucp_trophies(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    ps5stats_error_list_t *errors
);

#endif
