import test from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {handleAuthRegister} from "../cloud-functions/api/auth/register.js";
import {handleAuthLogin} from "../cloud-functions/api/auth/login.js";
import {authenticateViewRequest, hashPasswordScrypt} from "../lib/viewAuth.js";
import {usernamePrefix} from "../lib/accounts.js";
import {isSameSiteSubmission} from "../lib/http.js";
import {makeFakeStore, FIXED_NOW_MS as now} from "./helpers.mjs";
const site="https://ps.metrolabs.mobi";
test("the deployed gateway preserves the public Origin while rewriting its internal request URL",()=>{
  const req=origin=>new Request("http://internal.function.example/api/auth/register",{headers:{origin}});
  assert.equal(isSameSiteSubmission(req(site)),true);
  assert.equal(isSameSiteSubmission(req("https://elsewhere.example")),false);
});
const env={PS5_VIEW_PASS_HASH:hashPasswordScrypt("private-test",{N:1024}),PS5_SESSION_SECRET:"scoped-identity-test-secret-32-bytes-long"};
const request=(body,origin=site)=>new Request(site+"/api/auth/login",{method:"POST",body:JSON.stringify(body),headers:{"Content-Type":"application/json",Origin:origin}});
test("public identity, alias ambiguity, ID login and separation from owner passwords",async()=>{
  const s=makeFakeStore(), body={username:"小明",password:"password-test"};
  const r=await handleAuthRegister(request(body),env,s,now);
  assert.equal(r.status,201);const a=(await r.json()).account;
  assert.match(a.loginId,/^[A-Z0-9]{16}$/);
  assert.equal((await handleAuthRegister(request(body),env,s,now)).status,409);
  assert.equal((await handleAuthLogin(request(body),env,s,now)).status,200);
  await s.set(usernamePrefix("小明")+"another.json", JSON.stringify({loginId:"0000000000000000"}));
  assert.equal((await handleAuthLogin(request(body),env,s,now)).status,401);
  assert.equal((await handleAuthLogin(request({loginId:a.loginId,password:body.password}),env,s,now)).status,200);
  for(const fields of [{username:""},{loginId:"0000000000000000"}])
    assert.equal((await handleAuthLogin(request({...fields,password:"private-test"}),env,s,now)).status,401);
  assert.equal((await handleAuthRegister(request(body,"https://other.example"),env,s,now)).status,403);
  assert.equal((await handleAuthRegister(request({username:"a",password:"short"}),env,s,now)).status,400);
});
test("one public sign-in field accepts both aliases and disambiguates colliding credentials", async()=>{
  const store=makeFakeStore();
  const account=async (username,password)=>(await (await handleAuthRegister(request({username,password}),env,store,now)).json()).account;
  const login=async (identity,password)=>handleAuthLogin(request({identity,password}),env,store,now);
  const first=await account("first-player","first-password");
  const second=await account(first.loginId,"second-password");
  assert.equal((await (await login("first-player","first-password")).json()).account.id,first.id);
  assert.equal((await (await login(first.loginId.toLowerCase(),"first-password")).json()).account.id,first.id);
  assert.equal((await (await login(first.loginId,"second-password")).json()).account.id,second.id);
  const third=await account(second.loginId,"second-password");
  const conflict=await login(second.loginId,"second-password");
  assert.equal(conflict.status,409);
  assert.equal((await conflict.json()).error,"choose_identity_kind");
  for (const [key,id] of [["username",third.id],["loginId",second.id]]) {
    const chosen=await handleAuthLogin(request({[key]:second.loginId,password:"second-password"}),env,store,now);
    assert.equal((await chosen.json()).account.id,id);
  }
  assert.equal((await login("","private-test")).status,401);
});
test("only a complete member identity can view; exp-only and malformed claims are rejected",()=>{
  function signed(claims) {
    const data=Buffer.from(JSON.stringify({exp:Math.floor(now/1000)+100,...claims})).toString("base64url");
    const sig=createHmac("sha256",env.PS5_SESSION_SECRET).update(data).digest("base64url");
    return authenticateViewRequest(new Request(site,{headers:{cookie:"ps5s="+data+"."+sig}}),env,now);
  }
  assert.equal(signed({}).ok,false);
  assert.equal(signed({kind:"member"}).ok,false);
  assert.equal(signed({accountId:"placeholder"}).ok,false);
  assert.equal(signed({kind:"member",id:"0".repeat(32),loginId:"A".repeat(16),username:""}).ok,false);
  assert.equal(signed({kind:"member",id:"0".repeat(32),loginId:"A".repeat(16),username:"x",extra:true}).ok,false);
});

test("member auth is unavailable without the session secret, even when the former owner hash is present", async()=>{
  const store=makeFakeStore();
  const configured={PS5_VIEW_PASS_HASH:env.PS5_VIEW_PASS_HASH};
  const missing=await handleAuthLogin(request({username:"x",password:"private-test"}),configured,store,now);
  assert.equal(missing.status,503);
  assert.equal((await missing.json()).error,"auth_unavailable");
  assert.equal(missing.headers.has("set-cookie"),false);
});
