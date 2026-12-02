const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400 * 1000;
const RTC_UNIX_EPOCH_US = 62135596800000000n;
const MIN_RTC_US = 50000000000000000n;
const MAX_RTC_US = 70000000000000000n;

export function parseDateMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val !== "string") {
    return null;
  }
  const s = val.trim();
  if (!s) return null;
  // SQLite DATETIME strings like "2026-11-26 13:48:25.000" have no tz suffix; treat as UTC.
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? s.replace(" ", "T") + "Z" : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function rtcSessionIdToMs(sessionId) {
  if (sessionId === null || sessionId === undefined) return null;
  const s = String(sessionId).trim();
  if (!/^\d{15,20}$/.test(s)) return null;
  try {
    const tick = BigInt(s);
    if (tick < MIN_RTC_US || tick > MAX_RTC_US) return null;
    const ms = Number((tick - RTC_UNIX_EPOCH_US) / 1000n);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

export function formatShanghaiDate(utcMs) {
  const d = new Date(utcMs + SHANGHAI_OFFSET_MS);
  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function shanghaiDayStartUtcMs(utcMs) {
  const shifted = utcMs + SHANGHAI_OFFSET_MS;
  const dayIndex = Math.floor(shifted / DAY_MS);
  return dayIndex * DAY_MS - SHANGHAI_OFFSET_MS;
}

export function isGameTitleId(titleId) {
  if (typeof titleId !== "string") return false;
  if (titleId.startsWith("NPXS") || titleId.startsWith("PSUP")) return false;
  return /^(PPSA|CUSA)[A-Z0-9]+$/i.test(titleId);
}

export function extractAppDbGames(appDbJson) {
  const games = new Map();
  const warnings = [];
  if (!appDbJson || typeof appDbJson !== "object") {
    return { games, warnings: ["app_db: missing or invalid json"] };
  }

  const tables = appDbJson.tables && typeof appDbJson.tables === "object" ? appDbJson.tables : appDbJson;

  const ensureGame = (titleId) => {
    let g = games.get(titleId);
    if (!g) {
      g = {
        titleId,
        titleName: null,
        platform: titleId.startsWith("CUSA") ? "ps4" : "ps5",
        playedTimeOnConsoleSec: 0,
        lastPlayedMs: null,
      };
      games.set(titleId, g);
    }
    return g;
  };

  for (const [tableName, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows)) continue;
    if (tableName === "tbl_contentinfo") {
      for (const row of rows) {
        const titleId = row?.titleId;
        if (!isGameTitleId(titleId)) continue;
        const g = ensureGame(titleId);
        if (!g.titleName && typeof row.titleName === "string" && row.titleName.trim()) {
          g.titleName = row.titleName.trim();
        }
        const accessMs = parseDateMs(row.lastAccessTime);
        if (accessMs && (!g.lastPlayedMs || accessMs > g.lastPlayedMs)) {
          g.lastPlayedMs = accessMs;
        }
      }
    } else if (tableName.startsWith("tbl_iconinfo")) {
      for (const row of rows) {
        const titleId = row?.titleId;
        if (!isGameTitleId(titleId)) continue;
        const g = ensureGame(titleId);
        if (typeof row.titleName === "string" && row.titleName.trim()) {
          g.titleName = row.titleName.trim();
        }
        // PS5 app.db tbl_iconinfo_*.playedTimeOnConsole is stored in integer seconds
        // (verified against sl2_log.db ApplicationSessionEnd fgTime / wall-clock deltas).
        const played = Number(row.playedTimeOnConsole);
        if (Number.isFinite(played) && played > 0) {
          g.playedTimeOnConsoleSec = Math.max(g.playedTimeOnConsoleSec, Math.round(played));
        }
        const lpMs =
          parseDateMs(row.lastPlayedDateOnConsole) ??
          parseDateMs(row.lastPlayedDate) ??
          parseDateMs(row.lastAccessTime);
        if (lpMs && (!g.lastPlayedMs || lpMs > g.lastPlayedMs)) {
          g.lastPlayedMs = lpMs;
        }
      }
    } else if (tableName.startsWith("tbl_concepticoninfo")) {
      for (const row of rows) {
        const titleId = row?.primaryTitleId;
        if (!isGameTitleId(titleId)) continue;
        const g = ensureGame(titleId);
        if (!g.titleName && typeof row.primaryTitleName === "string" && row.primaryTitleName.trim()) {
          g.titleName = row.primaryTitleName.trim();
        }
      }
    }
  }

  return { games, warnings };
}

const END_PRIORITY = {
  ApplicationSessionEnd: 3,
  ApplicationSessionEndBi: 2,
  ApplicationSessionCrash: 1,
};

function extractFgTimeSec(logObj) {
  if (!logObj || typeof logObj !== "object") return null;
  if (typeof logObj.totalFgTime === "number" && Number.isFinite(logObj.totalFgTime)) {
    return logObj.totalFgTime;
  }
  if (Array.isArray(logObj.fgTime) && typeof logObj.fgTime[0] === "number" && Number.isFinite(logObj.fgTime[0])) {
    return logObj.fgTime[0];
  }
  if (typeof logObj.fgTime === "number" && Number.isFinite(logObj.fgTime)) {
    return logObj.fgTime;
  }
  return null;
}

export function parseSessions(sessionsJson, nowMs = Date.now()) {
  const warnings = [];
  const rows = Array.isArray(sessionsJson)
    ? sessionsJson
    : Array.isArray(sessionsJson?.rows)
      ? sessionsJson.rows
      : null;

  if (!rows) {
    return { byTitle: new Map(), warnings: ["sessions: missing or invalid rows"] };
  }

  const pairMap = new Map();
  let badLogCount = 0;

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const eventId = row.event_id;
    let logObj = row.log;
    if (typeof logObj === "string") {
      try {
        logObj = JSON.parse(logObj);
      } catch {
        badLogCount++;
        continue;
      }
    }
    if (!logObj || typeof logObj !== "object") continue;

    const category = logObj.appCategoryType;
    if (typeof category !== "string" || !/game/i.test(category)) {
      continue;
    }

    const titleId = logObj.appTitleId;
    if (!titleId || typeof titleId !== "string" || titleId.startsWith("NPXS")) {
      continue;
    }

    const sessionId = logObj.appSessionId;
    if (sessionId === null || sessionId === undefined || sessionId === "") {
      continue;
    }

    const key = `${titleId}:${String(sessionId)}`;
    let entry = pairMap.get(key);
    if (!entry) {
      entry = {
        titleId,
        sessionId: String(sessionId),
        startMs: null,
        endMs: null,
        endEvent: null,
        endPriority: 0,
        fgTimeSec: null,
        crash: false,
      };
      pairMap.set(key, entry);
    }

    const createdMs = parseDateMs(row.created_date);
    if (eventId === "ApplicationSessionStart") {
      if (createdMs !== null) {
        entry.startMs = entry.startMs === null ? createdMs : Math.min(entry.startMs, createdMs);
      }
    } else if (END_PRIORITY[eventId]) {
      const prio = END_PRIORITY[eventId];
      const fg = extractFgTimeSec(logObj);
      if (eventId === "ApplicationSessionCrash") {
        entry.crash = true;
      }
      if (prio > entry.endPriority || (prio === entry.endPriority && createdMs !== null && (entry.endMs === null || createdMs > entry.endMs))) {
        entry.endPriority = prio;
        entry.endEvent = eventId;
        if (createdMs !== null) entry.endMs = createdMs;
        if (fg !== null) entry.fgTimeSec = fg;
      } else if (entry.fgTimeSec === null && fg !== null) {
        entry.fgTimeSec = fg;
      }
    }
  }

  if (badLogCount > 0) {
    warnings.push(`sessions: skipped ${badLogCount} rows with invalid log json`);
  }

  const byTitle = new Map();
  const todayStartMs = shanghaiDayStartUtcMs(nowMs);
  const windowStartMs = todayStartMs - 89 * DAY_MS;

  for (const entry of pairMap.values()) {
    if (entry.endMs === null) {
      continue;
    }
    let startMs = entry.startMs ?? rtcSessionIdToMs(entry.sessionId);
    if (startMs === null) {
      continue;
    }

    const wallSec = Math.round((entry.endMs - startMs) / 1000);
    let durationSec = null;
    if (
      entry.fgTimeSec !== null &&
      entry.fgTimeSec > 0 &&
      entry.fgTimeSec <= 86400 &&
      (wallSec <= 0 || entry.fgTimeSec <= wallSec + 300)
    ) {
      durationSec = Math.round(entry.fgTimeSec);
    } else {
      durationSec = wallSec;
    }

    if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 86400) {
      continue;
    }
    if (startMs >= entry.endMs) {
      startMs = entry.endMs - durationSec * 1000;
    }

    let tData = byTitle.get(entry.titleId);
    if (!tData) {
      tData = {
        sessions: [],
        dailyMap: new Map(),
        lastPlayedMs: null,
        totalSessionSec: 0,
      };
      byTitle.set(entry.titleId, tData);
    }

    tData.sessions.push({
      startMs,
      endMs: entry.endMs,
      start: new Date(startMs).toISOString(),
      end: new Date(entry.endMs).toISOString(),
      durationSec,
      event: entry.endEvent,
      crash: entry.crash,
    });
    tData.totalSessionSec += durationSec;
    if (!tData.lastPlayedMs || entry.endMs > tData.lastPlayedMs) {
      tData.lastPlayedMs = entry.endMs;
    }

    // Attribute duration to Asia/Shanghai day(s), splitting across midnight if needed.
    const spanMs = entry.endMs - startMs;
    let cursorMs = startMs;
    let remainingSec = durationSec;
    while (cursorMs < entry.endMs && remainingSec > 0) {
      const dayStart = shanghaiDayStartUtcMs(cursorMs);
      const nextDayStart = dayStart + DAY_MS;
      const segEnd = Math.min(entry.endMs, nextDayStart);
      let segSec;
      if (segEnd >= entry.endMs || spanMs <= 0) {
        segSec = remainingSec;
      } else {
        segSec = Math.round((durationSec * (segEnd - cursorMs)) / spanMs);
        segSec = Math.min(remainingSec, Math.max(0, segSec));
      }
      if (segSec > 0 && dayStart >= windowStartMs && dayStart <= todayStartMs) {
        const dateKey = formatShanghaiDate(dayStart);
        tData.dailyMap.set(dateKey, (tData.dailyMap.get(dateKey) || 0) + segSec);
      }
      remainingSec -= segSec;
      cursorMs = nextDayStart;
    }
  }

  // Sort sessions newest first, cap at 200, and materialize 90-day array
  const dateKeys90 = [];
  for (let i = 0; i < 90; i++) {
    dateKeys90.push(formatShanghaiDate(windowStartMs + i * DAY_MS));
  }

  const out = new Map();
  for (const [titleId, tData] of byTitle.entries()) {
    tData.sessions.sort((a, b) => b.endMs - a.endMs || b.startMs - a.startMs);
    const trimmedSessions = tData.sessions.slice(0, 200).map(({ start, end, durationSec, event, crash }) => ({
      start,
      end,
      durationSec,
      event,
      crash,
    }));
    const dailyTotals = dateKeys90.map((date) => ({
      date,
      seconds: tData.dailyMap.get(date) || 0,
    }));
    out.set(titleId, {
      sessions: trimmedSessions,
      dailyTotals,
      lastPlayedMs: tData.lastPlayedMs,
      totalSessionSec: tData.totalSessionSec,
    });
  }

  return { byTitle: out, warnings };
}
