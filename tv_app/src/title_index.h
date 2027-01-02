#ifndef PSSTATS_TITLE_INDEX_H
#define PSSTATS_TITLE_INDEX_H
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <strings.h>

/* Process-local row numbers, never pointers into SQLite or on-disk records.
   Every table has more slots than rows. Preserve the first match on duplicates. */
typedef const char *(*title_at_fn)(const void *, size_t);
static inline uint16_t *title_slot(uint16_t *slots, size_t capacity, const void *rows,
                                   title_at_fn at, const char *id, int fold) {
    uint32_t h=0;
    for (const unsigned char *p=(const unsigned char *)id; *p; ++p)
        h=h*31u+(fold ? (*p | 32u) : *p);
    h*=2654435761u;
    size_t i=(h^(h>>16)) & (capacity-1);
    while (slots[i]) {
        const char *s=at(rows,slots[i]-1);
        if (!(fold ? strcasecmp(s,id) : strcmp(s,id))) break;
        i=(i+1)&(capacity-1);
    }
    return &slots[i];
}
#endif
