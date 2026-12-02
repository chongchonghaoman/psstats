#ifndef PSSTATS_TV_HTTPD_H
#define PSSTATS_TV_HTTPD_H

#include "tv_app.h"

int tv_httpd_listen(int *out_port);
void *tv_httpd_thread(void *arg);

#endif
