#include "collect_saves.h"
#include "collect_meta.h"

#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

typedef struct save_file_spec {
    char *path;
    char kind[32];
} save_file_spec_t;

typedef struct save_title_group {
    char uid[64];
    char title_id[32];
    char last_played_iso[64];
    save_file_spec_t *files;
    size_t file_count;
    size_t file_cap;
} save_title_group_t;

typedef struct save_group_list {
    save_title_group_t *items;
    size_t count;
    size_t cap;
} save_group_list_t;

static int ends_with_ci(const char *s, const char *suf) {
    size_t sl = strlen(s);
    size_t tl = strlen(suf);
    if (sl < tl) return 0;
    return strcasecmp(s + sl - tl, suf) == 0;
}

static int is_skipped_save_name(const char *name) {
    if (!name) return 1;
    if (strstr(name, "sce_bu_") != NULL) return 1;
    if (strncasecmp(name, "_tmp_", 5) == 0) return 1;
    if (strncasecmp(name, "sce_backup", 10) == 0) return 1;
    if (strcmp(name, "savedata_prospero_for_cloud") == 0) return 1;
    return 0;
}

static int is_valid_save_title(const char *name) {
    if (!name || strlen(name) < 9) return 0;
    if (is_skipped_save_name(name)) return 0;
    if (strncasecmp(name, "NPXS", 4) == 0) return 0;
    return (strncasecmp(name, "PPSA", 4) == 0 || strncasecmp(name, "CUSA", 4) == 0);
}

static save_title_group_t *group_get_or_add(save_group_list_t *gl, const char *uid, const char *title_id, const title_registry_t *titles) {
    for (size_t i = 0; i < gl->count; i++) {
        if (strcmp(gl->items[i].uid, uid) == 0 && strcasecmp(gl->items[i].title_id, title_id) == 0) {
            return &gl->items[i];
        }
    }
    if (gl->count == gl->cap) {
        size_t nc = gl->cap ? gl->cap * 2 : 16;
        save_title_group_t *p = (save_title_group_t *)realloc(gl->items, nc * sizeof(*p));
        if (!p) return NULL;
        gl->items = p;
        gl->cap = nc;
    }
    save_title_group_t *g = &gl->items[gl->count++];
    memset(g, 0, sizeof(*g));
    snprintf(g->uid, sizeof(g->uid), "%s", uid);
    snprintf(g->title_id, sizeof(g->title_id), "%s", title_id);
    const char *lp = title_registry_last_played(titles, title_id);
    if (lp && lp[0] != '\0') {
        snprintf(g->last_played_iso, sizeof(g->last_played_iso), "%s", lp);
    }
    return g;
}

static void group_add_file(save_title_group_t *g, const char *path, const char *kind) {
    if (!g || !path || !kind) return;
    if (g->file_count == g->file_cap) {
        size_t nc = g->file_cap ? g->file_cap * 2 : 8;
        save_file_spec_t *p = (save_file_spec_t *)realloc(g->files, nc * sizeof(*p));
        if (!p) return;
        g->files = p;
        g->file_cap = nc;
    }
    save_file_spec_t *f = &g->files[g->file_count];
    f->path = strdup(path);
    if (!f->path) return;
    snprintf(f->kind, sizeof(f->kind), "%s", kind);
    g->file_count++;
}

static void group_list_free(save_group_list_t *gl) {
    for (size_t i = 0; i < gl->count; i++) {
        for (size_t j = 0; j < gl->items[i].file_count; j++) {
            free(gl->items[i].files[j].path);
        }
        free(gl->items[i].files);
    }
    free(gl->items);
    memset(gl, 0, sizeof(*gl));
}

