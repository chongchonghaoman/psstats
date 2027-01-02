#ifndef PSSTATS_TV_CLOUD_SYNC_H
#define PSSTATS_TV_CLOUD_SYNC_H

#include "tv_app.h"

typedef struct cloud_sync_status {
    unsigned owner;
    char state[16];     /* "unpaired", "pairing", "linked" */
    int linked;
    int sync_pending, clock_unsaved;
    char code[16];
    int expires_in;
    long long last_sync_at;
    int last_sync_games;
    char last_error[160];
    char pending_id[17], pending_ticket[33];
    int pending_seconds, sending_choice;
} cloud_sync_status_t;

void cloud_sync_init(tv_runtime_t *rt);
void cloud_sync_shutdown(void);
void *cloud_sync_thread(void *arg);

enum { SCAN_LOCAL, SYNC_NORMAL, SYNC_CHANGED };
int cloud_sync_start_pairing(unsigned owner, char out_code[16], int *out_expires_in, char out_err[160]);
int cloud_sync_unlink(unsigned owner);
int cloud_sync_rescan(unsigned owner, int mode);
int cloud_sync_confirm(unsigned owner,const char *ticket,int seconds);
/* Returns with rt->mu held so the caller sees the same player's snapshot. */
void cloud_sync_lock_state(cloud_sync_status_t *out);

#endif
