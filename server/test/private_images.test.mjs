import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";

const source = readFileSync(new URL("../private-images.js", import.meta.url), "utf8").replace("export function", "function");
const alice = {kind:"member", id:"a".repeat(32)}, bob = {kind:"member", id:"b".repeat(32)};
const cover = "./api/view/img/" + "1".repeat(64);
const friend = "./api/member/friend-img?loginId=0000000000000001&hash=" + "1".repeat(64);
const baseURI = "https://psstats.test/";
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(check) {
  const until = Date.now() + 2000;
  while (!check() && Date.now() < until) await nextTurn();
  assert.ok(check());
}
const image = id => new Response("image", {headers:{"Content-Type":"image/png", "X-PSStats-Member":id,
  "Cache-Control":"private, no-store", Vary:"Cookie"}});

function browser(fetch) {
  const buckets = new Map(), saved = new Map(), events = [];
  const caches = {
    keys:async () => [...buckets.keys()], delete:async name => buckets.delete(name),
    async open(name) {
      if (buckets.has(name)) return buckets.get(name);
      const records = new Map();
      const bucket = {keys:async () => [...records.keys()].map(key => new Request(new URL(key, baseURI))),
        match:async key => records.get(key)?.clone(),
        put:async (key, response) => records.set(key, response), delete:async key => records.delete(key)};
      buckets.set(name, bucket);
      return bucket;
    }
  };
  function tab() {
    let changed;
    const nodes = new Set(), retained = new Set(), revoked = new Set();
    const container = {querySelectorAll:() => [...nodes], contains:img => nodes.has(img)};
    const manager = runInNewContext(source + "\nprivateImages(container, img => retained.has(img))", {
      MutationObserver:class {
        constructor(run) { this.run = run; }
        observe() { changed = this.run; }
        disconnect() { changed = null; }
      },
      window:{addEventListener:(_, fn) => events.push(fn)}, Node:{ELEMENT_NODE:1},
      localStorage:{getItem:key => saved.get(key) ?? null, setItem:(k,v) => saved.set(k,v)},
      URL:class extends URL { static revokeObjectURL(url) { revoked.add(url); URL.revokeObjectURL(url); } },
      Response, caches, fetch, AbortController, Event, navigator:{}, container, retained, document:{baseURI},
    });
    function render(...urls) {
      nodes.clear();
      for (const key of urls) nodes.add({nodeType:1, matches:() => true, dataset:{privateSrc:key},
        getAttribute(name) { return this[name]; }, removeAttribute(name) { delete this[name]; },
        dispatchEvent() { this.error = true; }});
      changed?.([{addedNodes:[...nodes]}]);
      return [...nodes];
    }
    return {manager, render, retained, revoked};
  }
  return {tab, buckets, notify() { for (const listener of events) listener({key:"ps5stats.cover-owner.v1"}); }};
}

test("verified own art coalesces requests, reuses decoded URLs and survives a new document", async () => {
  const requests = [];
  const site = browser(async key => { requests.push(key); return image(alice.id); });
  const first = site.tab();
  first.manager.setAccount(alice); first.manager.start();
  const [a, copy, thumb] = first.render(cover, cover, cover + "?thumb=v1");
  await waitFor(() => a.src && copy.src && thumb.src);
  assert.deepEqual(requests, [cover, cover + "?thumb=v1"]);
  assert.ok(a.src?.startsWith("blob:"));
  assert.equal(a.src, copy.src);
  assert.notEqual(a.src, thumb.src);
  const reused = a.src;
  assert.equal(first.render(cover)[0].src, reused);
  const reopened = site.tab();
  reopened.manager.start();
  const [pending] = reopened.render(cover);
  assert.equal(pending.src, undefined);
  reopened.manager.setAccount(alice); reopened.manager.start();
  await waitFor(() => pending.src);
  assert.ok(pending.src?.startsWith("blob:"));
  assert.equal(requests.length, 2);
  reopened.manager.clear();
  site.notify();
  assert.ok(first.revoked.has(reused));
  assert.equal(pending.src, undefined);
  await nextTurn();
  assert.equal(site.buckets.size, 0);
});

test("switching accounts discards stale completions, and mismatched response owners cannot populate the new cache", async () => {
  let complete;
  const site = browser(() => new Promise(resolve => { complete = resolve; }));
  const old = site.tab();
  old.manager.setAccount(alice); old.manager.start();
  const [late] = old.render(cover);
  await nextTurn();
  const newTab = site.tab();
  newTab.manager.setAccount(bob);
  complete(image(alice.id)); // even a transport that ignored abort
  await nextTurn();
  assert.equal(late.src, undefined);
  site.notify();
  old.manager.clear(); // delayed, old tab cannot wipe Bob's cache
  newTab.manager.start();
  const [wrong] = newTab.render(cover);
  await nextTurn();
  complete(image(alice.id));
  await nextTurn();
  assert.equal(wrong.error, true);
  assert.equal(wrong.src, undefined);
  assert.equal(site.buckets.size, 1);
  assert.deepEqual(await [...site.buckets.values()][0].keys(), []);
  newTab.manager.clear();
});

