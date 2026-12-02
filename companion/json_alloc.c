#include <stdlib.h>

/* cJSON retains these callbacks in static data. Local functions give the
 * native application linker relocatable addresses for its allocator table. */
void *psstats_json_alloc(size_t size) { return malloc(size); }
void psstats_json_free(void *pointer) { free(pointer); }
void *psstats_json_realloc(void *pointer, size_t size) { return realloc(pointer, size); }
