#ifndef PSSTATS_UPDATE_H
#define PSSTATS_UPDATE_H
#include "tv_app.h"
#include "update_manifest.h"

/* Single local setting. The worker never starts another process. */
void update_init(tv_runtime_t *rt);
void *update_thread(void *arg);
void update_shutdown(void);
int update_mode(const char *name);
int update_status(char *out, size_t size, int local);

/* Internal installer contract. Check for opt-out between ranges and serialize
   the final rename against mode changes; never take the play-clock lock here. */
int update_continue(unsigned generation);
int update_idle(unsigned generation, const char *phase);
int update_default_eligible(unsigned generation, uint32_t firmware);
int update_begin_commit(unsigned generation);
void update_end_commit(int installed);
const char *update_install(unsigned generation, uint32_t firmware, const update_manifest_t *target,
                           const void *signed_text, size_t length);
int update_write_setting(const char *contents);
/* 0 = present, 1 = genuinely absent, -1 = unsafe, invalid or unreadable. */
int update_read_setting(char *contents, size_t cap);
#endif

