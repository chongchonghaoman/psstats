#include "../psstats_companion.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *token = "psd2.0123456789abcdef0123456789abcdef.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
static const char *device = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
static int starts, polls, uploads, saved, expired, offline, wrong_url, switch_user, cached, revoke, sleeps, reads;
static char last_screen[24];

static char *copy(const char *text) {
    char *s=malloc(strlen(text)+1);
    assert(s);
    return strcpy(s,text);
}
int psstats_tv_show(const char *value) {
    assert(strlen(value) < sizeof last_screen && !strstr(value,token));
    strcpy(last_screen,value);
    return 0;
}
unsigned psstats_test_sleep(unsigned seconds) {
    if (seconds>=900) { ++sleeps; switch_user=1; }
    return 0;
}
int psstats_read_user(char *out,size_t size) {
    if (offline) return -1;
    snprintf(out,size,"%s",switch_user?"player2":"player1");
    ++reads;
    return 0;
}
int psstats_collect_profile(char **json,size_t *length) {
    *json=copy("{\"capturedAt\":\"2026-12-01T00:00:00Z\",\"games\":[{\"name\":\"Fixture\"}]}");
    *length=strlen(*json);
    return 0;
}
int psstats_load_binding(const char *user,char *out) {
    assert(!strcmp(user,"player1"));
    if (!cached) return -1;
    strcpy(out,token);
    return 0;
}
int psstats_save_binding(const char *user,const char *value) {
    assert(!strcmp(user,"player1") && !strcmp(value,token)); ++saved;
    return 0;
}
int psstats_https_json(const char *method,const char *url,const char *bearer,const char *body,char **res,size_t *len) {
    char buffer[640]; int status = 200;
    assert(!strcmp(method,"POST"));
    if (!strcmp(url,PSSTATS_ORIGIN "/api/device/start")) {
        ++starts; assert(!bearer && !strcmp(body,"{}"));
        snprintf(buffer,sizeof buffer,"{\"ok\":true,\"deviceCode\":\"%s\",\"userCode\":\"ABCD2345\",\"verificationUrl\":\"%s/#/connect/ABCD2345\",\"expiresIn\":600,\"interval\":4}",device,wrong_url?"https://example.invalid":PSSTATS_ORIGIN);
    } else if (!strcmp(url,PSSTATS_ORIGIN "/api/device/poll")) {
        ++polls; assert(!bearer && strstr(body,device) && !strcmp(last_screen,"ABCD2345"));
        if (expired) { status=404; strcpy(buffer,"{}"); }
        else if (polls==1) { status=202; strcpy(buffer,"{\"error\":\"pending\"}"); }
        else snprintf(buffer,sizeof buffer,"{\"ok\":true,\"token\":\"%s\"}",token);
    } else {
        assert(!strcmp(url,PSSTATS_ORIGIN "/api/device/sync") && bearer && !strcmp(token,bearer));
        assert(strstr(body,"Fixture")); ++uploads;
        if (revoke && uploads==1) { status=401; strcpy(buffer,"{\"ok\":false}"); }
        else strcpy(buffer,"{\"ok\":true,\"games\":1}");
    }
    *res=copy(buffer); *len=strlen(buffer); return status;
}
static void reset(void) {
    starts=polls=uploads=saved=expired=offline=wrong_url=switch_user=cached=revoke=sleeps=reads=0;
    last_screen[0]=0;
}
int main(void) {
    reset(); assert(!psstats_run_pair_and_sync() && starts==1 && polls==2 && saved==1 && uploads==1 && sleeps==1 && !strcmp(last_screen,"synced"));
    reset(); cached=1; assert(!psstats_run_pair_and_sync() && !starts && !polls && uploads==1);
    reset(); cached=revoke=1; assert(!psstats_run_pair_and_sync() && starts==1 && saved==1 && uploads==2);
    reset(); expired=1; assert(psstats_run_pair_and_sync()<0 && !uploads && !saved && !strcmp(last_screen,"expired"));
    reset(); offline=1; assert(psstats_run_pair_and_sync()<0 && !starts && !uploads && !strcmp(last_screen,"source"));
    reset(); wrong_url=1; assert(psstats_run_pair_and_sync()<0 && !polls && !uploads && !strcmp(last_screen,"error"));
    return 0;
}
