import {createHash, randomBytes} from "node:crypto";
import {readDeviceHistory} from "./memberStore.js";

// No PSStats client could measure foreground intervals before the first
// internal RC5 build (2026-12-17 00:56 CST). Use an earlier, conservative
// bound and a server receipt, never just a console or imported backup date.
const BEFORE_CLOCK=Date.UTC(2026,11,16,16,45);
const object=x=>x && typeof x==="object" && !Array.isArray(x);
const count=n=>Number.isSafeInteger(n) && n>=0 && n<=1e9;
const exact=(obj,names)=>object(obj) && Object.keys(obj).length===names.length &&
  names.every(k=>Object.hasOwn(obj,k));
const tag=s=>createHash("sha256").update(s).digest("hex");

export function validateClockUpgrade(raw) {
  const v=raw.clockV2, choice=raw.decision;
  if (v===undefined && choice===undefined) return null;
  if (!exact(v,["stream","established","history"]) || typeof v.stream!=="string" ||
      !/^[a-f0-9]{64}$/.test(v.stream) || typeof v.established!=="boolean" ||
      !object(v.history)) throw Error("invalid counter migration");
  for (const [id,n] of Object.entries(v.history)) {
    if (!Object.hasOwn(raw.clockV1,id) || !count(n) || !n || n>raw.clockV1[id])
      throw Error("invalid frozen sample");
  }
  if (choice!==undefined && (!exact(choice,["ticket","seconds"]) || typeof choice.ticket!=="string" ||
      !/^[a-f0-9]{32}$/.test(choice.ticket) || !count(choice.seconds))) throw Error("invalid review");
  return {...v,choice};
}

async function readBaseline(store,account,keys,previous,parent) {
  const prefix="members/"+account.id+"/profiles/";
  const originals=keys.filter(k=>/^(?:partial\/)?\d{13}-[0-9a-f]{64}\.json$/.test(k.slice(prefix.length)));
  const baseline=parent ? (await readDeviceHistory(store,account,originals)).profile : previous;
  const rows=new Map((baseline?.games||[]).map(row=>[row.titleId,row]));
  const verified=new Set();
  if (!rows.size) return {rows,verified};
  const full=originals.find(k=>!k.startsWith(prefix+"partial/"));
  const delta=originals.find(k=>k.startsWith(prefix+"partial/"));
  // Blob metadata is optional. Missing proof leaves the game for review.
  const old=async k=>{
    if (!k) return true;
    try {
      const meta=await store.getMetadata(k,{consistency:"strong"});
      const headers=new Headers(meta?.headers||{});
      const modified=Date.parse(headers.get("last-modified"));
      return modified>0 && modified<BEFORE_CLOCK;
    } catch { return false; }
  };
  if ((await Promise.all([old(full),old(delta)])).every(Boolean)) {
    for (const id of rows.keys()) verified.add(id);
  } else if (full && !delta) {
    const receipt=await store.get("members/"+account.id+"/diagnostics/synced.json",{type:"json",consistency:"strong"});
    if (receipt && Date.parse(receipt.receivedAt)<BEFORE_CLOCK &&
        Date.parse(receipt.capturedAt)===Date.parse(baseline.capturedAt) &&
        Number(full.slice(prefix.length,prefix.length+13))===Date.parse(receipt.capturedAt)) {
      for (const id of rows.keys()) if (receipt.sources?.[id]) verified.add(id);
    }
  }
  return {rows,verified};
}

export function clockStream(account,incoming) {
  // Only the authenticated member determines the namespace. A stream
  // distinguishes independent counters and survives a refresh of the bearer.
  return incoming.upgrade ? tag(account.id+"/"+incoming.upgrade.stream) : null;
}