static void scan_title_save_files(
    save_group_list_t *gl,
    const ps5stats_config_t *cfg,
    const title_registry_t *titles,
    const char *uid,
    const char *base_logical,
    int is_meta_dir,
    int allow_bin
) {
    char base_host_buf[PATH_MAX];
    const char *base_host = rootpath(base_logical, base_host_buf, sizeof(base_host_buf));
    DIR *bdir = opendir(base_host);
    if (!bdir) return;

    struct dirent *tde;
    size_t tcnt = 0;
    while ((tde = readdir(bdir)) != NULL && tcnt < 500) {
        if (strcmp(tde->d_name, ".") == 0 || strcmp(tde->d_name, "..") == 0) continue;
        tcnt++;
        if (!is_valid_save_title(tde->d_name)) continue;
        if (config_is_title_excluded(cfg, tde->d_name)) continue;

        char thost[PATH_MAX];
        if (snprintf(thost, sizeof(thost), "%s/%s", base_host, tde->d_name) >= (int)sizeof(thost)) continue;
        struct stat tst;
        if (lstat(thost, &tst) != 0 || !S_ISDIR(tst.st_mode)) continue;

        DIR *fdir = opendir(thost);
        if (!fdir) continue;

        struct dirent *fde;
        size_t fcnt = 0;
        while ((fde = readdir(fdir)) != NULL && fcnt < 500) {
            if (strcmp(fde->d_name, ".") == 0 || strcmp(fde->d_name, "..") == 0) continue;
            fcnt++;
            if (is_skipped_save_name(fde->d_name)) continue;

            const char *kind = NULL;
            if (is_meta_dir) {
                if (ends_with_ci(fde->d_name, ".sfo")) kind = "save_sfo";
                else if (ends_with_ci(fde->d_name, "_icon0.png") || strcasecmp(fde->d_name, "icon0.png") == 0) kind = "save_icon";
            } else {
                if (strncmp(fde->d_name, "sdimg_", 6) == 0) kind = "save_image";
                else if (allow_bin && ends_with_ci(fde->d_name, ".bin")) kind = "save_bin";
            }
            if (!kind) continue;

            char fhost[PATH_MAX];
            if (snprintf(fhost, sizeof(fhost), "%s/%s", thost, fde->d_name) >= (int)sizeof(fhost)) continue;
            struct stat fst;
            if (lstat(fhost, &fst) != 0 || !S_ISREG(fst.st_mode)) continue;

            char flogical[PATH_MAX];
            if (snprintf(flogical, sizeof(flogical), "%s/%s/%s", base_logical, tde->d_name, fde->d_name) >= (int)sizeof(flogical)) {
                continue;
            }
            save_title_group_t *g = group_get_or_add(gl, uid, tde->d_name, titles);
            if (g) {
                group_add_file(g, flogical, kind);
            }
        }
        closedir(fdir);
    }
    closedir(bdir);
}

static int cmp_groups_desc(const void *a, const void *b) {
    const save_title_group_t *ga = (const save_title_group_t *)a;
    const save_title_group_t *gb = (const save_title_group_t *)b;
    int cmp = strcmp(gb->last_played_iso, ga->last_played_iso);
    if (cmp != 0) return cmp;
    return strcmp(ga->title_id, gb->title_id);
}

