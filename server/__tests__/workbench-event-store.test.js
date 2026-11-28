/**
 * @file Checks durable workbench identity, pagination and live-state ownership
 * across historical imports and concurrent snapshot requests.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Database = require("../compat-sqlite");
const { createEventStore } = require("../workbench/event-store");

function fixture(t) {
  const db = new Database(":memory:");
  const store = createEventStore(db);
  store.upsertSource({ id: "a", name: "A" });
  store.upsertSource({ id: "b", name: "B" });
  t.after(() => db.close());
  return store;
}
const event = (id, more = {}) => ({
  sourceId: "a",
  eventId: id,
  threadId: "t",
  type: "turn.started",
  at: "2026-11-20T10:00:00.000Z",
  ...more,
});

test("source identity is idempotent, independent across sources and paginates by insertion ID", (t) => {
  const store = fixture(t);
  assert.equal(store.ingestEvent(event("e1")).inserted, true);
  assert.equal(store.ingestEvent(event("e1")).inserted, false);
  store.ingestEvent(event("e1", { sourceId: "b" }));
  store.ingestEvent(event("e2"));
  store.ingestEvent(event("e3"));
  const first = store.listEvents({ sourceId: "a", limit: 2, order: "asc" });
  assert.deepEqual(
    first.items.map((e) => e.eventId),
    ["e1", "e2"]
  );
  assert.equal(first.hasMore, true);
  const next = store.listEvents({
    sourceId: "a",
    limit: 2,
    order: "asc",
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    next.items.map((e) => e.eventId),
    ["e3"]
  );
  assert.equal(next.nextCursor, null);
  assert.equal(store.listEvents({ sourceId: "b" }).items.length, 1);
  assert.equal(store.overviewStats().events, 4);
});

test("work pagination skips streaming noise without deleting archived evidence", (t) => {
  const store = fixture(t);
  const start = store.ingestEvent(event("start", { type: "item.started", toolName: "Bash" })).event;
  const raw = store.ingestEvent(event("raw", { type: "native.record" })).event;
  store.ingestEvent(event("delta", { type: "content.delta" }));
  store.ingestEvent(event("usage", { type: "thread.token-usage.updated" }));
  store.ingestEvent(event("update", { type: "item.updated" }));
  const end = store.ingestEvent(event("end", { type: "item.completed", ok: false })).event;
  const first = store.listEvents({ sourceId: "a", workOnly: true, order: "asc", limit: 1 });
  assert.deepEqual(
    first.items.map((e) => e.id),
    [start.id]
  );
  assert.equal(first.hasMore, true);
  assert.deepEqual(
    store
      .listEvents({ sourceId: "a", workOnly: true, order: "asc", cursor: first.nextCursor })
      .items.map((e) => e.id),
    [end.id]
  );
  assert.equal(store.listEvents({ sourceId: "a" }).items.length, 6);
  assert.equal(store.getEvent(raw.id).type, "native.record");
});

test("old history and a slow snapshot cannot replace a newer live state", (t) => {
  const store = fixture(t);
  store.upsertThread({ sourceId: "a", threadId: "t", status: "idle", observedAt: 10 });
  store.ingestEvent(event("live", { at: "2026-11-27T01:00:00Z" }), { live: true, observedAt: 20 });
  store.ingestEvent(event("historical-end", { type: "turn.completed", ok: true }));
  store.upsertThread({ sourceId: "a", threadId: "t", status: "completed", observedAt: 10 });
  assert.equal(store.getThread("a", "t").status, "running");
  assert.equal(store.getThread("a", "t").lastEventAt, "2026-11-27T01:00:00.000Z");
  store.upsertThread({ sourceId: "a", threadId: "t", status: "waiting", observedAt: 30 });
  assert.equal(store.getThread("a", "t").status, "waiting");
});

test("tool completion keeps its start evidence and later bot ownership backfills earlier events", (t) => {
  const store = fixture(t);
  store.ingestEvent(
    event("start", {
      type: "item.started",
      turnId: "turn",
      itemId: "item",
      toolName: "Bash",
      summary: "check receive buffers",
      input: "sysctl net.core.rmem_max",
      truncated: true,
      raw: { itemType: "tool" },
    })
  );
  const complete = store.ingestEvent(
    event("end", {
      type: "item.completed",
      turnId: "turn",
      itemId: "item",
      output: "212992",
      ok: true,
    })
  ).event;
  assert.equal(complete.input, "sysctl net.core.rmem_max");
  assert.equal(complete.summary, "check receive buffers");
  assert.equal(complete.truncated, true);
  store.upsertBot({ sourceId: "a", botId: "bot", name: "Bot" });
  store.upsertThread({ sourceId: "a", threadId: "t", botId: "bot" });
  assert.equal(store.getEvent(complete.id).botId, "bot");
});

test("a persistent gap is recorded once, survives a checkpoint, and is never labelled full coverage", (t) => {
  const store = fixture(t);
  store.markGap("a", { key: "resume-A-B", reason: "sse_resume_unavailable" });
  store.markGap("a", { key: "resume-A-B", reason: "sse_resume_unavailable" });
  assert.equal(store.getSource("a").coverage, "gap");
  assert.equal(store.getSource("a").metadata.gaps.length, 1);
  store.setCheckpoint("a", "file:events/t.ndjson", { offset: 42, complete: false });
  assert.deepEqual(store.getCheckpoint("a", "file:events/t.ndjson"), {
    offset: 42,
    complete: false,
  });
  assert.equal(store.listEvents({ sourceId: "a", type: "observer.gap" }).items.length, 1);
});

test("unknown scopes isolate threads and later directory evidence never moves previously cited events", (t) => {
  const store = fixture(t);
  store.ingestEvent(event("a-live"), { live: true, observedAt: 20 });
  store.ingestEvent(event("b-live", { threadId: "u" }), { live: true, observedAt: 20 });
  assert.equal(store.getEventByIdentity("a", "a-live").project, "unknown:t");
  assert.equal(store.getEventByIdentity("a", "b-live").project, "unknown:u");
  for (const threadId of ["t", "u"])
    store.upsertThread({
      sourceId: "a",
      threadId,
      observedAt: 0,
      stateOrigin: "history",
      metadata: {
        project: "/nav",
        projectKnown: true,
        projectSource: "native.session",
        cwd: "/nav",
      },
    });
  assert.equal(store.getThread("a", "t").status, "running");
  assert.equal(store.getEventByIdentity("a", "a-live").project, "unknown:t");
  assert.equal(store.getEventByIdentity("a", "b-live").project, "unknown:u");
  store.ingestEvent(event("after-discovery"));
  assert.equal(store.getEventByIdentity("a", "after-discovery").project, "/nav");
  store.upsertThread({
    sourceId: "a",
    threadId: "t",
    observedAt: 30,
    metadata: { project: "/new-project", projectKnown: true },
  });
  store.ingestEvent(event("after-move"));
  assert.equal(store.getEventByIdentity("a", "a-live").project, "unknown:t");
  assert.equal(store.getEventByIdentity("a", "after-discovery").project, "/nav");
  assert.equal(store.getEventByIdentity("a", "after-move").project, "/new-project");
});
