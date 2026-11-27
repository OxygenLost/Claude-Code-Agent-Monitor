/**
 * @file Checks the OpenMausBot evidence projection and streaming parser with
 * real wire-shaped records, including preview and credential boundaries.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseSse,
  runtimeEvent,
  messageEvent,
  createOpenMausClient,
} = require("../workbench/openmaus-client");

test("SSE parser handles split UTF-8, CRLF, multi-line data and a partial tail", async () => {
  const data = Buffer.from(
    'id: stream:2\r\ndata: {"kind":"runtime",\r\ndata: "text":"证据"}\r\n\r\ndata: {"partial":'
  );
  async function* parts() {
    for (let i = 0; i < data.length; i += 3) yield data.subarray(i, i + 3);
  }
  const frames = [];
  for await (const frame of parseSse(parts())) frames.push(frame);
  assert.deepEqual(frames, [{ id: "stream:2", frame: { kind: "runtime", text: "证据" } }]);
});
test("malformed and oversized SSE frames fail explicitly instead of silently losing a cursor", async () => {
  async function collect(text, options) {
    const out = [];
    for await (const row of parseSse(
      (async function* () {
        yield text;
      })(),
      options
    ))
      out.push(row);
    return out;
  }
  await assert.rejects(collect("id: a:1\ndata: not-json\n\n"), /Invalid JSON/);
  await assert.rejects(
    collect('data: {"large":"xxxxxxxxxx"}\n\n', { maxFrameBytes: 10 }),
    /collection limit/
  );
});
test("runtime tool previews retain native IDs and explicit clipping without inventing full output", () => {
  const event = runtimeEvent(
    {
      eventId: "e",
      provider: "codex",
      threadId: "t",
      turnId: "turn",
      itemId: "i",
      createdAt: "2026-11-20T12:00:00Z",
      type: "item.started",
      itemType: "tool",
      title: "exec_command",
      input: "[output truncated]",
      raw: { authorization: "secret", payload: { token: "secret2", actual: "evidence" } },
    },
    { sourceId: "source" }
  );
  assert.equal(event.eventId, "e");
  assert.equal(event.itemId, "i");
  assert.equal(event.coverage, "preview");
  assert.equal(event.truncated, true);
  assert.equal(event.raw.raw.authorization, "[redacted]");
  assert.equal(event.raw.raw.payload.actual, "evidence");
});
test("message identities survive replay but change on actual patches, excluding credential cards", () => {
  const message = { id: "m", at: 1795176000000, kind: "text", role: "bot", text: "one" };
  const context = { sourceId: "s", threadId: "t" };
  const a = messageEvent(message, context);
  const b = messageEvent(message, { ...context, sourceRef: "alternate-path" });
  assert.equal(a.eventId, b.eventId);
  assert.notEqual(a.eventId, messageEvent({ ...message, text: "two" }, context).eventId);
  assert.equal(messageEvent({ ...message, kind: "secret" }, context), null);
});
test("the HTTP client only sends GET and never forwards credentials through a redirect", async () => {
  const calls = [];
  const client = createOpenMausClient({
    baseUrl: "http://127.0.0.1:1",
    token: "test-only",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response('{"bots":[]}');
    },
  });
  await client.fleet();
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.headers.authorization, "Bearer test-only");
  assert.throws(
    () => createOpenMausClient({ baseUrl: "http://user:password@localhost" }),
    /without credentials/
  );
});
