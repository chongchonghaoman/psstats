#include "httpd.h"
#include "cJSON.h"
#include "cloud_sync.h"
#include "collector.h"
#include "common.h"
#include "json.h"
#include "play_clock.h"
#include "update.h"
#include "tv_assets.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static int send_all(int fd, const void *buf, size_t len) {
    const char *p = (const char *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, p + off, len - off, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static void send_response(int cfd, int status, const char *reason, const char *ctype,
                          const void *body, size_t body_len) {
    char hdr[512];
    int hlen = snprintf(
        hdr, sizeof(hdr),
        "HTTP/1.0 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %llu\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n"
        "\r\n",
        status, reason, ctype, (unsigned long long)body_len);
    if (hlen <= 0 || (size_t)hlen >= sizeof(hdr)) return;
    if (send_all(cfd, hdr, (size_t)hlen) != 0) return;
    if (body && body_len > 0) (void)send_all(cfd, body, body_len);
}

static int loopback_get(int port, const char *path, char *resp, size_t cap) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;

    struct timeval tv = {.tv_sec = 1, .tv_usec = 0};
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((uint16_t)port);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }

    char req[256];
    int rlen = snprintf(req, sizeof(req),
                        "GET %s HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                        path);
    if (rlen <= 0 || (size_t)rlen >= sizeof(req) || send_all(fd, req, (size_t)rlen) != 0) {
        close(fd);
        return -1;
    }

    size_t total = 0;
    while (total + 1 < cap) {
        ssize_t n = recv(fd, resp + total, cap - 1 - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
    }
    resp[total] = '\0';
    close(fd);
    return 0;
}

static void stop_previous_psstats(int port) {
    char buf[1024];
    if (loopback_get(port, "/health", buf, sizeof(buf)) != 0) return;
    if (strstr(buf, "\"app\":\"psstats\"") == NULL) return;
    ps5stats_log("detected previous psstats on port %d, requesting /quit", port);
    (void)loopback_get(port, "/quit", buf, sizeof(buf));
    for (int i = 0; i < 15; i++) {
        struct timespec ts = {.tv_sec = 0, .tv_nsec = 50000000L};
        nanosleep(&ts, NULL);
        if (loopback_get(port, "/health", buf, sizeof(buf)) != 0) break;
    }
}

int tv_httpd_listen(int *out_port) {
    int base_port = PSSTATS_TV_PORT;
#ifdef HOST_TEST
    const char *env_port = getenv("PS5STATS_HTTP_PORT");
    if (env_port && env_port[0] != '\0') {
        int p = atoi(env_port);
        if (p > 0 && p < 65530) base_port = p;
    }
#endif

    stop_previous_psstats(base_port);

    for (int offset = 0; offset < 3; offset++) {
        int port = base_port + offset;
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) return -1;

        int yes = 1;
        (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

        struct sockaddr_in addr;
        memset(&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
        addr.sin_port = htons((uint16_t)port);
        if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
            if (listen(fd, 16) == 0) {
                if (out_port) *out_port = port;
                return fd;
            }
            close(fd);
            return -1;
        }
        close(fd);
    }
    return -1;
}

static int find_header_value(const char *headers, const char *name, char *out, size_t cap) {
    size_t nlen = strlen(name);
    const char *p = headers;
    while (p && *p) {
        const char *eol = strstr(p, "\r\n");
        size_t line_len = eol ? (size_t)(eol - p) : strlen(p);
        if (line_len == 0) break;
        if (line_len > nlen + 1 && strncasecmp(p, name, nlen) == 0 && p[nlen] == ':') {
            const char *v = p + nlen + 1;
            const char *end = p + line_len;
            while (v < end && (*v == ' ' || *v == '\t')) v++;
            size_t vlen = (size_t)(end - v);
            if (vlen >= cap) vlen = cap - 1;
            memcpy(out, v, vlen);
            out[vlen] = '\0';
            return 0;
        }
        p = eol ? (eol + 2) : NULL;
    }
    return -1;
}

static int check_post_origin(const char *headers) {
    char origin[256] = {0}, host[256] = {0};
    if (find_header_value(headers, "Origin", origin, sizeof(origin)) != 0) {
        return 1; /* Direct curl/local client without Origin */
    }
    if (find_header_value(headers, "Host", host, sizeof(host)) != 0) {
        return 0;
    }
    char expected[272];
    snprintf(expected, sizeof(expected), "http://%s", host);
    return strcmp(origin, expected) == 0;
}

static void handle_api_state(int cfd, tv_runtime_t *rt) {
    cloud_sync_status_t st;

    json_buf_t jb;
    if (jb_init(&jb, 8192, 2048u * 1024u) != 0) {
        static const char oom[] = "{\"error\":\"oom\"}\n";
        send_response(cfd, 500, "Internal Server Error", "application/json; charset=utf-8", oom, sizeof(oom) - 1);
        return;
    }

    cloud_sync_lock_state(&st);
    const char *prof = (rt->snap.profile_json && rt->snap.profile_len > 0) ? rt->snap.profile_json : "null";
    size_t prof_len = (rt->snap.profile_json && rt->snap.profile_len > 0) ? rt->snap.profile_len : 4;
    const char *art = (rt->snap.artwork_json && rt->snap.artwork_len > 0) ? rt->snap.artwork_json : "{}";
    size_t art_len = (rt->snap.artwork_json && rt->snap.artwork_len > 0) ? rt->snap.artwork_len : 2;
    int port = rt->port;
    long pid = rt->pid;
    uint32_t fw = rt->fw_version;
    if (rt->ip[0] == '\0' || strcmp(rt->ip, "127.0.0.1") == 0) {
        tv_get_local_ipv4(rt->ip, sizeof(rt->ip));
    }
    char ip[64];
    snprintf(ip, sizeof(ip), "%s", rt->ip);

    jb_puts(&jb, "{\"version\":");
    jb_str(&jb, PSSTATS_TV_VERSION);
    jb_printf(&jb, ",\"owner\":%u,\"scan\":\"%s\",\"unknownTimes\":%d", st.owner,
              rt->snap.scan_status ? rt->snap.scan_status : "no_user", rt->snap.unknown_times);
    jb_printf(&jb, ",\"activity\":\"%s\",\"activityGames\":%d,\"activitySessions\":%d",
              rt->snap.activity_status ? rt->snap.activity_status : "no_user",
              rt->snap.activity_games, rt->snap.activity_sessions);
    jb_puts(&jb, ",\"profile\":");
    jb_raw(&jb, prof, prof_len);
    jb_puts(&jb, ",\"artwork\":");
    jb_raw(&jb, art, art_len);
    pthread_mutex_unlock(&rt->mu);

    jb_puts(&jb, ",\"sync\":{\"state\":");
    jb_str(&jb, st.state);
    jb_puts(&jb, ",\"linked\":");
    jb_bool(&jb, st.linked);
    jb_puts(&jb, ",\"code\":");
    jb_str(&jb, st.code);
    jb_printf(&jb, ",\"expiresIn\":%d,\"lastSyncAt\":%lld,\"lastSyncGames\":%d,\"lastError\":",
              st.expires_in, st.last_sync_at, st.last_sync_games);
    jb_str(&jb, st.last_error);
    if (st.pending_seconds) {
        jb_printf(&jb,",\"review\":{\"titleId\":\"%s\",\"ticket\":\"%s\",\"seconds\":%d,\"sending\":%s}",
            st.pending_id,st.pending_ticket,st.pending_seconds,st.sending_choice ? "true":"false");
    }
    jb_puts(&jb, "},\"system\":{\"ip\":");
    jb_str(&jb, ip);
    jb_printf(&jb, ",\"port\":%d,\"pid\":%ld,\"fw\":\"0x%08x\"}}", port, pid, fw);

    if (jb.oom || jb.truncated) {
        jb_free(&jb);
        static const char oom[] = "{\"error\":\"too_large\"}\n";
        send_response(cfd, 500, "Internal Server Error", "application/json; charset=utf-8", oom, sizeof(oom) - 1);
        return;
    }

    send_response(cfd, 200, "OK", "application/json; charset=utf-8", jb.data, jb.len);
    jb_free(&jb);
}

static int local_update_request(int local, const char *req, int port, int writing) {
    char expected[64],host[128],origin[128],type[128],transfer[32];
    if (!local) return 0;
    snprintf(expected,sizeof(expected),"http://127.0.0.1:%d",port);
    if (find_header_value(req,"Host",host,sizeof(host)) || strcmp(host,expected+7)) return 0;
    if (!writing) return 1;
    return !find_header_value(req,"Origin",origin,sizeof(origin)) && !strcmp(origin,expected) &&
           !find_header_value(req,"Content-Type",type,sizeof(type)) && !strcasecmp(type,"application/json") &&
           find_header_value(req,"Transfer-Encoding",transfer,sizeof(transfer))!=0;
}

static void update_reply(int cfd,int local) {
    char json[384];
    int n=update_status(json,sizeof(json),local);
    if (n>0) send_response(cfd,200,"OK","application/json; charset=utf-8",json,(size_t)n);
}

static void handle_client_with_buf(int cfd, tv_runtime_t *rt, int *quit, char *req, size_t req_cap, int local) {
    struct timeval io_tv = {.tv_sec = 5, .tv_usec = 0};
    (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &io_tv, sizeof(io_tv));
    (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &io_tv, sizeof(io_tv));

    size_t total = 0;
    while (total + 1 < req_cap) {
        ssize_t n = recv(cfd, req + total, req_cap - 1 - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
        req[total] = '\0';
        if (strstr(req, "\r\n\r\n") != NULL || strstr(req, "\n\n") != NULL) break;
    }
    req[total] = '\0';

    char method[16] = {0};
    char path[256] = {0};
    if (sscanf(req, "%15s %255s", method, path) != 2) {
        static const char bad[] = "400 Bad Request\n";
        send_response(cfd, 400, "Bad Request", "text/plain; charset=utf-8", bad, sizeof(bad) - 1);
        return;
    }
    char *q = strchr(path, '?');
    if (q) *q = '\0';

    if (strcmp(method, "GET") == 0) {
        if (strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) {
            send_response(cfd, 200, "OK", "text/html; charset=utf-8", tv_index_html, tv_index_html_len);
        } else if (strcmp(path, "/app.css") == 0) {
            send_response(cfd, 200, "OK", "text/css; charset=utf-8", tv_app_css, tv_app_css_len);
        } else if (strcmp(path, "/app.js") == 0) {
            send_response(cfd, 200, "OK", "application/javascript; charset=utf-8", tv_app_js, tv_app_js_len);
        } else if (strcmp(path, "/icon.png") == 0) {
            send_response(cfd, 200, "OK", "image/png", tv_icon_192_png, tv_icon_192_png_len);
        } else if (strcmp(path,"/api/update")==0) {
            update_reply(cfd,local_update_request(local,req,rt->port,0));
        } else if (strcmp(path, "/api/state") == 0) {
            handle_api_state(cfd, rt);
        } else if (strncmp(path, "/api/cover/", 11) == 0) {
            const char *tid = path + 11;
            uint8_t *img = NULL;
            size_t ilen = 0;
            /* Copy the binding under the snapshot lock, release it before disk I/O. */
            char npwr[16] = {0};
            pthread_mutex_lock(&rt->mu);
            for (size_t i = 0; i < rt->snap.cover_binding_count; i++) {
                const tv_cover_binding_t *ref = &rt->snap.cover_bindings[i];
                if (strcasecmp(tid, ref->title_id) == 0) {
                    memcpy(npwr, ref->npwr, sizeof(npwr));
                    break;
                }
            }
            pthread_mutex_unlock(&rt->mu);
            if (collector_read_cover(tid, npwr, &img, &ilen) == 0 && img) {
                send_response(cfd, 200, "OK", "image/png", img, ilen);
                free(img);
            } else {
                static const char nf[] = "404 Not Found\n";
                send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
            }
        } else if (strcmp(path, "/health") == 0) {
            cloud_sync_status_t st;
            char health[1024];
            cloud_sync_lock_state(&st);
            const char *scan = rt->snap.scan_status ? rt->snap.scan_status : "no_user";
            const char *activity = rt->snap.activity_status ? rt->snap.activity_status : "no_user";
            const char *app_db = rt->snap.app_db_mode ? rt->snap.app_db_mode : "unknown";
            const char *log_db = rt->snap.log_db_mode ? rt->snap.log_db_mode : "unknown";
            int recovered = rt->snap.activity_games, sessions = rt->snap.activity_sessions;
            int library = rt->snap.library_count, unknown = rt->snap.unknown_times;
            int port = rt->port, games = rt->snap.games_count, tgames = rt->snap.trophy_games_count;
            int trc = rt->tile_rc, brc = rt->browser_rc;
            int clock_health = play_clock_health();
            long pid = rt->pid;
            uint32_t fw = rt->fw_version;
            long long up = (long long)(time(NULL) - rt->started_at);
            char ip[64];
            snprintf(ip, sizeof(ip), "%s", rt->ip);
            pthread_mutex_unlock(&rt->mu);
            if (up < 0) up = 0;
            int n = snprintf(
                health, sizeof(health),
                "{\"app\":\"psstats\",\"stage\":2,\"version\":\"%s\",\"build\":%u,"
                "\"port\":%d,\"ip\":\"%s\",\"pid\":%ld,\"fw\":\"0x%08x\","
                "\"games\":%d,\"trophy_games\":%d,\"linked\":%s,"
                "\"owner\":%u,\"scan\":\"%s\",\"library\":%d,\"unknown_times\":%d,\"last_sync\":%lld,"
                "\"activity\":\"%s\",\"app_db\":\"%s\",\"log_db\":\"%s\","
                "\"activity_games\":%d,\"activity_sessions\":%d,"
                "\"tile_rc\":%d,\"browser_rc\":%d,\"clock_health\":%d,"
                "\"clock_unsaved\":%s,\"sync_pending\":%s,\"uptime_sec\":%lld}\n",
                PSSTATS_TV_VERSION, (unsigned)PSSTATS_TV_BUILD, port, ip, pid, fw, games, tgames,
                st.linked ? "true" : "false", st.owner, scan, library, unknown, st.last_sync_at,
                activity, app_db, log_db, recovered, sessions, trc, brc, clock_health,
                st.clock_unsaved?"true":"false",st.sync_pending?"true":"false",up);
            if (n > 0 && (size_t)n < sizeof(health)) {
                send_response(cfd, 200, "OK", "application/json; charset=utf-8", health, (size_t)n);
            }
        } else if (strcmp(path, "/log") == 0) {
            char *lbuf = (char *)malloc(MAX_LOG_BYTES);
            if (lbuf) {
                size_t len = tv_log_copy(lbuf, MAX_LOG_BYTES);
                send_response(cfd, 200, "OK", "text/plain; charset=utf-8", lbuf, len);
                free(lbuf);
            }
        } else if (strcmp(path, "/quit") == 0) {
            static const char bye[] = "{\"ok\":true,\"stopping\":true}\n";
            send_response(cfd, 200, "OK", "application/json; charset=utf-8", bye, sizeof(bye) - 1);
            ps5stats_log("received /quit, stopping server");
            rt->stop_requested = 1;
            *quit = 1;
        } else {
            static const char nf[] = "404 Not Found\n";
            send_response(cfd, 404, "Not Found", "text/plain; charset=utf-8", nf, sizeof(nf) - 1);
        }
        return;
    }

    if (strcmp(method, "POST") == 0) {
        /* A stale tab may get a very fast 409. Consume the small action
           body even if it arrived in a second packet, or closing the socket
           with unread bytes can reset the response before the TV sees it. */
        char size_text[24] = {0};
        const char *end = strstr(req, "\r\n\r\n");
        if (!end) return;
        if (find_header_value(req, "Content-Length", size_text, sizeof(size_text)) == 0) {
            if (!*size_text || strspn(size_text, "0123456789") != strlen(size_text)) return;
            size_t length = strtoul(size_text, NULL, 10);
            size_t header = (size_t)(end - req) + 4;
            if (length > req_cap - header - 1) return;
            while (total < header + length) {
                ssize_t n = recv(cfd, req + total, header + length - total, 0);
                if (n <= 0) return;
                total += (size_t)n;
            }
            req[total] = '\0';
        }
        if (!check_post_origin(req)) {
            static const char forb[] = "{\"ok\":false,\"error\":\"forbidden\"}\n";
            send_response(cfd, 403, "Forbidden", "application/json; charset=utf-8", forb, sizeof(forb) - 1);
            return;
        }
        if (strcmp(path,"/api/update")==0) {
            if (!local_update_request(local,req,rt->port,1)) {
                send_response(cfd,403,"Forbidden","application/json","{}",2);
                return;
            }
            const char *body=end+4;
            size_t len=total-(size_t)(body-req);
            const char *choice=NULL;
            if (size_text[0] && len==strtoul(size_text,NULL,10) && len==strlen(body)) {
                if (!strcmp(body,"{\"mode\":\"auto\"}")) choice="auto";
                if (!strcmp(body,"{\"mode\":\"notify\"}")) choice="notify";
                if (!strcmp(body,"{\"mode\":\"off\"}")) choice="off";
            }
            if (!choice) send_response(cfd,400,"Bad Request","application/json","{}",2);
            else if (update_mode(choice)) send_response(cfd,503,"Unavailable","application/json","{}",2);
            else update_reply(cfd,1);
            return;
        }
        char generation[16] = {0};
        find_header_value(req, "X-PSStats-Owner", generation, sizeof(generation));
        unsigned owner = (unsigned)strtoul(generation, NULL, 10);
        static const char changed[] = "{\"ok\":false,\"error\":\"player_changed\"}\n";
        if (strcmp(path, "/api/pair/start") == 0) {
            char code[16] = {0}, err[160] = {0};
            int exp = 0;
            if (cloud_sync_start_pairing(owner, code, &exp, err) == 0) {
                char resp[256];
                int n = snprintf(resp, sizeof(resp), "{\"ok\":true,\"code\":\"%s\",\"expiresIn\":%d}\n", code, exp);
                send_response(cfd, 200, "OK", "application/json; charset=utf-8", resp, (size_t)n);
            } else if (!strcmp(err, "player_changed")) {
                send_response(cfd, 409, "Conflict", "application/json; charset=utf-8", changed, sizeof(changed) - 1);
            } else {
                cJSON *obj = cJSON_CreateObject();
                cJSON_AddBoolToObject(obj, "ok", 0);
                cJSON_AddStringToObject(obj, "error", err[0] ? err : "pair_start_failed");
                char *txt = cJSON_PrintUnformatted(obj);
                cJSON_Delete(obj);
                if (txt) {
                    send_response(cfd, 502, "Bad Gateway", "application/json; charset=utf-8", txt, strlen(txt));
                    cJSON_free(txt);
                }
            }
        } else if (strcmp(path, "/api/pair/unlink") == 0) {
            if (cloud_sync_unlink(owner) != 0) {
                send_response(cfd, 409, "Conflict", "application/json; charset=utf-8", changed, sizeof(changed) - 1);
                return;
            }
            static const char ok[] = "{\"ok\":true}\n";
            send_response(cfd, 200, "OK", "application/json; charset=utf-8", ok, sizeof(ok) - 1);
        } else if (!strcmp(path,"/api/review")) {
            char ticket[48]={0},sec[24]={0};
            find_header_value(req,"X-PSStats-Review",ticket,sizeof(ticket));
            find_header_value(req,"X-PSStats-Seconds",sec,sizeof(sec));
            if (!sec[0] || strlen(sec)>10 || strspn(sec,"0123456789")!=strlen(sec) ||
                strtoul(sec,NULL,10)>1000000000u || cloud_sync_confirm(owner,ticket,atoi(sec))) {
                send_response(cfd,409,"Conflict","application/json; charset=utf-8",changed,sizeof(changed)-1);
                return;
            }
            static const char ok[]="{\"ok\":true}\n";
            send_response(cfd,200,"OK","application/json; charset=utf-8",ok,sizeof(ok)-1);
        } else if (!strcmp(path, "/api/sync") || !strcmp(path, "/api/sync/untimed") || !strcmp(path, "/api/rescan")) {
            /* Old cached TV pages get the same non-destructive merge. */
            int mode = !strcmp(path, "/api/rescan") ? SCAN_LOCAL : SYNC_NORMAL;
            int gcnt = cloud_sync_rescan(owner, mode);
            if (gcnt < 0) {
                static const char blocked[] = "{\"ok\":false,\"error\":\"scan_or_owner_changed\"}\n";
                send_response(cfd, 409, "Conflict", "application/json; charset=utf-8", blocked, sizeof(blocked) - 1);
                return;
            }
            char resp[64];
            int n = snprintf(resp, sizeof(resp), "{\"ok\":true,\"games\":%d}\n", gcnt);
            send_response(cfd, 200, "OK", "application/json; charset=utf-8", resp, (size_t)n);
        } else {
            static const char nf[] = "{\"ok\":false,\"error\":\"not_found\"}\n";
            send_response(cfd, 404, "Not Found", "application/json; charset=utf-8", nf, sizeof(nf) - 1);
        }
        return;
    }

    static const char ma[] = "405 Method Not Allowed\n";
    send_response(cfd, 405, "Method Not Allowed", "text/plain; charset=utf-8", ma, sizeof(ma) - 1);
}

static void handle_client(int cfd, tv_runtime_t *rt, int *quit, int local) {
    enum { HTTP_REQ_CAP = 4096 };
    char *req = (char *)malloc(HTTP_REQ_CAP);
    if (!req) return;
    handle_client_with_buf(cfd, rt, quit, req, HTTP_REQ_CAP,local);
    free(req);
}

static int is_transient_accept_err(int err) {
    switch (err) {
    case EINTR:
    case EAGAIN:
#if defined(EWOULDBLOCK) && EWOULDBLOCK != EAGAIN
    case EWOULDBLOCK:
#endif
    case ECONNABORTED:
    case ECONNRESET:
    case ENETDOWN:
    case ENOPROTOOPT:
    case EHOSTDOWN:
    case EHOSTUNREACH:
    case EOPNOTSUPP:
    case ENETUNREACH:
#ifdef EPROTO
    case EPROTO:
#endif
#ifdef ENONET
    case ENONET:
#endif
        return 1;
    default:
        return 0;
    }
}

void *tv_httpd_thread(void *arg) {
    tv_runtime_t *rt = (tv_runtime_t *)arg;
    if (!rt || rt->listen_fd < 0) return NULL;

    int quit = 0;
    int transient_logged = 0;

    while (!quit && !rt->stop_requested) {
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(rt->listen_fd, &rfds);
        struct timeval tv = {.tv_sec = 1, .tv_usec = 0};
        int sel = select(rt->listen_fd + 1, &rfds, NULL, NULL, &tv);
        if (sel < 0) {
            if (errno == EINTR) continue;
            ps5stats_log("httpd: select failed errno=%d (%s)", errno, strerror(errno));
            break;
        }
        if (sel == 0) continue;

        struct sockaddr_in peer;
        socklen_t plen = sizeof(peer);
        int cfd = accept(rt->listen_fd, (struct sockaddr *)&peer, &plen);
        if (cfd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
            if (is_transient_accept_err(errno)) {
                if (!transient_logged) {
                    ps5stats_log("httpd: transient accept errno=%d (%s)", errno, strerror(errno));
                    transient_logged = 1;
                }
                const struct timespec pause_ts = {0, 10000000};
                nanosleep(&pause_ts, NULL);
                continue;
            }
            ps5stats_log("httpd: accept failed errno=%d (%s)", errno, strerror(errno));
            break;
        }
        transient_logged = 0;
        int local=plen==sizeof(peer) && peer.sin_family==AF_INET && peer.sin_addr.s_addr==htonl(INADDR_LOOPBACK);
        handle_client(cfd, rt, &quit,local);
        close(cfd);
    }

    if (!quit && !rt->stop_requested) {
        ps5stats_log("httpd: server loop exited unexpectedly");
    }
    rt->stop_requested = 1;
    close(rt->listen_fd);
    rt->listen_fd = -1;
    return NULL;
}
