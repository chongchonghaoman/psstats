#ifndef PS5STATS_COLLECT_SAVES_H
#define PS5STATS_COLLECT_SAVES_H

#include "collect_db.h"
#include "common.h"
#include "config.h"
#include "manifest.h"
#include "state.h"

int collect_saves(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const title_registry_t *titles,
    ps5stats_error_list_t *errors
);

#endif
