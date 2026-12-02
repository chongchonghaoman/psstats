#ifndef PS5STATS_CONFIG_H
#define PS5STATS_CONFIG_H

#include <stddef.h>
#include <stdint.h>

#ifndef UPLOAD_ALLOWED_HOSTS
#ifdef HOST_TEST
#define UPLOAD_ALLOWED_HOSTS "ps.metrolabs.mobi,127.0.0.1"
#else
#define UPLOAD_ALLOWED_HOSTS "ps.metrolabs.mobi"
#endif
#endif

#define PS5STATS_CONFIG_MAX_BYTES  (16u * 1024u)
#define PS5STATS_MIN_CHUNK_BYTES   (1024u * 1024u)
#define PS5STATS_MAX_CHUNK_BYTES   (4u * 1024u * 1024u)
#define PS5STATS_DEFAULT_CHUNK     (4u * 1024u * 1024u)
#define PS5STATS_MAX_RETRIES       5
#define PS5STATS_DEFAULT_RETRIES   3
#define PS5STATS_DEFAULT_TIMEOUT   30
#define PS5STATS_MAX_TIMEOUT       300
#define PS5STATS_DEFAULT_BUDGET_MB 700
#define PS5STATS_MAX_EXCLUDE       128

typedef struct ps5stats_url_parts {
    char scheme[16];
    char host[128];
    uint16_t port;
    char base_url[256];
    char path[512];
} ps5stats_url_parts_t;

typedef struct ps5stats_config {
    char url[512];
    ps5stats_url_parts_t url_parts;
    char token[256];
    char resolve_ip[64];
    int insecure_tls;
    int retries;
    int timeout_sec;
    size_t chunk_bytes;
    int player_mode;
    int stats_only;
    int backup_saves;
    int save_budget_mb;
    int local_http;
    char exclude_titles[PS5STATS_MAX_EXCLUDE][32];
    size_t exclude_count;
} ps5stats_config_t;

typedef enum ps5stats_cfg_status {
    PS5STATS_CFG_OK = 0,
    PS5STATS_CFG_MISSING = 1,
    PS5STATS_CFG_INVALID = 2
} ps5stats_cfg_status_t;

void config_defaults(ps5stats_config_t *cfg);
int config_parse_url(const char *url, ps5stats_url_parts_t *out_parts, char *err_reason, size_t err_reason_len);
ps5stats_cfg_status_t config_parse(const char *json_buf, size_t json_len, ps5stats_config_t *cfg, char *err_reason, size_t err_reason_len);
ps5stats_cfg_status_t config_load(ps5stats_config_t *cfg, char *err_reason, size_t err_reason_len);
int config_is_title_excluded(const ps5stats_config_t *cfg, const char *title_id);

#endif
