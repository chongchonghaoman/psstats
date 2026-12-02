#ifndef PS5STATS_NOTIFY_H
#define PS5STATS_NOTIFY_H

#include <stddef.h>

void notify_send(const char *msg);
void get_local_ipv4(char *buf, size_t len);

#endif
