#include "config.h"
#include "common.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void set_reason(char *buf, size_t cap, const char *msg) {
    if (buf && cap > 0) {
        snprintf(buf, cap, "%s", msg ? msg : "");
    }
}

static int ascii_strcasecmp_n(const char *a, const char *b, size_t n) {
    for (size_t i = 0; i < n; i++) {
        unsigned char ca = (unsigned char)tolower((unsigned char)a[i]);
        unsigned char cb = (unsigned char)tolower((unsigned char)b[i]);
        if (ca != cb) {
            return (int)ca - (int)cb;
        }
        if (ca == '\0') {
            return 0;
        }
    }
    return 0;
}

static int host_in_allowlist(const char *host, size_t host_len) {
    if (!host || host_len == 0) {
        return 0;
    }
    const char *p = UPLOAD_ALLOWED_HOSTS;
    while (*p) {
        while (*p == ',' || *p == ' ' || *p == '\t') {
            p++;
        }
        if (*p == '\0') {
            break;
        }
        const char *start = p;
        while (*p && *p != ',' && *p != ' ' && *p != '\t') {
            p++;
        }
        size_t len = (size_t)(p - start);
        if (len == host_len && ascii_strcasecmp_n(host, start, len) == 0) {
            return 1;
        }
    }
    return 0;
}

int config_parse_url(const char *url, ps5stats_url_parts_t *out_parts, char *err_reason, size_t err_reason_len) {
    if (!url || url[0] == '\0') {
        set_reason(err_reason, err_reason_len, "missing url");
        return -1;
    }

    ps5stats_url_parts_t tmp;
    memset(&tmp, 0, sizeof(tmp));

    const char *after_scheme = NULL;
    if (strncmp(url, "https://", 8) == 0) {
        snprintf(tmp.scheme, sizeof(tmp.scheme), "https");
        tmp.port = 443;
        after_scheme = url + 8;
    } else if (strncmp(url, "http://", 7) == 0) {
        snprintf(tmp.scheme, sizeof(tmp.scheme), "http");
        tmp.port = 80;
        after_scheme = url + 7;
    } else {
        set_reason(err_reason, err_reason_len, "url must start with https:// or http://");
        return -1;
    }

    const char *auth_end = after_scheme;
    while (*auth_end && *auth_end != '/' && *auth_end != '?' && *auth_end != '#') {
        if (*auth_end == '@') {
            set_reason(err_reason, err_reason_len, "userinfo not allowed in url");
            return -1;
        }
        if ((unsigned char)*auth_end < 0x21 || (unsigned char)*auth_end >= 0x7f) {
            set_reason(err_reason, err_reason_len, "invalid char in url host");
            return -1;
        }
        auth_end++;
    }

    if (auth_end == after_scheme) {
        set_reason(err_reason, err_reason_len, "empty url host");
        return -1;
    }

    const char *host = after_scheme;
    const char *host_end = auth_end;
    if (*host == '[') {
        const char *rbr = memchr(host, ']', (size_t)(auth_end - host));
        if (!rbr) {
            set_reason(err_reason, err_reason_len, "malformed ipv6 host");
            return -1;
        }
        host++;
        host_end = rbr;
        if (rbr + 1 < auth_end) {
            if (rbr[1] != ':' || rbr + 2 == auth_end) {
                set_reason(err_reason, err_reason_len, "malformed host port");
                return -1;
            }
            unsigned long pval = 0;
            for (const char *q = rbr + 2; q < auth_end; q++) {
                if (!isdigit((unsigned char)*q)) {
                    set_reason(err_reason, err_reason_len, "invalid port in url");
                    return -1;
                }
                pval = pval * 10u + (unsigned long)(*q - '0');
                if (pval > 65535u) {
                    set_reason(err_reason, err_reason_len, "port out of range");
                    return -1;
                }
            }
            if (pval == 0) {
                set_reason(err_reason, err_reason_len, "port out of range");
                return -1;
            }
            tmp.port = (uint16_t)pval;
        }
    } else {
        const char *colon = memchr(host, ':', (size_t)(auth_end - host));
        if (colon) {
            if (colon + 1 == auth_end) {
                set_reason(err_reason, err_reason_len, "empty port in url");
                return -1;
            }
            unsigned long pval = 0;
            for (const char *q = colon + 1; q < auth_end; q++) {
                if (!isdigit((unsigned char)*q)) {
                    set_reason(err_reason, err_reason_len, "invalid port in url");
                    return -1;
                }
                pval = pval * 10u + (unsigned long)(*q - '0');
                if (pval > 65535u) {
                    set_reason(err_reason, err_reason_len, "port out of range");
                    return -1;
                }
            }
            if (pval == 0) {
                set_reason(err_reason, err_reason_len, "port out of range");
                return -1;
            }
            tmp.port = (uint16_t)pval;
            host_end = colon;
        }
    }

    size_t host_len = (size_t)(host_end - host);
    if (host_len == 0 || host_len >= sizeof(tmp.host)) {
        set_reason(err_reason, err_reason_len, "invalid host length");
        return -1;
    }

    if (!host_in_allowlist(host, host_len)) {
        set_reason(err_reason, err_reason_len, "host not in allow-list");
        return -1;
    }

    for (size_t i = 0; i < host_len; i++) {
        tmp.host[i] = (char)tolower((unsigned char)host[i]);
    }
    tmp.host[host_len] = '\0';

    size_t auth_len = (size_t)(auth_end - url);
    if (auth_len >= sizeof(tmp.base_url)) {
        set_reason(err_reason, err_reason_len, "base url too long");
        return -1;
    }
    memcpy(tmp.base_url, url, auth_len);
    tmp.base_url[auth_len] = '\0';

    if (*auth_end == '\0') {
        snprintf(tmp.path, sizeof(tmp.path), "/");
    } else if (*auth_end == '/') {
        if (strlen(auth_end) >= sizeof(tmp.path)) {
            set_reason(err_reason, err_reason_len, "url path too long");
            return -1;
        }
        snprintf(tmp.path, sizeof(tmp.path), "%s", auth_end);
    } else {
        snprintf(tmp.path, sizeof(tmp.path), "/%s", auth_end);
    }

    if (out_parts) {
        *out_parts = tmp;
    }
    return 0;
}

