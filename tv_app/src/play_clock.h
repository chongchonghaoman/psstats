#ifndef PSSTATS_PLAY_CLOCK_H
#define PSSTATS_PLAY_CLOCK_H
#include "activity_time.h"
#include "tv_app.h"

int play_clock_init(void);
int play_clock_start_writer(void);
int play_clock_account(uint32_t uid, const char *token, int established);
int play_clock_stream(uint32_t uid, char out[65], int *established, int *separate);
int play_clock_is_separate(uint32_t uid);
/* 0 ready, 1 active, 2 paused, 3 API missing, 4 sample failed,
   5 storage problem, 6 title/user unverified. */
int play_clock_health(void);
uint64_t play_clock_revision(int *unsaved);
size_t play_clock_history(uint32_t uid,const activity_title_t *title,activity_session_rec_t *out,
                          size_t cap,activity_session_rec_t *live);
void play_clock_reconcile_all(uint32_t uid,activity_title_t *titles,int count,const activity_history_t *history);
int play_clock_log_targets(uint32_t uid, activity_title_t *titles, int count, int *order);
void play_clock_reconcile(uint32_t uid, activity_title_t *titles, int count);
void play_clock_run(tv_runtime_t *rt);
void play_clock_close(void);
uint32_t play_clock_scan_owner(void);
#endif
