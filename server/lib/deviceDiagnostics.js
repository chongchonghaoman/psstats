// Private, bounded support records. They are deliberately outside the profile,
// view, friend and export namespaces. The verified device chooses the account.
const scans = new Set(["ok","missing_playtime","estimated_playtime","empty","database_unavailable","no_user_table","read_error"]);
const activities = new Set(["not_needed","ok","unavailable","no_user_fields","no_matches","limited","read_error","no_user"]);
const fields = ["schema","version","fw","scan","library","native_column","activity","activity_games",
  "activity_sessions","unknown_times","zero_times"];
const probes = ["glt_positive","concept_matched","concept_positive","access_dates"];
const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;

export function scanSummary(raw) {
  if (!raw || raw.schema !== "psstats.diagnostics/1") return null;
  const extended = Object.hasOwn(raw,"glt_positive");
  const keys = extended ? [...fields,...probes] : fields;
  if (Object.keys(raw).length !== keys.length || !keys.every(key => Object.hasOwn(raw,key)) ||
      typeof raw.version !== "string" || !/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-rc\d{1,3})?$/.test(raw.version) ||
      typeof raw.fw !== "string" || !/^0x[\da-f]{8}$/i.test(raw.fw) ||
      typeof raw.native_column !== "boolean" || !scans.has(raw.scan) || !activities.has(raw.activity) ||
      !count(raw.library,500) || !count(raw.unknown_times,raw.library) || !count(raw.zero_times,raw.library) ||
      !count(raw.activity_games,raw.library) || !count(raw.activity_sessions,30000) ||
      raw.unknown_times + raw.zero_times + raw.activity_games > raw.library ||
      raw.activity_sessions < raw.activity_games ||
      (raw.activity_games > 0) !== (raw.activity_sessions > 0) ||
      (raw.activity_games > 0) !== (raw.activity === "ok")) return null;
  // -1 marks an unavailable probe. A measured zero is distinct.
  if (extended && (!(raw.glt_positive === -1 || count(raw.glt_positive,raw.library)) ||
      !count(raw.access_dates,raw.library) ||
      !(raw.concept_matched === -1 && raw.concept_positive === -1 ||
        count(raw.concept_matched,raw.library) && count(raw.concept_positive,raw.concept_matched)))) return null;
  return Object.fromEntries(keys.map(key=>[key,raw[key]]));
}

export function diagnosticKey(account, kind) {
  if (account?.kind !== "member" || !/^[a-f0-9]{32}$/.test(account.id) ||
      !["synced","held","time-fields"].includes(kind)) throw new Error("Invalid diagnostic key");
  return `members/${account.id}/diagnostics/${kind}.json`;
}

export async function saveDiagnostic(store, account, kind, report, nowMs) {
  const key = diagnosticKey(account,kind);
  const receivedAt = new Date(nowMs).toISOString();
  // Replace the previous record of this kind. A paused scan must never erase
  // the per-title evidence from the most recent successful profile sync.
  const previous = await store.get(key,{type:"json",consistency:"strong"});
  if (previous?.receivedAt > receivedAt) return;
  await store.set(key,JSON.stringify({...report,receivedAt}),{cacheControl:"private, no-store"});
}

export async function recordSyncedDiagnostics(store, account, input, profile, nowMs) {
  const hasSummary = Object.hasOwn(input,"diagnostics");
  const {date_sources: dates,...counters} = input.diagnostics || {};
  const summary = scanSummary(counters);
  if (hasSummary && !summary) return;
  // The compact sequence follows only library entries, never standalone
  // trophy packs. Resolve to validated title IDs before storing it.
  if (dates !== undefined && (typeof dates !== "string" || dates.length !== summary?.library ||
      !/^[CPA-]*$/.test(dates))) return;
  const dateCodes = {C:"lastPlayedDateOnConsole",P:"lastPlayedDate",A:"lastAccessTime","-":"none"};
  const dateSources = {};
  // RC2 already sends these two signals. Never infer its firmware, log
  // coverage or the origin of an unmarked positive counter.
  if (!summary && !input.games.some(g=>g.playtimeEstimated === true || g.playtimeSec === null)) return;
  const accepted = new Set(profile.games.filter(g=>!g.trophyOnly).map(g=>g.titleId));
  const sources = {};
  let estimated=0, unknown=0, zero=0, library=0;
  for (const game of input.games) {
    if (game.trophyOnly || typeof game.titleId !== "string") continue;
    const id = game.titleId.trim().toUpperCase();
    if (id.startsWith("NPWR")) continue;
    library++;
    let source;
    if (game.playtimeSec == null) { source="unknown"; unknown++; }
    else if (game.playtimeSec === 0) { source="zero"; zero++; }
    else if (game.playtimeEstimated === true) { source="activity"; estimated++; }
    else source = summary ? "native" : "reported";
    if (accepted.has(id)) {
      sources[id] = source;
      if (dates) dateSources[id] = dateCodes[dates[library-1]];
    }
  }
  if (summary && (library !== summary.library || estimated !== summary.activity_games ||
      zero !== summary.zero_times || unknown !== summary.unknown_times)) return;
  const report = summary || {schema:"psstats.sources/1",library,unknown_times:unknown,
    zero_times:zero,activity_games:estimated};
  const captureTimeAdjusted = Date.parse(input.capturedAt) !== Date.parse(profile.capturedAt);
  await saveDiagnostic(store,account,"synced",{...report,capturedAt:profile.capturedAt,sources,
    captureTimeAdjusted,...(dates && {dateSources})},nowMs);
}
