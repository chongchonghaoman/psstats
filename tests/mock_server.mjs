#!/usr/bin/env node
// Standalone mock server for ps5stats v1 host e2e test (independent of server/).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

function parseArgs(argv) {
  const out = { port: 0, store: "", token: "test_token_0123456789abcdef", quotaBytes: 900 * 1024 * 1024 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--port") out.port = Number(argv[++i]);
    else if (argv[i] === "--store") out.store = argv[++i];
    else if (argv[i] === "--token") out.token = argv[++i];
    else if (argv[i] === "--quota-bytes") out.quotaBytes = Number(argv[++i]);
  }
  if (!out.store) throw new Error("--store required");
  return out;
}

const args = parseArgs(process.argv);
const objDir = path.join(args.store, "obj");
const partsDir = path.join(args.store, "parts");
const manifestsDir = path.join(args.store, "manifests");
fs.mkdirSync(objDir, { recursive: true });
fs.mkdirSync(partsDir, { recursive: true });
fs.mkdirSync(manifestsDir, { recursive: true });

let usedBytes = 0;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(buf.length),
    Connection: "close",
  });
  res.end(buf);
}

function checkAuth(req) {
  const auth = req.headers.authorization || "";
  return auth === `Bearer ${args.token}`;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/api/ps5/health") {
      return sendJson(res, 200, { ok: true, service: "ps5stats-mock", version: "1.0.0" });
    }

    if (!checkAuth(req)) {
      return sendJson(res, 401, { ok: false, error: "unauthorized" });
    }

    const body = await readBody(req);

    if (req.method === "POST" && urlPath === "/api/ps5/objects/check") {
      const parsed = JSON.parse(body.toString("utf8"));
      const hashes = Array.isArray(parsed.hashes) ? parsed.hashes : [];
      const missing = [];
      for (const h of hashes) {
        if (!/^[0-9a-f]{64}$/.test(h)) continue;
        if (!fs.existsSync(path.join(objDir, h))) {
          missing.push(h);
        }
      }
      return sendJson(res, 200, {
        ok: true,
        missing,
        quota: { used: usedBytes, limit: args.quotaBytes },
      });
    }

    if (req.method === "POST" && urlPath === "/api/ps5/object") {
      const sha = String(req.headers["x-object-sha256"] || "").toLowerCase();
      const rawSize = Number(req.headers["x-object-raw-size"] || "-1");
      const enc = String(req.headers["x-object-encoding"] || "identity");
      if (!/^[0-9a-f]{64}$/.test(sha) || rawSize <= 0) {
        return sendJson(res, 400, { ok: false, error: "bad_headers" });
      }
      const raw = enc === "deflate" ? zlib.inflateSync(body) : body;
      if (raw.length !== rawSize) {
        return sendJson(res, 400, { ok: false, error: "size_mismatch" });
      }
      const gotSha = crypto.createHash("sha256").update(raw).digest("hex");
      if (gotSha !== sha) {
        return sendJson(res, 400, { ok: false, error: "hash_mismatch" });
      }
      const dst = path.join(objDir, sha);
      if (fs.existsSync(dst)) {
        return sendJson(res, 200, { ok: true, stored: false, existing: true });
      }
      if (usedBytes + body.length > args.quotaBytes) {
        return sendJson(res, 507, { ok: false, error: "quota_exceeded" });
      }
      fs.writeFileSync(dst, raw);
      usedBytes += body.length;
      return sendJson(res, 200, { ok: true, stored: true, existing: false });
    }

    if (req.method === "POST" && urlPath === "/api/ps5/upload") {
      const kind = String(req.headers["x-ps5-kind"] || "survey");
      const uploadId = String(req.headers["x-ps5-upload-id"] || "single").replace(/[^a-zA-Z0-9_-]/g, "_");
      const partIdx = Number(req.headers["x-ps5-part"] || "0");
      const totalParts = Number(req.headers["x-ps5-parts"] || "1");

      if (totalParts > 1) {
        const pdir = path.join(partsDir, uploadId);
        fs.mkdirSync(pdir, { recursive: true });
        fs.writeFileSync(path.join(pdir, `${partIdx}.bin`), body);
        const received = [];
        for (let i = 0; i < totalParts; i++) {
          if (fs.existsSync(path.join(pdir, `${i}.bin`))) received.push(i);
        }
        if (received.length < totalParts) {
          return sendJson(res, 202, { ok: true, complete: false, received });
        }
        const full = Buffer.concat(
          Array.from({ length: totalParts }, (_, i) => fs.readFileSync(path.join(pdir, `${i}.bin`)))
        );
        const manifest = JSON.parse(full.toString("utf8"));
        const phase = manifest.phase || kind;
        fs.writeFileSync(path.join(manifestsDir, `${phase}.json`), full);
        return sendJson(res, 200, {
          ok: true,
          complete: true,
          key: `sync/${phase}.json`,
          ingest: { ok: true, games: 3, warnings: [] },
        });
      }

      const manifest = JSON.parse(body.toString("utf8"));
      const phase = manifest.phase || kind;
      fs.writeFileSync(path.join(manifestsDir, `${phase}.json`), body);
      return sendJson(res, 200, {
        ok: true,
        complete: true,
        key: `sync/${phase}.json`,
        ingest: { ok: true, games: 3, warnings: [] },
      });
    }

    return sendJson(res, 404, { ok: false, error: "not_found" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: String(err) });
  }
});

server.listen(args.port, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(`MOCK_READY ${addr.port}\n`);
});