int collect_saves(
    const ps5stats_config_t *cfg,
    state_cache_t *sc,
    manifest_t *m,
    const title_registry_t *titles,
    ps5stats_error_list_t *errors
) {
    if (!cfg || !cfg->backup_saves) {
        return 0;
    }

    char home_buf[PATH_MAX];
    const char *home_host = rootpath("/user/home", home_buf, sizeof(home_buf));
    DIR *hdir = opendir(home_host);
    if (!hdir) {
        int e = errno;
        error_list_add(errors, "/user/home", strerror(e), e);
        return -1;
    }

    save_group_list_t gl;
    memset(&gl, 0, sizeof(gl));

    struct dirent *ude;
    size_t ucnt = 0;
    while ((ude = readdir(hdir)) != NULL && ucnt < 500) {
        if (strcmp(ude->d_name, ".") == 0 || strcmp(ude->d_name, "..") == 0) continue;
        ucnt++;
        if (is_skipped_save_name(ude->d_name)) continue;

        char uhost[PATH_MAX];
        if (snprintf(uhost, sizeof(uhost), "%s/%s", home_host, ude->d_name) >= (int)sizeof(uhost)) continue;
        struct stat ust;
        if (lstat(uhost, &ust) != 0 || !S_ISDIR(ust.st_mode)) continue;

        const char *uid = ude->d_name;
        char uname[128] = {0};
        collect_read_username(uid, uname, sizeof(uname));
        manifest_add_user(m, uid, uname);

        char dir[PATH_MAX];
        snprintf(dir, sizeof(dir), "/user/home/%s/savedata_prospero", uid);
        scan_title_save_files(&gl, cfg, titles, uid, dir, 0, 0);

        snprintf(dir, sizeof(dir), "/user/home/%s/savedata", uid);
        scan_title_save_files(&gl, cfg, titles, uid, dir, 0, 1);

        snprintf(dir, sizeof(dir), "/user/home/%s/savedata_prospero_meta/user", uid);
        scan_title_save_files(&gl, cfg, titles, uid, dir, 1, 0);

        snprintf(dir, sizeof(dir), "/user/home/%s/savedata_meta/user", uid);
        scan_title_save_files(&gl, cfg, titles, uid, dir, 1, 0);

        snprintf(dir, sizeof(dir), "/user/home/%s/savedata_meta", uid);
        scan_title_save_files(&gl, cfg, titles, uid, dir, 1, 0);
    }
    closedir(hdir);

    if (gl.count > 1) {
        qsort(gl.items, gl.count, sizeof(gl.items[0]), cmp_groups_desc);
    }

    size_t budget_bytes = (cfg->save_budget_mb > 0) ? ((size_t)cfg->save_budget_mb * 1024u * 1024u) : 0;
    int budget_stopped = (budget_bytes == 0);

    for (size_t i = 0; i < gl.count; i++) {
        save_title_group_t *g = &gl.items[i];
        if (budget_stopped || m->stats.quota_exceeded) {
            const char *reason = m->stats.quota_exceeded ? "quota_exceeded" : "save_budget_exceeded";
            manifest_add_skipped(m, g->title_id, reason);
            for (size_t j = 0; j < g->file_count; j++) {
                manifest_add_file(m, g->files[j].path, g->files[j].kind, g->uid, g->title_id,
                                  NULL, NULL, 0, 0, "skipped_budget", reason, NULL);
            }
            continue;
        }

        int title_hit_budget = 0;
        for (size_t j = 0; j < g->file_count; j++) {
            save_file_spec_t *sf = &g->files[j];
            if (title_hit_budget || m->stats.quota_exceeded) {
                manifest_add_file(m, sf->path, sf->kind, g->uid, g->title_id,
                                  NULL, NULL, 0, 0, "skipped_budget", "budget_or_quota", NULL);
                continue;
            }

            long long sz = 0, mt = 0;
            obj_chunk_list_t chunks;
            char err_buf[256] = {0};
            int errnum = 0;
            int rc = objects_ship_file(cfg, sc, sf->path, 1, budget_bytes,
                                       &sz, &mt, &chunks, &m->stats,
                                       err_buf, sizeof(err_buf), &errnum);
            if (rc == OBJ_OK) {
                manifest_add_file(m, sf->path, sf->kind, g->uid, g->title_id,
                                  NULL, NULL, sz, mt, "ok", NULL, &chunks);
            } else if (rc == OBJ_ERR_CHANGED) {
                manifest_add_file(m, sf->path, sf->kind, g->uid, g->title_id,
                                  NULL, NULL, sz, mt, "changed_during_read", "changed_during_read", NULL);
            } else if (rc == OBJ_ERR_BUDGET || rc == OBJ_ERR_QUOTA) {
                title_hit_budget = 1;
                budget_stopped = 1;
                manifest_add_skipped(m, g->title_id, rc == OBJ_ERR_QUOTA ? "quota_exceeded" : "save_budget_exceeded");
                manifest_add_file(m, sf->path, sf->kind, g->uid, g->title_id,
                                  NULL, NULL, sz, mt, "skipped_budget", err_buf, NULL);
            } else {
                error_list_add(errors, sf->path, err_buf, errnum);
                manifest_add_file(m, sf->path, sf->kind, g->uid, g->title_id,
                                  NULL, NULL, sz, mt, "error", err_buf, NULL);
            }
            chunk_list_free(&chunks);
        }
    }

    group_list_free(&gl);
    return 0;
}
