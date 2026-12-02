#ifndef PSSTATS_STAGE1_NOTIFY_H
#define PSSTATS_STAGE1_NOTIFY_H

#include <stddef.h>

const char *stage1_resolve_path(const char *abs_path, char *buf, size_t buflen);
void notify_send(const char *msg);
void get_local_ipv4(char *buf, size_t len);

#endif
