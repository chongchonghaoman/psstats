#ifndef PSSTATS_TV_CLOUD_SYNC_H
#define PSSTATS_TV_CLOUD_SYNC_H

#include "tv_app.h"

typedef struct cloud_sync_status {
    char state[16];     /* "unpaired", "pairing", "linked" */
    int linked;
    char code[16];
    int expires_in;
    long long last_sync_at;
    int last_sync_games;
    char last_error[160];
} cloud_sync_status_t;

void cloud_sync_init(tv_runtime_t *rt);
void cloud_sync_shutdown(void);
void *cloud_sync_thread(void *arg);

int cloud_sync_start_pairing(char out_code[16], int *out_expires_in, char out_err[160]);
void cloud_sync_unlink(void);
void cloud_sync_trigger_rescan(int also_sync);
void cloud_sync_get_status(cloud_sync_status_t *out);

#endif
