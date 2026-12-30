#include "cover_sync.h"
#include "collector.h"
#include "common.h"
#include "cover_image.h"
#include "json.h"

#include <stdlib.h>
#include <string.h>

#define MAX_TITLES 500
#define BATCH_COUNT 4
#define BATCH_BYTES (4u * 1024u * 1024u)
#define HEADER_BYTES (16u * 1024u)
#define CACHE_BYTES (8u * 1024u * 1024u)

typedef struct cover {
    char id[13], npwr[13], hash[65];
    size_t len;
    uint8_t *data;
    struct cover *leader; /* NULL for hits, shared by missing IDs with identical content */
} cover_t;

typedef struct {
    const char *token;
    cover_post_fn post;
    cover_t *rows;
    int count, batched, uploaded, failed, auth_error, quota;
} upload_t;

static void sha256_hex_bytes(const void *data, size_t len, char out_hex[65]) {
    static const char hex[] = "0123456789abcdef";
    uint8_t digest[32];
    br_sha256_context ctx;
    br_sha256_init(&ctx);
    br_sha256_update(&ctx, data, len);
    br_sha256_out(&ctx, digest);
    for (size_t i = 0; i < 32; i++) {
        out_hex[i * 2] = hex[(digest[i] >> 4) & 0x0f];
        out_hex[i * 2 + 1] = hex[digest[i] & 0x0f];
    }
    out_hex[64] = '\0';
}

static int read_cover(cover_t *row) {
    uint8_t *data = NULL;
    size_t len = 0;
    int rc = collector_read_cover(row->id, row->npwr, &data, &len);
    if (rc != 0) {
        if (rc != COVER_ABSENT) ps5stats_log("cloud_sync: cover %s tid=%s",
            rc == COVER_TOO_LARGE ? "source too large" : "read failed", row->id);
        return rc;
    }
    if (cover_prepare(&data, &len) != 0) {
        ps5stats_log("cloud_sync: cover conversion failed tid=%s bytes=%zu", row->id, len);
        free(data);
        return -1;
    }
    char hash[65];
    sha256_hex_bytes(data, len, hash);
    if (row->hash[0] && strcmp(row->hash, hash) != 0) {
        ps5stats_log("cloud_sync: cover changed after check tid=%s", row->id);
        free(data);
        return -1;
    }
    memcpy(row->hash, hash, sizeof(hash));
    row->data = data;
    row->len = len;
    return 0;
}

static int scan(upload_t *u, const char *profile_json, size_t profile_len) {
    cJSON *profile = cJSON_ParseWithLength(profile_json, profile_len);
    const cJSON *games = cJSON_GetObjectItemCaseSensitive(profile, "games");
    if (!cJSON_IsArray(games) || cJSON_GetArraySize(games) > MAX_TITLES) {
        cJSON_Delete(profile);
        return -1;
    }
    size_t cached = 0;
    int absent = 0;
    const cJSON *game;
    cJSON_ArrayForEach(game, games) {
        const char *id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(game, "titleId"));
        cover_t *row = &u->rows[u->count];
        if (!id || !id[0] || strlen(id) >= sizeof(row->id)) {
            u->failed = 1;
            continue;
        }
        strcpy(row->id, id);
        /* Retries must follow this upload's profile even if the TV rescans. */
        const char *platform = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(game, "platform"));
        const char *npwr = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(game, "npwr"));
        row->npwr[0] = '\0';
        if (platform && !strcmp(platform, "ps5") && npwr && strlen(npwr) == 12)
            memcpy(row->npwr, npwr, sizeof(row->npwr));
        int rc = read_cover(row);
        if (rc == COVER_ABSENT) { absent++; continue; }
        if (rc != 0) { u->failed = 1; continue; }
        // Cache only for this scan and this binding. A later re-read must
        // reproduce exactly the checked SHA-256 before it can be uploaded.
        int keep = (row->len <= CACHE_BYTES - cached);
        for (int i = 0; keep && i < u->count; i++) {
            if (!strcmp(u->rows[i].hash, row->hash)) keep = 0;
        }
        if (keep) {
            uint8_t *compact = realloc(row->data, row->len);
            if (compact) { row->data = compact; cached += row->len; }
            else keep = 0;
        }
        if (!keep) { free(row->data); row->data = NULL; }
        u->count++;
    }
    cJSON_Delete(profile);
    if (absent) ps5stats_log("cloud_sync: no local artwork for %d titles", absent);
    return 0;
}

