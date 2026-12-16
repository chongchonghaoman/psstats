#ifndef PSSTATS_COVER_IMAGE_H
#define PSSTATS_COVER_IMAGE_H

#include <stddef.h>
#include <stdint.h>

#define COVER_UPLOAD_MAX (2u * 1024u * 1024u)
#define COVER_SOURCE_MAX (12u * 1024u * 1024u)

/* On success the caller owns the (possibly replaced) upload buffer. On
   failure the original allocation is unchanged and must still be freed. */
int cover_prepare(uint8_t **data, size_t *len);

#endif
