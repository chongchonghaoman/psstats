#include "device_link.h"
#include "profile.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define PROFILE_LIMIT (2u * 1024u * 1024u)

enum sync_result { SYNCED, UNCHANGED, SOURCE_OFFLINE, USER_CHANGED, REVOKED, SERVER_ERROR };

static enum sync_result sync_profile(const char *user, const char *token, char **last_content) {
    char current[PSSTATS_USER_SIZE], *profile = NULL, *content = NULL;
    size_t length;
    if (psstats_read_user(current, sizeof current)) return SOURCE_OFFLINE;
    if (strcmp(current, user)) return USER_CHANGED;
    if (psstats_collect_profile(&profile, &length) || !profile || !length || length > PROFILE_LIMIT) {
        free(profile);
        return SOURCE_OFFLINE;
    }
    enum sync_result outcome = SOURCE_OFFLINE;
    cJSON *snapshot = cJSON_ParseWithLengthOpts(profile, length + 1, NULL, 1);
    if (!snapshot || !cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(snapshot, "games"))) goto done;
    /* A different local player must never inherit a running upload session. */
    if (psstats_read_user(current, sizeof current)) goto done;
    if (strcmp(current, user)) { outcome = USER_CHANGED; goto done; }
    cJSON_DeleteItemFromObjectCaseSensitive(snapshot, "capturedAt");
    content = cJSON_PrintUnformatted(snapshot);
    if (!content) goto done;
    if (*last_content && !strcmp(content, *last_content)) { outcome = UNCHANGED; goto done; }
    int status;
    cJSON *receipt = psstats_device_post("sync", token, profile, &status);
    if (status == 200 && psstats_device_confirmed(receipt) &&
        cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(receipt, "games")) > 0) {
        free(*last_content);
        *last_content = content;
        content = NULL;
        outcome = SYNCED;
    } else outcome = status == 401 ? REVOKED : SERVER_ERROR;
    cJSON_Delete(receipt);
done:
    cJSON_Delete(snapshot);
    free(content);
    free(profile);
    return outcome;
}

int psstats_run_pair_and_sync(void) {
    char user[PSSTATS_USER_SIZE], token[PSSTATS_TOKEN_SIZE] = {0};
    char *last_content = NULL;
    if (psstats_read_user(user, sizeof user)) { psstats_tv_show("source"); return -1; }
    int cached = !psstats_load_binding(user, token);
    int started = 0, durable = cached, rc = -1;
    for (;;) {
        if (!token[0]) {
            if (psstats_pair_device(token)) break;
            durable = !psstats_save_binding(user, token);
            psstats_tv_show("linked");
        }
        enum sync_result result = sync_profile(user, token, &last_content);
        if (result == REVOKED && cached && !started) {
            token[0] = 0;
            cached = 0;
            continue;
        }
        if (result == REVOKED || result == USER_CHANGED) break;
        if (!started && result != SYNCED) {
            psstats_tv_show(result == SOURCE_OFFLINE ? "source" : "error");
            break;
        }
        if (!started) {
            psstats_tv_show(durable ? "synced" : "session");
            started = 1;
            rc = 0;
        }
        /* Keep games in the foreground. Subsequent syncs never open a browser. */
        sleep(15 * 60);
    }
    free(last_content);
    return rc;
}