static int check_missing(upload_t *u) {
    json_buf_t body;
    if (jb_init(&body, 4096, 128u * 1024u) != 0) return -1;
    jb_puts(&body, "{\"covers\":[");
    for (int i = 0; i < u->count; i++) {
        if (i) jb_putc(&body, ',');
        jb_puts(&body, "{\"titleId\":");
        jb_str(&body, u->rows[i].id);
        jb_printf(&body, ",\"sha256\":\"%s\"}", u->rows[i].hash);
    }
    jb_puts(&body, "]}");
    cJSON *reply = NULL;
    int status = -1;
    char err[160] = {0};
    const net_header_t headers[] = {{"Content-Type", "application/json"}};
    int rc = body.oom || body.truncated ? -1 : u->post("/api/device/cover/check", u->token,
        headers, 1, body.data, body.len, 20, &reply, &status, err);
    jb_free(&body);
    const cJSON *missing = cJSON_GetObjectItemCaseSensitive(reply, "missing");
    if (rc || status != 200 || !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok")) ||
        !cJSON_IsArray(missing) || cJSON_GetArraySize(missing) > u->count) {
        u->auth_error = status == 401 || status == 403;
        ps5stats_log("cloud_sync: cover check failed status=%d err=%s", status, err);
        cJSON_Delete(reply);
        return -1;
    }
    const cJSON *version = cJSON_GetObjectItemCaseSensitive(reply, "batchVersion");
    u->batched = cJSON_IsNumber(version) && version->valuedouble == 1;
    const cJSON *item;
    cJSON_ArrayForEach(item, missing) {
        const char *id = cJSON_GetStringValue(item);
        int i = 0;
        while (id && i < u->count && strcmp(u->rows[i].id, id)) i++;
        if (!id || i == u->count || u->rows[i].leader) {
            cJSON_Delete(reply);
            return -1;
        }
        u->rows[i].leader = &u->rows[i];
    }
    cJSON_Delete(reply);
    for (int i = 0; i < u->count; i++) {
        cover_t *row = &u->rows[i];
        if (!row->leader) continue;
        for (int j = 0; j < i; j++) {
            if (u->rows[j].leader && !strcmp(row->hash, u->rows[j].hash)) {
                row->leader = u->rows[j].leader;
                break;
            }
        }
    }
    return 0;
}

static void failed(upload_t *u, const char *id, int status) {
    u->failed = 1;
    if (status == 401 || status == 403) u->auth_error = 1;
    if (status == 507) u->quota = 1;
    ps5stats_log("cloud_sync: cover upload failed tid=%s status=%d", id, status);
}

