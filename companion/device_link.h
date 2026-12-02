#ifndef PSSTATS_DEVICE_LINK_H
#define PSSTATS_DEVICE_LINK_H

#include "psstats_companion.h"
#include "vendor/cjson/cJSON.h"

cJSON *psstats_device_post(const char *action, const char *token, const char *body, int *status);
int psstats_device_confirmed(const cJSON *reply);
int psstats_pair_device(char token[PSSTATS_TOKEN_SIZE]);

#endif
