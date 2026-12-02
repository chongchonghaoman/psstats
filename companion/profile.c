#include "profile.h"
#include "psstats_companion.h"
#include "vendor/cjson/cJSON.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define PROFILE_BYTES (2u * 1024u * 1024u)
#define API "/api/v1/"

static cJSON *fetch_json(const char *path) {
    char *buffer = NULL;
    size_t length = 0;
    cJSON *document = NULL;
    if (!psstats_local_get(path, &buffer, &length) && buffer && length && length <= 8u*1024*1024)
        document = cJSON_ParseWithLengthOpts(buffer, length+1, NULL, 1);
    free(buffer);
    return document;
}

static cJSON *field(const cJSON *obj, const char *key) { return cJSON_GetObjectItemCaseSensitive(obj, key); }
static const char *string(const cJSON *obj, const char *key) { return cJSON_GetStringValue(field(obj,key)); }
static cJSON *rows(cJSON *doc, const char *key) { return cJSON_IsArray(doc) ? doc : field(doc, key); }

static int read_uint(const cJSON *obj, const char *key, unsigned max, unsigned *result) {
    cJSON *value = field(obj, key);
    if (!cJSON_IsNumber(value) || !(value->valuedouble >= 0 && value->valuedouble <= max)) return -1;
    unsigned n = (unsigned)value->valuedouble;
    if (n != value->valuedouble) return -1;
    *result = n;
    return 0;
}

static int digits(const char *str, size_t length) {
    for (size_t i = 0; i < length; ++i) if (str[i] < '0' || str[i] > '9') return 0;
    return 1;
}

int psstats_pack_id(const char *id) {
    return id && strlen(id) == 12 && !strncmp(id, "NPWR", 4) &&
           digits(id+4,5) && id[9] == '_' && digits(id+10,2);
}

static int game_id(const char *id) {
    static const char *prefix[] = {"PPSA","CUSA","PPCS","PCAS","PLAS","PCJS","PLJS"};
    if (!id) return 0;
    size_t n = strlen(id);
    if ((n != 9 && n != 12) || !digits(id+4, 5) || (n == 12 && (id[9] != '_' || !digits(id+10,2)))) return 0;
    for (size_t i = 0; i < sizeof prefix/sizeof *prefix; ++i) if (!strncmp(id,prefix[i],4)) return 1;
    return 0;
}

static int read_user(const cJSON *profile, char *key, size_t capacity) {
    const char *id = string(field(profile,"user"), "id");
    if (!id || !*id || strlen(id) >= capacity) return -1;
    memcpy(key, id, strlen(id)+1);
    return 0;
}

int psstats_read_user(char *key, size_t capacity) {
    cJSON *profile = fetch_json(API "profile");
    int rc = read_user(profile, key, capacity);
    cJSON_Delete(profile);
    return rc;
}

static int optional_text(cJSON *target, const char *out, const cJSON *src, const char *in, size_t max) {
    cJSON *item = field(src, in);
    if (!item || cJSON_IsNull(item)) return 0;
    const char *s = cJSON_GetStringValue(item);
    if (!s || strlen(s) > 4*max) return -1;
    return !*s || cJSON_AddStringToObject(target, out, s) ? 0 : -1;
}

static int write_trophy(cJSON *list, const cJSON *row, unsigned char seen[8192], unsigned *earned) {
    unsigned id;
    const char *grade = string(row, "grade");
    cJSON *unlocked = field(row,"earned"), *hidden = field(row,"hidden");
    if (read_uint(row, "id", 65535, &id) || !cJSON_IsBool(unlocked) || !grade ||
        (strcmp(grade,"platinum") && strcmp(grade,"gold") && strcmp(grade,"silver") &&
         strcmp(grade,"bronze") && strcmp(grade,"unknown"))) return -1;
    if (seen[id/8] & (1u << (id%8))) return -1;
    seen[id/8] |= (unsigned char)(1u << (id%8));
    cJSON *trophy = cJSON_CreateObject();
    if (!trophy) return -1;
    cJSON_AddItemToArray(list,trophy);
    if (!cJSON_AddNumberToObject(trophy,"id",id) || !cJSON_AddStringToObject(trophy,"grade",grade) ||
        !cJSON_AddBoolToObject(trophy,"earned",cJSON_IsTrue(unlocked)) ||
        optional_text(trophy,"name",row,"name",512) || optional_text(trophy,"detail",row,"description",4096)) return -1;
    if (cJSON_IsTrue(hidden) && !cJSON_AddTrueToObject(trophy,"hidden")) return -1;
    if (cJSON_IsTrue(unlocked)) {
        ++*earned;
        if (optional_text(trophy,"earnedAt",row,"earnedAt",64)) return -1;
    }
    return 0;
}

