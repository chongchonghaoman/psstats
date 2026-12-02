#include "manifest.h"
#include "net.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef HOST_TEST
#include <ps5/kernel.h>
int sceSystemServiceGetAppIdOfRunningBigApp(void);
#endif

void manifest_init(manifest_t *m, const char *phase) {
    memset(m, 0, sizeof(*m));
    snprintf(m->phase, sizeof(m->phase), "%s", phase ? phase : "meta");
    m->generated_at_unix = (long long)time(NULL);

    uint32_t fw = 0;
#ifdef HOST_TEST
    fw = 0x11600000u;
    m->big_app_running = 0;
#else
    fw = kernel_get_fw_version();
    int ba = sceSystemServiceGetAppIdOfRunningBigApp();
    m->big_app_running = (ba > 0) ? ba : 0;
#endif
    snprintf(m->fw_hex, sizeof(m->fw_hex), "0x%08x", fw);
    snprintf(m->fw, sizeof(m->fw), "%x.%02x", (fw >> 24) & 0xffu, (fw >> 16) & 0xffu);
}

void manifest_free(manifest_t *m) {
    if (!m) return;
    free(m->users);
    for (size_t i = 0; i < m->file_count; i++) {
        free(m->files[i].path);
        free(m->files[i].error);
        chunk_list_free(&m->files[i].chunks);
    }
    free(m->files);
    for (size_t i = 0; i < m->ucp_toc_count; i++) {
        free(m->ucp_tocs[i].entries);
    }
    free(m->ucp_tocs);
    for (size_t i = 0; i < m->skipped_count; i++) {
        free(m->skipped[i].item);
    }
    free(m->skipped);
    memset(m, 0, sizeof(*m));
}

int manifest_add_user(manifest_t *m, const char *uid, const char *name) {
    if (!m || !uid) return -1;
    if (m->user_count == m->user_cap) {
        size_t nc = m->user_cap ? m->user_cap * 2 : 8;
        manifest_user_t *p = (manifest_user_t *)realloc(m->users, nc * sizeof(*p));
        if (!p) return -1;
        m->users = p;
        m->user_cap = nc;
    }
    manifest_user_t *u = &m->users[m->user_count++];
    memset(u, 0, sizeof(*u));
    snprintf(u->uid, sizeof(u->uid), "%s", uid);
    snprintf(u->name, sizeof(u->name), "%s", name ? name : "");
    return 0;
}

manifest_file_t *manifest_add_file(
    manifest_t *m,
    const char *path,
    const char *kind,
    const char *uid,
    const char *title_id,
    const char *npwr,
    const char *entry,
    long long size,
    long long mtime,
    const char *status,
    const char *error,
    const obj_chunk_list_t *chunks
) {
    if (!m || !path || !kind) return NULL;
    if (m->file_count == m->file_cap) {
        size_t nc = m->file_cap ? m->file_cap * 2 : 64;
        manifest_file_t *p = (manifest_file_t *)realloc(m->files, nc * sizeof(*p));
        if (!p) return NULL;
        m->files = p;
        m->file_cap = nc;
    }
    manifest_file_t *f = &m->files[m->file_count];
    memset(f, 0, sizeof(*f));
    f->path = strdup(path);
    if (!f->path) return NULL;
    if (error && error[0] != '\0') {
        f->error = strdup(error);
    }
    snprintf(f->kind, sizeof(f->kind), "%s", kind);
    snprintf(f->uid, sizeof(f->uid), "%s", uid ? uid : "");
    snprintf(f->title_id, sizeof(f->title_id), "%s", title_id ? title_id : "");
    snprintf(f->npwr, sizeof(f->npwr), "%s", npwr ? npwr : "");
    snprintf(f->entry, sizeof(f->entry), "%s", entry ? entry : "");
    f->size = size;
    f->mtime = mtime;
    snprintf(f->status, sizeof(f->status), "%s", status ? status : "ok");
    if (chunks) {
        if (chunk_list_copy(&f->chunks, chunks) != 0) {
            free(f->path);
            free(f->error);
            return NULL;
        }
    } else {
        chunk_list_init(&f->chunks);
    }
    m->file_count++;
    return f;
}

