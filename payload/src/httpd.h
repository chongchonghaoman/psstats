#ifndef PS5STATS_HTTPD_H
#define PS5STATS_HTTPD_H

#include <stddef.h>

#define HTTPD_DEFAULT_PORT 8765
#define HTTPD_TIMEOUT_SEC  (10 * 60)

int httpd_listen(int *out_port);
void httpd_serve(int listen_fd, const char *status_json, size_t status_len);

#endif
