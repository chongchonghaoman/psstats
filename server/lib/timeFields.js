import {diagnosticKey} from "./deviceDiagnostics.js";

export const MAX_FIELD_REPORT_BYTES = 192 * 1024;
const rootKeys = ["schema","version","fw","library","libraryHash","activity","columns","app","log","pe","limited"];
const baseKeys = ["table","name","type","scope"];
const statuses = new Set(["unavailable","no_library","no_user_fields","ok","error","limited"]);
const activity = new Set(["not_needed","ok","unavailable","no_user_fields","no_matches","limited","read_error","no_user"]);
const appTypes = new Set(["integer","real","text","blob","numeric","date","unknown"]);
const eventTypes = new Set(["integer","real","text","true","false","null","array","object","mixed"]);
const rootStatus = new Set(["unavailable","ok","no_table","limited"]);
const isCount = (n,max) => Number.isSafeInteger(n) && n>=0 && n<=max;
const exact = (obj,keys) => obj && typeof obj==="object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key=>Object.hasOwn(obj,key));

// Keep in sync with time_fields.c. A device cannot post unstructured database
// values, table suffixes containing user IDs, names, arbitrary URLs or logs.
function identifier(s) {
  if (typeof s!=="string" || s.length>63 || !/^_*[a-z][a-z0-9_]*$/i.test(s)) return "";
  const key=s.replaceAll("_","").toLowerCase();
  if (key==="usercontrolleractivetime") return key;
  return /user|account|owner|password|name|token|secret|credential|email|address|serial|url|path|file|device|license|message|purchase|install|network|cookie|auth|key|uuid|profile|ipaddr|id$|\d{5}/.test(key) ? "" : key;
}
function timeName(s) {
  const k=identifier(s);
  return /duration|elapsed|runtime|playtime|playedtime|playdate|dateplayed|fgtime|bgtime|activetime|foregroundtime|backgroundtime|usagetime|totaltime|accumulatedtime|accumtime|runningtime|lastaccess|lastinteract|timeplayed|timespent|timeingame|firstplayed|lastplayed|sessiontime|playcount|timesplayed|playlength|playseconds|playminutes|playhours|playticks|starttime|endtime|startdate|enddate|launchtime|launchcount|gametime|timeused|lastuse|lastlaunch|lastsession|cumulativeuse|playperiod|playfrequency|^usetime$|^uptime$/.test(k) ||
    (/play|game|session|active|activity|usage|running|launch|foreground|background|cumulative|accum|total|access|interact|resume|suspend/.test(k) &&
     /time|duration|sec|min|hour|day|tick|date|count|start|end|length|elapsed|stamp|index|millis|ms/.test(k));
}
const scalar = v => v===null || (typeof v==="string" && v.length<=32 &&
  (v==="-" || v==="?" || /^[+-]?\d{1,20}(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i.test(v) ||
   /^\d{4}-\d\d-\d\d(?:[T ][\d:.+Z-]{5,21})?$/.test(v)));
const observation = v => Array.isArray(v) ? v.length>=2 && v.length<=4 && v.every(scalar) : scalar(v);

function validColumn(col,library) {
  if (!col || !identifier(col.table) || !timeName(col.name)) return false;
  const {table,scope,type,name,values}=col;
  const expected = scope==="schema" ? baseKeys : scope==="member" || scope==="uid" ?
    [...baseKeys,"duplicates","values"] : [...baseKeys,"values"];
  if (!exact(col,expected)) return false;
  if (scope!=="schema" && (!library || !Array.isArray(values) || values.length!==library)) return false;
  if (table==="derived") {
    if (scope!=="derived" || type!=="integer" || !["sessionSeconds","sessionCount","sessionSlotSeconds",
        "sessionScalarSeconds","sessionTotalFgSeconds","sessionElapsedSeconds","sessionRtcSeconds"].includes(name)) return false;
    return values.every(v=>v===null || isCount(v,name==="sessionCount" ? 30000 : 30000*86400));
  }
  if (table==="log" || table==="pe") {
    return scope==="events" && eventTypes.has(type) && values.every(v=>isCount(v,300000));
  }
  if (!appTypes.has(type) || /^(?:log|pe|derived)$/i.test(table) || /_[a-f\d]{8,}$/i.test(table)) return false;
  if (scope==="schema") return true;
  return (scope==="member" || scope==="uid") && isCount(col.duplicates,30000) && values.every(observation);
}

export function timeFieldReport(raw) {
  if (!exact(raw,rootKeys) || raw.schema!=="psstats.time-fields/1" ||
      typeof raw.version!=="string" || !/^\d{1,3}\.\d{1,3}\.\d{1,3}-rc\d{1,3}$/.test(raw.version) ||
      typeof raw.fw!=="string" || !/^0x0[1-6][\da-f]{6}$/i.test(raw.fw) ||
      !isCount(raw.library,500) || typeof raw.libraryHash!=="string" || !/^[a-f\d]{64}$/.test(raw.libraryHash) ||
      typeof raw.limited!=="boolean" || !rootStatus.has(raw.app) || !activity.has(raw.activity) ||
      !statuses.has(raw.log) || !statuses.has(raw.pe) || !Array.isArray(raw.columns) || raw.columns.length>96 ||
      !raw.columns.every(col=>validColumn(col,raw.library))) return null;
  return Object.fromEntries(rootKeys.map(k=>[k,raw[k]]));
}

// Only the two most recent distinct snapshots. An identical automatic scan
// must not displace the pre-game observation needed for a comparison.
export async function saveTimeFields(store,account,report,nowMs) {
  const key=diagnosticKey(account,"time-fields");
  const existing=await store.get(key,{type:"json",consistency:"strong"});
  const previous=existing?.current;
  const receivedAt=new Date(nowMs).toISOString();
  if (previous) {
    const {receivedAt:last,...before}=previous;
    if (last>receivedAt || JSON.stringify(before)===JSON.stringify(report)) return;
  }
  await store.set(key,JSON.stringify({current:{...report,receivedAt},previous:previous||null}),
    {cacheControl:"private, no-store"});
}
