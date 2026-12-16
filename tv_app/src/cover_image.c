#include "cover_image.h"
#include "miniz.h"
#include <stdlib.h>
#include <string.h>

#define EDGE 512
#define MAX_PIXELS (8u * 1024u * 1024u)
#define MAX_ALLOCATION (36u * 1024u * 1024u)

static void *bounded_resize(void *buf, size_t size) {
    return size <= MAX_ALLOCATION ? realloc(buf, size) : NULL;
}

#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_NO_STDIO
#define STBI_NO_LINEAR
#define STBI_NO_HDR
#define STBI_NO_SIMD
#define STBI_NO_THREAD_LOCALS
#define STBI_MAX_DIMENSIONS 4096
#define STBI_MALLOC(n) bounded_resize(NULL, n)
#define STBI_REALLOC(p, n) bounded_resize(p, n)
#define STBI_FREE(p) free(p)
#define STB_IMAGE_IMPLEMENTATION
#include "../vendor/stb/stb_image.h"
#define STBI_WRITE_NO_STDIO
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "../vendor/stb/stb_image_write.h"

typedef struct {
    uint8_t *data;
    size_t len, cap;
    int overflow;
} jpg_buffer;

static void write_jpeg(void *arg, void *data, int count) {
    jpg_buffer *out = arg;
    if (out->overflow || count < 0 || (size_t)count > out->cap - out->len) {
        out->overflow = 1;
        return;
    }
    memcpy(out->data + out->len, data, (size_t)count);
    out->len += (size_t)count;
}

/* Shrink in place. Each output pixel precedes all unread source pixels.
   Weight colours by opacity so transparent margins cannot tint the edge. */
static int downsample(uint8_t *rgba, int w, int h, int dw, int dh) {
    int transparent = 0;
    for (int y = 0; y < dh; y++) {
        int top = y * h / dh, bottom = (y + 1) * h / dh;
        for (int x = 0; x < dw; x++) {
            int left = x * w / dw, right = (x + 1) * w / dw;
            unsigned sum[3] = {0}, alpha = 0;
            unsigned count = (unsigned)((right - left) * (bottom - top));
            for (int sy = top; sy < bottom; sy++) {
                for (int sx = left; sx < right; sx++) {
                    const uint8_t *p = rgba + 4 * (sy * w + sx);
                    alpha += p[3];
                    if (p[3] != 255) transparent = 1;
                    for (int c = 0; c < 3; c++) sum[c] += p[c] * p[3];
                }
            }
            uint8_t *out = rgba + 4 * (y * dw + x);
            for (int c = 0; c < 3; c++) out[c] = alpha ? (uint8_t)((sum[c] + alpha / 2) / alpha) : 0;
            out[3] = (uint8_t)((alpha + count / 2) / count);
        }
    }
    return transparent;
}

int cover_prepare(uint8_t **data, size_t *len) {
    if (!*data || !*len || *len > COVER_SOURCE_MAX) return -1;
    int w, h, channels;
    const int fallback = *len <= COVER_UPLOAD_MAX ? 0 : -1;
    if (!stbi_info_from_memory(*data, (int)*len, &w, &h, &channels) ||
        w <= 0 || h <= 0 || (size_t)w * h > MAX_PIXELS) return fallback;
    const int longest = w > h ? w : h;
    if (longest <= EDGE && (*len <= 64u * 1024u ||
        ((*data)[0] == 0xff && *len <= COVER_UPLOAD_MAX))) return 0;
    uint8_t *rgba = stbi_load_from_memory(*data, (int)*len, &w, &h, &channels, 4);
    if (!rgba) return fallback;
    int dw = w, dh = h;
    if (longest > EDGE) {
        dw = (w * EDGE + longest / 2) / longest;
        dh = (h * EDGE + longest / 2) / longest;
        if (!dw) dw = 1;
        if (!dh) dh = 1;
    }
    int transparent = downsample(rgba, w, h, dw, dh);
    uint8_t *encoded = NULL;
    size_t bytes = 0;
    if (transparent) {
        if (dw != w || dh != h || *len > COVER_UPLOAD_MAX) {
            encoded = tdefl_write_image_to_png_file_in_memory_ex(rgba, dw, dh, 4, &bytes, 4, MZ_FALSE);
        }
    } else {
        jpg_buffer out = {.cap = *len < COVER_UPLOAD_MAX ? *len : COVER_UPLOAD_MAX};
        out.data = malloc(out.cap);
        if (out.data && stbi_write_jpg_to_func(write_jpeg, &out, dw, dh, 4, rgba, 82) && !out.overflow) {
            encoded = out.data;
            bytes = out.len;
        } else {
            free(out.data);
        }
    }
    stbi_image_free(rgba);
    if (!encoded || !bytes || bytes >= *len || bytes > COVER_UPLOAD_MAX) {
        free(encoded);
        return fallback;
    }
    free(*data);
    uint8_t *compact = realloc(encoded, bytes);
    *data = compact ? compact : encoded;
    *len = bytes;
    return 0;
}
