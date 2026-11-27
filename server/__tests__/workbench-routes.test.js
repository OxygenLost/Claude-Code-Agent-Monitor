/**
 * @file Exercises the real workbench stores through HTTP: source isolation,
 * evidence linking, manual resolution, optimistic edits and review visibility.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const Database = require("../compat-sqlite");
const { createWorkbenchService } = require("../workbench");
const { createWorkbenchRouter } = require("../routes/workbench");

async function harness(t) {
  const db = new Database(":memory:");
  const service = createWorkbenchService({
    db,
    env: {},
    analyzer: {
      configured: false,
      missingConfig: ["WORKBENCH_ANALYSIS_MODEL"],
    },
  });
  const app = express();
  app.use(express.json());
  app.use("/api/workbench", createWorkbenchRouter(service));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/workbench`;
  t.after(async () => {
    await service.stop();
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    db.close();
  });
  async function request(path, method = "GET", body) {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  function seed(sourceId) {
    const { eventStore: store } = service;
    store.upsertSource({
      id: sourceId,
      name: sourceId,
      health: "connected",
      metadata: { environment: "test" },
    });
    store.upsertBot({ sourceId, botId: "bot", name: "Navigation", status: "running" });
    store.upsertThread({
      sourceId,
      threadId: "same-thread",
      botId: "bot",
      title: "TF timing",
      status: "running",
    });
    return store.ingestEvent({
      sourceId,
      eventId: "source-event",
      botId: "bot",
      threadId: "same-thread",
      type: "item.completed",
      at: "2026-11-20T12:00:00.000Z",
      summary: "TF receive delay",
      output: "publish 0.023 ms; receive 972.69 ms",
      project: "navigation",
      environment: "test",
      coverage: "preview",
      truncated: true,
      ok: false,
    }).event;
  }
  return { service, request, seed };
}

test("empty and configured overview are honest about coverage and model configuration", async (t) => {
  const { request, seed } = await harness(t);
  const empty = await request("/overview");
  assert.equal(empty.body.source, null);
  assert.equal(empty.body.counts.bots, 0);
  seed("mini");
  const overview = await request("/overview?sourceId=mini");
  assert.equal(overview.status, 200);
  assert.equal(overview.body.counts.bots, 1);
  assert.equal(overview.body.review.configured, false);
  assert.equal(overview.body.activity[0].truncated, true);
  const review = await request("/review", "POST", { sourceId: "mini" });
  assert.equal(review.body.status, "unconfigured");
  assert.equal(review.body.watermark, 0);
});

test("same thread IDs cannot mix source events and pagination rejects malformed cursors", async (t) => {
  const { request, seed } = await harness(t);
  const mini = seed("mini");
  seed("other");
  const result = await request("/threads/same-thread/events?sourceId=mini&limit=1");
  assert.deepEqual(
    result.body.items.map((event) => event.id),
    [mini.id]
  );
  assert.equal(
    (await request("/threads/same-thread/events?sourceId=mini&cursor=nope")).status,
    400
  );
  assert.equal((await request("/threads/same-thread/events?sourceId=absent")).status, 400);
  assert.equal((await request("/events/99999")).status, 404);
  assert.equal((await request(`/events/${mini.id}`)).body.output, mini.output);
});

test("issue HTTP lifecycle preserves evidence and requires a human verification note", async (t) => {
  const { request, seed } = await harness(t);
  const event = seed("mini");
  const created = await request("/issues", "POST", {
    sourceId: "mini",
    title: "TF delay",
    project: "navigation",
    environment: "test",
    eventIds: [event.id],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.evidence[0].event.output, event.output);
  const path = `/issues/${created.body.id}`;
  assert.equal((await request(path, "PATCH", { status: "resolved" })).status, 400);
  const updated = await request(path, "PATCH", {
    status: "investigating",
    version: created.body.version,
  });
  assert.equal(updated.status, 200);
  assert.equal(
    (await request(path, "PATCH", { nextAction: "stale edit", version: created.body.version }))
      .status,
    409
  );
  const resolved = await request(path, "PATCH", {
    status: "resolved",
    resolution: "Verified a matching publish/receive sample after the transport change.",
  });
  assert.equal(resolved.body.status, "resolved");
  assert.equal(resolved.body.evidenceCount, 1);
  assert.ok(resolved.body.history.length >= 3);
  assert.equal((await request("/overview?sourceId=mini")).body.counts.openIssues, 0);
});

test("forged or cross-project evidence fails without creating a partial issue", async (t) => {
  const { request, seed } = await harness(t);
  const event = seed("mini");
  for (const eventId of [event.id, 999999]) {
    const response = await request("/issues", "POST", {
      sourceId: "mini",
      project: "unrelated",
      environment: "test",
      title: "Do not merge",
      eventIds: [eventId],
    });
    assert.equal(response.status, 400);
  }
  const list = await request("/issues?sourceId=mini");
  assert.equal(list.body.total, 0);
  assert.equal((await request("/issues", "POST", [])).status, 400);
});
