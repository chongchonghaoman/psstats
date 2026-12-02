#include "player_playtime.h"
#include "collect_db.h"
#include "common.h"
#include "sqlite3.h"
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

#define PLAY_DB "/system_data/priv/mms/app.db"
#define MAX_GAMES 500
#define MAX_SCAN_ROWS 30000
#define MAX_JSON (256u * 1024u)

int player_playtime_user(char out[9]) {
    char root[PATH_MAX], found[9] = "";
    const char *path = rootpath("/user/home", root, sizeof root);
    DIR *dir = opendir(path);
    if (!dir) return -1;
    int result = -1;
    for (int scanned = 0; scanned <= 500; scanned++) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) {
            if (!errno && found[0]) result = 0;
            break;
        }
        const char *name = entry->d_name;
        if (strlen(name) != 8 || strspn(name, "0123456789abcdefABCDEF") != 8) continue;
        char child[PATH_MAX];
        int n = snprintf(child, sizeof child, "%s/%s", path, name);
        struct stat st;
        if (n < 0 || (size_t)n >= sizeof child || lstat(child, &st) != 0 || S_ISLNK(st.st_mode)) break;
        if (!S_ISDIR(st.st_mode)) continue;
        if (found[0]) { result = -2; break; }
        memcpy(found, name, sizeof found);
    }
    if (closedir(dir) != 0) return -1;
    if (result == 0 && out) memcpy(out, found, sizeof found);
    return result;
}

static int title_id(const char *id) {
    static const char *const prefixes[] = {"PPSA", "CUSA", "PPCS", "PCAS", "PLAS", "PCJS", "PLJS"};
    size_t length = id ? strlen(id) : 0;
    if ((length != 9 && length != 12) || strspn(id + 4, "0123456789") != 5) return 0;
    if (length == 12 && (id[9] != '_' || strspn(id + 10, "0123456789") != 2)) return 0;
    for (size_t i = 0; i < sizeof prefixes / sizeof *prefixes; i++) {
        if (!strncmp(id, prefixes[i], 4)) return 1;
    }
    return 0;
}

static int game_name(const char *name, size_t bytes) {
    static const char *const apps[] = {
        "ProsperoStore", "Prospero Store", "YouTube", "YouTube TV", "YouTube Music", "Y2JB",
        "Y2JB Autoloader", "PlayStation Plus", "PlayStation Store", "Netflix", "Spotify", "Media Gallery"
    };
    if (!name || !bytes || bytes > 512 || strlen(name) != bytes) return 0;
    while (bytes && isspace((unsigned char)*name)) { name++; bytes--; }
    while (bytes && isspace((unsigned char)name[bytes-1])) bytes--;
    if (!bytes) return 0;
    char trimmed[513];
    memcpy(trimmed, name, bytes);
    trimmed[bytes] = 0;
    for (size_t i = 0; i < sizeof apps / sizeof *apps; i++) {
        if (!strcasecmp(trimmed, apps[i])) return 0;
    }
    for (size_t i = 0; i < bytes; i++) {
        trimmed[i] = (char)toupper((unsigned char)trimmed[i]);
    }
    if (title_id(trimmed) || (bytes == 12 && !strncmp(trimmed, "NPWR", 4) && trimmed[9] == '_' &&
        strspn(trimmed + 4, "0123456789") == 5 && strspn(trimmed + 10, "0123456789") == 2)) return 0;
    return 1;
}

