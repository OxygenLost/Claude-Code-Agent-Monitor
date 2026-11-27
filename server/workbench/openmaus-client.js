/**
 * @file Read-only OpenMausBot HTTP/SSE client and explicit evidence projections.
 * Tool previews remain labelled as previews; native records are kept separately
 * rather than impersonating another provider's transcript format.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { createHash } = require("node:crypto");
const { iso } = require("./event-store");

const hash = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const CREDENTIAL_KEY =
  /^(?:authorization|proxy.authorization|cookie|set.cookie|password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key)$/i;
function redact(value, depth = 0) {
  if (depth > 24) return "[nested data omitted]";
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      CREDENTIAL_KEY.test(key) ? "[redacted]" : redact(child, depth + 1),
    ])
  );
}
function clipped(value) {
  if (typeof value !== "string") return false;
  return (
    value.length >= 6000 ||
    /\[(?:[^\]\n]{0,80})(?:truncated|omitted|截断|省略)(?:[^\]\n]{0,80})\]|\boutput truncated\b/i.test(
      value
    )
  );
}
function boundedRaw(value) {
  const safe = redact(value);
  const text = JSON.stringify(safe);
  return text.length <= 1024 * 1024
    ? { raw: safe, cut: false }
    : {
        raw: { omitted: "Source record exceeds 1 MiB", sourceBytes: Buffer.byteLength(text) },
        cut: true,
      };
}

function runtimeEvent(value, context) {
  if (!value || typeof value.eventId !== "string" || typeof value.type !== "string") return null;
  const at = iso(value.createdAt);
  if (!at || typeof value.threadId !== "string") return null;
  const { raw, cut } = boundedRaw(value);
  const tool = value.itemType === "tool" || value.type === "request.opened";
  return {
    sourceId: context.sourceId,
    eventId: value.eventId,
    botId: context.botId || value.botId || null,
    threadId: value.threadId,
    turnId: value.turnId || null,
    itemId: value.itemId || null,
    provider: value.provider || context.provider || null,
    type: value.type,
    at,
    summary:
      value.summary ||
      value.title ||
      value.message ||
      value.reason ||
      (typeof value.text === "string" ? value.text.slice(0, 500) : null),
    toolName: tool ? value.title || value.tool || null : null,
    input: value.input ?? null,
    output: value.output ?? (value.itemType === "assistant_text" ? value.text : null),
    ok: typeof value.ok === "boolean" ? value.ok : null,
    truncated: cut || Boolean(value.truncated) || clipped(value.input) || clipped(value.output),
    coverage:
      tool || (value.type === "item.completed" && value.output !== undefined)
        ? "preview"
        : "retained",
    project: context.project || null,
    environment: context.environment || null,
    raw: { ...raw, ...(context.sourceRef ? { sourceRef: context.sourceRef } : {}) },
  };
}

function messageEvent(message, context) {
  if (!message || !message.id) return null;
  const at = iso(message.at ?? message.createdAt);
  if (!at) return null;
  // Never archive a credential/sign-in card or screen image as work evidence.
  if (["secret", "signin", "screen"].includes(message.kind)) return null;
  const tool = message.tool;
  const projection = {
    messageId: message.id,
    role: message.role,
    kind: message.kind,
    text: message.text,
    tool: tool
      ? {
          name: tool.name,
          summary: tool.summary,
          input: tool.input,
          output: tool.output,
          ok: tool.ok,
          itemId: tool.itemId,
          clipped: tool.clipped,
          fullResult: tool.fullResult,
        }
      : undefined,
    turnId: message.turnId,
    from: message.from ? { botId: message.from.botId, name: message.from.name } : undefined,
    sourceRef: context.sourceRef,
  };
  const { raw, cut } = boundedRaw(projection);
  // A patch is a new observation, while the same page or SSE receipt is idempotent.
  const identity = { ...projection, sourceRef: undefined };
  return {
    sourceId: context.sourceId,
    eventId: `message:${context.threadId}:${message.id}:${hash(identity).slice(0, 24)}`,
    botId: context.botId || message.from?.botId || null,
    threadId: context.threadId,
    turnId: message.turnId || null,
    itemId: tool?.itemId || null,
    provider: context.provider || null,
    at,
    type: tool ? "message.tool" : message.role === "user" ? "message.user" : "message.assistant",
    toolName: tool?.name || null,
    summary:
      tool?.summary || tool?.name || (message.text || message.kind || "Message").slice(0, 500),
    input: tool?.input ?? null,
    output: tool?.output ?? message.text ?? null,
    ok: typeof tool?.ok === "boolean" ? tool.ok : null,
    truncated: cut || Boolean(tool?.clipped) || clipped(tool?.input) || clipped(tool?.output),
    coverage: tool ? "preview" : "retained",
    project: context.project || null,
    environment: context.environment || null,
    raw,
  };
}

function nativeEvent(value, context) {
  const at = iso(value?.at);
  if (!at || !value.source || !["in", "out"].includes(value.dir)) return null;
  const { raw, cut } = boundedRaw(value);
  const method = value.msg?.method || value.msg?.type || "record";
  return {
    sourceId: context.sourceId,
    eventId: `native:${context.threadId}:${hash(value)}`,
    botId: context.botId || null,
    threadId: context.threadId,
    turnId: null,
    itemId: null,
    provider: context.provider || null,
    type: "native.record",
    at,
    summary: `${value.source} · ${value.dir} · ${method}`,
    input: null,
    output: null,
    ok: null,
    truncated: cut,
    coverage: "retained",
    project: context.project || null,
    environment: context.environment || null,
    raw: { ...raw, ...(context.sourceRef ? { sourceRef: context.sourceRef } : {}) },
  };
}

async function* parseSse(body, { maxFrameBytes = 2 * 1024 * 1024 } = {}) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n");
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (Buffer.byteLength(block) > maxFrameBytes)
        throw new Error("OpenMausBot SSE frame exceeds the collection limit");
      let id;
      const data = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) continue;
      let frame;
      try {
        frame = JSON.parse(data.join("\n"));
      } catch {
        throw new Error("Invalid JSON in OpenMausBot SSE frame");
      }
      yield { id, frame };
    }
    if (Buffer.byteLength(buffer) > maxFrameBytes)
      throw new Error("OpenMausBot SSE frame exceeds the collection limit");
  }
  // A partial frame has no acknowledged cursor and is replayed on reconnect.
}

function createOpenMausClient({
  baseUrl,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  streamIdleMs = 60000,
}) {
  const base = new URL(baseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("OpenMausBot URL must be HTTP(S), without credentials");
  }
  base.search = "";
  base.hash = "";
  base.pathname = base.pathname.replace(/\/$/, "");
  const urlFor = (route) => `${base.toString().replace(/\/$/, "")}${route}`;
  const headers = (extra = {}) => ({
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  });
  async function get(route, { signal } = {}) {
    const timed = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(urlFor(route), {
      method: "GET",
      headers: headers({ accept: "application/json" }),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timed]) : timed,
    });
    if (!response.ok)
      throw Object.assign(
        new Error(`OpenMausBot GET ${route.split("?")[0]} returned ${response.status}`),
        { status: response.status }
      );
    return response.json();
  }
  async function* stream({ cursor, signal } = {}) {
    const controller = new AbortController();
    const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let timer = setTimeout(
      () => controller.abort(new Error("OpenMausBot stream connection timeout")),
      timeoutMs
    );
    timer.unref?.();
    const route = `/api/events?${new URLSearchParams({ screens: "off", frames: "thread", ...(cursor ? { since: cursor } : {}) })}`;
    let response;
    try {
      response = await fetchImpl(urlFor(route), {
        method: "GET",
        redirect: "error",
        signal: merged,
        headers: headers({
          accept: "text/event-stream",
          ...(cursor ? { "last-event-id": cursor } : {}),
        }),
      });
      clearTimeout(timer);
      if (!response.ok || !response.body) {
        throw Object.assign(new Error(`OpenMausBot stream returned ${response.status}`), {
          status: response.status,
        });
      }
      async function* chunks() {
        const reader = response.body.getReader();
        try {
          while (!merged.aborted) {
            timer = setTimeout(
              () => controller.abort(new Error("OpenMausBot stream heartbeat timed out")),
              streamIdleMs
            );
            timer.unref?.();
            const part = await reader.read();
            clearTimeout(timer);
            if (part.done) break;
            yield part.value;
          }
        } finally {
          clearTimeout(timer);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      yield* parseSse(chunks());
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  return {
    baseUrl: base.toString().replace(/\/$/, ""),
    get,
    stream,
    fleet: (options) => get("/api/bots?messages=0", options),
    messages: (threadId, { before, limit = 200, signal } = {}) =>
      get(
        `/api/threads/${encodeURIComponent(threadId)}/messages?${new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) })}`,
        { signal }
      ),
    events: (threadId, options) =>
      get(`/api/threads/${encodeURIComponent(threadId)}/events?limit=2000`, options),
    toolOutput: (threadId, messageId, options) =>
      get(
        `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/tool`,
        options
      ),
  };
}

module.exports = {
  createOpenMausClient,
  parseSse,
  runtimeEvent,
  messageEvent,
  nativeEvent,
  hash,
  redact,
};