int manifest_add_ucp_toc_entry(manifest_t *m, const char *npwr, const char *name, uint64_t size) {
    if (!m || !npwr || !name) return -1;
    manifest_ucp_toc_t *toc = NULL;
    for (size_t i = 0; i < m->ucp_toc_count; i++) {
        if (strcmp(m->ucp_tocs[i].npwr, npwr) == 0) {
            toc = &m->ucp_tocs[i];
            break;
        }
    }
    if (!toc) {
        if (m->ucp_toc_count == m->ucp_toc_cap) {
            size_t nc = m->ucp_toc_cap ? m->ucp_toc_cap * 2 : 16;
            manifest_ucp_toc_t *p = (manifest_ucp_toc_t *)realloc(m->ucp_tocs, nc * sizeof(*p));
            if (!p) return -1;
            m->ucp_tocs = p;
            m->ucp_toc_cap = nc;
        }
        toc = &m->ucp_tocs[m->ucp_toc_count++];
        memset(toc, 0, sizeof(*toc));
        snprintf(toc->npwr, sizeof(toc->npwr), "%s", npwr);
    }
    if (toc->count == toc->cap) {
        size_t nc = toc->cap ? toc->cap * 2 : 32;
        manifest_ucp_entry_t *p = (manifest_ucp_entry_t *)realloc(toc->entries, nc * sizeof(*p));
        if (!p) return -1;
        toc->entries = p;
        toc->cap = nc;
    }
    manifest_ucp_entry_t *e = &toc->entries[toc->count++];
    snprintf(e->name, sizeof(e->name), "%s", name);
    e->size = size;
    return 0;
}

int manifest_add_skipped(manifest_t *m, const char *item, const char *reason) {
    if (!m || !item) return -1;
    if (m->skipped_count == m->skipped_cap) {
        size_t nc = m->skipped_cap ? m->skipped_cap * 2 : 16;
        manifest_skipped_t *p = (manifest_skipped_t *)realloc(m->skipped, nc * sizeof(*p));
        if (!p) return -1;
        m->skipped = p;
        m->skipped_cap = nc;
    }
    manifest_skipped_t *s = &m->skipped[m->skipped_count];
    s->item = strdup(item);
    if (!s->item) return -1;
    snprintf(s->reason, sizeof(s->reason), "%s", reason ? reason : "");
    m->skipped_count++;
    return 0;
}

