import test from "node:test";
import assert from "node:assert/strict";
import { makeFakeStore, FIXED_NOW_MS } from "./helpers.mjs";
import { setJson, getJson } from "../lib/store.js";
import { buildSessionCookie, createSessionToken, hashPasswordScrypt } from "../lib/viewAuth.js";
import { handleTrophyReference } from "../lib/trophies/referenceHandlers.js";
import { fetchReferencePage, normalizeCatalog, fetchCatalog } from "../lib/trophies/psray.js";
import { referenceByPack } from "../lib/trophies/reference.js";
import { attachTrophyMetadata } from "../lib/trophies/catalog.js";
import { refreshDirectory, browseDirectory } from "../lib/trophies/directory.js";

const npwr = "NPWR99898_00";
const fixtureMember = {kind:"member",id:"1".repeat(32),loginId:"A".repeat(16),username:"fixture"};
const languages = [{language_code:"en-US",source:"official",name:"Original title"},{language_code:"zh-Hans",source:"community",name:"Fan title"}];
const rawSet = {id:789, np_communication_id:npwr, platform:["PS3","PSVITA"], default_language:"en-US",name:"Original title"};
const catalog = normalizeCatalog({trophy_set:rawSet, available_languages:languages,display_language:"zh-Hans",groups:[{
  psn_group_id:"default",name:"Base game",localized_name:"Fan group",trophies:[{
    psn_group_id:"default",np_communication_id:npwr,psn_trophy_id:0,id:123456,type:"gold",is_hidden:true,
    name:"Official trophy",localized_name:"Fan name",detail:"Original description",icon_url:"https://example.test/icon.png"
  }]
}]},npwr,"");

test("global search returns real catalogue totals, exact game IDs and platforms, without personal or unofficial text",async()=>{
  let request;
  const fetchImpl = async (url, options) => {
    request=new URL(url);
    assert.equal(options.credentials,"omit");
    return Response.json({data:[{...rawSet,available_languages:languages,display_language:"zh-Hans",localized_name:"Fan title",recent_players:[{psnid:"private"}],defined_trophies:{gold:1}}],
      meta:{page:2,per_page:24,total:108,total_pages:5}});
  };
  const page = await fetchReferencePage({query:"Original",platform:"PSVITA",page:2},{fetchImpl});
  assert.equal(request.searchParams.get("q"),"Original");
  assert.equal(request.searchParams.get("platform[]"),"PSVITA");
  assert.equal(request.searchParams.get("page"),"2");
  assert.equal(page.total,108);
  assert.deepEqual(page.games,[{npwr,name:"Original title",platforms:["PS3","PSVITA"],total:1,iconUrl:null}]);
});

test("directory accepts locale, forwards publisher language, and isolates locale cache",async()=>{
  const store=makeFakeStore(); let calls=0; const readPage=async(params)=>{calls++; return {games:[{npwr,name:params.lang,total:1,platforms:[],iconUrl:null}],page:1,perPage:24,total:1,totalPages:1};};
  const env={PS5_VIEW_PASS_HASH:hashPasswordScrypt("fixture",{N:1024}),PS5_SESSION_SECRET:"reference-test-secret-local-1234567890"};
  const cookie=buildSessionCookie(createSessionToken(env.PS5_SESSION_SECRET,FIXED_NOW_MS,fixtureMember)).split(";")[0];
  const call=lang=>handleTrophyReference(new Request(`https://ps.example/api/view/trophy-reference?lang=${lang}&q=x`,{headers:{Cookie:cookie}}),env,store,{now:FIXED_NOW_MS,readPage});
  assert.equal((await call("fr")).status,200); assert.equal((await call("de")).status,200); assert.equal(calls,2); assert.equal((await call("fr")).status,200); assert.equal(calls,2);
  assert.equal((await call("xx")).status,400);
});

