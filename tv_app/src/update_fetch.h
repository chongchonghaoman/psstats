#ifndef PSSTATS_UPDATE_FETCH_H
#define PSSTATS_UPDATE_FETCH_H

#include <stddef.h>
#include <stdint.h>

/* Fetch the small, signed manifest into buf. Returns 0 on success. */
int update_fetch_manifest(void *buf, size_t capacity, size_t *len);

/* Fetch one 256 KiB (or final shorter) ELF range. Returns 0 on success. */
int update_fetch_part(uint32_t build, size_t offset, size_t len, size_t total, void *buf);

#endif