int manifest_serialize(const manifest_t *m, json_buf_t *jb) {
    if (!m || !jb) return -1;
    if (jb_init(jb, 65536, 16u * 1024u * 1024u) != 0) {
        return -1;
    }

    jb_putc(jb, '{');
    jb_puts(jb, "\"schema\":");
    jb_str(jb, PS5STATS_SYNC_SCHEMA);
    jb_puts(jb, ",\"phase\":");
    jb_str(jb, m->phase);
    jb_puts(jb, ",\"tool\":");
    jb_str(jb, "ps5stats");
    jb_puts(jb, ",\"version\":");
    jb_str(jb, PS5STATS_VERSION);
    jb_puts(jb, ",\"generated_at_unix\":");
    jb_int(jb, m->generated_at_unix);

    jb_puts(jb, ",\"console\":{\"fw\":");
    jb_str(jb, m->fw);
    jb_puts(jb, ",\"fw_hex\":");
    jb_str(jb, m->fw_hex);
    jb_putc(jb, '}');

    jb_puts(jb, ",\"big_app_running\":");
    jb_int(jb, m->big_app_running);

    jb_puts(jb, ",\"users\":[");
    for (size_t i = 0; i < m->user_count; i++) {
        if (i > 0) jb_putc(jb, ',');
        jb_puts(jb, "{\"uid\":");
        jb_str(jb, m->users[i].uid);
        jb_puts(jb, ",\"name\":");
        jb_str(jb, m->users[i].name);
        jb_putc(jb, '}');
    }
    jb_putc(jb, ']');

    jb_puts(jb, ",\"files\":[");
    for (size_t i = 0; i < m->file_count; i++) {
        const manifest_file_t *f = &m->files[i];
        if (i > 0) jb_putc(jb, ',');
        jb_puts(jb, "{\"path\":");
        jb_str(jb, f->path);
        jb_puts(jb, ",\"kind\":");
        jb_str(jb, f->kind);
        if (f->uid[0] != '\0') {
            jb_puts(jb, ",\"uid\":");
            jb_str(jb, f->uid);
        }
        if (f->title_id[0] != '\0') {
            jb_puts(jb, ",\"title_id\":");
            jb_str(jb, f->title_id);
        }
        if (f->npwr[0] != '\0') {
            jb_puts(jb, ",\"npwr\":");
            jb_str(jb, f->npwr);
        }
        if (f->entry[0] != '\0') {
            jb_puts(jb, ",\"entry\":");
            jb_str(jb, f->entry);
        }
        jb_puts(jb, ",\"size\":");
        jb_int(jb, f->size);
        jb_puts(jb, ",\"mtime\":");
        jb_int(jb, f->mtime);
        jb_puts(jb, ",\"status\":");
        jb_str(jb, f->status);
        if (f->error && f->error[0] != '\0') {
            jb_puts(jb, ",\"error\":");
            jb_str(jb, f->error);
        }
        jb_puts(jb, ",\"chunks\":[");
        for (size_t c = 0; c < f->chunks.count; c++) {
            if (c > 0) jb_putc(jb, ',');
            jb_printf(jb, "{\"h\":\"%s\",\"n\":%zu,\"z\":%d}",
                      f->chunks.items[c].h, f->chunks.items[c].n, f->chunks.items[c].z);
        }
        jb_puts(jb, "]}");
    }
    jb_putc(jb, ']');

    jb_puts(jb, ",\"ucp_toc\":{");
    for (size_t i = 0; i < m->ucp_toc_count; i++) {
        if (i > 0) jb_putc(jb, ',');
        jb_str(jb, m->ucp_tocs[i].npwr);
        jb_puts(jb, ":[");
        for (size_t j = 0; j < m->ucp_tocs[i].count; j++) {
            if (j > 0) jb_putc(jb, ',');
            jb_puts(jb, "{\"name\":");
            jb_str(jb, m->ucp_tocs[i].entries[j].name);
            jb_puts(jb, ",\"size\":");
            jb_uint(jb, (unsigned long long)m->ucp_tocs[i].entries[j].size);
            jb_putc(jb, '}');
        }
        jb_putc(jb, ']');
    }
    jb_putc(jb, '}');

    jb_puts(jb, ",\"skipped\":[");
    for (size_t i = 0; i < m->skipped_count; i++) {
        if (i > 0) jb_putc(jb, ',');
        jb_puts(jb, "{\"item\":");
        jb_str(jb, m->skipped[i].item);
        jb_puts(jb, ",\"reason\":");
        jb_str(jb, m->skipped[i].reason);
        jb_putc(jb, '}');
    }
    jb_putc(jb, ']');

    jb_puts(jb, ",\"stats\":{");
    jb_printf(jb, "\"files\":%zu,\"uploaded_objects\":%llu,\"uploaded_bytes\":%llu,"
                  "\"dedup_hits\":%llu,\"zero_chunks\":%llu,\"quota_exceeded\":%s,\"errors\":%zu",
              m->file_count,
              (unsigned long long)m->stats.uploaded_objects,
              (unsigned long long)m->stats.uploaded_bytes,
              (unsigned long long)m->stats.dedup_hits,
              (unsigned long long)m->stats.zero_chunks,
              m->stats.quota_exceeded ? "true" : "false",
              m->errors_count);
    jb_puts(jb, "}}\n");

    if (jb->oom || jb->truncated) {
        jb_free(jb);
        return -1;
    }
    return 0;
}