static sqlite3_stmt *playtime_rows(sqlite3 *db, const char *user) {
    /* Only identifiers from this fixed list or the verified local user occur in SQL. */
    const char *dates[] = {"NULL", "NULL", "NULL"};
    static const char *const optional[] = {"lastPlayedDateOnConsole", "lastPlayedDate", "lastAccessTime"};
    char sql[640];
    snprintf(sql, sizeof sql, "PRAGMA table_info(\"tbl_iconinfo_%s\")", user);
    sqlite3_stmt *columns = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &columns, NULL) != SQLITE_OK) return NULL;
    int rc;
    while ((rc = sqlite3_step(columns)) == SQLITE_ROW) {
        const char *field = (const char *)sqlite3_column_text(columns, 1);
        for (size_t i = 0; field && i < sizeof optional / sizeof *optional; i++) {
            if (!strcasecmp(field, optional[i])) dates[i] = optional[i];
        }
    }
    sqlite3_finalize(columns);
    if (rc != SQLITE_DONE) return NULL;
    /* The three date columns vary by system version. SQLite converts an
     * available console timestamp to UTC, including explicit offsets. */
    snprintf(sql, sizeof sql,
             "SELECT titleId,titleName,playedTimeOnConsole,"
             "coalesce(strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                      "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto'),"
                      "strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ',%s,'auto')) "
             "FROM \"tbl_iconinfo_%s\" ORDER BY titleId LIMIT %d",
             dates[0], dates[1], dates[2], user, MAX_SCAN_ROWS + 1);
    sqlite3_stmt *rows = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &rows, NULL) != SQLITE_OK) return NULL;
    return rows;
}

static int append_games(sqlite3_stmt *rows, json_buf_t *document) {
    int scanned = 0, count = 0, rc;
    char previous[13] = "";
    while ((rc = sqlite3_step(rows)) == SQLITE_ROW) {
        if (++scanned > MAX_SCAN_ROWS) return -1;
        const char *id = (const char *)sqlite3_column_text(rows, 0);
        const char *name = (const char *)sqlite3_column_text(rows, 1);
        sqlite3_int64 seconds = sqlite3_column_int64(rows, 2);
        if (!title_id(id) || (size_t)sqlite3_column_bytes(rows, 0) != strlen(id) ||
            !game_name(name, (size_t)sqlite3_column_bytes(rows, 1)) ||
            sqlite3_column_type(rows, 2) != SQLITE_INTEGER || seconds < 0 || seconds > 1000000000) continue;
        if (count >= MAX_GAMES || !strcmp(previous, id)) return -1;
        memcpy(previous, id, strlen(id) + 1);
        if (count++) jb_putc(document, ',');
        jb_puts(document, "{\"titleId\":");
        jb_str(document, id);
        jb_puts(document, ",\"name\":");
        jb_str(document, name);
        jb_puts(document, ",\"platform\":");
        jb_str(document, !strncmp(id, "CUSA", 4) ? "ps4" : "ps5");
        jb_printf(document, ",\"playtimeSec\":%lld", (long long)seconds);
        const char *date = (const char *)sqlite3_column_text(rows, 3);
        if (date && strlen(date) == 24) {
            jb_puts(document, ",\"lastPlayed\":");
            jb_str(document, date);
        }
        jb_putc(document, '}');
        if (document->oom || document->truncated) return -1;
    }
    return rc == SQLITE_DONE && count > 0 ? 0 : -1;
}

int player_playtime_capture(char local_user[9], json_buf_t *document, time_t captured_at) {
    char user[9], host[PATH_MAX], timestamp[32];
    struct tm *utc = gmtime(&captured_at);
    if (!utc || !document || !strftime(timestamp, sizeof timestamp, "%Y-%m-%dT%H:%M:%S.000Z", utc)) return -1;
    int result = player_playtime_user(user);
    if (result) return result;
    const char *path = rootpath(PLAY_DB, host, sizeof host);
    sqlite3 *db = NULL;
    sqlite3_stmt *rows = NULL;
    result = -1;
    if (ps5stats_open_readonly_db(path, &db) != SQLITE_OK) goto done;
    rows = playtime_rows(db, user);
    if (!rows || jb_init(document, 4096, MAX_JSON) != 0) goto done;
    jb_puts(document, "{\"schema\":\"ps5stats.playtime/1\",\"capturedAt\":");
    jb_str(document, timestamp);
    jb_puts(document, ",\"games\":[");
    result = append_games(rows, document);
    jb_puts(document, "]}");
    if (document->oom || document->truncated) result = -1;
    if (result != 0) jb_free(document);
    else if (local_user) memcpy(local_user, user, sizeof user);
done:
    sqlite3_finalize(rows);
    if (db) sqlite3_close(db);
    return result;
}
