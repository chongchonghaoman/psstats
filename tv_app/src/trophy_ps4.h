#ifndef PSSTATS_TROPHY_PS4_H
#define PSSTATS_TROPHY_PS4_H

#include "tv_app.h"

#include <stddef.h>
#include <stdint.h>

#define MAX_TROPHIES_PER_SET 600
#define RTC_UNIX_EPOCH_US    62135596800000000ULL
#define MIN_VALID_RTC_TICK   50000000000000000ULL
#define MAX_VALID_RTC_TICK   70000000000000000ULL

typedef enum trp_grade {
    GRADE_UNKNOWN = 0,
    GRADE_PLATINUM = 1,
    GRADE_GOLD = 2,
    GRADE_SILVER = 3,
    GRADE_BRONZE = 4
} trp_grade_t;

typedef struct trophy_item {
    int id;
    trp_grade_t grade;
    int hidden;
    int earned;
    char earned_at[32];
    char *name;
    char *detail;
} trophy_item_t;

typedef struct trophy_set {
    int supported;
    char npwr[16];
    char *set_name;
    trophy_item_t *items;
    size_t count;
    size_t cap;
} trophy_set_t;

typedef struct ps4_notif_item {
    char npwr[16];
    int trophy_id;
    trp_grade_t grade;
    int is_legacy;
    char earned_at[32];
    char *name;
    char *detail;
    char *set_name;
} ps4_notif_item_t;

typedef struct ps4_notif_list {
    ps4_notif_item_t *items;
    size_t count;
    size_t cap;
} ps4_notif_list_t;

uint32_t trp_read_be32(const uint8_t *p);
uint64_t trp_read_be64(const uint8_t *p);
void trp_rtc_tick_to_iso(uint64_t tick, char out[32]);
int trp_is_valid_npwr(const char *s);
const char *trp_grade_to_str(trp_grade_t g);
char *trp_dup_utf8_capped(const char *src, size_t max_bytes);

void trophy_set_free(trophy_set_t *ts);
trophy_item_t *trophy_set_ensure(trophy_set_t *ts, int id);
int trp_cmp_trophy_id(const void *a, const void *b);

/* Pure PS4 TRPTITLE.DAT parser (big-endian format from unsealed trophy.img).
   Populates all trophy entries (earned and unearned) and optional CUSA titleId.
   Returns 0 on success, -1 if buffer is not a valid PS4 TRPTITLE.DAT. */
int ps4_parse_trptitle_dat(const uint8_t *buf, size_t len, trophy_set_t *ts, char out_title_id[16]);

/* Load local:Trophy notifications strictly for uid from notification2.db. */
void ps4_notif_load_for_uid(uint32_t uid, ps4_notif_list_t *out);
void ps4_notif_free(ps4_notif_list_t *nl);
void ps4_notif_overlay_set(const ps4_notif_list_t *nl, trophy_set_t *ts, int create_missing);

/* Read PS4 trophy set for uid_hex/npwr from cached/mounted trophy.img and
   notification2.db overlay. Returns 0 if any trophy data was gathered. */
int ps4_read_trophy_set(const char *uid_hex, const char *npwr,
                        const ps4_notif_list_t *notifs,
                        trophy_set_t *ts, char out_title_id[16]);

#endif
