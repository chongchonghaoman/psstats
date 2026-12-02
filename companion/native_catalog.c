/* Host-side supplement for the native application's system import catalog. */
#include "catalog_lookup.h"
#include <string.h>

const StubEntry *__real_catalog_find(const char *name);

static const StubExport http[] = {
    {"sceHttp2SetAutoRedirect"}, {"sceHttp2SetConnectTimeOut"}, {"sceHttp2SetSendTimeOut"},
    {"sceHttp2SetRecvTimeOut"}, {"sceHttp2SetResolveTimeOut"}, {"sceHttp2AddRequestHeader"}
};
static const StubExport posix[] = {{"lstat"}, {"sleep"}};
static const StubExport libc[] = {{"strspn"}, {"strtod"}};
static const StubEntry modules[] = {
    {"libSceHttp2","libSceHttp2","libSceHttp2.prx",0x0101,1,http,sizeof http/sizeof *http},
    {"libScePosix","libkernel","libkernel.prx",0x0101,1,posix,sizeof posix/sizeof *posix},
    {"libc","libc","libc.prx",0x0101,1,libc,sizeof libc/sizeof *libc}
};

const StubEntry *__wrap_catalog_find(const char *name) {
    const StubEntry *known = __real_catalog_find(name);
    if (known) return known;
    for (size_t i=0; i<sizeof modules/sizeof *modules; ++i)
        for (size_t j=0; j<modules[i].export_count; ++j)
            if (!strcmp(name,modules[i].exports[j].plain_name)) return modules+i;
    return NULL;
}
