#include "trophy_ps4.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
    assert(argc == 2);
    FILE *f = fopen(argv[1], "rb");
    assert(f != NULL);
    static uint8_t buf[65536];
    size_t n = fread(buf, 1, sizeof(buf), f);
    fclose(f);
    assert(n > 0x3000 && n < sizeof(buf));

    trophy_set_t ts = {0};
    char tid[16] = {0};
    assert(ps4_parse_trptitle_dat(buf, n, &ts, tid) == 0);
    assert(strcmp(tid, "CUSA03980") == 0);
    assert(ts.count == 81);
    int earned_cnt = 0;
    for (size_t i = 0; i < ts.count; i++) {
        if (ts.items[i].earned) earned_cnt++;
    }
    assert(earned_cnt == 5);
    assert(ts.items[0].id == 0 && ts.items[0].earned == 0);
    assert(ts.items[1].id == 1 && ts.items[1].earned == 1);
    assert(strcmp(ts.items[1].earned_at, "2026-10-17T18:39:58.000Z") == 0);
    assert(ts.items[17].id == 17 && ts.items[17].earned == 1);
    assert(ts.items[41].id == 41 && ts.items[41].earned == 1);
    assert(strcmp(ts.items[41].earned_at, "2026-10-17T23:13:58.000Z") == 0);
    trophy_set_free(&ts);

    /* Reject PS5 T2PD magic, truncated buffers, bad entry tag, out-of-bounds block */
    assert(ps4_parse_trptitle_dat((const uint8_t *)"T2PDxxxx", 8, &ts, tid) == -1);
    assert(ps4_parse_trptitle_dat(buf, 0x3000, &ts, tid) == -1);
    assert(ps4_parse_trptitle_dat(buf, 0x100, &ts, tid) == -1);

    buf[0x2ff0 + 2] = 0x07;
    assert(ps4_parse_trptitle_dat(buf, n, &ts, tid) == -1);
    trophy_set_free(&ts);
    buf[0x2ff0 + 2] = 0x08;

    buf[0x30 + 9 * 0x20 + 14] = 0x03;
    assert(ps4_parse_trptitle_dat(buf, n, &ts, tid) == -1);
    trophy_set_free(&ts);
    buf[0x30 + 9 * 0x20 + 14] = 0x00;

    printf("PASS trophy_ps4_unit\n");
    return 0;
}