static void send_single(upload_t *u, cover_t *row) {
    for (int i = 0; i < u->count && !u->auth_error && !u->quota; i++) {
        if (u->rows[i].leader != row) continue;
        const char *id = u->rows[i].id;
        const net_header_t headers[] = {{"Content-Type", "application/octet-stream"},
            {"X-Ps5stats-Title-Id", id}, {"X-Object-Sha256", row->hash}};
        cJSON *reply = NULL;
        int status = -1;
        char err[160] = {0};
        int rc = u->post("/api/device/cover", u->token, headers, 3, row->data, row->len, 30,
                         &reply, &status, err);
        if (!rc && status == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok"))) u->uploaded++;
        else failed(u, id, status);
        cJSON_Delete(reply);
    }
}

static void send_batch(upload_t *u, cover_t **rows, int count) {
    if (u->auth_error || u->quota || !count) return;
    if (!u->batched) {
        for (int i = 0; i < count; i++) send_single(u, rows[i]);
        return;
    }
    size_t bytes = 0;
    for (int i = 0; i < count; i++) bytes += rows[i]->len;
    json_buf_t body;
    if (jb_init(&body, bytes + HEADER_BYTES + 1, BATCH_BYTES) != 0) {
        for (int i = 0; i < count; i++) send_single(u, rows[i]);
        return;
    }
    int aliases[BATCH_COUNT] = {0};
    jb_puts(&body, "{\"covers\":[");
    for (int i = 0; i < count; i++) {
        if (i) jb_putc(&body, ',');
        jb_printf(&body, "{\"sha256\":\"%s\",\"bytes\":%zu,\"titleIds\":[", rows[i]->hash, rows[i]->len);
        for (int j = 0; j < u->count; j++) {
            if (u->rows[j].leader != rows[i]) continue;
            if (aliases[i]++) jb_putc(&body, ',');
            jb_str(&body, u->rows[j].id);
        }
        jb_puts(&body, "]}");
    }
    jb_puts(&body, "]}\n");
    for (int i = 0; i < count; i++) jb_raw(&body, (const char *)rows[i]->data, rows[i]->len);
    const net_header_t headers[] = {{"Content-Type", "application/octet-stream"}};
    int status = -1;
    char err[160] = {0};
    cJSON *reply = NULL;
    int rc = body.oom || body.truncated ? -1 : u->post("/api/device/cover/batch-v1", u->token,
        headers, 1, body.data, body.len, 30, &reply, &status, err);
    jb_free(&body);
    if (status == 404 || status == 405 || status == 413) {
        cJSON_Delete(reply);
        if (status != 413) u->batched = 0; /* deployment rolled back after the check */
        if (count == 1) send_single(u, rows[0]);
        else {
            send_batch(u, rows, count / 2);
            send_batch(u, rows + count / 2, count - count / 2);
        }
        return;
    }
    const cJSON *results = cJSON_GetObjectItemCaseSensitive(reply, "results");
    if (rc || status != 200 || !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "ok")) ||
        !cJSON_IsArray(results) || cJSON_GetArraySize(results) != count) {
        failed(u, rows[0]->id, status);
    } else {
        for (int i = 0; i < count; i++) {
            const cJSON *result = cJSON_GetArrayItem(results, i);
            const char *hash = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(result, "sha256"));
            const cJSON *code = cJSON_GetObjectItemCaseSensitive(result, "status");
            if (!hash || strcmp(hash, rows[i]->hash) || !cJSON_IsNumber(code)) failed(u, rows[i]->id, -1);
            else if (code->valuedouble == 200 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(result, "ok"))) {
                u->uploaded += aliases[i];
            } else failed(u, rows[i]->id, code->valueint);
        }
    }
    cJSON_Delete(reply);
}

int sync_missing_covers(const char *token, const char *profile_json, size_t profile_len,
                        int *out_auth_error, cover_post_fn post) {
    *out_auth_error = 0;
    upload_t u = {.token = token, .post = post, .rows = calloc(MAX_TITLES, sizeof(cover_t))};
    if (!u.rows) return -1;
    if (scan(&u, profile_json, profile_len) != 0 || (u.count && check_missing(&u) != 0)) {
        u.failed = 1;
    } else {
        int next = 0;
        while (next < u.count && !u.auth_error && !u.quota) {
            cover_t *batch[BATCH_COUNT];
            int count = 0;
            size_t bytes = HEADER_BYTES;
            while (next < u.count && count < (u.batched ? BATCH_COUNT : 1)) {
                cover_t *row = &u.rows[next];
                if (row->leader != row) { next++; continue; }
                if (bytes + row->len > BATCH_BYTES) break;
                next++;
                if (!row->data && read_cover(row) != 0) {
                    failed(&u, row->id, -1);
                    continue;
                }
                bytes += row->len;
                batch[count++] = row;
            }
            send_batch(&u, batch, count);
            for (int i = 0; i < count; i++) { free(batch[i]->data); batch[i]->data = NULL; }
        }
    }
    for (int i = 0; i < u.count; i++) free(u.rows[i].data);
    free(u.rows);
    *out_auth_error = u.auth_error;
    ps5stats_log("cloud_sync: covers checked=%d uploaded=%d ok=%d", u.count, u.uploaded, !u.failed);
    return u.failed ? -1 : 0;
}
