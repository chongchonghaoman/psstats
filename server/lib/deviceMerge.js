import { createHash, randomUUID } from "node:crypto";
import { authenticateDevice } from "./devicePairing.js";
import { recordSyncedDiagnostics } from "./deviceDiagnostics.js";
import { privateJsonResponse, readBodyWithLimit, resolveNowMs } from "./http.js";
import { MAX_PROFILE_BYTES, normalizeProfile } from "./memberProfile.js";
import { readDeviceHistory } from "./memberStore.js";
import { clockStream, recoverClock, validateClockUpgrade } from "./clockRecovery.js";
import { resolveStore } from "./store.js";
import { attachTrophyMetadata } from "./trophies/catalog.js";
import { validPack } from "./trophies/psray.js";

const digest = data => createHash("sha256").update(data).digest("hex");
const fail = (code,error) => privateJsonResponse(code,{ok:false,error});
const options = {cacheControl:"private, no-store"};
const integer = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;

// This route can only write to the account established by the device token.
// clockV1 contains cumulative, whole seconds, never a delta to blindly add.
function decode(raw) {
  if (!raw || raw.schema !== "ps5stats.profile/1" || !Array.isArray(raw.games) || raw.games.length>500 ||
      !raw.clockV1 || Array.isArray(raw.clockV1) || typeof raw.clockV1 !== "object" ||
      Object.keys(raw).some(k => !["schema","capturedAt","profileName","games","clockV1","clockV2","decision","diagnostics"].includes(k)))
    throw Error("shape");
  const sources = new Map();
  for (const g of raw.games) {
    if (typeof g.titleId !== "string" || (g.playtimeEstimated != null && typeof g.playtimeEstimated !== "boolean") ||
        (g.playtimeEstimated && !integer(g.playtimeSec))) throw Error("row");
    if (typeof g.name === "string") g.name = g.name.slice(0,512);
    if (Array.isArray(g.trophies?.list)) for (const award of g.trophies.list) {
      if (award.grade == null) award.grade = "unknown";
      if (typeof award.name === "string") award.name = award.name.slice(0,512);
      if (typeof award.detail === "string") award.detail = award.detail.slice(0,4096);
    }
    if (!g.trophyOnly && !g.titleId.startsWith("NPWR")) sources.set(g.titleId,g);
  }
  for (const [id,sec] of Object.entries(raw.clockV1)) {
    if (!sources.has(id) || !integer(sec)) throw Error("clock");
  }
  const profile = normalizeProfile(raw);
  if (!profile.games.some(g => !g.trophyOnly)) throw Error("empty");
  return {profile,sources,clock:raw.clockV1,upgrade:validateClockUpgrade(raw)};
}

