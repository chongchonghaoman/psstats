const CACHE_PREFIX = "ps5stats-member-art-v1-";
const OWNER_KEY = "ps5stats.cover-owner.v1";
const MEMORY_ITEMS = 96, MEMORY_BYTES = 16 * 1024 * 1024, DISK_ITEMS = 160;
const selector = "img[data-private-src]";
const ownCover = /^(\.\/api\/view\/img\/[a-f0-9]{64})(?:\?thumb=v1)?$/i;

// The marker identifies the currently verified cache. It cannot authorize a
// read: each new document must first supply the member returned by /auth/me.
function marker() {
  try { return localStorage.getItem(OWNER_KEY); } catch { return undefined; }
}

function nextMarker(previous, member) {
  // Two tabs observing the same login transition pick the same partition.
  const generation = Number(previous?.split("-")[1]) || 0;
  return member + "-" + (generation + 1);
}

async function discardOtherCaches(keep) {
  try {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) &&
      name !== CACHE_PREFIX + keep && marker() === keep).map(name => caches.delete(name)));
  } catch {} // Private browsing and quota restrictions can disable Cache Storage.
}

async function openCache(scope) {
  if (!scope.token || marker() !== scope.token) return null;
  const name = CACHE_PREFIX + scope.token;
  try {
    const cache = await caches.open(name);
    if (marker() === scope.token) return cache;
    await caches.delete(name);
  } catch {}
  return null;
}

async function limitCache(scope, cache) {
  // Check on the first write and then in batches. keys() is in insertion order.
  if (scope.writes++ % 12 !== 0) return;
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - DISK_ITEMS)).map(key => cache.delete(key)));
}

