import { formatUtcStamp } from "../http.js";
import { readChunkedFile } from "../objects.js";
import { getJson, listKeys, readUsage, setJson, writeUsage } from "../store.js";
import { parseSfo } from "./sfo.js";

const KEEP_SNAPSHOTS_PER_TITLE = 3;
const CONCURRENCY = 16;

function collectChunkHashes(chunks, outSet) {
  if (!Array.isArray(chunks)) return;
  for (const c of chunks) {
    if (c && !c.z && typeof c.h === "string" && c.h) {
      outSet.add(c.h.toLowerCase());
    }
  }
}

export async function processSaveSnapshots(store, savesManifest, nowMs) {
  const warnings = [];
  if (!savesManifest || !Array.isArray(savesManifest.files)) {
    return { updatedTitles: [], warnings };
  }

  const byTitle = new Map();
  for (const f of savesManifest.files) {
    if (!f || typeof f !== "object") continue;
    if (!f.kind || !f.kind.startsWith("save_")) continue;
    const titleId = f.title_id;
    if (!titleId || typeof titleId !== "string") continue;
    let list = byTitle.get(titleId);
    if (!list) {
      list = [];
      byTitle.set(titleId, list);
    }
    list.push(f);
  }

  const snapMs = Number.isFinite(savesManifest.generated_at_unix)
    ? savesManifest.generated_at_unix * 1000
    : nowMs;
  const stamp = formatUtcStamp(snapMs);
  const updatedTitles = [];

  for (const [titleId, files] of byTitle.entries()) {
    if (files.some((f) => f.status === "changed_during_read")) {
      warnings.push(`saves: skipped ${titleId} due to changed_during_read`);
      continue;
    }

    const okFiles = files.filter((f) => !f.status || f.status === "ok");
    if (okFiles.length === 0) {
      continue;
    }

    let rawBytes = 0;
    const uniqueHashes = new Set();
    let saveIcon = null;
    let uid = null;
    let sfoSummary = null;

    for (const f of okFiles) {
      rawBytes += Number(f.size) || 0;
      if (!uid && typeof f.uid === "string" && f.uid) {
        uid = f.uid;
      }
      collectChunkHashes(f.chunks, uniqueHashes);
      if (f.kind === "save_icon" && !saveIcon) {
        const iconChunk = f.chunks?.find((c) => c && !c.z && c.h);
        if (iconChunk) saveIcon = iconChunk.h.toLowerCase();
      }
      if (f.kind === "save_sfo" && !sfoSummary) {
        const buf = await readChunkedFile(store, f);
        if (buf) {
          const parsed = parseSfo(buf);
          if (parsed.warnings.length) warnings.push(...parsed.warnings);
          if (parsed.ok) {
            sfoSummary = {
              title: parsed.entries.TITLE || null,
              maintitle: parsed.entries.MAINTITLE || null,
              subtitle: parsed.entries.SUBTITLE || null,
              detail: parsed.entries.DETAIL || null,
            };
          }
        }
      }
    }

    let storedBytes = 0;
    const hashList = [...uniqueHashes];
    for (let i = 0; i < hashList.length; i += CONCURRENCY) {
      const batch = hashList.slice(i, i + CONCURRENCY);
      const metas = await Promise.all(batch.map((h) => getJson(store, `objmeta/${h}.json`, null)));
      for (const m of metas) {
        if (m && Number.isFinite(m.stored)) {
          storedBytes += m.stored;
        }
      }
    }

    const snapshot = {
      schema: "ps5stats.snapshot/1",
      titleId,
      stamp,
      at: new Date(snapMs).toISOString(),
      uid,
      rawBytes,
      storedBytes,
      sfo: sfoSummary,
      saveIcon,
      files: okFiles.map((f) => ({
        path: f.path,
        kind: f.kind,
        uid: f.uid || null,
        size: Number(f.size) || 0,
        mtime: Number(f.mtime) || 0,
        chunks: Array.isArray(f.chunks) ? f.chunks : [],
      })),
    };

    await setJson(store, `snapshots/${titleId}/${stamp}.json`, snapshot);
    updatedTitles.push(titleId);
  }

  return { updatedTitles, warnings };
}

export async function enforceSnapshotRetentionAndLoad(store) {
  const allSnapKeys = await listKeys(store, "snapshots/");
  const byTitle = new Map();
  for (const key of allSnapKeys) {
    const m = /^snapshots\/([^/]+)\/([^/]+\.json)$/.exec(key);
    if (!m) continue;
    const titleId = m[1];
    let arr = byTitle.get(titleId);
    if (!arr) {
      arr = [];
      byTitle.set(titleId, arr);
    }
    arr.push(key);
  }

  const keptByTitle = new Map();
  const keptSnapshots = [];

  for (const [titleId, keys] of byTitle.entries()) {
    keys.sort();
    const toDelete = keys.length > KEEP_SNAPSHOTS_PER_TITLE ? keys.slice(0, keys.length - KEEP_SNAPSHOTS_PER_TITLE) : [];
    const toKeep = keys.slice(-KEEP_SNAPSHOTS_PER_TITLE);

    for (const delKey of toDelete) {
      await store.delete(delKey);
    }

    const snaps = [];
    for (const keepKey of toKeep.reverse()) {
      const snap = await getJson(store, keepKey, null);
      if (snap) {
        snaps.push(snap);
        keptSnapshots.push(snap);
      }
    }
    if (snaps.length > 0) {
      keptByTitle.set(titleId, snaps);
    }
  }

  return { keptByTitle, keptSnapshots };
}

export async function runGarbageCollection(store, { metaManifest, keptSnapshots, iconHashes }) {
  const liveHashes = new Set();

  if (Array.isArray(metaManifest?.files)) {
    for (const f of metaManifest.files) {
      collectChunkHashes(f?.chunks, liveHashes);
    }
  }

  for (const snap of keptSnapshots || []) {
    if (snap?.saveIcon) {
      liveHashes.add(String(snap.saveIcon).toLowerCase());
    }
    for (const f of snap?.files || []) {
      collectChunkHashes(f?.chunks, liveHashes);
    }
  }

  for (const h of iconHashes || []) {
    if (typeof h === "string" && h) {
      liveHashes.add(h.toLowerCase());
    }
  }

  const objKeys = await listKeys(store, "obj/");
  const deadHashes = [];
  for (const key of objKeys) {
    if (!key.startsWith("obj/")) continue;
    const h = key.slice(4).toLowerCase();
    if (h && !liveHashes.has(h)) {
      deadHashes.push(h);
    }
  }

  if (deadHashes.length === 0) {
    return { deletedObjects: 0, reclaimedBytes: 0 };
  }

  let reclaimedBytes = 0;
  let deletedObjects = 0;

  for (let i = 0; i < deadHashes.length; i += CONCURRENCY) {
    const batch = deadHashes.slice(i, i + CONCURRENCY);
    const metas = await Promise.all(batch.map((h) => getJson(store, `objmeta/${h}.json`, null)));
    await Promise.all(
      batch.map(async (h, idx) => {
        const meta = metas[idx];
        if (meta && Number.isFinite(meta.stored)) {
          reclaimedBytes += meta.stored;
        }
        await store.delete(`obj/${h}`);
        await store.delete(`objmeta/${h}.json`);
        deletedObjects++;
      })
    );
  }

  const usage = await readUsage(store);
  await writeUsage(store, {
    bytes: Math.max(0, usage.bytes - reclaimedBytes),
    objects: Math.max(0, usage.objects - deletedObjects),
  });

  return { deletedObjects, reclaimedBytes };
}
