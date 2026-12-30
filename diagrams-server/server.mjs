/**
 * Serves the built app, and stores its diagrams in a SQLite database.
 *
 * Has no dependencies besides Node (>= 22.13, for `node:sqlite`).
 *
 * There are no accounts: whoever can reach the server can read, change and
 * delete every diagram. Keep it on a network you trust.
 *
 *   GET    /api/version                     commit and time of the build
 *   GET    /api/diagrams                    list (without contents)
 *   GET    /api/diagrams/:id[?newerThan=n]  diagram, or 204 if not newer
 *   PUT    /api/diagrams/:id                create/save (409 if out of date)
 *   PATCH  /api/diagrams/:id                rename
 *   DELETE /api/diagrams/:id                delete
 *   GET    /api/diagrams/:id/files/:fileId  image
 *   PUT    /api/diagrams/:id/files/:fileId  save image
 */

import { createReadStream, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MAX_BODY_BYTES = 100 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const ID_REGEX = /^[\w-]{1,128}$/;

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

class HttpError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

const openDatabase = (file) => {
  if (file !== ":memory:") {
    mkdirSync(path.dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  // the default rollback journal (not WAL): the database stays a single file,
  // which can be copied as a backup, and also works on network volumes
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS diagrams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      scene TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS files (
      diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (diagram_id, id)
    ) STRICT;
  `);
  return db;
};

const readJSON = async (req) => {
  // Browsers don't let other sites send this type without asking the server
  // first (which we never allow), so they can't write here behind the user's
  // back.
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Expected application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Too large");
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Expected an object");
  }
  return body;
};

const parseName = (name) => {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) {
    throw new HttpError(400, "A name is required");
  }
  return trimmed.slice(0, MAX_NAME_LENGTH);
};

const createAPI = (db) => {
  const META = `id, name, version, created_at AS "createdAt", updated_at AS "updatedAt"`;
  const sql = {
    list: db.prepare(`SELECT ${META} FROM diagrams ORDER BY updated_at DESC`),
    meta: db.prepare(`SELECT ${META} FROM diagrams WHERE id = ?`),
    scene: db.prepare(`SELECT scene FROM diagrams WHERE id = ?`),
    insert: db.prepare(
      `INSERT INTO diagrams (id, name, version, scene, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?)`,
    ),
    update: db.prepare(
      `UPDATE diagrams SET scene = ?, version = version + 1, updated_at = ?
       WHERE id = ?`,
    ),
    rename: db.prepare(`UPDATE diagrams SET name = ? WHERE id = ?`),
    delete: db.prepare(`DELETE FROM diagrams WHERE id = ?`),
    fileIds: db.prepare(`SELECT id FROM files WHERE diagram_id = ?`),
    file: db.prepare(`SELECT data FROM files WHERE diagram_id = ? AND id = ?`),
    saveFile: db.prepare(
      `INSERT INTO files (diagram_id, id, data) VALUES (?, ?, ?)
       ON CONFLICT DO UPDATE SET data = excluded.data`,
    ),
  };

  const getMeta = (id) => {
    const meta = sql.meta.get(id);
    if (!meta) {
      throw new HttpError(404, "No such diagram");
    }
    return meta;
  };

  const saveDiagram = (id, { name, scene, baseVersion }) => {
    if (!Array.isArray(scene?.elements) || !Number.isInteger(baseVersion)) {
      throw new HttpError(400, "Invalid diagram");
    }
    const data = JSON.stringify({
      elements: scene.elements,
      appState: scene.appState ?? {},
    });
    const now = Date.now();
    const current = sql.meta.get(id);
    // nothing below is async, so no other request can get in between
    if (!current) {
      if (baseVersion !== 0) {
        throw new HttpError(404, "No such diagram");
      }
      sql.insert.run(id, parseName(name), data, now, now);
    } else if (current.version !== baseVersion) {
      throw new HttpError(409, "The diagram was changed elsewhere", {
        version: current.version,
      });
    } else {
      sql.update.run(data, now, id);
    }
    return getMeta(id);
  };

  /** resolves to the response's body, or undefined for an empty response */
  return async (req, url) => {
    const [, , resource, id, sub, fileId, ...rest] = url.pathname.split("/");
    const { method } = req;

    if (url.pathname === "/api/version" && method === "GET") {
      return {
        commit: process.env.GIT_SHA || "unknown",
        built: process.env.BUILD_TIME || "unknown",
      };
    }

    if (
      resource !== "diagrams" ||
      rest.length ||
      (id !== undefined && !ID_REGEX.test(id)) ||
      (sub !== undefined && (sub !== "files" || !ID_REGEX.test(fileId ?? "")))
    ) {
      throw new HttpError(404, "Not found");
    }

    if (id === undefined) {
      if (method === "GET") {
        return sql.list.all();
      }
    } else if (sub === undefined) {
      switch (method) {
        case "GET": {
          const meta = getMeta(id);
          const newerThan = url.searchParams.get("newerThan");
          if (newerThan !== null && meta.version <= Number(newerThan)) {
            return undefined;
          }
          return {
            ...meta,
            scene: JSON.parse(sql.scene.get(id).scene),
            fileIds: sql.fileIds.all(id).map((file) => file.id),
          };
        }
        case "PUT":
          return saveDiagram(id, await readJSON(req));
        case "PATCH": {
          const name = parseName((await readJSON(req)).name);
          getMeta(id);
          sql.rename.run(name, id);
          return getMeta(id);
        }
        case "DELETE":
          getMeta(id);
          sql.delete.run(id);
          return undefined;
      }
    } else {
      switch (method) {
        case "GET": {
          const file = sql.file.get(id, fileId);
          if (!file) {
            throw new HttpError(404, "No such file");
          }
          return JSON.parse(file.data);
        }
        case "PUT": {
          const file = await readJSON(req);
          if (file.id !== fileId || typeof file.dataURL !== "string") {
            throw new HttpError(400, "Invalid file");
          }
          getMeta(id);
          sql.saveFile.run(id, fileId, JSON.stringify(file));
          return undefined;
        }
      }
    }
    throw new HttpError(405, "Method not allowed");
  };
};

const serveStatic = async (req, res, url, root) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    throw new HttpError(405, "Method not allowed");
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, "Invalid path");
  }
  let file = path.join(root, pathname);
  if (pathname.includes("\0") || !`${file}${path.sep}`.startsWith(root)) {
    throw new HttpError(404, "Not found");
  }
  let stats = await stat(file).catch(() => null);
  if (stats?.isDirectory()) {
    file = path.join(file, "index.html");
    stats = await stat(file).catch(() => null);
  }
  if (!stats?.isFile()) {
    throw new HttpError(404, "Not found");
  }

  const etag = `"${stats.size.toString(36)}-${stats.mtimeMs.toString(36)}"`;
  res.setHeader("ETag", etag);
  res.setHeader(
    "Cache-Control",
    // file names in there contain a hash of the contents
    pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  );
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type":
      MIME_TYPES[path.extname(file).toLowerCase()] ??
      "application/octet-stream",
    "Content-Length": stats.size,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
};

export const createDiagramsServer = ({ databaseFile, staticDir }) => {
  const db = openDatabase(databaseFile);
  const handleAPI = createAPI(db);
  const root = staticDir ? path.join(path.resolve(staticDir), path.sep) : null;

  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        res.setHeader("Cache-Control", "no-store");
        const body = await handleAPI(req, url);
        if (body === undefined) {
          res.writeHead(204).end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        }
      } else if (root) {
        await serveStatic(req, res, url, root);
      } else {
        throw new HttpError(404, "Not found");
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) {
        console.error(error);
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, {
        "Content-Type": "application/json",
        // the rest of a rejected body isn't read
        ...(req.complete ? null : { Connection: "close" }),
      });
      res.end(
        JSON.stringify({
          error: status === 500 ? "Internal error" : error.message,
          ...error.data,
        }),
      );
    }
  });
  server.on("close", () => db.close());
  return server;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3010);
  const databaseFile = path.resolve(
    process.env.DATABASE_FILE || "diagrams-data/diagrams.db",
  );
  const server = createDiagramsServer({
    databaseFile,
    staticDir: process.env.STATIC_DIR,
  });
  server.listen(port, () => {
    console.info(`Listening on port ${port}, storing in ${databaseFile}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
}