static int append_set(cJSON *game, const char *id) {
    char path[80];
    snprintf(path,sizeof path, API "trophy-sets/%s",id);
    cJSON *info = fetch_json(path), *document = NULL;
    const char *reported_id = string(info,"id");
    unsigned total, earned, count = 0;
    int rc = -1;
    if (!reported_id || strcmp(id, reported_id) ||
        read_uint(info,"total",400,&total) || read_uint(info,"earned",total,&earned)) goto done;
    snprintf(path,sizeof path, API "trophy-sets/%s/trophies",id);
    document = fetch_json(path);
    cJSON *awards = rows(document,"trophies");
    if (!cJSON_IsArray(awards) || cJSON_GetArraySize(awards) != (int)total) goto done;
    cJSON *set = cJSON_AddObjectToObject(game,"trophies");
    if (!set || !cJSON_AddStringToObject(game,"npwr",id) || !cJSON_AddTrueToObject(set,"supported") ||
        !cJSON_AddNumberToObject(set,"total",total) || !cJSON_AddNumberToObject(set,"earned",earned)) goto done;
    cJSON *list = cJSON_AddArrayToObject(set,"list"), *row;
    unsigned char seen[8192] = {0};
    if (!list) goto done;
    cJSON_ArrayForEach(row,awards) if (write_trophy(list,row,seen,&count)) goto done;
    rc = count == earned ? 0 : -1;
done:
    cJSON_Delete(info);
    cJSON_Delete(document);
    return rc;
}

static int append_game(cJSON *games, const cJSON *source, size_t *bytes) {
    const char *id = string(source,"titleId"), *name = string(source,"name");
    unsigned playtime;
    if (!cJSON_IsObject(source)) return -1;
    if (cJSON_IsTrue(field(source,"hidden")) || !game_id(id) || !name || !*name || game_id(name) ||
        psstats_pack_id(name) || !strcasecmp(name,"YouTube") || !strcasecmp(name,"ProsperoStore")) return 0;
    if (strlen(name) > 2048 || read_uint(source,"playtimeSeconds",1000000000,&playtime)) return -1;
    cJSON *other;
    cJSON_ArrayForEach(other,games) if (!strcmp(id,string(other,"titleId"))) return -1;
    cJSON *game = cJSON_CreateObject();
    if (!game) return -1;
    cJSON_AddItemToArray(games,game);
    if (!cJSON_AddStringToObject(game,"titleId",id) || !cJSON_AddStringToObject(game,"name",name) ||
        !cJSON_AddStringToObject(game,"platform",!strncmp(id,"CUSA",4) ? "ps4" : "ps5") ||
        !cJSON_AddNumberToObject(game,"playtimeSec",playtime) ||
        optional_text(game,"lastPlayed",source,"lastPlayedAt",64)) return -1;
    cJSON *pack = field(source,"trophySetId");
    if (pack && !cJSON_IsNull(pack)) {
        const char *set_id = cJSON_GetStringValue(pack);
        if (!psstats_pack_id(set_id) || append_set(game,set_id)) return -1;
    }
    char *encoded = cJSON_PrintUnformatted(game);
    if (!encoded) return -1;
    *bytes += strlen(encoded)+1;
    free(encoded);
    return *bytes <= PROFILE_BYTES ? 0 : -1;
}

int psstats_collect_profile(char **json, size_t *len) {
    char first[PSSTATS_USER_SIZE], last[PSSTATS_USER_SIZE];
    size_t estimate = 0;
    *json = NULL;
    *len = 0;
    cJSON *health = fetch_json(API "health"), *profile = NULL, *library = NULL, *out = NULL;
    const char *source = string(health,"source"), *at = string(health,"capturedAt");
    if (!cJSON_IsTrue(field(health,"ok")) || !source || strcmp(source,"console") || !at || !*at || strlen(at)>64) goto done;
    profile = fetch_json(API "profile");
    const char *name = string(field(profile,"user"),"name");
    if (read_user(profile,first,sizeof first) || !name || !*name || strlen(name)>480) goto done;
    library = fetch_json(API "games");
    cJSON *source_games = rows(library,"games");
    if (!cJSON_IsArray(source_games) || cJSON_GetArraySize(source_games)>500) goto done;
    out = cJSON_CreateObject();
    if (!out || !cJSON_AddStringToObject(out,"schema","ps5stats.profile/1") ||
        !cJSON_AddStringToObject(out,"capturedAt",at) || !cJSON_AddStringToObject(out,"profileName",name)) goto done;
    cJSON *games = cJSON_AddArrayToObject(out,"games"), *row;
    if (!games) goto done;
    cJSON_ArrayForEach(row,source_games) if (append_game(games,row,&estimate)) goto done;
    if (!cJSON_GetArraySize(games) || psstats_read_user(last,sizeof last) || strcmp(first,last)) goto done;
    *json = cJSON_PrintUnformatted(out);
    if (*json) {
        *len = strlen(*json);
        if (*len > PROFILE_BYTES) { free(*json); *json = NULL; *len = 0; }
    }
done:
    cJSON_Delete(health);
    cJSON_Delete(profile);
    cJSON_Delete(library);
    cJSON_Delete(out);
    return *json ? 0 : -1;
}