// All changes, including review decisions and the new watermark, are persisted
// as part of the same immutable revision as the public-facing profile.
export async function recoverClock({store,account,keys,previous,parent,incoming,doc,same,stream}) {
  const v=incoming.upgrade;
  const prior=parent?.recovery;
  if (!v) {
    if (prior) doc.recovery=prior;
    return null;
  }
  const decisions={...prior?.decisions};
  doc.recovery={stream,decisions};
  const rotated=!!prior && prior.stream!==stream;
  const archiveRows=new Map(doc.profile.games.map(g=>[g.titleId,g]));
  const before=new Map((previous?.games||[]).map(g=>[g.titleId,g]));
  let baseline,review=null;
  for (const g of incoming.profile.games) {
    const id=g.titleId, row=archiveRows.get(id), sample=incoming.clock[id];
    const mark=doc.marks[id],source=incoming.sources.get(id);
    if (!row || !source || !mark || !count(sample) || sample!==mark.seen || row.platform!==g.platform ||
        (row.npwr && g.npwr && row.npwr!==g.npwr)) continue;
    const frozen=v.history[id]||0;
    const start=before.get(id)?.playtimeSec||0;
    const firstForClock=!same || !parent.marks[id];
    // If the very first RC8 upload was offline, only credit the part that
    // started after the frozen snapshot, never the previous archive twice.
    if (firstForClock && !rotated && !prior?.decisions?.[id] && source.playtimeEstimated &&
        sample>frozen && !parent?.marks?.[id]) {
      row.playtimeSec=Math.max(row.playtimeSec,start+(sample-frozen));
      mark.projected=row.playtimeSec;
    }
    let entry=decisions[id];
    if (entry?.done) continue;
    if (rotated || (entry && entry.stream!==stream)) {
      if (!entry && frozen) decisions[id]={done:true,credited:0};
      continue;
    }
    if (!entry) {
      if (!frozen) continue;
      if (!source.playtimeEstimated) {
        // A live native clock also has a shadow counter. It is not a debt.
        decisions[id]={done:true,credited:0};
        continue;
      }
      baseline??=await readBaseline(store,account,keys,previous,parent);
      const saved=baseline.rows.get(id);
      if (!saved || saved.trophyOnly || saved.platform!==row.platform ||
          (saved.npwr && row.npwr && saved.npwr!==row.npwr)) {
        decisions[id]={done:true,credited:0};
        continue;
      }
      // RC7 kept the original archive. Compare the independent total
      // (original + all observed time) to what RC7 already published.
      const missing=Math.min(frozen,Math.max(0,saved.playtimeSec+sample-row.playtimeSec));
      if (!missing) {
        decisions[id]={done:true,credited:0};
        continue;
      }
      const unambiguous=v.established && (!parent || same) && !mark.native && baseline.verified.has(id);
      if (unambiguous) {
        row.playtimeSec+=missing;
        mark.projected=row.playtimeSec;
        decisions[id]={done:true,credited:missing};
        continue;
      }
      entry=decisions[id]={stream,seen:sample,target:row.playtimeSec+missing,
        seconds:missing,ticket:randomBytes(16).toString("hex")};
    }
    if (sample<entry.seen) continue;
    const target=entry.target+(sample-entry.seen);
    const remaining=Math.min(entry.seconds,Math.max(0,target-row.playtimeSec));
    if (!remaining) {
      decisions[id]={done:true,credited:0};
      continue;
    }
    // No unbounded "add seconds" operation. A decision can only consume
    // the one outstanding, server-issued offer for this member and game.
    if (remaining===entry.seconds && entry.ticket===v.choice?.ticket && v.choice.seconds<=remaining) {
      row.playtimeSec+=v.choice.seconds;
      if (v.choice.seconds) mark.projected=row.playtimeSec;
      decisions[id]={done:true,credited:v.choice.seconds};
      continue;
    }
    if (remaining!==entry.seconds) entry.ticket=randomBytes(16).toString("hex");
    entry.seen=sample;
    entry.seconds=remaining;
    entry.target=row.playtimeSec+remaining;
    review??={titleId:id,seconds:remaining,ticket:entry.ticket};
  }
  return review;
}
