#include "psstats_companion.h"
#include <stdlib.h>

/* Entry for a native PS5 title. libc receives the OS process environment. */
extern void _init_env(void *environment);

void _start(void *environment, void (*on_exit)(void)) {
    _init_env(environment);
    if (on_exit) atexit(on_exit);
    exit(psstats_run_pair_and_sync() == 0 ? EXIT_SUCCESS : EXIT_FAILURE);
}

void _init(void) {}
void _fini(void) {}
