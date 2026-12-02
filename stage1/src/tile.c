#include "tile.h"
#include "common.h"
#include "notify.h"
#include "stage1_assets.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifndef HOST_TEST
int sceAppInstUtilInitialize(void);
int sceAppInstUtilTerminate(void);
int sceAppInstUtilAppInstallTitleDir(const char *title_id, const char *dir, void *reserved);
#endif

static int mkdir_p(const char *path) {
    char tmp[PATH_MAX];
    size_t len = strlen(path);
    if (len == 0 || len >= sizeof(tmp)) {
        return -1;
    }
    memcpy(tmp, path, len + 1);
    while (len > 1 && tmp[len - 1] == '/') {
        tmp[--len] = '\0';
    }
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST) {
                return -1;
            }
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST) {
        return -1;
    }
    return 0;
}

static int file_matches(const char *path, const unsigned char *expected, size_t expected_len) {
    struct stat st;
    if (stat(path, &st) != 0 || (size_t)st.st_size != expected_len) {
        return 0;
    }
    FILE *f = fopen(path, "rb");
    if (!f) {
        return 0;
    }
    unsigned char *buf = (unsigned char *)malloc(expected_len);
    if (!buf) {
        fclose(f);
        return 0;
    }
    size_t n = fread(buf, 1, expected_len, f);
    fclose(f);
    int same = (n == expected_len && memcmp(buf, expected, expected_len) == 0);
    free(buf);
    return same;
}

static int write_exact_file(const char *path, const unsigned char *data, size_t len) {
    FILE *f = fopen(path, "wb");
    if (!f) {
        return -1;
    }
    size_t off = 0;
    while (off < len) {
        size_t w = fwrite(data + off, 1, len - off, f);
        if (w == 0) {
            fclose(f);
            return -1;
        }
        off += w;
    }
    if (fclose(f) != 0) {
        return -1;
    }
    return 0;
}

int stage1_install_media_tile(int port) {
    char param_json[512];
    int plen = snprintf(
        param_json, sizeof(param_json),
        "{\n"
        "    \"titleId\": \"%s\",\n"
        "    \"applicationCategoryType\": 65536,\n"
        "    \"deeplinkUri\": \"http://127.0.0.1:%d/\",\n"
        "    \"localizedParameters\": {\n"
        "        \"defaultLanguage\": \"en-US\",\n"
        "        \"en-US\": {\n"
        "            \"titleName\": \"PSStats\"\n"
        "        }\n"
        "    }\n"
        "}\n",
        PSSTATS_TILE_ID, port);
    if (plen <= 0 || (size_t)plen >= sizeof(param_json)) {
        return -1;
    }

    char marker_text[64];
    int mlen = snprintf(marker_text, sizeof(marker_text), "%s:%d\n", PSSTATS_TILE_ID, port);
    if (mlen <= 0 || (size_t)mlen >= sizeof(marker_text)) {
        return -1;
    }

    char dir_buf[PATH_MAX], param_buf[PATH_MAX], icon_buf[PATH_MAX], marker_buf[PATH_MAX];
    const char *sce_sys_dir = stage1_resolve_path("/user/app/" PSSTATS_TILE_ID "/sce_sys", dir_buf, sizeof(dir_buf));
    const char *param_path = stage1_resolve_path("/user/app/" PSSTATS_TILE_ID "/sce_sys/param.json", param_buf, sizeof(param_buf));
    const char *icon_path = stage1_resolve_path("/user/app/" PSSTATS_TILE_ID "/sce_sys/icon0.png", icon_buf, sizeof(icon_buf));
    const char *marker_path = stage1_resolve_path(PSSTATS_DATA_DIR "/tile_v1.ok", marker_buf, sizeof(marker_buf));

    if (file_matches(param_path, (const unsigned char *)param_json, (size_t)plen) &&
        file_matches(icon_path, stage1_tile_icon_png, stage1_tile_icon_png_len) &&
        file_matches(marker_path, (const unsigned char *)marker_text, (size_t)mlen)) {
        stage1_log("media tile %s already installed for port %d", PSSTATS_TILE_ID, port);
        return 0;
    }

    if (mkdir_p(sce_sys_dir) != 0) {
        stage1_log("tile mkdir failed (%s): %s", sce_sys_dir, strerror(errno));
        return -1;
    }
    if (write_exact_file(param_path, (const unsigned char *)param_json, (size_t)plen) != 0) {
        stage1_log("tile write param.json failed: %s", strerror(errno));
        return -1;
    }
    if (write_exact_file(icon_path, stage1_tile_icon_png, stage1_tile_icon_png_len) != 0) {
        stage1_log("tile write icon0.png failed: %s", strerror(errno));
        return -1;
    }

#ifndef HOST_TEST
    int rc = sceAppInstUtilInitialize();
    if (rc != 0) {
        stage1_log("sceAppInstUtilInitialize rc=0x%08x", (unsigned)rc);
        return rc;
    }
    rc = sceAppInstUtilAppInstallTitleDir(PSSTATS_TILE_ID, "/user/app/", NULL);
    (void)sceAppInstUtilTerminate();
    if (rc != 0) {
        stage1_log("sceAppInstUtilAppInstallTitleDir(%s) rc=0x%08x", PSSTATS_TILE_ID, (unsigned)rc);
        return rc;
    }
#endif

    char data_buf[PATH_MAX];
    const char *data_dir = stage1_resolve_path(PSSTATS_DATA_DIR, data_buf, sizeof(data_buf));
    (void)mkdir_p(data_dir);
    (void)write_exact_file(marker_path, (const unsigned char *)marker_text, (size_t)mlen);
    stage1_log("media tile %s installed (deeplink http://127.0.0.1:%d/)", PSSTATS_TILE_ID, port);
    notify_send("PSStats v" PSSTATS_STAGE1_VERSION ": Media tab icon ready");
    return 0;
}
