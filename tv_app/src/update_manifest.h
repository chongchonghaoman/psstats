#ifndef PSSTATS_UPDATE_MANIFEST_H
#define PSSTATS_UPDATE_MANIFEST_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint32_t build, min_fw, max_fw;
    size_t size;
    uint8_t sha256[32];
    char version[16];
} update_manifest_t;

int update_manifest_verify(const void *data, size_t len, update_manifest_t *out);
/* Embedded receipts sign the linked ELF prefix, never a channel download. */
int update_receipt_verify(const void *data, size_t len, update_manifest_t *out);
int update_version_code(const char *s);

#endif