void config_defaults(ps5stats_config_t *cfg) {
    if (!cfg) {
        return;
    }
    memset(cfg, 0, sizeof(*cfg));
    cfg->insecure_tls = 0;
    cfg->retries = PS5STATS_DEFAULT_RETRIES;
    cfg->timeout_sec = PS5STATS_DEFAULT_TIMEOUT;
    cfg->chunk_bytes = PS5STATS_DEFAULT_CHUNK;
    cfg->backup_saves = 1;
    cfg->save_budget_mb = PS5STATS_DEFAULT_BUDGET_MB;
    cfg->local_http = 1;
}

typedef struct jp_cur {
    const char *p;
    const char *end;
} jp_cur_t;

static void jp_skip_ws(jp_cur_t *c) {
    while (c->p < c->end) {
        char ch = *c->p;
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
            c->p++;
        } else {
            break;
        }
    }
}

static int hex_val(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + (ch - 'a');
    if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
    return -1;
}

static int jp_parse_string(jp_cur_t *c, char *out, size_t out_cap) {
    jp_skip_ws(c);
    if (c->p >= c->end || *c->p != '"') {
        return -1;
    }
    c->p++;
    size_t w = 0;
    while (c->p < c->end) {
        unsigned char ch = (unsigned char)*c->p++;
        if (ch == '"') {
            if (out && out_cap > 0) {
                out[w] = '\0';
            }
            return 0;
        }
        if (ch < 0x20) {
            return -1;
        }
        if (ch == '\\') {
            if (c->p >= c->end) {
                return -1;
            }
            char esc = *c->p++;
            unsigned char decoded = 0;
            if (esc == '"' || esc == '\\' || esc == '/') {
                decoded = (unsigned char)esc;
            } else if (esc == 'b') {
                decoded = '\b';
            } else if (esc == 'f') {
                decoded = '\f';
            } else if (esc == 'n') {
                decoded = '\n';
            } else if (esc == 'r') {
                decoded = '\r';
            } else if (esc == 't') {
                decoded = '\t';
            } else if (esc == 'u') {
                if (c->end - c->p < 4) {
                    return -1;
                }
                int cp = 0;
                for (int i = 0; i < 4; i++) {
                    int hv = hex_val(c->p[i]);
                    if (hv < 0) return -1;
                    cp = (cp << 4) | hv;
                }
                c->p += 4;
                if (cp < 0x80) {
                    decoded = (unsigned char)cp;
                } else {
                    char utf8[3];
                    size_t ulen = 0;
                    if (cp < 0x800) {
                        utf8[0] = (char)(0xC0 | (cp >> 6));
                        utf8[1] = (char)(0x80 | (cp & 0x3F));
                        ulen = 2;
                    } else {
                        utf8[0] = (char)(0xE0 | (cp >> 12));
                        utf8[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
                        utf8[2] = (char)(0x80 | (cp & 0x3F));
                        ulen = 3;
                    }
                    if (out) {
                        if (w + ulen >= out_cap) return -1;
                        memcpy(out + w, utf8, ulen);
                        w += ulen;
                    }
                    continue;
                }
            } else {
                return -1;
            }
            if (out) {
                if (w + 1 >= out_cap) return -1;
                out[w++] = (char)decoded;
            }
        } else {
            if (out) {
                if (w + 1 >= out_cap) return -1;
                out[w++] = (char)ch;
            }
        }
    }
    return -1;
}

static int jp_parse_bool(jp_cur_t *c, int *out) {
    jp_skip_ws(c);
    if (c->end - c->p >= 4 && strncmp(c->p, "true", 4) == 0) {
        c->p += 4;
        *out = 1;
        return 0;
    }
    if (c->end - c->p >= 5 && strncmp(c->p, "false", 5) == 0) {
        c->p += 5;
        *out = 0;
        return 0;
    }
    return -1;
}

static int jp_parse_int(jp_cur_t *c, long long *out) {
    jp_skip_ws(c);
    if (c->p >= c->end) return -1;
    const char *start = c->p;
    if (*c->p == '-') c->p++;
    if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
    if (*c->p == '0') {
        c->p++;
        if (c->p < c->end && isdigit((unsigned char)*c->p)) return -1;
    } else {
        while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
    }
    if (c->p < c->end && (*c->p == '.' || *c->p == 'e' || *c->p == 'E')) return -1;
    size_t len = (size_t)(c->p - start);
    if (len >= 32) return -1;
    char tmp[32];
    memcpy(tmp, start, len);
    tmp[len] = '\0';
    errno = 0;
    char *ep = NULL;
    long long v = strtoll(tmp, &ep, 10);
    if (errno != 0 || ep != tmp + len) return -1;
    *out = v;
    return 0;
}

static int jp_skip_value(jp_cur_t *c, int depth) {
    if (depth > 16) return -1;
    jp_skip_ws(c);
    if (c->p >= c->end) return -1;
    char ch = *c->p;
    if (ch == '"') return jp_parse_string(c, NULL, 0);
    if (ch == '{') {
        c->p++;
        jp_skip_ws(c);
        if (c->p < c->end && *c->p == '}') {
            c->p++;
            return 0;
        }
        while (1) {
            if (jp_parse_string(c, NULL, 0) != 0) return -1;
            jp_skip_ws(c);
            if (c->p >= c->end || *c->p != ':') return -1;
            c->p++;
            if (jp_skip_value(c, depth + 1) != 0) return -1;
            jp_skip_ws(c);
            if (c->p >= c->end) return -1;
            if (*c->p == '}') {
                c->p++;
                return 0;
            }
            if (*c->p != ',') return -1;
            c->p++;
        }
    }
    if (ch == '[') {
        c->p++;
        jp_skip_ws(c);
        if (c->p < c->end && *c->p == ']') {
            c->p++;
            return 0;
        }
        while (1) {
            if (jp_skip_value(c, depth + 1) != 0) return -1;
            jp_skip_ws(c);
            if (c->p >= c->end) return -1;
            if (*c->p == ']') {
                c->p++;
                return 0;
            }
            if (*c->p != ',') return -1;
            c->p++;
        }
    }
    if (c->end - c->p >= 4 && strncmp(c->p, "true", 4) == 0) { c->p += 4; return 0; }
    if (c->end - c->p >= 5 && strncmp(c->p, "false", 5) == 0) { c->p += 5; return 0; }
    if (c->end - c->p >= 4 && strncmp(c->p, "null", 4) == 0) { c->p += 4; return 0; }
    if (ch == '-' || isdigit((unsigned char)ch)) {
        if (ch == '-') c->p++;
        if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
        while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
        if (c->p < c->end && *c->p == '.') {
            c->p++;
            if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
            while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
        }
        if (c->p < c->end && (*c->p == 'e' || *c->p == 'E')) {
            c->p++;
            if (c->p < c->end && (*c->p == '+' || *c->p == '-')) c->p++;
            if (c->p >= c->end || !isdigit((unsigned char)*c->p)) return -1;
            while (c->p < c->end && isdigit((unsigned char)*c->p)) c->p++;
        }
        return 0;
    }
    return -1;
}

static int parse_exclude_titles(jp_cur_t *c, ps5stats_config_t *cfg) {
    jp_skip_ws(c);
    if (c->p >= c->end || *c->p != '[') {
        return -1;
    }
    c->p++;
    jp_skip_ws(c);
    if (c->p < c->end && *c->p == ']') {
        c->p++;
        return 0;
    }
    while (1) {
        char item[32];
        if (jp_parse_string(c, item, sizeof(item)) != 0) {
            return -1;
        }
        if (item[0] != '\0' && cfg->exclude_count < PS5STATS_MAX_EXCLUDE) {
            snprintf(cfg->exclude_titles[cfg->exclude_count],
                     sizeof(cfg->exclude_titles[cfg->exclude_count]),
                     "%s", item);
            cfg->exclude_count++;
        }
        jp_skip_ws(c);
        if (c->p >= c->end) return -1;
        if (*c->p == ']') {
            c->p++;
            return 0;
        }
        if (*c->p != ',') return -1;
        c->p++;
    }
}

ps5stats_cfg_status_t config_parse(const char *json_buf, size_t json_len, ps5stats_config_t *cfg, char *err_reason, size_t err_reason_len) {
    if (!json_buf || !cfg) {
        set_reason(err_reason, err_reason_len, "null argument");
        return PS5STATS_CFG_INVALID;
    }
    if (json_len == 0 || json_len > PS5STATS_CONFIG_MAX_BYTES) {
        set_reason(err_reason, err_reason_len, "config size out of range");
        return PS5STATS_CFG_INVALID;
    }

    config_defaults(cfg);
    jp_cur_t cur = { json_buf, json_buf + json_len };

    jp_skip_ws(&cur);
    if (cur.p >= cur.end || *cur.p != '{') {
        set_reason(err_reason, err_reason_len, "expected JSON object");
        return PS5STATS_CFG_INVALID;
    }
    cur.p++;

    jp_skip_ws(&cur);
    if (cur.p < cur.end && *cur.p == '}') {
        set_reason(err_reason, err_reason_len, "missing url");
        return PS5STATS_CFG_INVALID;
    }

    while (1) {
        char key[64];
        if (jp_parse_string(&cur, key, sizeof(key)) != 0) {
            set_reason(err_reason, err_reason_len, "invalid key");
            return PS5STATS_CFG_INVALID;
        }
        jp_skip_ws(&cur);
        if (cur.p >= cur.end || *cur.p != ':') {
            set_reason(err_reason, err_reason_len, "expected ':'");
            return PS5STATS_CFG_INVALID;
        }
        cur.p++;

        if (strcmp(key, "mode") == 0) {
            char mode[16];
            if (jp_parse_string(&cur, mode, sizeof(mode)) != 0 ||
                (strcmp(mode, "player") != 0 && strcmp(mode, "archive") != 0)) {
                set_reason(err_reason, err_reason_len, "invalid mode");
                return PS5STATS_CFG_INVALID;
            }
            cfg->player_mode = strcmp(mode, "player") == 0;
        } else if (strcmp(key, "url") == 0) {
            if (jp_parse_string(&cur, cfg->url, sizeof(cfg->url)) != 0) {
                set_reason(err_reason, err_reason_len, "invalid url value");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "token") == 0) {
            if (jp_parse_string(&cur, cfg->token, sizeof(cfg->token)) != 0) {
                set_reason(err_reason, err_reason_len, "invalid token value");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "resolve_ip") == 0) {
            if (jp_parse_string(&cur, cfg->resolve_ip, sizeof(cfg->resolve_ip)) != 0) {
                set_reason(err_reason, err_reason_len, "invalid resolve_ip");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "insecure_tls") == 0) {
            if (jp_parse_bool(&cur, &cfg->insecure_tls) != 0) {
                set_reason(err_reason, err_reason_len, "invalid insecure_tls");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "stats_only") == 0) {
            if (jp_parse_bool(&cur, &cfg->stats_only) != 0) {
                set_reason(err_reason, err_reason_len, "invalid stats_only");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "backup_saves") == 0) {
            if (jp_parse_bool(&cur, &cfg->backup_saves) != 0) {
                set_reason(err_reason, err_reason_len, "invalid backup_saves");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "local_http") == 0) {
            if (jp_parse_bool(&cur, &cfg->local_http) != 0) {
                set_reason(err_reason, err_reason_len, "invalid local_http");
                return PS5STATS_CFG_INVALID;
            }
        } else if (strcmp(key, "retries") == 0) {
            long long v = 0;
            if (jp_parse_int(&cur, &v) != 0) {
                set_reason(err_reason, err_reason_len, "invalid retries");
                return PS5STATS_CFG_INVALID;
            }
            if (v < 0) v = 0;
            if (v > PS5STATS_MAX_RETRIES) v = PS5STATS_MAX_RETRIES;
            cfg->retries = (int)v;
        } else if (strcmp(key, "timeout_sec") == 0) {
            long long v = 0;
            if (jp_parse_int(&cur, &v) != 0) {
                set_reason(err_reason, err_reason_len, "invalid timeout_sec");
                return PS5STATS_CFG_INVALID;
            }
            if (v < 1) v = 1;
            if (v > PS5STATS_MAX_TIMEOUT) v = PS5STATS_MAX_TIMEOUT;
            cfg->timeout_sec = (int)v;
        } else if (strcmp(key, "chunk_bytes") == 0) {
            long long v = 0;
            if (jp_parse_int(&cur, &v) != 0) {
                set_reason(err_reason, err_reason_len, "invalid chunk_bytes");
                return PS5STATS_CFG_INVALID;
            }
            if (v < (long long)PS5STATS_MIN_CHUNK_BYTES) v = (long long)PS5STATS_MIN_CHUNK_BYTES;
            if (v > (long long)PS5STATS_MAX_CHUNK_BYTES) v = (long long)PS5STATS_MAX_CHUNK_BYTES;
            cfg->chunk_bytes = (size_t)v;
        } else if (strcmp(key, "save_budget_mb") == 0) {
            long long v = 0;
            if (jp_parse_int(&cur, &v) != 0) {
                set_reason(err_reason, err_reason_len, "invalid save_budget_mb");
                return PS5STATS_CFG_INVALID;
            }
            if (v < 0) v = 0;
            if (v > 100000) v = 100000;
            cfg->save_budget_mb = (int)v;
        } else if (strcmp(key, "exclude_titles") == 0) {
            if (parse_exclude_titles(&cur, cfg) != 0) {
                set_reason(err_reason, err_reason_len, "invalid exclude_titles");
                return PS5STATS_CFG_INVALID;
            }
        } else {
            if (jp_skip_value(&cur, 0) != 0) {
                set_reason(err_reason, err_reason_len, "malformed value");
                return PS5STATS_CFG_INVALID;
            }
        }

        jp_skip_ws(&cur);
        if (cur.p >= cur.end) {
            set_reason(err_reason, err_reason_len, "unexpected end of json");
            return PS5STATS_CFG_INVALID;
        }
        if (*cur.p == '}') {
            cur.p++;
            break;
        }
        if (*cur.p != ',') {
            set_reason(err_reason, err_reason_len, "expected ',' or '}'");
            return PS5STATS_CFG_INVALID;
        }
        cur.p++;
    }

    jp_skip_ws(&cur);
    if (cur.p != cur.end) {
        set_reason(err_reason, err_reason_len, "trailing data");
        return PS5STATS_CFG_INVALID;
    }

    if (cfg->player_mode) return PS5STATS_CFG_OK;
    if (config_parse_url(cfg->url, &cfg->url_parts, err_reason, err_reason_len) != 0) {
        return PS5STATS_CFG_INVALID;
    }

    if (cfg->token[0] == '\0') {
        set_reason(err_reason, err_reason_len, "missing token");
        return PS5STATS_CFG_INVALID;
    }

    if (cfg->resolve_ip[0] != '\0') {
        struct in_addr addr;
        if (inet_pton(AF_INET, cfg->resolve_ip, &addr) != 1) {
            set_reason(err_reason, err_reason_len, "invalid resolve_ip");
            return PS5STATS_CFG_INVALID;
        }
    }

    if (cfg->stats_only) cfg->backup_saves = 0;
    return PS5STATS_CFG_OK;
}

ps5stats_cfg_status_t config_load(ps5stats_config_t *cfg, char *err_reason, size_t err_reason_len) {
    char *buf = NULL;
    size_t len = 0;
    int err = 0;
    if (ps5stats_read_file(PS5STATS_CONFIG_PATH, PS5STATS_CONFIG_MAX_BYTES, &buf, &len, &err) != 0) {
        if (err == ENOENT) {
            set_reason(err_reason, err_reason_len, "missing");
            return PS5STATS_CFG_MISSING;
        }
        if (err == EFBIG) {
            set_reason(err_reason, err_reason_len, "file > 16 KiB");
            return PS5STATS_CFG_INVALID;
        }
        set_reason(err_reason, err_reason_len, strerror(err));
        return PS5STATS_CFG_INVALID;
    }

    ps5stats_cfg_status_t st = config_parse(buf, len, cfg, err_reason, err_reason_len);
    memset(buf, 0, len);
    free(buf);
    return st;
}

int config_is_title_excluded(const ps5stats_config_t *cfg, const char *title_id) {
    if (!cfg || !title_id || title_id[0] == '\0') {
        return 0;
    }
    for (size_t i = 0; i < cfg->exclude_count; i++) {
        if (strcasecmp(cfg->exclude_titles[i], title_id) == 0) {
            return 1;
        }
    }
    return 0;
}
