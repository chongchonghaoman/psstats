import { readChunkedFile } from "../objects.js";
import { getJson, getQuotaLimit, listKeys, readUsage, setJson } from "../store.js";
import { enforceSnapshotRetentionAndLoad, processSaveSnapshots, runGarbageCollection } from "./gc.js";
import { extractParamJsonName, parseNpbind } from "./param.js";
import { extractAppDbGames, isGameTitleId, parseSessions } from "./sessions.js";
import { parseSfo } from "./sfo.js";
import { parseT2pd } from "./t2pd.js";
import { extractTropConf, extractTropMeta, mapTrophyIcons, pickPreferredLangEntry } from "./trop.js";

function firstChunkHash(fileEntry) {
  if (!fileEntry || !Array.isArray(fileEntry.chunks)) return null;
  const c = fileEntry.chunks.find((ch) => ch && !ch.z && ch.h);
  return c ? String(c.h).toLowerCase() : null;
}

async function readJsonFromFileEntry(store, fileEntry) {
  const buf = await readChunkedFile(store, fileEntry);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

function normalizeNameForMatch(name) {
  if (!name || typeof name !== "string") return "";
  return name.toLowerCase().replace(/[\s™®©:：\-_!！?？'"`.,，。()（）]/g, "");
}

function pickBestTitleFile(files, preferredPrefix) {
  if (!files || files.length === 0) return null;
  return files.find((f) => typeof f.path === "string" && f.path.startsWith(preferredPrefix)) || files[0];
}

function buildEmptyTrophySummary(supported = true, note = null) {
  return {
    supported,
    note,
    earned: 0,
    total: 0,
    progress: 0,
    platinum: 0,
    gold: 0,
    silver: 0,
    bronze: 0,
    hasPlatinum: false,
  };
}

export async function runIngest(store, env = {}, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const warnings = [];

  let metaManifest = options.metaManifest || null;
  let savesManifest = options.savesManifest || null;

  if (!metaManifest) {
    const metaPtr = await getJson(store, "latest/sync_meta.json", null);
    if (metaPtr?.key) {
      metaManifest = await getJson(store, metaPtr.key, null);
    }
  }
  if (!savesManifest) {
    const savesPtr = await getJson(store, "latest/sync_saves.json", null);
    if (savesPtr?.key) {
      savesManifest = await getJson(store, savesPtr.key, null);
    }
  }
  if (!metaManifest && !savesManifest) {
    const fallbackPtr = await getJson(store, "latest/sync.json", null);
    if (fallbackPtr?.key) {
      const m = await getJson(store, fallbackPtr.key, null);
      if (m?.phase === "saves") {
        savesManifest = m;
      } else if (m) {
        metaManifest = m;
      }
    }
  }

  // 1. Process saves snapshots if savesManifest present
  if (savesManifest && options.skipSnapshotWrite !== true) {
    const snapRes = await processSaveSnapshots(store, savesManifest, nowMs);
    warnings.push(...snapRes.warnings);
  }
  const { keptByTitle, keptSnapshots } = await enforceSnapshotRetentionAndLoad(store);

  // 2. Parse metaManifest files
  const metaFiles = Array.isArray(metaManifest?.files) ? metaManifest.files : [];
  let appDbEntry = null;
  let sessionsEntry = null;
  const titleFiles = new Map(); // titleId -> { paramJson: [], paramSfo: [], icon: [], npbind: [] }
  const npwrFiles = new Map(); // npwr -> { progress: [], conf: [], meta: [], icon: [], ps4: false }

  const ensureTitleFiles = (titleId) => {
    let bucket = titleFiles.get(titleId);
    if (!bucket) {
      bucket = { paramJson: [], paramSfo: [], icon: [], npbind: [] };
      titleFiles.set(titleId, bucket);
    }
    return bucket;
  };
  const ensureNpwrFiles = (npwr) => {
    let bucket = npwrFiles.get(npwr);
    if (!bucket) {
      bucket = { progress: [], conf: [], meta: [], icon: [], ps4: false };
      npwrFiles.set(npwr, bucket);
    }
    return bucket;
  };

  for (const f of metaFiles) {
    if (!f || typeof f !== "object") continue;
    if (f.status && f.status !== "ok") continue;

    if (f.kind === "app_db_rows" || f.path === "virtual:app_db.json") {
      appDbEntry = f;
      continue;
    }
    if (f.kind === "sessions" || f.path === "virtual:sessions.json") {
      sessionsEntry = f;
      continue;
    }

    if (f.title_id && isGameTitleId(f.title_id)) {
      const tf = ensureTitleFiles(f.title_id);
      if (f.kind === "app_param_json") tf.paramJson.push(f);
      else if (f.kind === "app_param_sfo") tf.paramSfo.push(f);
      else if (f.kind === "app_icon") tf.icon.push(f);
      else if (f.kind === "npbind") tf.npbind.push(f);
    }

    const npwrMatch = f.npwr || (typeof f.path === "string" ? /(NPWR\d{5}_\d{2})/.exec(f.path)?.[1] : null);
    if (npwrMatch) {
      const nf = ensureNpwrFiles(npwrMatch);
      if (f.kind === "trophy_progress") nf.progress.push(f);
      else if (f.kind === "trophy_conf") nf.conf.push(f);
      else if (f.kind === "trophy_meta") nf.meta.push(f);
      else if (f.kind === "trophy_icon") nf.icon.push(f);
      else if (typeof f.path === "string" && /\/trophy\/(data|conf)\//.test(f.path)) {
        nf.ps4 = true;
      }
    }
  }

  // Also check ucp_toc keys for any NPWR sets with no files
  if (metaManifest?.ucp_toc && typeof metaManifest.ucp_toc === "object") {
    for (const npwr of Object.keys(metaManifest.ucp_toc)) {
      if (/^NPWR\d{5}_\d{2}$/.test(npwr)) {
        ensureNpwrFiles(npwr);
      }
    }
  }

  // 3. Extract app.db and sessions
  let appDbGames = new Map();
  if (appDbEntry) {
    const appDbJson = await readJsonFromFileEntry(store, appDbEntry);
    if (appDbJson) {
      const res = extractAppDbGames(appDbJson);
      appDbGames = res.games;
      warnings.push(...res.warnings);
    } else {
      warnings.push("app_db: failed to read or parse object");
    }
  }

  let sessionsByTitle = new Map();
  if (sessionsEntry) {
    const sessionsJson = await readJsonFromFileEntry(store, sessionsEntry);
    if (sessionsJson) {
      const res = parseSessions(sessionsJson, nowMs);
      sessionsByTitle = res.byTitle;
      warnings.push(...res.warnings);
    } else {
      warnings.push("sessions: failed to read or parse object");
    }
  }

  // 4. Build trophy sets by NPWR
  const trophySets = new Map();
  const iconHashes = new Set();

  for (const [npwr, nf] of npwrFiles.entries()) {
    const isPs4Only =
      nf.ps4 ||
      (nf.progress.length === 0 && nf.conf.length === 0 && nf.meta.length === 0 && nf.icon.length === 0);

    if (isPs4Only && nf.progress.length === 0 && nf.conf.length === 0) {
      trophySets.set(npwr, {
        npwr,
        platform: "ps4",
        setName: null,
        setIcon: null,
        summary: buildEmptyTrophySummary(false, "PS4 奖杯暂不支持"),
        list: [],
        debugKeys: { conf: [], meta: [] },
      });
      continue;
    }

    let confRes = { defs: new Map(), setName: null, debugKeys: [], warnings: [] };
    if (nf.conf.length > 0) {
      const confJson = await readJsonFromFileEntry(store, nf.conf[0]);
      if (confJson) {
        confRes = extractTropConf(confJson);
        warnings.push(...confRes.warnings.map((w) => `${npwr}: ${w}`));
      } else {
        warnings.push(`${npwr}: failed to read tropconf.json`);
      }
    }

    let metaRes = { texts: new Map(), setName: null, debugKeys: [], warnings: [] };
    const preferredMetaEntry = pickPreferredLangEntry(nf.meta);
    if (preferredMetaEntry) {
      const metaJson = await readJsonFromFileEntry(store, preferredMetaEntry);
      if (metaJson) {
        metaRes = extractTropMeta(metaJson);
        warnings.push(...metaRes.warnings.map((w) => `${npwr}: ${w}`));
      } else {
        warnings.push(`${npwr}: failed to read tropmeta json`);
      }
    }

    let t2pdRes = { ok: false, warnings: [], trophies: new Map(), defs: new Map() };
    if (nf.progress.length > 0) {
      const t2pdBuf = await readChunkedFile(store, nf.progress[0]);
      if (t2pdBuf) {
        t2pdRes = parseT2pd(t2pdBuf);
        warnings.push(...t2pdRes.warnings.map((w) => `${npwr}: ${w}`));
      } else {
        warnings.push(`${npwr}: failed to read TRPTITLE.DAT`);
      }
    }

    const { setIcon, trophyIcons } = mapTrophyIcons(nf.icon);
    if (setIcon) iconHashes.add(setIcon);
    for (const h of trophyIcons.values()) {
      iconHashes.add(h);
    }

    const allIds = new Set([
      ...confRes.defs.keys(),
      ...metaRes.texts.keys(),
      ...t2pdRes.defs.keys(),
      ...t2pdRes.trophies.keys(),
    ]);
    const sortedIds = [...allIds].sort((a, b) => a - b);

    const counts = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
    let earnedCount = 0;
    const list = [];

    for (const id of sortedIds) {
      const cDef = confRes.defs.get(id);
      const tDef = t2pdRes.defs.get(id);
      const mTxt = metaRes.texts.get(id);
      const prog = t2pdRes.trophies.get(id);

      const grade = cDef?.grade || tDef?.grade || "bronze";
      const hidden = cDef?.hidden ?? mTxt?.hidden ?? false;
      const groupId = cDef?.groupId ?? mTxt?.groupId ?? "000";
      const earned = prog?.earned ?? false;
      const earnedAt = prog?.earnedAt ?? null;

      if (earned) {
        earnedCount++;
        if (counts[grade] !== undefined) {
          counts[grade]++;
        }
      }

      list.push({
        id,
        grade,
        name: mTxt?.name || null,
        detail: mTxt?.detail || "",
        hidden,
        groupId,
        earned,
        earnedAt,
        icon: trophyIcons.get(id) || null,
      });
    }

    const total = list.length;
    const progress = total > 0 ? Math.round((earnedCount / total) * 100) : 0;

    trophySets.set(npwr, {
      npwr,
      platform: "ps5",
      setName: metaRes.setName || confRes.setName || null,
      setIcon: setIcon || null,
      summary: {
        supported: true,
        note: null,
        earned: earnedCount,
        total,
        progress,
        platinum: counts.platinum,
        gold: counts.gold,
        silver: counts.silver,
        bronze: counts.bronze,
        hasPlatinum: counts.platinum > 0,
      },
      list,
      debugKeys: {
        conf: confRes.debugKeys,
        meta: metaRes.debugKeys,
      },
    });
  }

  // 5. Assemble games by titleId
  const allTitleIds = new Set([
    ...appDbGames.keys(),
    ...titleFiles.keys(),
    ...keptByTitle.keys(),
    ...sessionsByTitle.keys(),
  ]);

  const gamesById = new Map();
  const matchedNpwrs = new Set();

  for (const titleId of allTitleIds) {
    if (!isGameTitleId(titleId)) continue;
    const dbGame = appDbGames.get(titleId);
    const tf = titleFiles.get(titleId);
    const sess = sessionsByTitle.get(titleId);
    const snaps = keptByTitle.get(titleId);

    let name = null;
    if (tf?.paramJson.length) {
      const pEntry = pickBestTitleFile(tf.paramJson, "/user/appmeta/");
      const paramObj = await readJsonFromFileEntry(store, pEntry);
      if (paramObj) {
        name = extractParamJsonName(paramObj);
      }
    }
    if (!name && tf?.paramSfo.length) {
      const sfoBuf = await readChunkedFile(store, tf.paramSfo[0]);
      if (sfoBuf) {
        const sfo = parseSfo(sfoBuf);
        if (sfo.ok && typeof sfo.entries.TITLE === "string" && sfo.entries.TITLE.trim()) {
          name = sfo.entries.TITLE.trim();
        }
      }
    }
    if (!name && dbGame?.titleName) {
      name = dbGame.titleName;
    }
    if (!name && snaps?.[0]?.sfo) {
      name = snaps[0].sfo.maintitle || snaps[0].sfo.title || null;
    }
    if (!name) {
      name = titleId;
    }

    let icon = null;
    if (tf?.icon.length) {
      const iEntry = pickBestTitleFile(tf.icon, "/user/appmeta/");
      icon = firstChunkHash(iEntry);
    }
    if (!icon && snaps?.[0]?.saveIcon) {
      icon = snaps[0].saveIcon;
    }
    if (icon) iconHashes.add(icon);

    let npwr = null;
    if (tf?.npbind.length) {
      const npBuf = await readChunkedFile(store, tf.npbind[0]);
      if (npBuf) {
        const npwrs = parseNpbind(npBuf);
        if (npwrs.length > 0) {
          npwr = npwrs[0];
        }
      }
    }

    const platform = dbGame?.platform || (titleId.startsWith("CUSA") ? "ps4" : "ps5");
    const playtimeSec =
      dbGame && dbGame.playedTimeOnConsoleSec > 0
        ? dbGame.playedTimeOnConsoleSec
        : sess?.totalSessionSec || 0;

    const lastPlayedMsCandidates = [dbGame?.lastPlayedMs, sess?.lastPlayedMs].filter((x) => Number.isFinite(x));
    const lastPlayedMs = lastPlayedMsCandidates.length > 0 ? Math.max(...lastPlayedMsCandidates) : null;

    if (npwr && trophySets.has(npwr)) {
      matchedNpwrs.add(npwr);
    }

    gamesById.set(titleId, {
      titleId,
      name,
      platform,
      icon,
      playtimeSec,
      lastPlayedMs,
      lastPlayed: lastPlayedMs ? new Date(lastPlayedMs).toISOString() : null,
      npwr,
      dailyPlaytime: sess?.dailyTotals || [],
      sessions: sess?.sessions || [],
      hasSaves: Boolean(snaps && snaps.length > 0),
    });
  }

  // Fallback title <-> NPWR match by normalized title name
  const normToNpwr = new Map();
  for (const [npwr, tSet] of trophySets.entries()) {
    if (matchedNpwrs.has(npwr)) continue;
    const norm = normalizeNameForMatch(tSet.setName);
    if (norm && !normToNpwr.has(norm)) {
      normToNpwr.set(norm, npwr);
    }
  }
  for (const game of gamesById.values()) {
    if (game.npwr && trophySets.has(game.npwr)) continue;
    const norm = normalizeNameForMatch(game.name);
    if (norm && normToNpwr.has(norm)) {
      const matched = normToNpwr.get(norm);
      if (!matchedNpwrs.has(matched)) {
        game.npwr = matched;
        matchedNpwrs.add(matched);
      }
    }
  }

  // Unmatched trophy sets become their own entries
  for (const [npwr, tSet] of trophySets.entries()) {
    if (matchedNpwrs.has(npwr)) continue;
    if (tSet.setIcon) iconHashes.add(tSet.setIcon);
    gamesById.set(npwr, {
      titleId: npwr,
      name: tSet.setName || npwr,
      platform: tSet.platform,
      icon: tSet.setIcon || null,
      playtimeSec: 0,
      lastPlayedMs: null,
      lastPlayed: null,
      npwr,
      trophyOnly: true,
      dailyPlaytime: [],
      sessions: [],
      hasSaves: false,
    });
  }

  // 6. Build view/games.json, view/game/<titleId>.json, view/saves.json, view/summary.json
  const gameList = [...gamesById.values()];
  gameList.sort((a, b) => {
    const la = a.lastPlayedMs || 0;
    const lb = b.lastPlayedMs || 0;
    if (lb !== la) return lb - la;
    if (b.playtimeSec !== a.playtimeSec) return b.playtimeSec - a.playtimeSec;
    return a.titleId.localeCompare(b.titleId);
  });

  const generatedAt = new Date(nowMs).toISOString();
  const totalTrophies = { earned: 0, total: 0, platinum: 0, gold: 0, silver: 0, bronze: 0 };
  let totalPlaytimeSec = 0;

  const viewGames = [];
  const countedNpwrs = new Set();

  for (const g of gameList) {
    totalPlaytimeSec += g.playtimeSec;
    const tSet = g.npwr ? trophySets.get(g.npwr) : null;
    const trophySummary = tSet ? tSet.summary : buildEmptyTrophySummary(g.platform !== "ps4", g.platform === "ps4" ? "PS4 奖杯暂不支持" : null);

    if (tSet && tSet.summary.supported && !countedNpwrs.has(g.npwr)) {
      countedNpwrs.add(g.npwr);
      totalTrophies.earned += tSet.summary.earned;
      totalTrophies.total += tSet.summary.total;
      totalTrophies.platinum += tSet.summary.platinum;
      totalTrophies.gold += tSet.summary.gold;
      totalTrophies.silver += tSet.summary.silver;
      totalTrophies.bronze += tSet.summary.bronze;
    }

    viewGames.push({
      titleId: g.titleId,
      name: g.name,
      platform: g.platform,
      icon: g.icon,
      playtimeSec: g.playtimeSec,
      lastPlayed: g.lastPlayed,
      npwr: g.npwr,
      trophyOnly: Boolean(g.trophyOnly),
      trophies: trophySummary,
      hasSaves: g.hasSaves,
    });

    const gameDetail = {
      schema: "ps5stats.view/1",
      generatedAt,
      titleId: g.titleId,
      name: g.name,
      platform: g.platform,
      icon: g.icon,
      playtimeSec: g.playtimeSec,
      lastPlayed: g.lastPlayed,
      npwr: g.npwr,
      trophyOnly: Boolean(g.trophyOnly),
      dailyPlaytime: g.dailyPlaytime,
      sessions: g.sessions,
      trophies: tSet
        ? {
            supported: tSet.summary.supported,
            note: tSet.summary.note,
            setName: tSet.setName,
            setIcon: tSet.setIcon,
            earned: tSet.summary.earned,
            total: tSet.summary.total,
            progress: tSet.summary.progress,
            counts: {
              platinum: tSet.summary.platinum,
              gold: tSet.summary.gold,
              silver: tSet.summary.silver,
              bronze: tSet.summary.bronze,
            },
            list: tSet.list,
            debugKeys: tSet.debugKeys,
          }
        : {
            supported: g.platform !== "ps4",
            note: g.platform === "ps4" ? "PS4 奖杯暂不支持" : null,
            setName: null,
            setIcon: null,
            earned: 0,
            total: 0,
            progress: 0,
            counts: { platinum: 0, gold: 0, silver: 0, bronze: 0 },
            list: [],
            debugKeys: { conf: [], meta: [] },
          },
    };
    await setJson(store, `view/game/${g.titleId}.json`, gameDetail);
  }

  // Delete stale view/game/* entries
  const existingGameViews = await listKeys(store, "view/game/");
  const currentGameKeys = new Set(gameList.map((g) => `view/game/${g.titleId}.json`));
  for (const oldKey of existingGameViews) {
    if (!currentGameKeys.has(oldKey)) {
      await store.delete(oldKey);
    }
  }

  // Build view/saves.json
  const viewSaves = [];
  let totalSnapshots = 0;
  let totalSaveRawBytes = 0;
  let totalSaveStoredBytes = 0;

  for (const [titleId, snaps] of keptByTitle.entries()) {
    const game = gamesById.get(titleId);
    const latestSnap = snaps[0];
    if (latestSnap?.saveIcon) iconHashes.add(latestSnap.saveIcon);
    const icon = game?.icon || latestSnap?.saveIcon || null;
    if (icon) iconHashes.add(icon);

    totalSnapshots += snaps.length;
    totalSaveRawBytes += latestSnap.rawBytes || 0;
    totalSaveStoredBytes += latestSnap.storedBytes || 0;

    viewSaves.push({
      titleId,
      name: game?.name || latestSnap?.sfo?.maintitle || latestSnap?.sfo?.title || titleId,
      platform: game?.platform || (titleId.startsWith("CUSA") ? "ps4" : "ps5"),
      icon,
      lastBackupAt: latestSnap.at,
      fileCount: latestSnap.files?.length || 0,
      rawBytes: latestSnap.rawBytes || 0,
      storedBytes: latestSnap.storedBytes || 0,
      snapshotCount: snaps.length,
      snapshots: snaps.map((s) => ({
        stamp: s.stamp,
        at: s.at,
        uid: s.uid,
        fileCount: s.files?.length || 0,
        rawBytes: s.rawBytes || 0,
        storedBytes: s.storedBytes || 0,
        sfo: s.sfo || null,
      })),
    });
  }
  viewSaves.sort((a, b) => String(b.lastBackupAt || "").localeCompare(String(a.lastBackupAt || "")));

  await setJson(store, "view/games.json", {
    schema: "ps5stats.view/1",
    generatedAt,
    games: viewGames,
  });

  await setJson(store, "view/saves.json", {
    schema: "ps5stats.view/1",
    generatedAt,
    saves: viewSaves,
  });

  const iconsPayload = {
    schema: "ps5stats.icons/1",
    updatedAt: generatedAt,
    hashes: [...iconHashes].sort(),
  };
  await setJson(store, "view/icons.json", iconsPayload);

  // 7. Run GC after view/* and snapshots are updated
  const gcRes = await runGarbageCollection(store, {
    metaManifest,
    keptSnapshots,
    iconHashes,
  });

  const usageAfter = await readUsage(store);
  const quotaLimit = getQuotaLimit(env);

  const metaSyncAt = metaManifest?.generated_at_unix
    ? new Date(metaManifest.generated_at_unix * 1000).toISOString()
    : null;
  const savesSyncAt = savesManifest?.generated_at_unix
    ? new Date(savesManifest.generated_at_unix * 1000).toISOString()
    : null;
  const lastSyncAt = [metaSyncAt, savesSyncAt].filter(Boolean).sort().pop() || generatedAt;

  const summary = {
    schema: "ps5stats.view/1",
    generatedAt,
    lastSyncAt,
    lastMetaSyncAt: metaSyncAt,
    lastSavesSyncAt: savesSyncAt,
    console: metaManifest?.console || savesManifest?.console || null,
    users: metaManifest?.users?.length
      ? metaManifest.users
      : savesManifest?.users || [],
    totals: {
      games: viewGames.length,
      playtimeSec: totalPlaytimeSec,
      trophies: totalTrophies,
      saves: {
        titles: viewSaves.length,
        snapshots: totalSnapshots,
        rawBytes: totalSaveRawBytes,
        storedBytes: totalSaveStoredBytes,
      },
    },
    quota: {
      used: usageAfter.bytes,
      limit: quotaLimit,
    },
    gc: gcRes,
    warnings,
  };
  await setJson(store, "view/summary.json", summary);

  return {
    ok: true,
    games: viewGames.length,
    saves: viewSaves.length,
    gc: gcRes,
    warnings,
  };
}