export function privateImages(container, retained = () => false) {
  const tracked = new Map(), ownImages = new Map();
  let scope, changes, viewport, observed = marker();

  function current(owner) {
    return owner && scope === owner && owner.verified() && (!owner.token || marker() === owner.token);
  }
  function dispose(entry) {
    entry.controller.abort();
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
  function prune() {
    let bytes = 0;
    for (const entry of ownImages.values()) bytes += entry.size || 0;
    for (const [key, entry] of ownImages) {
      if (ownImages.size <= MEMORY_ITEMS && bytes <= MEMORY_BYTES) break;
      if (entry.users || !entry.url) continue;
      bytes -= entry.size;
      ownImages.delete(key);
      dispose(entry);
    }
  }
  function release(img, item) {
    tracked.delete(img);
    viewport?.unobserve(img);
    if (!item.entry) return;
    if (img.getAttribute("src") === item.entry.url) img.removeAttribute("src");
    item.entry.users--;
    if (!item.own) dispose(item.entry);
  }
  function sweep() {
    for (const [img, item] of tracked) {
      if (!container.contains(img) && !(item.own && retained(img))) release(img, item);
    }
    prune();
  }
  function reset() {
    changes?.disconnect();
    changes = null;
    for (const [img, item] of tracked) release(img, item);
    viewport?.disconnect();
    viewport = null;
    for (const entry of ownImages.values()) dispose(entry);
    ownImages.clear();
    scope = null;
  }
  window.addEventListener("storage", event => {
    if ((event.key === OWNER_KEY || event.key === null) && scope?.token && marker() !== scope.token) reset();
  });

  async function read(url, item, entry, owner, priority) {
    const signal = entry.controller.signal;
    const check = () => {
      if (signal.aborted || !current(owner)) throw Error("session_changed");
    };
    const cache = item.own && await owner.cache;
    const readOrFetch = async () => {
      check();
      if (cache) {
        const hit = await cache.match(url).catch(() => null);
        if (hit) return hit.blob();
      }
      check();
      const response = await fetch(url, {
        credentials:"same-origin", mode:"same-origin", redirect:"error", cache:"no-store", priority, signal
      });
      if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("image/") ||
          (item.own && response.headers.get("X-PSStats-Member") !== owner.id)) throw Error("image_unavailable");
      const blob = await response.blob();
      check();
      if (cache) {
        try {
          // X-PSStats-Member explicitly opts this immutable hash into the
          // member's app cache. HTTP intermediaries may replace Cache-Control.
          await cache.put(url, new Response(blob, {headers:{"Content-Type":blob.type}}));
          await limitCache(owner, cache);
        } catch {} // A full disk must still allow the downloaded image to render.
      }
      return blob;
    };
    // Also coalesce a simultaneous miss from two tabs where Web Locks exist.
    if (cache && navigator.locks) {
      try {
        return await navigator.locks.request(CACHE_PREFIX + owner.token + url, {signal}, readOrFetch);
      } catch (error) {
        if (error.name !== "SecurityError" && error.name !== "NotSupportedError") throw error;
      }
    }
    return readOrFetch();
  }

  // Fetch failures and browser decode errors follow the same path. Only a
  // thumbnail has a different original URL, so this can retry at most once.
  function handleError(img) {
    const item = tracked.get(img);
    if (!item || !current(scope) || !(container.contains(img) || item.own && retained(img))) return true;
    if (!item.own) return false;
    const key = img.dataset.privateSrc;
    const original = ownCover.exec(key)?.[1];
    release(img, item);
    if (!original || original === key) {
      // Do not let prepare() replace a public fallback on a retained panel.
      delete img.dataset.privateSrc;
      return false;
    }
    img.dataset.privateSrc = original;
    tracked.set(img, {own:true});
    load(img);
    return true;
  }
  function load(img) {
    const item = tracked.get(img), owner = scope;
    if (!item || item.entry || !current(owner)) return;
    viewport?.unobserve(img);
    const key = img.dataset.privateSrc;
    let entry = item.own && ownImages.get(key);
    if (entry) {
      ownImages.delete(key);
      ownImages.set(key, entry);
    } else {
      entry = {users:0, controller:new AbortController()};
      if (item.own) ownImages.set(key, entry);
      entry.ready = read(key, item, entry, owner, img.fetchPriority === "high" ? "high" : "auto")
        .then(blob => {
          if (!current(owner) || entry.controller.signal.aborted) throw Error("session_changed");
          entry.size = blob.size;
          entry.url = URL.createObjectURL(blob);
          prune();
        }).catch(error => {
          if (ownImages.get(key) === entry) ownImages.delete(key);
          throw error;
        });
    }
    item.entry = entry;
    entry.users++;
    if (entry.url) { img.src = entry.url; return; }
    entry.ready.then(() => {
      if (current(owner) && tracked.get(img) === item && (container.contains(img) || item.own && retained(img))) img.src = entry.url;
    }, () => {
      if (current(owner) && tracked.get(img) === item && !handleError(img)) img.dispatchEvent(new Event("error"));
    });
  }
  function track(img) {
    if (!container.contains(img) || tracked.has(img) || !current(scope)) return;
    const key = img.dataset.privateSrc;
    // Friend permissions can change. Only exact content-addressed own image
    // URLs may enter either reusable cache. Thumbnail and original stay distinct.
    const own = ownCover.test(key);
    tracked.set(img, {own});
    if (!viewport || img.loading === "eager" || ownImages.has(key)) load(img);
    else viewport.observe(img);
  }
  // Stage the destination's actual nodes. An object URL identifies compressed
  // bytes; it does not guarantee that WebKit can paint a newly created <img>.
  async function prepare(panel) {
    const owner = scope;
    if (!current(owner)) return;
    const groups = new Map();
    for (const img of panel.querySelectorAll(selector)) {
      const key = img.dataset.privateSrc;
      if (!ownCover.test(key)) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(img);
    }
    if (!groups.size) return;
    let cache, disk;
    if ([...groups.keys()].some(key => !ownImages.has(key))) {
      cache = await owner.cache;
      // A single bounded listing avoids one disk operation per missing game.
      if (cache) disk = new Set((await cache.keys().catch(() => [])).map(request => request.url));
    }
    await Promise.all([...groups].map(async ([key, nodes]) => {
      if (!current(owner)) return;
      let entry = ownImages.get(key);
      if (!entry && disk?.has(new URL(key, document.baseURI).href)) {
        const hit = await cache.match(key).catch(() => null);
        const blob = hit && await hit.blob().catch(() => null);
        if (!blob || !current(owner) || !retained(nodes[0])) return;
        entry = ownImages.get(key);
        if (!entry) {
          entry = {users:0, controller:new AbortController(), size:blob.size, url:URL.createObjectURL(blob)};
          ownImages.set(key, entry);
        }
      }
      // Genuine network misses remain lazy. Never wait for a download to
      // switch tabs; only local, already-authorized bytes gate presentation.
      if (!retained(nodes[0])) return;
      if (!entry?.url) {
        // Start the hero's miss while its panel is staged, ahead of the
        // noncritical icons and social feed. Never await network here.
        const eager = nodes.find(img => img.loading === "eager" && !tracked.has(img));
        if (eager) {
          tracked.set(eager, {own:true});
          load(eager);
        }
        return;
      }
      await Promise.all(nodes.map(async img => {
        let item = tracked.get(img);
        if (item?.entry === entry && img.getAttribute("src") === entry.url && img.complete && img.naturalWidth) return;
        if (!item) tracked.set(img, item = {own:true});
        if (!item.entry) {
          viewport?.unobserve(img);
          item.entry = entry;
          entry.users++;
        }
        img.loading = "eager";
        if (img.getAttribute("src") !== entry.url) img.src = entry.url;
        await img.decode().catch(() => {});
      }));
    }));
  }
  return {
    prepare, sweep, handleError,
    setAccount(account, verified = () => true) {
      if (account?.kind !== "member" || !/^[0-9a-f]{32}$/.test(account.id)) { reset(); return; }
      if (current(scope) && scope.id === account.id) return;
      reset();
      let token = marker();
      const prefix = account.id + "-";
      if (token !== undefined && !token?.startsWith(prefix)) {
        try {
          token = nextMarker(token, account.id);
          localStorage.setItem(OWNER_KEY, token);
        } catch { token = undefined; }
      }
      observed = token;
      scope = {id:account.id, token, writes:0, verified};
      scope.cache = openCache(scope);
      if (token) void discardOtherCaches(token);
    },
    start() {
      if (changes || !current(scope)) return;
      if (typeof IntersectionObserver === "function") viewport = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) load(entry.target);
      }, {rootMargin:"240px"});
      changes = new MutationObserver(records => {
        sweep();
        for (const record of records) for (const node of record.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches(selector)) track(node);
          else node.querySelectorAll(selector).forEach(track);
        }
        prune();
      });
      changes.observe(container, {childList:true, subtree:true});
      container.querySelectorAll(selector).forEach(track);
    },
    clear({purge = true} = {}) {
      const token = scope?.token ?? observed;
      reset();
      if (purge && token === marker() && token !== undefined) {
        try {
          const guest = token?.startsWith("guest-") ? token : nextMarker(token, "guest");
          if (guest !== token) localStorage.setItem(OWNER_KEY, guest);
          void discardOtherCaches(guest);
        } catch {}
      }
      observed = marker();
    },
  };
}