test("each friend image remount rechecks sharing and leaves no disk entry", async () => {
  let allowed = true, calls = 0;
  const site = browser(async (_, options) => {
    assert.equal(options.cache, "no-store");
    calls++;
    return allowed ? image(alice.id) : new Response(null, {status:403});
  });
  const tab = site.tab();
  tab.manager.setAccount(alice); tab.manager.start();
  const [visible] = tab.render(friend);
  await nextTurn();
  const oldUrl = visible.src;
  assert.ok(oldUrl?.startsWith("blob:"));
  allowed = false;
  const [denied] = tab.render(friend);
  await nextTurn();
  assert.ok(tab.revoked.has(oldUrl));
  assert.equal(denied.error, true);
  assert.equal(denied.src, undefined);
  assert.equal(calls, 2);
  assert.deepEqual(await [...site.buckets.values()][0].keys(), []);
  tab.manager.clear();
});

test("a detached cached cover stays bound and a new panel waits only for locally cached artwork to decode", async () => {
  const requests = [];
  const site = browser(async key => { requests.push(key); return image(alice.id); });
  const tab = site.tab();
  tab.manager.setAccount(alice); tab.manager.start();
  const [original] = tab.render(cover);
  await waitFor(() => original.src);
  tab.retained.add(original);
  tab.render();
  assert.ok(original.src);

  const reopened = site.tab();
  reopened.manager.setAccount(alice);
  let finishDecode, presented = false;
  const hit = {dataset:{privateSrc:cover}, getAttribute(name) { return this[name]; },
    removeAttribute(name) { delete this[name]; },
    decode() { return new Promise(resolve => { finishDecode = resolve; }); }};
  const miss = {dataset:{privateSrc:cover + "?thumb=v1"}};
  reopened.retained.add(hit);
  reopened.retained.add(miss);
  const ready = reopened.manager.prepare({querySelectorAll:() => [hit, miss]}).then(() => { presented = true; });
  await waitFor(() => finishDecode);
  assert.ok(hit.src.startsWith("blob:"));
  assert.equal(presented, false);
  finishDecode();
  await ready;
  assert.equal(miss.src, undefined);
  assert.deepEqual(requests, [cover]);
  reopened.manager.clear();
  assert.equal(hit.src, undefined);
  site.notify();
  assert.equal(original.src, undefined);
});

test("failed own thumbnails share one same-hash original and reuse it for detail", async () => {
  const thumb = cover + "?thumb=v1", requests = [];
  const site = browser(async key => {
    requests.push(key);
    return key === thumb ? new Response(null, {status:503}) : image(alice.id);
  });
  const tab = site.tab();
  tab.manager.setAccount(alice); tab.manager.start();
  const [first, second] = tab.render(thumb, thumb);
  await waitFor(() => first.src || first.error);
  assert.deepEqual(requests, [thumb, cover]);
  assert.equal(first.dataset.privateSrc, cover);
  assert.ok(first.src?.startsWith("blob:"));
  assert.equal(second.src, first.src);
  const original = first.src;
  assert.equal(tab.render(cover)[0].src, original);
  const keys = await [...site.buckets.values()][0].keys();
  assert.deepEqual(keys.map(key => key.url), [new URL(cover, baseURI).href]);
  tab.manager.clear();
});

test("an unavailable or unauthorized original stops the retry and friend thumbnails never use it", async () => {
  const thumb = cover + "?thumb=v1", other = friend + "&thumb=v1", requests = [];
  const site = browser(async key => {
    requests.push(key);
    return key === cover ? image(bob.id) : new Response(null, {status:404});
  });
  const tab = site.tab();
  tab.manager.setAccount(alice); tab.manager.start();
  const [missing] = tab.render(thumb);
  await waitFor(() => missing.error);
  assert.equal(missing.src, undefined);
  assert.deepEqual(requests, [thumb, cover]);
  const [denied] = tab.render(other);
  await waitFor(() => denied.error);
  assert.deepEqual(requests, [thumb, cover, other]);
  assert.deepEqual(await [...site.buckets.values()][0].keys(), []);
  tab.manager.clear();
});

test("a retained panel can recover while detached, but switching accounts cancels the original", async () => {
  const thumb = cover + "?thumb=v1", requests = [];
  let failThumb, finishOriginal;
  const site = browser((key, {signal}) => new Promise(resolve => {
    requests.push({key, signal});
    if (key === thumb) failThumb = resolve;
    else finishOriginal = resolve;
  }));
  const tab = site.tab();
  tab.manager.setAccount(alice); tab.manager.start();
  const [pending] = tab.render(thumb);
  await waitFor(() => failThumb);
  tab.retained.add(pending);
  tab.render();
  failThumb(new Response(null, {status:503}));
  await waitFor(() => finishOriginal);
  assert.deepEqual(requests.map(r => r.key), [thumb, cover]);
  tab.manager.setAccount(bob);
  assert.equal(requests[1].signal.aborted, true);
  finishOriginal(image(alice.id));
  await nextTurn();
  assert.equal(pending.src, undefined);
  assert.equal(pending.error, undefined);
  assert.deepEqual(await [...site.buckets.values()][0].keys(), []);
  tab.manager.clear();
});