test("a pack outside the player's library works by NPWR and retains its official PSN ID, grouping and stale fallback",async()=>{
  const store=makeFakeStore(); let calls=0;
  const retrieve=async(id,options)=>{calls++;assert.equal(id,npwr);assert.equal(options.platform,"");return catalog;};
  const first=await referenceByPack(npwr,store,{now:FIXED_NOW_MS,retrieve});
  assert.equal(first.name,"Original title");
  assert.deepEqual(first.groups,[{id:"default",name:"Base game"}]);
  assert.equal(first.rows[0].id,0);
  assert.equal(first.rows[0].name,"Official trophy");
  assert.equal(first.rows[0].hidden,true);
  assert.equal(Object.hasOwn(first.rows[0],"earned"),false);
  assert.deepEqual(await referenceByPack(npwr,store,{now:FIXED_NOW_MS+3600000,retrieve}),first);
  assert.equal(calls,1);
  const synced=await attachTrophyMetadata({platform:"PSVITA",npwr,trophies:{list:[{id:0,grade:"gold",earned:true,earnedAt:"2026-12-01T02:45:00Z"}]}},
    store,{now:FIXED_NOW_MS+3600000,fetchImpl:async()=>{throw new Error("offline");}});
  assert.equal(synced.trophies.list[0].name,"Official trophy");
  assert.equal(synced.trophies.list[0].earnedAt,"2026-12-01T02:45:00Z");
  const stale=await referenceByPack(npwr,store,{now:FIXED_NOW_MS+2*86400000,retrieve:async()=>{throw new Error("offline");}});
  assert.equal(stale.stale,true);assert.deepEqual(stale.rows,first.rows);
  assert.equal(await store.get("view/games.json"),null);
});

test("daily global directory is available without a personal game library and survives an upstream outage",async()=>{
  const store=makeFakeStore();
  const list={games:[{npwr}],page:1,total:43000,perPage:24,totalPages:1792};
  assert.equal((await refreshDirectory(store,FIXED_NOW_MS,async()=>list)).sets,43000);
  const offline=async()=>{throw new Error("offline");};
  assert.deepEqual(await browseDirectory(store,{platform:"",query:"",page:1},{now:FIXED_NOW_MS,readPage:offline}),list);
  assert.equal((await refreshDirectory(store,FIXED_NOW_MS+86400000,offline)).state,"unavailable");
  assert.equal((await browseDirectory(store,{platform:"",query:"",page:1},{now:FIXED_NOW_MS+86400000,readPage:offline})).stale,true);
});

test("private reference routes authenticate before querying, validate search options, and return a clean missing-pack result",async()=>{
  const store=makeFakeStore();
  const env={PS5_VIEW_PASS_HASH:hashPasswordScrypt("fixture",{N:1024}),PS5_SESSION_SECRET:"reference-test-secret-local-1234567890"};
  const cookie=buildSessionCookie(createSessionToken(env.PS5_SESSION_SECRET,FIXED_NOW_MS,fixtureMember)).split(";")[0];
  const call=(path,auth,options={})=>handleTrophyReference(new Request("https://ps.example/api/view/trophy-reference"+path,
    {headers:auth?{Cookie:cookie}:{}}),env,store,{now:FIXED_NOW_MS,...options});
  let count=0;
  const readPage=async()=>{count++;return {games:[],total:0,totalPages:0,page:1,perPage:24};};
  assert.equal((await call("?q=unplayed",false,{readPage})).status,401);
  assert.equal((await call("?platform=invalid",true,{readPage})).status,400);
  assert.equal((await call("?page=0",true,{readPage})).status,400);
  assert.equal(count,0);
  assert.equal((await call("?q=unplayed&platform=PS3",true,{readPage})).status,200);
  assert.equal(count,1);
  assert.equal((await call("/NPWR99999_99",true,{detail:true,retrieve:async()=>null})).status,404);
  assert.equal((await call("/not-a-pack",true,{detail:true})).status,400);
});

test("detail references accept bounded locales, cache each locale, and reject unknown languages",async()=>{
  const store=makeFakeStore(); let calls=0;
  const retrieve=async(id, options)=>{calls++; assert.equal(options.lang, "zh-Hans"); return catalog;};
  const env={PS5_VIEW_PASS_HASH:hashPasswordScrypt("fixture",{N:1024}),PS5_SESSION_SECRET:"reference-test-secret-local-1234567890"};
  const cookie=buildSessionCookie(createSessionToken(env.PS5_SESSION_SECRET,FIXED_NOW_MS,fixtureMember)).split(";")[0];
  const req=lang=>new Request(`https://ps.example/api/view/trophy-reference/${npwr}?lang=${lang}`,{headers:{Cookie:cookie}});
  const first=await handleTrophyReference(req("zh-CN"),env,store,{now:FIXED_NOW_MS,retrieve,detail:true});
  assert.equal(first.status,200); const body=await first.json(); assert.equal(body.language,"en-US"); assert.equal(body.languageSource,"official");
  await handleTrophyReference(req("zh-CN"),env,store,{now:FIXED_NOW_MS+3600000,retrieve,detail:true}); assert.equal(calls,1);
  assert.equal((await handleTrophyReference(req("xx"),env,store,{now:FIXED_NOW_MS,retrieve,detail:true})).status,400);
});

