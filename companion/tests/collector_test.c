#include "../profile.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The upstream games and trophies routes return arrays, with nullable dates and metadata. */
static const char *good_games =
    "[{\"titleId\":\"PPSA12345\",\"name\":\"Astro Fixture\",\"playtimeSeconds\":7200,"
    "\"lastPlayedAt\":\"2026-11-30T10:00:00Z\",\"trophySetId\":\"NPWR12345_00\",\"hidden\":false},"
    "{\"titleId\":\"PPSA90000\",\"name\":\"YouTube\",\"playtimeSeconds\":1},"
    "{\"titleId\":\"CUSA11111\",\"name\":\"Private game\",\"hidden\":true}]";
static const char *good_rows =
    "[{\"id\":11,\"grade\":\"silver\",\"earned\":true,\"name\":\"First Landing\","
    "\"description\":\"Land on the moon\",\"earnedAt\":\"2026-11-30T09:30:00Z\",\"hidden\":false},"
    "{\"id\":39,\"grade\":\"unknown\",\"earned\":false,\"hidden\":true,\"earnedAt\":null,\"name\":\"\"}]";
static const char *metadata = "{\"id\":\"NPWR12345_00\",\"earned\":1,\"total\":2}";
static const char *games, *award_rows;
static int switches, profile_reads;

int psstats_local_get(const char *path, char **out, size_t *length) {
    const char *s = NULL;
    if (!strcmp(path,"/api/v1/health")) s = "{\"ok\":true,\"source\":\"console\",\"capturedAt\":\"2026-12-01T01:02:03Z\"}";
    else if (!strcmp(path,"/api/v1/profile")) {
        ++profile_reads;
        s = switches && profile_reads > 1 ? "{\"user\":{\"id\":\"200\",\"name\":\"Other\"}}" :
            "{\"user\":{\"id\":\"100\",\"name\":\"Local Player\"}}";
    } else if (!strcmp(path,"/api/v1/games")) s=games;
    else if (!strcmp(path,"/api/v1/trophy-sets/NPWR12345_00")) s=metadata;
    else if (!strcmp(path,"/api/v1/trophy-sets/NPWR12345_00/trophies")) s=award_rows;
    if (!s) return -1;
    *length = strlen(s);
    *out = malloc(*length+1);
    assert(*out);
    memcpy(*out,s,*length+1);
    return 0;
}

static void rejected(void) {
    char *out = NULL;
    size_t length = 0;
    profile_reads = 0;
    assert(psstats_collect_profile(&out,&length) < 0 && !out && !length);
}

int main(void) {
    char *out = NULL;
    size_t length = 0;
    games=good_games;
    award_rows=good_rows;
    assert(!psstats_collect_profile(&out,&length) && length == strlen(out));
    assert(strstr(out,"First Landing") && strstr(out,"earnedAt") && strstr(out,"detail"));
    assert(!strstr(out,"YouTube") && !strstr(out,"Private game"));
    puts(out);
    free(out);
    switches=1; rejected();
    switches=0; award_rows="[]"; rejected();
    award_rows=NULL; rejected();
    award_rows="[{\"id\":11,\"grade\":\"gold\",\"earned\":true},{\"id\":11,\"grade\":\"silver\",\"earned\":false}]"; rejected();
    games="[]"; rejected();
    games="{\"games\":[]} trailing"; rejected();
    return 0;
}
