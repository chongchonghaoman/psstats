// Integration harness: real server/ handlers + in-memory fake store, plain HTTP on 127.0.0.1.
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2]; const token = process.argv[3]; const port = Number(process.argv[4] || 18990);
const imp = (p) => import(pathToFileURL(path.join(root, "server", p)).href);
const { makeFakeStore } = await imp("test/helpers.mjs");
const { handleUpload } = await imp("cloud-functions/api/ps5/upload.js");
const { handleObjectsCheck } = await imp("cloud-functions/api/ps5/objects/check.js");
const { handleObjectUpload } = await imp("cloud-functions/api/ps5/object.js");
const { handleReingest } = await imp("cloud-functions/api/ps5/reingest.js");
const store = makeFakeStore();
const env = { PS5_UPLOAD_TOKEN: token };
const routes = {
  "/api/ps5/upload": (r) => handleUpload(r, env, store, Date.now, "127.0.0.1"),
  "/api/ps5/objects/check": (r) => handleObjectsCheck(r, env, store),
  "/api/ps5/object": (r) => handleObjectUpload(r, env, store, Date.now),
  "/api/ps5/reingest": (r) => handleReingest(r, env, store, Date.now),
};
const log = [];
http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === "/__dump") {
    const out = {};
    for (const k of ["view/summary.json", "view/games.json", "view/saves.json", "stats/usage.json", "view/icons.json"]) {
      out[k] = await store.get(k, { type: "json" }).catch(() => null);
    }
    const games = out["view/games.json"];
    const list = Array.isArray(games) ? games : (games?.games || []);
    out.details = {};
    for (const g of list.slice(0, 40)) { const id = g.titleId || g.id; if (id) out.details[id] = await store.get(`view/game/${id}.json`, { type: "json" }).catch(() => null); }
    out.requests = log;
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out)); return;
  }
  const h = routes[url.pathname];
  if (!h) { res.writeHead(404); res.end("{}"); log.push(`${req.method} ${url.pathname} 404`); return; }
  const r = new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
  const resp = await h(r);
  const txt = Buffer.from(await resp.arrayBuffer());
  log.push(`${req.method} ${url.pathname} ${resp.status} in=${body.length} ${req.headers["x-ps5-kind"] || ""} ${resp.status >= 300 ? txt.toString().slice(0, 200) : (url.pathname === "/api/ps5/upload" ? txt.toString().slice(0, 300) : "")}`);
  res.writeHead(resp.status, Object.fromEntries(resp.headers)); res.end(txt);
}).listen(port, "127.0.0.1", () => console.log("READY"));
