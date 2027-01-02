#include "cloud_sync.h"
#include "collector.h"
#include "common.h"
#include "httpd.h"
#include "play_clock.h"
#include "update.h"
#include "tile.h"
#include "tv_app.h"

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef HOST_TEST
#include <ps5/kernel.h>

int sceNetCtlInit(void);
int sceUserServiceInitialize(void *);
int sceUserServiceTerminate(void);
int sceSystemServiceLaunchWebBrowser(const char *uri, void *);
#endif

static tv_runtime_t g_rt;

static int start_worker_thread(pthread_t *tid, void *(*fn)(void *), void *arg, size_t stack_bytes) {
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) {
        return -1;
    }
    (void)pthread_attr_setstacksize(&attr, stack_bytes);
    int rc = pthread_create(tid, &attr, fn, arg);
    pthread_attr_destroy(&attr);
    return rc;
}

static void handle_stop_signal(int sig) {
    (void)sig;
    g_rt.stop_requested = 1;
}

int main(void) {
    memset(&g_rt, 0, sizeof(g_rt));
    g_rt.listen_fd = -1;
    g_rt.pid = (long)getpid();
    g_rt.started_at = time(NULL);
    g_rt.netctl_rc = -1;
    g_rt.usersvc_rc = -1;
    g_rt.browser_rc = -1;
    g_rt.tile_rc = -1;
    pthread_mutex_init(&g_rt.mu, NULL);

    signal(SIGPIPE, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    signal(SIGTERM, handle_stop_signal);
    signal(SIGINT, handle_stop_signal);

#ifndef HOST_TEST
    syscall(SYS_thr_set_name, -1, "psstats.elf");
#endif

    (void)ps5stats_write_file(PSSTATS_TV_LOG_PATH, "", 0, 0);
    ps5stats_log("psstats v%s starting (pid=%ld)", PSSTATS_TV_VERSION, g_rt.pid);

#ifndef HOST_TEST
    g_rt.fw_version = kernel_get_fw_version();
    g_rt.netctl_rc = sceNetCtlInit();
    g_rt.usersvc_rc = sceUserServiceInitialize(NULL);
    ps5stats_log("system: fw=0x%08x netctl=0x%08x usersvc=0x%08x",
                 (unsigned)g_rt.fw_version, (unsigned)g_rt.netctl_rc, (unsigned)g_rt.usersvc_rc);
#else
    g_rt.fw_version = 0x11600005u;
    const char *test_fw = getenv("PSSTATS_TEST_FW");
    if (test_fw) g_rt.fw_version = (uint32_t)strtoul(test_fw, NULL, 0);
    g_rt.netctl_rc = 0;
    g_rt.usersvc_rc = 0;
#endif

    tv_get_local_ipv4(g_rt.ip, sizeof(g_rt.ip));

    int listen_port = PSSTATS_TV_PORT;
    int listen_fd = tv_httpd_listen(&listen_port);
    if (listen_fd < 0) {
        ps5stats_log("failed to bind HTTP server");
        tv_notify("PSStats v" PSSTATS_TV_VERSION ": port bind failed");
        if (g_rt.usersvc_rc == 0) {
#ifndef HOST_TEST
            (void)sceUserServiceTerminate();
#endif
        }
        pthread_mutex_destroy(&g_rt.mu);
        return 1;
    }

    g_rt.port = listen_port;
    g_rt.listen_fd = listen_fd;
    if (play_clock_init() < 0) {
        close(listen_fd);
        tv_notify("PSStats: Another timer is already running");
        return 1;
    }

    int trc = tv_install_media_tile(listen_port);
    pthread_mutex_lock(&g_rt.mu);
    g_rt.tile_rc = trc;
    pthread_mutex_unlock(&g_rt.mu);

    cloud_sync_init(&g_rt);
    cloud_sync_status_t initial_sync;
    cloud_sync_lock_state(&initial_sync);
    int initial_games = g_rt.snap.library_count;
    pthread_mutex_unlock(&g_rt.mu);

    pthread_t http_tid, sync_tid, update_tid;
    update_init(&g_rt);
    if (play_clock_start_writer())
        ps5stats_log("clock: background writer unavailable, using inline checkpoints");
    if (start_worker_thread(&http_tid, tv_httpd_thread, &g_rt, 1024u * 1024u) != 0) {
        ps5stats_log("fatal: failed to start httpd thread (errno=%d)", errno);
        play_clock_close();
        close(listen_fd);
        tv_snapshot_free(&g_rt.snap);
        return 1;
    }
    if (start_worker_thread(&sync_tid, cloud_sync_thread, &g_rt, 1024u * 1024u) != 0) {
        ps5stats_log("fatal: failed to start cloud_sync thread (errno=%d)", errno);
        g_rt.stop_requested = 1;
        pthread_join(http_tid, NULL);
        play_clock_close();
        tv_snapshot_free(&g_rt.snap);
        return 1;
    }

    int updater_started=start_worker_thread(&update_tid,update_thread,NULL,512u*1024u)==0;
    if (!updater_started) {
        update_shutdown();
        ps5stats_log("update: worker unavailable, continuing without updates");
    }
    char toast[256];
    snprintf(toast, sizeof(toast),
             "PSStats v%s: %d games ready (http://%s:%d/)",
             PSSTATS_TV_VERSION, initial_games, g_rt.ip, listen_port);
    tv_notify(toast);

    if (!initial_sync.linked) {
#ifndef HOST_TEST
        char local_url[128];
        snprintf(local_url, sizeof(local_url), "http://127.0.0.1:%d/", listen_port);
        int brc = sceSystemServiceLaunchWebBrowser(local_url, NULL);
        ps5stats_log("sceSystemServiceLaunchWebBrowser(%s) rc=0x%08x", local_url, (unsigned)brc);
#else
        const char *no_browser = getenv("PS5STATS_NO_BROWSER");
        int brc = (no_browser && strcmp(no_browser, "1") == 0) ? 0 : 1;
#endif
        pthread_mutex_lock(&g_rt.mu);
        g_rt.browser_rc = brc;
        pthread_mutex_unlock(&g_rt.mu);
    }

    play_clock_run(&g_rt);
    update_shutdown();
    ps5stats_log("main: play_clock_run returned (stop=%d), joining threads", (int)g_rt.stop_requested);
    pthread_join(http_tid, NULL);
    cloud_sync_shutdown();
    pthread_join(sync_tid, NULL);
    play_clock_close();
    if (updater_started) pthread_join(update_tid,NULL);

    tv_snapshot_free(&g_rt.snap);
#ifndef HOST_TEST
    if (g_rt.usersvc_rc == 0) {
        (void)sceUserServiceTerminate();
    }
#endif
    pthread_mutex_destroy(&g_rt.mu);
    ps5stats_log("psstats v%s exited", PSSTATS_TV_VERSION);
    return 0;
}