static void make_upload_id(char *out, size_t cap) {
    static unsigned long counter = 0;
    counter++;
    uint64_t t = (uint64_t)time(NULL);
    uint64_t mix = (t << 20) ^ (uint64_t)counter ^ (t * 0x9e3779b97f4a7c15ULL);
    snprintf(out, cap, "%016llx", (unsigned long long)mix);
}

static int extract_ingest_games(const char *body, size_t body_len) {
    if (!body || body_len == 0) return -1;
    const char *p = strstr(body, "\"games\"");
    if (!p) return -1;
    p += 7;
    const char *end = body + body_len;
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (p >= end || *p != ':') return -1;
    p++;
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (p >= end || !isdigit((unsigned char)*p)) return -1;
    return atoi(p);
}

int manifest_upload(const ps5stats_config_t *cfg, const manifest_t *m, int *out_ingest_games, char *err_buf, size_t err_cap) {
    if (out_ingest_games) *out_ingest_games = -1;
    if (err_buf && err_cap > 0) err_buf[0] = '\0';

    json_buf_t jb;
    if (manifest_serialize(m, &jb) != 0) {
        snprintf(err_buf, err_cap, "manifest_serialize_failed");
        return -1;
    }

    size_t chunk_bytes = cfg->chunk_bytes;
    if (chunk_bytes < PS5STATS_MIN_CHUNK_BYTES) chunk_bytes = PS5STATS_MIN_CHUNK_BYTES;
    if (chunk_bytes > PS5STATS_MAX_CHUNK_BYTES) chunk_bytes = PS5STATS_MAX_CHUNK_BYTES;

    size_t total_parts = (jb.len <= chunk_bytes) ? 1 : (jb.len + chunk_bytes - 1) / chunk_bytes;
    if (total_parts > 16u) {
        jb_free(&jb);
        snprintf(err_buf, err_cap, "manifest_too_large");
        return -1;
    }

    char upload_id[32];
    make_upload_id(upload_id, sizeof(upload_id));

    for (size_t part = 0; part < total_parts; part++) {
        size_t off = part * chunk_bytes;
        size_t rem = jb.len - off;
        size_t plen = (rem < chunk_bytes) ? rem : chunk_bytes;

        char part_str[16], parts_str[16];
        snprintf(part_str, sizeof(part_str), "%zu", part);
        snprintf(parts_str, sizeof(parts_str), "%zu", total_parts);

        net_header_t hdrs[] = {
            { "Content-Type", "application/json" },
            { "X-PS5-Kind", "sync" },
            { "X-PS5-Upload-Id", upload_id },
            { "X-PS5-Part", part_str },
            { "X-PS5-Parts", parts_str }
        };

        net_request_t req;
        memset(&req, 0, sizeof(req));
        req.method = "POST";
        req.url = cfg->url;
        req.token = cfg->token;
        req.resolve_ip = cfg->resolve_ip;
        req.headers = hdrs;
        req.header_count = 5;
        req.body = jb.data + off;
        req.body_len = plen;
        req.timeout_sec = cfg->timeout_sec;
        req.insecure_tls = cfg->insecure_tls;

        net_response_t resp;
        memset(&resp, 0, sizeof(resp));
        int rc = net_http_request_retry(cfg, &req, &resp);
        int is_last = (part + 1 == total_parts);
        int ok = (rc == 0) &&
                 ((!is_last && (resp.status_code == 202 || resp.status_code == 200)) ||
                  (is_last && (resp.status_code == 200 || resp.status_code == 201)));
        if (!ok) {
            if (resp.status_code > 0) {
                snprintf(err_buf, err_cap, "sync(%s) http_%d", m->phase, resp.status_code);
            } else {
                snprintf(err_buf, err_cap, "sync(%s) %s", m->phase, resp.error);
            }
            net_response_free(&resp);
            jb_free(&jb);
            return -1;
        }
        if (is_last && out_ingest_games) {
            *out_ingest_games = extract_ingest_games(resp.body, resp.body_len);
        }
        net_response_free(&resp);
    }

    ps5stats_log("manifest: uploaded phase=%s bytes=%zu files=%zu", m->phase, jb.len, m->file_count);
    jb_free(&jb);
    return 0;
}
