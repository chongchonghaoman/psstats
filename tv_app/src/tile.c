#include "tile.h"
#include "common.h"
#include "tv_app.h"
#include "tv_assets.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifndef HOST_TEST
#include <ps5/kernel.h>

int sceAppInstUtilInitialize(void);
int sceAppInstUtilTerminate(void);
int sceAppInstUtilAppInstallAll(void *reserved);

static int install_app_tile(const char *title_id, const char *dir) {
    int (*install_title_dir)(const char *, const char *, void *) = NULL;
    uint32_t handle = 0;

    if (kernel_dynlib_handle(-1, "libSceAppInstUtil.sprx", &handle) == 0) {
        install_title_dir = (int (*)(const char *, const char *, void *))
            kernel_dynlib_resolve(-1, handle, "Wudg3Xe3heE");
    }

    if (install_title_dir) {
        int rc = install_title_dir(title_id, dir, NULL);
        if (rc == 0) return 0;
        ps5stats_log("tile: sceAppInstUtilAppInstallTitleDir rc=0x%08x, trying InstallAll", (unsigned)rc);
    }

    return sceAppInstUtilAppInstallAll(NULL);
}
#endif

static int file_matches(const char *path, const unsigned char *expected, size_t expected_len) {
    struct stat st;
    if (stat(path, &st) != 0 || (size_t)st.st_size != expected_len) return 0;
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    unsigned char *buf = (unsigned char *)malloc(expected_len);
    if (!buf) { fclose(f); return 0; }
    size_t n = fread(buf, 1, expected_len, f);
    fclose(f);
    int same = (n == expected_len && memcmp(buf, expected, expected_len) == 0);
    free(buf);
    return same;
}

static int write_exact_file(const char *path, const unsigned char *data, size_t len) {
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    size_t off = 0;
    while (off < len) {
        size_t w = fwrite(data + off, 1, len - off, f);
        if (w == 0) { fclose(f); return -1; }
        off += w;
    }
    return fclose(f) == 0 ? 0 : -1;
}

int tv_install_media_tile(int port) {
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
    if (plen <= 0 || (size_t)plen >= sizeof(param_json)) return -1;

    char marker_text[64];
    int mlen = snprintf(marker_text, sizeof(marker_text), "%s:%d\n", PSSTATS_TILE_ID, port);
    if (mlen <= 0 || (size_t)mlen >= sizeof(marker_text)) return -1;

    char param_buf[PATH_MAX], icon_buf[PATH_MAX], marker_buf[PATH_MAX];
    const char *param_path = rootpath("/user/app/" PSSTATS_TILE_ID "/sce_sys/param.json", param_buf, sizeof(param_buf));
    const char *icon_path = rootpath("/user/app/" PSSTATS_TILE_ID "/sce_sys/icon0.png", icon_buf, sizeof(icon_buf));
    const char *marker_path = rootpath(PSSTATS_TV_DATA_DIR "/tile_v1.ok", marker_buf, sizeof(marker_buf));

    if (file_matches(param_path, (const unsigned char *)param_json, (size_t)plen) &&
        file_matches(icon_path, tv_icon_512_png, tv_icon_512_png_len) &&
        file_matches(marker_path, (const unsigned char *)marker_text, (size_t)mlen)) {
        ps5stats_log("tile: %s already installed for port %d", PSSTATS_TILE_ID, port);
        return 0;
    }

#ifndef HOST_TEST
    int rc = sceAppInstUtilInitialize();
    if (rc != 0) {
        ps5stats_log("tile: sceAppInstUtilInitialize rc=0x%08x", (unsigned)rc);
        char err_msg[128];
        snprintf(err_msg, sizeof(err_msg), "PSStats: Media icon init failed (0x%08x)", (unsigned)rc);
        tv_notify(err_msg);
        return rc;
    }
#endif

    tv_ensure_dir("/user/app/" PSSTATS_TILE_ID "/sce_sys");
    if (write_exact_file(param_path, (const unsigned char *)param_json, (size_t)plen) != 0 ||
        write_exact_file(icon_path, tv_icon_512_png, tv_icon_512_png_len) != 0) {
        ps5stats_log("tile: failed to write tile files: %s", strerror(errno));
#ifndef HOST_TEST
        (void)sceAppInstUtilTerminate();
#endif
        return -1;
    }

#ifndef HOST_TEST
    rc = install_app_tile(PSSTATS_TILE_ID, "/user/app/");
    (void)sceAppInstUtilTerminate();
    if (rc != 0) {
        ps5stats_log("tile: install_app_tile rc=0x%08x", (unsigned)rc);
        char err_msg[128];
        snprintf(err_msg, sizeof(err_msg), "PSStats: Media icon install failed (0x%08x)", (unsigned)rc);
        tv_notify(err_msg);
        return rc;
    }
#endif

    tv_ensure_dir(PSSTATS_TV_DATA_DIR);
    (void)write_exact_file(marker_path, (const unsigned char *)marker_text, (size_t)mlen);
    ps5stats_log("tile: %s installed for http://127.0.0.1:%d/", PSSTATS_TILE_ID, port);
    tv_notify("PSStats v" PSSTATS_TV_VERSION ": Media icon ready (Media tab)");
    return 0;
}