test("parallel locale reads do not consume or overwrite a recent Chinese daily seed",async()=>{
  const store = makeFakeStore();
  const dailyKey = `catalog/psn-daily/${npwr}.json`;
  await setJson(store,dailyKey,{catalog:{...catalog,language:"zh-Hans"},checkedAt:FIXED_NOW_MS});
  const calls = [];
  const retrieve = async (_id, {lang}) => {
    calls.push(lang);
    return {...catalog, language:lang};
  };
  const read = locale => referenceByPack(npwr,store,{now:FIXED_NOW_MS,retrieve,locale});
  const [fr,de] = await Promise.all([read("fr"),read("de")]);
  assert.deepEqual(calls.sort(),["de-DE","fr-FR"]);
  assert.equal(fr.language,"fr-FR");
  assert.equal(de.language,"de-DE");
  assert.equal((await getJson(store,dailyKey)).catalog.language,"zh-Hans");
  assert.equal(await getJson(store,`catalog/reference-v1/sets/${npwr}.json`),null);
});

test("publisher fallback prefers English over another official default and selects ar-AE",async()=>{
  const titles = {"fr-FR":"Titre français","en-US":"English title","ar-AE":"عنوان عربي"};
  const calls = [];
  const fetchImpl = async url => {
    const requested = new URL(url).searchParams.get("lang");
    calls.push(requested);
    const display = Object.hasOwn(titles,requested) ? requested : "fr-FR";
    const trophy = {psn_group_id:"default",np_communication_id:npwr,psn_trophy_id:0,
      type:"gold",is_hidden:false,name:"Titre français",localized_name:titles[display]};
    return Response.json({data:{
      trophy_set:{...rawSet,default_language:"fr-FR"}, display_language:display,
      available_languages:Object.entries(titles).map(([language_code,name])=>({language_code,source:"official",name})),
      groups:[{psn_group_id:"default",name:"Base",trophies:[trophy]}]
    }});
  };
  const read = lang => fetchCatalog(npwr,{platform:"",lang,knownId:rawSet.id,fetchImpl});
  const fallback = await read("fa-IR");
  assert.equal(fallback.language,"en-US");
  assert.equal(fallback.rows[0].name,"English title");
  const arabic = await read("ar-AE");
  assert.equal(arabic.language,"ar-AE");
  assert.equal(arabic.rows[0].name,"عنوان عربي");
  assert.deepEqual(calls,["fa-IR","en-US","ar-AE"]);
});

test("localized private metadata preserves progress fields and rejects grade/group mismatch",async()=>{
  const store=makeFakeStore(); const localized={...catalog,language:"fr-FR",rows:{0:{...catalog.rows[0],name:"Trophée FR",detail:"Détail"}}};
  await setJson(store,`catalog/reference-v1/sets/${npwr}/fr.json`,{catalog:localized,checkedAt:FIXED_NOW_MS});
  const game={platform:"PSVITA",npwr,trophies:{list:[{id:0,grade:"gold",groupId:"default",earned:true,earnedAt:"2026-12-01T02:45:00Z",hidden:true},{id:0,grade:"silver",groupId:"other",earned:true,earnedAt:"keep",name:"Original"}]}};
  const out=await attachTrophyMetadata(game,store,{now:FIXED_NOW_MS,locale:"fr",cachedOnly:true});
  assert.equal(out.trophies.list[0].name,"Trophée FR"); assert.equal(out.trophies.list[0].earnedAt,"2026-12-01T02:45:00Z"); assert.equal(out.trophies.list[0].hidden,true);
  assert.equal(out.trophies.list[1].name,"Original"); assert.equal(out.trophies.list[1].grade,"silver");
});
