/**
 * Self-host entrypoint for Zeabur (and any Node host).
 *
 * OpenSalon is a Cloudflare Workers + D1 app. This wrapper serves the same
 * Hono API on Node, persists data in a local SQLite file, and serves the
 * Vite-built SPA from ./dist.
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, statSync, createReadStream } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = fileURLToPath(new URL("..", import.meta.url));
const dataDir = process.env.DATA_DIR || join(root, "data");
const dbPath = process.env.SQLITE_PATH || join(dataDir, "open-salon.db");
const distDir = process.env.DIST_DIR || join(root, "dist");
const schemaPath = process.env.SCHEMA_PATH || join(root, "src/server/schema.sql");
const port = Number(process.env.PORT) || 8080;
const host = process.env.HOST || "0.0.0.0";

mkdirSync(dataDir, { recursive: true });

const sqlite = new DatabaseSync(dbPath);
sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA foreign_keys = ON;");
if (existsSync(schemaPath)) {
  sqlite.exec(readFileSync(schemaPath, "utf8"));
}

function createD1(db) {
  const makeStatement = (sql, params = []) => ({
    bind(...next) {
      return makeStatement(sql, next);
    },
    async all() {
      const stmt = db.prepare(sql);
      const results = params.length ? stmt.all(...params) : stmt.all();
      return { results: results ?? [] };
    },
    async first() {
      const stmt = db.prepare(sql);
      const row = params.length ? stmt.get(...params) : stmt.get();
      return row ?? null;
    },
    async run() {
      const stmt = db.prepare(sql);
      const info = params.length ? stmt.run(...params) : stmt.run();
      return {
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    },
  });
  return { prepare: (sql) => makeStatement(sql) };
}

const d1 = createD1(sqlite);
const env = { DB: d1 };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

function isSafePath(abs) {
  const rel = relative(distDir, abs);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\");
}

function tryStatic(urlPath) {
  if (!existsSync(distDir)) return null;
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const candidates = [];
  if (decoded === "/" || decoded === "") {
    candidates.push(join(distDir, "index.html"));
  } else {
    const abs = resolve(distDir, "." + decoded);
    if (isSafePath(abs)) {
      candidates.push(abs);
      if (!extname(abs)) candidates.push(abs + ".html", join(abs, "index.html"));
    }
  }
  for (const file of candidates) {
    try {
      const st = statSync(file);
      if (st.isFile()) return file;
    } catch {
      // try next
    }
  }
  // SPA fallback for client routes such as /calendar
  if (!decoded.startsWith("/api") && !extname(decoded)) {
    const index = join(distDir, "index.html");
    if (existsSync(index)) return index;
  }
  return null;
}

function incomingToRequest(req) {
  const hostHeader = req.headers.host || `127.0.0.1:${port}`;
  const proto = req.headers["x-forwarded-proto"] || "http";
  const url = `${proto}://${hostHeader}${req.url}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = req.method || "GET";
  const init = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = req;
    init.duplex = "half";
  }
  return new Request(url, init);
}

async function sendFile(res, file, method) {
  const type = MIME[extname(file).toLowerCase()] || "application/octet-stream";
  const st = statSync(file);
  res.writeHead(200, {
    "content-type": type,
    "content-length": st.size,
    "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

async function sendResponse(res, response) {
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const buf = Buffer.from(await response.arrayBuffer());
  res.end(buf);
}

const appMod = await import(pathToFileURL(join(root, "dist-server/app.mjs")).href);
const app = appMod.default;

const server = createServer(async (req, res) => {
  try {
    const urlPath = req.url || "/";
    const pathname = urlPath.split("?")[0];
    const shouldApi =
      pathname.startsWith("/api") ||
      pathname === "/llms.txt" ||
      pathname === "/openapi.json";

    if (!shouldApi) {
      const file = tryStatic(pathname);
      if (file) {
        await sendFile(res, file, req.method);
        return;
      }
    }

    const request = incomingToRequest(req);
    const response = await app.fetch(request, env);
    await sendResponse(res, response);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end("Internal Server Error");
  }
});

server.listen(port, host, () => {
  console.log(`OpenSalon listening on http://${host}:${port}`);
  console.log(`SQLite: ${dbPath}`);
});

function shutdown() {
  try { server.close(); } catch {}
  try { sqlite.close(); } catch {}
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
