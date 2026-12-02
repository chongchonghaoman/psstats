#include "../psstats_companion.h"
#include <assert.h>
#include <string.h>
int main(void) {
    const char *value="psd2.0123456789abcdef0123456789abcdef.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    char out[PSSTATS_TOKEN_SIZE];
    assert(!psstats_valid_token("hello") && psstats_valid_token(value));
    assert(psstats_load_binding("user/one",out)<0);
    assert(psstats_save_binding("user/one","invalid")<0);
    assert(!psstats_save_binding("user/one",value));
    assert(!psstats_load_binding("user/one",out) && !strcmp(value,out));
    assert(psstats_load_binding("user/two",out)<0 && !out[0]);
    return 0;
}
