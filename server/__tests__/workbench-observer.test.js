/**
 * @file Exercises the observer against an isolated HTTP/SSE service and
 * read-only NDJSON fixtures: reconnect gaps, pagination, state races and rotation.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("../compat-sqlite");
const { createEventStore } = require("../workbench/event-store");
const { createOpenMausObserver } = require("../workbench/observer");

const runtime = (id, type = "turn.started", extra = {}) => ({
  eventId: id,
  provider: "codex",
  threadId: "t",
  turnId: "turn",
  createdAt: "2026-11-20T12:00:00.000Z",
  type,
  ...extra,
});
async function until(predicate, timeout = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("fixture did not settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function harness(t, options = {}) {
  const db = new Database(":memory:");
  const store = createEventStore(db);
  const requests = [],
    streams = [];
  let busy = options.busy ?? true;
  let streamCount = 0;
  const send = (res, data, code = 200) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, lastEventId: req.headers["last-event-id"] });
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      streamCount++;
      if (options.refused) return send(res, { error: "unauthorized" }, 401);
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.push(res);
      const hello = options.hello?.(streamCount) || { cursor: "stream:0", resumed: false };
      res.write(`data: ${JSON.stringify({ kind: "hello", ...hello })}\n\n`);
      return;
    }
    if (url.pathname === "/api/bots") {
      const value = options.fleet || {
        bots: [
          {
            id: "b",
            name: "Bot",
            threadId: "t",
            busy,
            activity: busy ? "working" : "idle",
            modelSelection: { instanceId: "codex-own", model: "test" },
            tasks: [
              {
                threadId: "t",
                title: "TF investigation",
                busy,
                activity: busy ? "working" : "idle",
                cwd: "/synthetic/nav",
              },
            ],
          },
        ],
        groups: [],
      };
      if (options.delayFleet) return setTimeout(() => send(res, value), options.delayFleet);
      return send(res, value);
    }
    const eventThread = url.pathname.match(/^\/api\/threads\/([\w-]+)\/events$/);
    if (eventThread)
      return send(
        res,
        (typeof options.events === "function"
          ? options.events(eventThread[1])
          : options.events) || { entries: [], total: { runtime: 0, native: 0 } }
      );
    if (/^\/api\/threads\/[\w-]+\/messages$/.test(url.pathname))
      return send(
        res,
        options.messages?.(url.searchParams.get("before")) || { messages: [], hasMore: false }
      );
    if (/\/tool$/.test(url.pathname)) return send(res, { output: "longer retained preview" });
    return send(res, { error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const observer = createOpenMausObserver({
    store,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    pollMs: 100000,
    reconnectMs: 15,
    maxReconnectMs: 30,
    timeoutMs: 1000,
    streamIdleMs: 5000,
    ...options.observer,
  });
  t.after(async () => {
    await observer.stop();
    for (const stream of streams) stream.end();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    db.close();
  });
  return {
    store,
    observer,
    requests,
    streams,
    setBusy(value) {
      busy = value;
    },
    frame(frame, id, index = streams.length - 1) {
      streams[index].write(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(frame)}\n\n`);
    },
  };
}

test("runtime collection skips transport fragments but persists tool evidence and replay cursor", async (t) => {
  const h = await harness(t, {
    events: {
      entries: [
        { kind: "runtime", data: runtime("noise", "content.delta") },
        {
          kind: "runtime",
          data: runtime("start", "item.started", {
            itemType: "tool",
            itemId: "i",
            title: "Bash",
            input: "true",
          }),
        },
      ],
      total: { runtime: 2, native: 0 },
    },
  });
  h.observer.start();
  await until(() => h.store.getEventByIdentity("openmaus", "start"));
  assert.equal(h.store.getEventByIdentity("openmaus", "noise"), null);
  h.frame({ kind: "runtime", event: runtime("delta", "thread.token-usage.updated") }, "stream:1");
  h.frame(
    {
      kind: "runtime",
      event: runtime("end", "item.completed", {
        itemType: "tool",
        itemId: "i",
        ok: true,
        output: "done",
      }),
    },
    "stream:2"
  );
  await until(() => h.store.getSource("openmaus").cursor === "stream:2");
  assert.equal(h.store.getEventByIdentity("openmaus", "delta"), null);
  assert.equal(h.store.getEventByIdentity("openmaus", "end").output, "done");
  assert.notEqual(h.store.getSource("openmaus").coverage, "gap");
});

test("HTTP history pagination and clipped detail recovery are idempotent and only use GET", async (t) => {
  const msg = (id, n) => ({ id, at: 1795176000000 + n, role: "bot", kind: "text", text: id });
  const h = await harness(t, {
    messages: (before) =>
      before
        ? { messages: [msg("m1", 1), msg("m2", 2)], hasMore: false }
        : {
            messages: [
              msg("m3", 3),
              {
                ...msg("m4", 4),
                kind: "activity",
                tool: { name: "Read", output: "short", clipped: true },
              },
            ],
            hasMore: true,
          },
  });
  h.observer.start();
  await h.observer.syncNow();
  assert.equal(h.store.listEvents({ type: "message.assistant" }).items.length, 3);
  assert.equal(
    h.store.listEvents({ type: "message.tool" }).items[0].output,
    "longer retained preview"
  );
  await h.observer.syncNow();
  assert.equal(h.store.overviewStats().events, 4);
  assert.equal(h.store.getCheckpoint("openmaus", "messages:t").pending.length, 0);
  assert.ok(h.requests.every((request) => request.method === "GET"));
});

test("a slow fleet snapshot and old event tail cannot undo a newly running turn", async (t) => {
  const h = await harness(t, {
    busy: false,
    delayFleet: 120,
    events: {
      entries: [{ kind: "runtime", data: runtime("old", "turn.completed", { ok: true }) }],
      total: { runtime: 1, native: 0 },
    },
  });
  h.observer.start();
  await until(() => h.streams.length > 0 && h.requests.some((r) => r.url.startsWith("/api/bots")));
  h.frame(
    {
      kind: "runtime",
      event: runtime("live", "turn.started", { createdAt: new Date().toISOString() }),
    },
    "stream:1"
  );
  await h.observer.syncNow();
  assert.equal(h.store.getThread("openmaus", "t").status, "running");
  assert.equal(h.store.getThread("openmaus", "t").botId, "b");
  assert.equal(h.store.getEventByIdentity("openmaus", "old").type, "turn.completed");
});

test("SSE reconnect uses its durable cursor and records an unavailable replay as a gap", async (t) => {
  const h = await harness(t, {
    hello: (n) => ({ cursor: n === 1 ? "A:0" : "B:0", resumed: false }),
  });
  h.observer.start();
  await until(() => h.streams.length === 1);
  h.frame({ kind: "runtime", event: runtime("e1") }, "A:1");
  await until(() => h.store.getSource("openmaus").cursor === "A:1");
  h.streams[0].end();
  await until(() => h.streams.length >= 2);
  assert.equal(h.requests.filter((r) => r.url.startsWith("/api/events"))[1].lastEventId, "A:1");
  await until(() => h.store.getSource("openmaus").coverage === "gap");
  h.frame({ kind: "runtime", event: runtime("e1") }, "B:1");
  await until(() => h.store.getSource("openmaus").cursor === "B:1");
  assert.equal(h.store.listEvents({ type: "turn.started" }).items.length, 1);
  assert.equal(h.store.listEvents({ type: "observer.gap" }).items.length, 1);
});

test("successful replay does not advance to its end cursor before frames are durable or replace current state", async (t) => {
  const h = await harness(t, { hello: () => ({ cursor: "A:5", resumed: true }) });
  h.store.upsertSource({ id: "openmaus", cursor: "A:1" });
  h.observer.start();
  await h.observer.syncNow();
  assert.equal(h.store.getSource("openmaus").cursor, "A:1");
  assert.equal(h.store.getThread("openmaus", "t").status, "running");
  h.frame(
    { kind: "runtime", event: runtime("replayed-end", "turn.completed", { ok: true }) },
    "A:2"
  );
  await until(() => h.store.getSource("openmaus").cursor === "A:2");
  assert.equal(h.store.getThread("openmaus", "t").status, "running");
  assert.equal(h.store.getSource("openmaus").metadata.gaps, undefined);
});

test("an HTTP tail cap is visible rather than advertised as complete history", async (t) => {
  const h = await harness(t, {
    events: {
      entries: [{ kind: "runtime", data: runtime("tail") }],
      total: { runtime: 2501, native: 0 },
    },
  });
  h.observer.start();
  await h.observer.syncNow();
  assert.equal(h.store.getSource("openmaus").coverage, "gap");
  assert.equal(h.store.getSource("openmaus").metadata.gaps[0].reason, "event_tail_limit");
});

test("a restarted collector scans the event tail again instead of reusing a prior process generation", async (t) => {
  const response = {
    entries: [{ kind: "runtime", data: runtime("before-restart") }],
    total: { runtime: 1, native: 0 },
  };
  const h = await harness(t, { events: response });
  h.observer.start();
  await h.observer.syncNow();
  await h.observer.stop();
  const before = h.store.getCheckpoint("openmaus", "event-tail:t").generation;
  response.entries.push({ kind: "runtime", data: runtime("while-stopped") });
  response.total.runtime++;
  const next = createOpenMausObserver({
    store: h.store,
    baseUrl: h.observer.status().baseUrl,
    pollMs: 100000,
  });
  try {
    next.start();
    await next.syncNow();
    assert.ok(h.store.getEventByIdentity("openmaus", "while-stopped"));
    assert.notEqual(h.store.getCheckpoint("openmaus", "event-tail:t").generation, before);
  } finally {
    await next.stop();
  }
});

test("only explicit session directories identify projects; organizational groups and tool text do not", async (t) => {
  const h = await harness(t, {
    fleet: {
      bots: [
        {
          id: "b",
          name: "Bot",
          threadId: "t",
          busy: true,
          projects: [{ id: "group", name: "Shared topic" }],
          tasks: [
            { threadId: "t", projectId: "group", busy: true },
            { threadId: "u", projectId: "group", busy: false },
          ],
        },
      ],
      groups: [],
    },
    events: (threadId) => ({
      entries: [
        {
          kind: "runtime",
          data: runtime(`event-${threadId}`, "item.started", {
            threadId,
            input: "cd /not-project-evidence",
            cwd: "/not-project-evidence",
          }),
        },
        ...(threadId === "t"
          ? [
              {
                kind: "native",
                data: {
                  at: "2026-11-20T12:00:00Z",
                  source: "codex.app-server",
                  dir: "out",
                  msg: { method: "thread/start", params: { cwd: "/actual/project/" } },
                },
              },
            ]
          : []),
      ],
      total: { runtime: 1, native: threadId === "t" ? 1 : 0 },
    }),
  });
  h.observer.start();
  await h.observer.syncNow();
  assert.equal(h.store.getEventByIdentity("openmaus", "event-t").project, "/actual/project");
  assert.equal(h.store.getThread("openmaus", "t").metadata.projectSource, "native.session");
  assert.equal(h.store.getThread("openmaus", "t").status, "running");
  assert.equal(h.store.getEventByIdentity("openmaus", "event-u").project, "unknown:u");
  assert.equal(h.store.getThread("openmaus", "u").metadata.projectKnown, false);
  assert.equal(h.store.getThread("openmaus", "u").metadata.projectName, "Shared topic");
  assert.equal(h.store.listEvents({ type: "native.record" }).items.length, 0);
  await h.observer.syncNow();
  assert.equal(h.store.getThread("openmaus", "t").metadata.project, "/actual/project");
});

test("local import resumes partial records, detects in-place rotation and never opens configuration", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-observer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "events"));
  const file = path.join(dir, "events", "t.ndjson");
  const first = JSON.stringify(runtime("local-1", "turn.completed", { ok: true })) + "\n";
  const second = JSON.stringify(runtime("local-2")) + "\n";
  fs.writeFileSync(file, first + second.slice(0, 30));
  fs.writeFileSync(path.join(dir, "config.json"), "DO NOT READ CREDENTIALS");
  const originalConfig = fs.statSync(path.join(dir, "config.json"));
  const h = await harness(t, { observer: { dataDir: dir } });
  h.observer.start();
  await h.observer.syncNow();
  assert.ok(h.store.getEventByIdentity("openmaus", "local-1"));
  assert.equal(h.store.getEventByIdentity("openmaus", "local-2"), null);
  assert.equal(
    h.store.getCheckpoint("openmaus", "file:events/t.ndjson").offset,
    Buffer.byteLength(first)
  );
  fs.appendFileSync(file, second.slice(30));
  const before = fs.readFileSync(file, "utf8");
  await h.observer.syncNow();
  assert.ok(h.store.getEventByIdentity("openmaus", "local-2"));
  assert.equal(fs.readFileSync(file, "utf8"), before);
  fs.writeFileSync(
    file,
    JSON.stringify(runtime("local-3", "runtime.notice", { message: "replacement".repeat(100) })) +
      "\n"
  );
  await h.observer.syncNow();
  assert.ok(h.store.getEventByIdentity("openmaus", "local-3"));
  assert.equal(h.store.getThread("openmaus", "t").status, "running");
  assert.equal(fs.statSync(path.join(dir, "config.json")).mtimeMs, originalConfig.mtimeMs);
  assert.equal(
    h.requests.some((r) => r.url.includes("config")),
    false
  );
  assert.equal(
    h.requests.some((r) => r.url.includes("/threads/t/events")),
    false
  );
});

test("an access refusal records the error and stops reconnecting", async (t) => {
  const h = await harness(t, { refused: true });
  h.observer.start();
  await until(() => h.observer.status().health === "error");
  assert.match(h.observer.status().lastError, /401/);
  assert.equal(h.observer.status().running, false);
  assert.equal(h.requests.filter((r) => r.url.startsWith("/api/events")).length, 1);
});
