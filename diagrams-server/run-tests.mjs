// run with: pnpm test:diagrams-server (not a vitest test: Vite 5 cannot resolve
// `node:sqlite`)

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createDiagramsServer } from "./server.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "diagrams-"));
const databaseFile = path.join(dir, "data", "diagrams.db");
const staticDir = path.join(dir, "static");
let server;
let origin;

const start = async () => {
  server = createDiagramsServer({ databaseFile, staticDir });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
};
const stop = () =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

const call = async (method, url, body, headers) => {
  const res = await fetch(origin + url, {
    method,
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const scene = (...ids) => ({
  elements: ids.map((id) => ({ id })),
  appState: { viewBackgroundColor: "#fff" },
});

before(async () => {
  mkdirSync(path.join(staticDir, "assets"), { recursive: true });
  writeFileSync(path.join(staticDir, "index.html"), "<h1>app</h1>");
  writeFileSync(path.join(staticDir, "assets", "a.js"), "1");
  await start();
});
after(async () => {
  await stop();
  rmSync(dir, { recursive: true });
});

test("creates, saves, lists, renames and deletes", async () => {
  let res = await call("PUT", "/api/diagrams/one", {
    name: " One ",
    scene: scene("a"),
    baseVersion: 0,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.name, "One");
  assert.equal(res.body.version, 1);

  res = await call("PUT", "/api/diagrams/one", {
    scene: scene("a", "b"),
    baseVersion: 1,
  });
  assert.equal(res.body.version, 2);

  res = await call("PATCH", "/api/diagrams/one", { name: "Renamed" });
  assert.equal(res.body.name, "Renamed");
  assert.equal(res.body.version, 2);

  res = await call("GET", "/api/diagrams");
  assert.deepEqual(
    res.body.map(({ id, name }) => [id, name]),
    [["one", "Renamed"]],
  );
  assert.equal("scene" in res.body[0], false);

  res = await call("GET", "/api/diagrams/one");
  assert.deepEqual(res.body.scene, scene("a", "b"));
  assert.equal(
    (await call("GET", "/api/diagrams/one?newerThan=2")).status,
    204,
  );
  assert.equal(
    (await call("GET", "/api/diagrams/one?newerThan=1")).status,
    200,
  );

  assert.equal((await call("DELETE", "/api/diagrams/one")).status, 204);
  assert.equal((await call("GET", "/api/diagrams/one")).status, 404);
});

test("refuses to overwrite a newer version", async () => {
  await call("PUT", "/api/diagrams/two", {
    name: "Two",
    scene: scene("a"),
    baseVersion: 0,
  });
  await call("PUT", "/api/diagrams/two", {
    scene: scene("b"),
    baseVersion: 1,
  });
  for (const baseVersion of [0, 1, 3]) {
    const res = await call("PUT", "/api/diagrams/two", {
      name: "Two",
      scene: scene("lost"),
      baseVersion,
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.version, 2);
  }
  const res = await call("GET", "/api/diagrams/two");
  assert.deepEqual(res.body.scene, scene("b"));
});

test("stores images with their diagram", async () => {
  const file = { id: "f1", mimeType: "image/png", dataURL: "data:abc" };
  assert.equal(
    (await call("PUT", "/api/diagrams/no/files/f1", file)).status,
    404,
  );
  await call("PUT", "/api/diagrams/three", {
    name: "Three",
    scene: scene("a"),
    baseVersion: 0,
  });
  assert.equal(
    (await call("PUT", "/api/diagrams/three/files/f1", file)).status,
    204,
  );
  assert.deepEqual(
    (await call("GET", "/api/diagrams/three/files/f1")).body,
    file,
  );
  assert.deepEqual((await call("GET", "/api/diagrams/three")).body.fileIds, [
    "f1",
  ]);
  await call("DELETE", "/api/diagrams/three");
  assert.equal((await call("GET", "/api/diagrams/three/files/f1")).status, 404);
});

test("keeps diagrams across restarts", async () => {
  await call("PUT", "/api/diagrams/four", {
    name: "Four",
    scene: scene("a"),
    baseVersion: 0,
  });
  await stop();
  await start();
  assert.equal((await call("GET", "/api/diagrams/four")).body.name, "Four");
});

test("rejects invalid requests", async () => {
  const body = { name: "x", scene: scene(), baseVersion: 0 };
  assert.equal(
    (
      await call("PUT", "/api/diagrams/x", body, {
        "Content-Type": "text/plain",
      })
    ).status,
    415,
  );
  assert.equal((await call("PUT", "/api/diagrams/a%2Fb", body)).status, 404);
  assert.equal(
    (await call("PUT", "/api/diagrams/x", { ...body, name: " " })).status,
    400,
  );
  assert.equal(
    (await call("PUT", "/api/diagrams/x", { ...body, scene: {} })).status,
    400,
  );
  assert.equal((await call("POST", "/api/diagrams", body)).status, 405);
  assert.equal((await call("GET", "/api/other")).status, 404);
  assert.equal((await call("GET", "/api/version")).body.commit, "unknown");
});

test("serves the app, and nothing outside of it", async () => {
  const index = await fetch(origin);
  assert.equal(await index.text(), "<h1>app</h1>");
  assert.equal(index.headers.get("cache-control"), "no-cache");
  const cached = await fetch(origin, {
    headers: { "If-None-Match": index.headers.get("etag") },
  });
  assert.equal(cached.status, 304);
  assert.match(
    (await fetch(`${origin}/assets/a.js`)).headers.get("cache-control"),
    /immutable/,
  );
  // `fetch` would resolve the dots itself
  for (const url of [
    "/../data/diagrams.db",
    "/%2e%2e/data/diagrams.db",
    "/x",
  ]) {
    const status = await new Promise((resolve, reject) => {
      const { port } = server.address();
      request({ host: "127.0.0.1", port, path: url }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on("error", reject)
        .end();
    });
    assert.equal(status, 404, url);
  }
});
