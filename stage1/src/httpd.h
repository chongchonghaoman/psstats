#ifndef PSSTATS_STAGE1_HTTPD_H
#define PSSTATS_STAGE1_HTTPD_H

#include "common.h"

int stage1_httpd_listen(int *out_port);
void *stage1_httpd_thread(void *arg);

#endif
