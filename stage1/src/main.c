#include "common.h"
#include "httpd.h"
#include "notify.h"
#include "tile.h"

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

static stage1_runtime_t g_rt;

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

    stage1_log_init();
    stage1_log("psstats stage1 %s starting (pid=%ld)", PSSTATS_STAGE1_VERSION, g_rt.pid);

#ifndef HOST_TEST
    g_rt.fw_version = kernel_get_fw_version();
    g_rt.netctl_rc = sceNetCtlInit();
    g_rt.usersvc_rc = sceUserServiceInitialize(NULL);
    if (g_rt.usersvc_rc != 0) {
        stage1_log("sceUserServiceInitialize(NULL) rc=0x%08x", (unsigned)g_rt.usersvc_rc);
    }
#else
    g_rt.fw_version = 0x11600000u;
    g_rt.netctl_rc = 0;
    g_rt.usersvc_rc = 0;
#endif

    get_local_ipv4(g_rt.ip, sizeof(g_rt.ip));
    stage1_log("local ipv4=%s fw=0x%08x", g_rt.ip, g_rt.fw_version);

    int listen_port = PSSTATS_STAGE1_PORT;
    int listen_fd = stage1_httpd_listen(&listen_port);
    if (listen_fd < 0) {
        stage1_log("failed to bind HTTP server, exiting");
        notify_send("PSStats v" PSSTATS_STAGE1_VERSION ": port bind failed");
#ifndef HOST_TEST
        if (g_rt.usersvc_rc == 0) {
            (void)sceUserServiceTerminate();
        }
#endif
        return 1;
    }

    g_rt.port = listen_port;
    g_rt.listen_fd = listen_fd;

    pthread_t http_tid;
    if (pthread_create(&http_tid, NULL, stage1_httpd_thread, &g_rt) != 0) {
        stage1_log("failed to spawn HTTP server thread");
        close(listen_fd);
#ifndef HOST_TEST
        if (g_rt.usersvc_rc == 0) {
            (void)sceUserServiceTerminate();
        }
#endif
        return 1;
    }

    char toast[256];
    snprintf(toast, sizeof(toast),
             "PSStats v%s running: http://%s:%d/",
             PSSTATS_STAGE1_VERSION, g_rt.ip, listen_port);
    notify_send(toast);
    stage1_log("listening on 0.0.0.0:%d (http://%s:%d/)", listen_port, g_rt.ip, listen_port);

    int trc = stage1_install_media_tile(listen_port);
    pthread_mutex_lock(&g_rt.mu);
    g_rt.tile_rc = trc;
    pthread_mutex_unlock(&g_rt.mu);

#ifndef HOST_TEST
    char local_url[128];
    snprintf(local_url, sizeof(local_url), "http://127.0.0.1:%d/", listen_port);
    int brc = sceSystemServiceLaunchWebBrowser(local_url, NULL);
    pthread_mutex_lock(&g_rt.mu);
    g_rt.browser_rc = brc;
    pthread_mutex_unlock(&g_rt.mu);
    stage1_log("sceSystemServiceLaunchWebBrowser(%s) rc=0x%08x", local_url, (unsigned)brc);
#else
    const char *no_browser = getenv("PS5STATS_NO_BROWSER");
    pthread_mutex_lock(&g_rt.mu);
    g_rt.browser_rc = (no_browser && strcmp(no_browser, "1") == 0) ? 0 : 1;
    pthread_mutex_unlock(&g_rt.mu);
#endif

    pthread_join(http_tid, NULL);

#ifndef HOST_TEST
    if (g_rt.usersvc_rc == 0) {
        (void)sceUserServiceTerminate();
    }
#endif
    pthread_mutex_destroy(&g_rt.mu);
    stage1_log("psstats stage1 exiting cleanly");
    return 0;
}