// Keep unlocks and the first confirmed unlock dates. A missing or compact
// scan cannot erase the richer information from an earlier full archive.
function keepAwards(old,fresh) {
  if (!old?.supported || !old.total) return fresh || old;
  if (!fresh?.supported || !fresh.total) return old;
  const rows = new Map(old.list.map(t=>[t.id,t]));
  for (const t of fresh.list) {
    const prev = rows.get(t.id);
    if (!prev) { rows.set(t.id,t); continue; }
    const entry = {...prev,...t,earned:prev.earned || t.earned};
    if (prev.earnedAt) entry.earnedAt = prev.earnedAt;
    if (prev.grade !== "unknown" && t.grade === "unknown") entry.grade=prev.grade;
    if (prev.name && /^(?:奖杯|trophy)\s*#?\s*\d+$/iu.test(t.name || "")) entry.name=prev.name;
    rows.set(t.id,entry);
  }
  const all = [...rows.values()];
  const earned = all.filter(t=>t.earned);
  const total = Math.max(old.total,fresh.total,all.length);
  const count = Math.max(old.earned,fresh.earned,earned.length);
  const grades = ["platinum","gold","silver","bronze"];
  const counts = Object.fromEntries(grades.map(grade=>[grade,earned.filter(t=>t.grade===grade).length]));
  let room = count-Object.values(counts).reduce((a,b)=>a+b,0);
  for (const set of [old,fresh]) for (const grade of grades) {
    const extra = Math.min(room,Math.max(0,(set.counts?.[grade]||0)-counts[grade]));
    counts[grade]+=extra;
    room-=extra;
  }
  let locked = total-count;
  return {supported:true,total,earned:count,counts,list:all.filter(t=>t.earned || locked-- > 0)};
}

function mergeDailyPlaytime(oldRows, freshRows) {
  if (!freshRows?.length) return oldRows;
  const byDay = new Map();
  for (const row of oldRows || []) byDay.set(row.date, row.seconds);
  for (const row of freshRows) {
    const prev = byDay.get(row.date) || 0;
    if (row.seconds > prev) byDay.set(row.date, row.seconds);
  }
  return [...byDay].sort(([a], [b]) => a.localeCompare(b))
    .slice(-730).map(([date, seconds]) => ({date, seconds}));
}

function mergeSessions(oldRows, freshRows) {
  if (!freshRows?.length) return oldRows;
  const bySpan = new Map();
  for (const row of [...(oldRows || []), ...freshRows]) {
    const key = `${row.start}|${row.end}`;
    const prev = bySpan.get(key);
    if (!prev || row.durationSec > prev.durationSec) bySpan.set(key, row);
  }
  return [...bySpan.values()].sort((a, b) => b.end.localeCompare(a.end)).slice(0, 1000);
}

function needsCatalogEnrich(game) {
  const tr = game.trophies;
  if (!tr?.supported || !validPack(game.npwr) || !Array.isArray(tr.list)) return false;
  if (game.trophyOnly && /^NPWR\d{5}_\d{2}$/.test(String(game.name || ""))) return true;
  if (tr.list.some(t => t.grade === "unknown" || (t.earned && !t.name))) return true;
  const sumCounts = ["platinum", "gold", "silver", "bronze"].reduce((s, g) => s + (Number(tr.counts?.[g]) || 0), 0);
  return sumCounts < (Number(tr.earned) || 0);
}

async function enrichMergedGames(games, store, nowMs, {enrichCatalog = false, fetchImpl = fetch} = {}) {
  const targets = games.map((g, idx) => needsCatalogEnrich(g) ? idx : -1).filter(i => i >= 0);
  if (!targets.length) return;
  const batchLimit = enrichCatalog ? 8 : targets.length;
  for (let off = 0; off < Math.min(targets.length, batchLimit); off += 4) {
    const slice = targets.slice(off, off + 4);
    await Promise.all(slice.map(async idx => {
      try {
        const enriched = await attachTrophyMetadata(games[idx], store, {now: nowMs, cachedOnly: !enrichCatalog, fetchImpl});
        const t = enriched.trophies;
        if (!t?.list) return;
        const cleanList = t.list.slice(0, 600).map(a => {
          const item = {id: a.id, grade: a.grade || "unknown", earned: Boolean(a.earned)};
          if (a.name) item.name = String(a.name).slice(0, 512);
          if (a.detail) item.detail = String(a.detail).slice(0, 4096);
          if (item.earned && a.earnedAt) item.earnedAt = a.earnedAt;
          if (a.hidden === true) item.hidden = true;
          return item;
        });
        const nextTrophies = {
          supported: true,
          earned: Math.min(Number(t.earned) || cleanList.filter(r => r.earned).length, Number(t.total) || cleanList.length),
          total: Math.max(Number(t.total) || 0, cleanList.length),
          ...(t.counts ? {counts: t.counts} : {}),
          list: cleanList,
        };
        games[idx] = {...games[idx], name: enriched.name || games[idx].name, trophies: nextTrophies};
      } catch {
        /* Never fail a console sync if external catalog lookup is offline or slow. */
      }
    }));
  }
}

function compactSessionsToFit(profile) {
  for (const limit of [200, 50, 0]) {
    if (Buffer.byteLength(JSON.stringify(profile)) <= MAX_PROFILE_BYTES) return true;
    for (const g of profile.games) {
      if (Array.isArray(g.sessions) && g.sessions.length > limit) {
        if (limit === 0) delete g.sessions;
        else g.sessions = g.sessions.slice(0, limit);
      }
    }
  }
  return Buffer.byteLength(JSON.stringify(profile)) <= MAX_PROFILE_BYTES;
}

function combine(previous, incoming, saved) {
  const games = new Map((previous?.games || []).map(g=>[g.titleId,g]));
  const marks = {...saved};
  for (const game of incoming.profile.games) {
    const id = game.titleId;
    const old = games.get(id);
    if (old && (old.platform !== game.platform || (old.npwr && game.npwr && old.npwr !== game.npwr)))
      continue; // never join two editions merely because they have similar titles
    const row = {...old,...game};
    if (old && !old.trophyOnly) delete row.trophyOnly;
    if (old?.lastPlayed && (!game.lastPlayed || old.lastPlayed > game.lastPlayed)) row.lastPlayed=old.lastPlayed;
    const daily = mergeDailyPlaytime(old?.dailyPlaytime, game.dailyPlaytime);
    if (daily) row.dailyPlaytime = daily; else delete row.dailyPlaytime;
    const sess = mergeSessions(old?.sessions, game.sessions);
    if (sess) row.sessions = sess; else delete row.sessions;
    const awards = keepAwards(old?.trophies,game.trophies);
    if (awards) row.trophies=awards;
    const base = old?.playtimeSec || 0;
    row.playtimeSec = Math.max(base,game.playtimeSec);
    const source = incoming.sources.get(id);
    const sample = incoming.clock[id];
    if (source && integer(sample)) {
      const mark = marks[id];
      const native = source.playtimeEstimated ? 0 : game.playtimeSec;
      if (!mark) {
        // First contact or re-pairing: history may already include prior ELF
        // samples. Establish a baseline, never add the old counter wholesale.
        marks[id]={seen:sample,projected:row.playtimeSec,native};
      } else if (sample >= mark.seen) {
        // A delayed log/native total and the independent foreground stream
        // compete. Only time following a verified baseline can advance it.
        let projected = mark.projected + (sample-mark.seen);
        if (native > mark.native) projected = row.playtimeSec;
        if (source.playtimeEstimated) row.playtimeSec=Math.max(row.playtimeSec,projected);
        if (!integer(projected)) throw Error("clock range");
        marks[id]={seen:sample,projected,native:Math.max(native,mark.native)};
      }
    }
    games.set(id,row);
  }
  return {marks,profile:{schema:"ps5stats.profile/1",profileName:previous?.profileName || incoming.profile.profileName,
    capturedAt:incoming.profile.capturedAt,games:[...games.values()]}};
}

async function keys(store,prefix) {
  const out=[];
  let cursor;
  do {
    const page=await store.list({prefix,consistency:"strong",...(cursor ? {cursor} : {})});
    if (!Array.isArray(page?.blobs) || (cursor && cursor===page.cursor)) throw Error("listing failed");
    for (const item of page.blobs) {
      if (!item.key?.startsWith(prefix)) throw Error("invalid prefix");
      out.push(item.key);
    }
    cursor=page.cursor;
  } while (cursor);
  return out.sort().reverse();
}

async function commit(store,auth,incoming,binding,nowMs,recheck,enrichOpts={}) {
  const base="members/"+auth.id+"/";
  const prefix=base+"profiles/";
  // Only the sole visible contender may write for this account. Other
  // instances retry from a fresh head. No cross-account global lock.
  const locks=base+"merge-writers/";
  const mine=locks+Date.now()+"-"+randomUUID();
  await store.set(mine,"1",options);
  try {
    const active=[];
    for (const key of await keys(store,locks)) {
      const stamp=Number(key.slice(locks.length).split("-")[0]);
      if (Number.isSafeInteger(stamp) && stamp>0 && Date.now()-stamp>600000) await store.delete(key);
      else active.push(key);
    }
    if (active.length!==1 || active[0]!==mine) return fail(409,"merge_busy");
    const before=await keys(store,prefix);
    const heads=before.filter(k=>/^\d{13}-[a-f0-9]{64}\.merged\.json$/.test(k.slice(prefix.length)));
    const {profile:previous,parent:head}=await readDeviceHistory(store,auth,before);
    // A later manual backup can replace the visible library. Its exported
    // JSON intentionally has no private counters. Retain the prior receipt
    // so that importing a backup cannot make the same seconds payable again.
    const parent=head || (heads.length ? await store.get(heads[0],{type:"json",consistency:"strong"}) : null);
    if (heads.length && (!parent?.profile || !parent.marks)) throw Error("missing merge receipt");
    const stream=clockStream(auth,incoming);
    const continuity=parent?.recovery && stream ? parent.recovery.stream===stream : parent?.binding===binding;
    const same=head && continuity && previous?.capturedAt===parent.profile.capturedAt;
    const doc=combine(previous,incoming,same ? parent.marks : {});
    doc.binding=binding;
    const review=await recoverClock({store,account:auth,keys:before,previous,parent,incoming,doc,same,stream});
    await enrichMergedGames(doc.profile.games, store, nowMs, enrichOpts);
    const stamp=Math.max(nowMs,previous ? Date.parse(previous.capturedAt)+1 : 0,
      ...before.filter(k=>/^\d{13}-/.test(k.slice(prefix.length))).map(k=>Number(k.slice(prefix.length,prefix.length+13))+1));
    doc.profile.capturedAt=new Date(stamp).toISOString();
    if (doc.profile.games.length>500 || !compactSessionsToFit(doc.profile))
      return fail(413,"archive_too_large");
    try {
      const checked=normalizeProfile(doc.profile);
      if (checked.games.length!==doc.profile.games.length) throw Error("lost rows");
    } catch {return fail(409,"archive_not_mergeable");}
    // Never expose device counters on exports, phone views, or friend views.
    // A single immutable record commits numbers and watermarks atomically.
    const unchanged=same && parent.binding===binding && JSON.stringify(doc.recovery)===JSON.stringify(parent.recovery) &&
      JSON.stringify({...doc.profile,capturedAt:parent.profile.capturedAt})===JSON.stringify(parent.profile) &&
      JSON.stringify(doc.marks)===JSON.stringify(parent.marks);
    if (!unchanged) {
      const json=JSON.stringify(doc);
      const key=prefix+stamp+"-"+digest(json)+".merged.json";
      if (!(await recheck())) return fail(401,"binding_inactive");
      if (JSON.stringify(before)!==JSON.stringify(await keys(store,prefix))) return fail(409,"merge_busy");
      await store.set(key,json,options);
      const saved=await store.get(key,{type:"text",consistency:"strong"});
      if (saved!==json) throw Error("merge readback failed");
      // Leave every original full/partial archive intact. Only rotate
      // superseded merge records after a successful readback.
      for (const old of heads) await store.delete(old);
    }
    if (unchanged && review && !(await recheck())) return fail(401,"binding_inactive");
    return privateJsonResponse(200,{ok:true,merged:true,games:doc.profile.games.length,...(review && {review}),
      capturedAt:unchanged ? parent.profile.capturedAt : doc.profile.capturedAt});
  } finally { await store.delete(mine); }
}

async function saveDevice(request,env,store,account,incoming,raw,nowMs,enrichOpts={}) {
  const binding=digest("psstats-clock-v1/"+request.headers.get("authorization"));
  const response=await commit(store,account,incoming,binding,nowMs,async()=>{
    const check=await authenticateDevice(request,env,store,nowMs);
    return check.ok && check.account.id===account.id;
  },enrichOpts);
  if (response.ok && raw) {
    try { await recordSyncedDiagnostics(store,account,raw,incoming.profile,nowMs); }
    catch { /* Never retry a committed merge just for a support report. */ }
  }
  return response;
}

// A downgrade must not replace a merged archive with an incomplete snapshot.
// Leave existing devices and intentional manual imports on their original path.
export async function mergeOlderDevice(request,env,store,account,profile,raw,nowMs) {
  const prefix="members/"+account.id+"/profiles/";
  if (!(await keys(store,prefix)).some(k=>k.endsWith(".merged.json"))) return null;
  const incoming={profile,sources:new Map(),clock:{}};
  return saveDevice(request,env,store,account,incoming,raw,nowMs);
}

export async function handleDeviceMerge(request,env,source,now=Date.now,enrichOpts={}) {
  if (request.method!=="POST") return privateJsonResponse(405,{error:"method_not_allowed"},{Allow:"POST"});
  const store=resolveStore(source);
  const auth=await authenticateDevice(request,env,store,now);
  if (!auth.ok) return fail(auth.status,auth.error);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")
    return fail(415,"json_required");
  const body=await readBodyWithLimit(request,MAX_PROFILE_BYTES);
  if (body.error) return fail(body.status,body.error);
  let raw,incoming;
  try { raw=JSON.parse(body.buffer.toString("utf8")); incoming=decode(raw); }
  catch { return fail(400,"invalid_merge"); }
  const nowMs=resolveNowMs(now);
  const captured=Date.parse(incoming.profile.capturedAt);
  if (captured<Date.UTC(2020,0,1) || captured>nowMs+60000 || nowMs-captured>300000)
    incoming.profile.capturedAt=new Date(nowMs).toISOString();
  return saveDevice(request,env,store,auth.account,incoming,raw,nowMs,enrichOpts);
}
