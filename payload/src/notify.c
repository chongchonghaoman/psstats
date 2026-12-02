#include "notify.h"

#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>

#ifndef HOST_TEST
typedef struct notify_request {
    char useless1[45];
    char message[3075];
} notify_request_t;

int sceKernelSendNotificationRequest(int device, notify_request_t *req, size_t size, int blocking);
#endif

void notify_send(const char *msg) {
    if (!msg) {
        return;
    }
#ifdef HOST_TEST
    printf("[NOTIFY] %s\n", msg);
#else
    notify_request_t req;
    memset(&req, 0, sizeof(req));
    snprintf(req.message, sizeof(req.message), "%s", msg);
    (void)sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
#endif
}

void get_local_ipv4(char *buf, size_t len) {
    if (!buf || len == 0) {
        return;
    }
    snprintf(buf, len, "127.0.0.1");

    struct ifaddrs *ifap = NULL;
    if (getifaddrs(&ifap) != 0 || !ifap) {
        return;
    }

    for (struct ifaddrs *ifa = ifap; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) {
            continue;
        }
        if (ifa->ifa_flags & IFF_LOOPBACK) {
            continue;
        }
        struct sockaddr_in *sin = (struct sockaddr_in *)ifa->ifa_addr;
        char ip[INET_ADDRSTRLEN];
        if (inet_ntop(AF_INET, &sin->sin_addr, ip, sizeof(ip)) != NULL) {
            if (strcmp(ip, "0.0.0.0") != 0 && strncmp(ip, "127.", 4) != 0) {
                snprintf(buf, len, "%s", ip);
                break;
            }
        }
    }

    freeifaddrs(ifap);
}
