/**
 * @file Stores independently collected workbench sources, bots, threads and
 * evidence in the existing SQLite connection. Source event identity is stable;
 * historical replay never changes a thread's current execution state.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { randomUUID } = require("node:crypto");

const STATES = new Set(["running", "waiting", "completed", "error", "idle", "unknown"]);
const parse = (value, fallback = null) => {
  try {
    return value == null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
};
const json = (value) => (value == null ? null : JSON.stringify(value));
const nowIso = () => new Date().toISOString();
const knownProject = (value) =>
  typeof value === "string" && value.trim() && !value.startsWith("unknown:");
function iso(value, fallback = null) {
  const ms = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}
function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}
function pageOptions(options) {
  const requested = Number(options.limit ?? 100);
  const limit = Number.isFinite(requested)
    ? Math.max(1, Math.min(500, Math.floor(requested)))
    : 100;
  const cursor = options.cursor == null || options.cursor === "" ? null : Number(options.cursor);
  if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 0)) {
    throw new Error("invalid workbench cursor");
  }
  return { limit, cursor };
}
function eventState(event) {
  switch (event.type) {
    case "turn.started":
    case "item.started":
    case "request.resolved":
      return "running";
    case "turn.wait_ended":
      return event.raw?.outcome === "acquired" ? "running" : "waiting";
    case "turn.wait_started":
    case "request.opened":
    case "cap.exhausted":
      return "waiting";
    case "turn.completed":
      return event.ok === false ? "error" : "completed";
    case "session.exited":
      return "idle";
    case "runtime.error":
      return event.raw?.terminal || event.raw?.stalled ? "error" : null;
    default:
      return null;
  }
}

function createEventStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_sources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT,
      health TEXT NOT NULL DEFAULT 'stopped', cursor TEXT,
      coverage TEXT NOT NULL DEFAULT 'unknown', last_seen_at TEXT,
      last_error TEXT, metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wb_bots (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL,
      bot_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT,
      status TEXT NOT NULL DEFAULT 'unknown', state_order REAL NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
      UNIQUE(source_id,bot_id),
      FOREIGN KEY(source_id) REFERENCES wb_sources(id)
    );
    CREATE TABLE IF NOT EXISTS wb_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, bot_id TEXT, title TEXT NOT NULL,
      provider TEXT, status TEXT NOT NULL DEFAULT 'unknown', status_at TEXT,
      state_order REAL NOT NULL DEFAULT 0, state_origin TEXT,
      last_event_at TEXT, last_event_id INTEGER, summary TEXT, current_tool TEXT,
      metadata TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
      UNIQUE(source_id,thread_id),
      FOREIGN KEY(source_id) REFERENCES wb_sources(id)
    );
    CREATE TABLE IF NOT EXISTS wb_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL,
      event_id TEXT NOT NULL, bot_id TEXT, thread_id TEXT, turn_id TEXT,
      item_id TEXT, provider TEXT, type TEXT NOT NULL, at TEXT NOT NULL,
      summary TEXT, tool_name TEXT, input TEXT, output TEXT, ok INTEGER,
      truncated INTEGER NOT NULL DEFAULT 0, coverage TEXT NOT NULL DEFAULT 'unknown',
      project TEXT, environment TEXT, raw TEXT, collected_at TEXT NOT NULL,
      UNIQUE(source_id,event_id),
      FOREIGN KEY(source_id) REFERENCES wb_sources(id)
    );
    CREATE INDEX IF NOT EXISTS wb_events_thread ON wb_events(source_id,thread_id,id);
    CREATE INDEX IF NOT EXISTS wb_events_bot ON wb_events(source_id,bot_id,id);
    CREATE INDEX IF NOT EXISTS wb_events_item ON wb_events(source_id,thread_id,item_id,id);
    CREATE INDEX IF NOT EXISTS wb_threads_bot ON wb_threads(source_id,bot_id,id);
    CREATE TABLE IF NOT EXISTS wb_checkpoints (
      source_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      updated_at TEXT NOT NULL, PRIMARY KEY(source_id,key),
      FOREIGN KEY(source_id) REFERENCES wb_sources(id)
    );
  `);

  const sourceRow = (r) =>
    r && {
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      health: r.health,
      cursor: r.cursor,
      coverage: r.coverage,
      lastSeenAt: r.last_seen_at,
      lastError: r.last_error,
      metadata: parse(r.metadata, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  const botRow = (r) =>
    r && {
      id: r.id,
      sourceId: r.source_id,
      botId: r.bot_id,
      name: r.name,
      provider: r.provider,
      status: r.status,
      metadata: parse(r.metadata, {}),
      updatedAt: r.updated_at,
    };
  const threadRow = (r) =>
    r && {
      id: r.id,
      sourceId: r.source_id,
      threadId: r.thread_id,
      botId: r.bot_id,
      title: r.title,
      provider: r.provider,
      status: r.status,
      statusAt: r.status_at,
      stateOrigin: r.state_origin,
      lastEventAt: r.last_event_at,
      lastEventId: r.last_event_id,
      summary: r.summary,
      currentTool: r.current_tool,
      metadata: parse(r.metadata, {}),
      updatedAt: r.updated_at,
    };
  const eventRow = (r) =>
    r && {
      id: r.id,
      sourceId: r.source_id,
      eventId: r.event_id,
      botId: r.bot_id,
      threadId: r.thread_id,
      turnId: r.turn_id,
      itemId: r.item_id,
      provider: r.provider,
      type: r.type,
      at: r.at,
      summary: r.summary,
      toolName: r.tool_name,
      input: parse(r.input),
      output: parse(r.output),
      ok: r.ok == null ? null : Boolean(r.ok),
      truncated: Boolean(r.truncated),
      coverage: r.coverage,
      project: r.project,
      environment: r.environment,
      raw: parse(r.raw),
      collectedAt: r.collected_at,
    };

  const sourceStmt = db.prepare("SELECT * FROM wb_sources WHERE id=?");
  const threadStmt = db.prepare("SELECT * FROM wb_threads WHERE source_id=? AND thread_id=?");
  const botStmt = db.prepare("SELECT * FROM wb_bots WHERE source_id=? AND bot_id=?");
  const getSource = (id) => sourceRow(sourceStmt.get(id)) || null;
  const getThread = (sourceId, threadId) => threadRow(threadStmt.get(sourceId, threadId)) || null;
  const getBot = (sourceId, botId) => botRow(botStmt.get(sourceId, botId)) || null;

  function upsertSource(input) {
    const id = required(input.id ?? input.sourceId, "source id");
    const before = getSource(id) || {};
    const value = { ...before, ...input, metadata: { ...before.metadata, ...input.metadata } };
    const now = nowIso();
    db.prepare(
      `INSERT INTO wb_sources
      (id,name,base_url,health,cursor,coverage,last_seen_at,last_error,metadata,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,base_url=excluded.base_url,health=excluded.health,cursor=excluded.cursor,
      coverage=excluded.coverage,last_seen_at=excluded.last_seen_at,last_error=excluded.last_error,
      metadata=excluded.metadata,updated_at=excluded.updated_at`
    ).run(
      id,
      value.name || "OpenMausBot",
      value.baseUrl ?? null,
      value.health || "stopped",
      value.cursor ?? null,
      value.coverage || "unknown",
      value.lastSeenAt ?? null,
      value.lastError ?? null,
      json(value.metadata),
      before.createdAt || now,
      now
    );
    return getSource(id);
  }

  function upsertBot(input) {
    const { sourceId, botId } = input;
    required(sourceId, "sourceId");
    required(botId, "botId");
    const before = botStmt.get(sourceId, botId);
    const order = Number(input.observedAt ?? Date.now());
    if (before && order < before.state_order) return botRow(before);
    const metadata = { ...parse(before?.metadata, {}), ...input.metadata };
    db.prepare(
      `INSERT INTO wb_bots
      (source_id,bot_id,name,provider,status,state_order,metadata,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source_id,bot_id) DO UPDATE SET
      name=excluded.name,provider=excluded.provider,status=excluded.status,
      state_order=excluded.state_order,metadata=excluded.metadata,updated_at=excluded.updated_at`
    ).run(
      sourceId,
      botId,
      input.name || before?.name || botId,
      input.provider ?? before?.provider ?? null,
      STATES.has(input.status) ? input.status : before?.status || "unknown",
      order,
      json(metadata),
      nowIso()
    );
    return getBot(sourceId, botId);
  }

  function upsertThread(input) {
    const { sourceId, threadId } = input;
    required(sourceId, "sourceId");
    required(threadId, "threadId");
    const before = threadStmt.get(sourceId, threadId);
    const order = Number(input.observedAt ?? Date.now());
    const origin = input.stateOrigin || "snapshot";
    const fresh =
      !before ||
      (order >= before.state_order &&
        !(order === before.state_order && before.state_origin === "live" && origin !== "live"));
    const state = fresh && STATES.has(input.status) ? input.status : before?.status || "unknown";
    // Historical events may add ownership to a thread discovered before its bot,
    // but cannot overwrite a newer runtime/snapshot title, model or state.
    const choose = (key, column) =>
      fresh ? (input[key] ?? before?.[column]) : (before?.[column] ?? input[key]);
    const beforeMetadata = parse(before?.metadata, {});
    const metadata = fresh
      ? { ...beforeMetadata, ...input.metadata }
      : { ...input.metadata, ...beforeMetadata };
    // A late snapshot/session record can identify a previously unscoped
    // thread without owning its live state. Missing fields never erase an
    // already established project, and old records cannot replace one.
    const scope =
      knownProject(beforeMetadata.project) && !knownProject(metadata.project)
        ? beforeMetadata
        : !knownProject(beforeMetadata.project) && knownProject(input.metadata?.project)
          ? input.metadata
          : null;
    if (scope) {
      for (const key of ["project", "projectKnown", "projectSource", "cwd"])
        if (Object.hasOwn(scope, key)) metadata[key] = scope[key];
    }
    if (!metadata.project)
      metadata.project = getSource(sourceId)?.metadata?.project || `unknown:${threadId}`;
    metadata.projectKnown = Boolean(knownProject(metadata.project));
    if (!metadata.projectKnown) metadata.projectSource = "unknown";
    db.prepare(
      `INSERT INTO wb_threads
      (source_id,thread_id,bot_id,title,provider,status,status_at,state_order,state_origin,
       last_event_at,last_event_id,summary,current_tool,metadata,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,thread_id) DO UPDATE SET
      bot_id=excluded.bot_id,title=excluded.title,provider=excluded.provider,status=excluded.status,
      status_at=excluded.status_at,state_order=excluded.state_order,state_origin=excluded.state_origin,
      last_event_at=excluded.last_event_at,last_event_id=excluded.last_event_id,summary=excluded.summary,
      current_tool=excluded.current_tool,metadata=excluded.metadata,updated_at=excluded.updated_at`
    ).run(
      sourceId,
      threadId,
      choose("botId", "bot_id") ?? null,
      choose("title", "title") || threadId,
      choose("provider", "provider") ?? null,
      state,
      fresh ? iso(input.statusAt, nowIso()) : before.status_at,
      fresh ? order : before.state_order,
      fresh ? origin : before.state_origin,
      before?.last_event_at ?? null,
      before?.last_event_id ?? null,
      choose("summary", "summary") ?? null,
      fresh && Object.hasOwn(input, "currentTool")
        ? input.currentTool
        : (before?.current_tool ?? null),
      json(metadata),
      nowIso()
    );
    // The first runtime event can arrive before the bot snapshot that owns it.
    if (input.botId) {
      db.prepare(
        "UPDATE wb_events SET bot_id=? WHERE source_id=? AND thread_id=? AND bot_id IS NULL"
      ).run(input.botId, sourceId, threadId);
    }
    // Existing events keep the scope known when they were collected. A later
    // directory discovery must not silently move evidence already cited by an
    // issue in an unknown-thread scope.
    return getThread(sourceId, threadId);
  }

  function findItemEvent({ sourceId, threadId, itemId, turnId }) {
    if (!itemId || !threadId) return null;
    const query = "SELECT * FROM wb_events WHERE source_id=? AND thread_id=? AND item_id=?";
    return (
      eventRow(
        turnId
          ? db
              .prepare(query + " AND turn_id=? AND type='item.started' ORDER BY id DESC LIMIT 1")
              .get(sourceId, threadId, itemId, turnId)
          : db
              .prepare(query + " AND type='item.started' ORDER BY id DESC LIMIT 1")
              .get(sourceId, threadId, itemId)
      ) || null
    );
  }

  const insertEvent = db.prepare(`INSERT OR IGNORE INTO wb_events
    (source_id,event_id,bot_id,thread_id,turn_id,item_id,provider,type,at,summary,tool_name,
     input,output,ok,truncated,coverage,project,environment,raw,collected_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const byIdentity = db.prepare("SELECT * FROM wb_events WHERE source_id=? AND event_id=?");
  const ingestEvent = db.transaction((input, options = {}) => {
    required(input.sourceId, "sourceId");
    required(input.eventId, "eventId");
    required(input.type, "type");
    const at = iso(input.at);
    if (!at) throw new Error("event.at must be a valid date");
    let thread = input.threadId ? getThread(input.sourceId, input.threadId) : null;
    if (input.threadId && !thread) {
      thread = upsertThread({
        sourceId: input.sourceId,
        threadId: input.threadId,
        botId: input.botId,
        provider: input.provider,
        observedAt: 0,
        stateOrigin: "history",
      });
    }
    const started = input.type === "item.completed" ? findItemEvent(input) : null;
    const source = getSource(input.sourceId);
    const event = {
      ...input,
      at,
      botId: input.botId ?? thread?.botId,
      project:
        input.project ||
        thread?.metadata?.project ||
        source?.metadata?.project ||
        (input.threadId ? `unknown:${input.threadId}` : null),
      environment: input.environment ?? source?.metadata?.environment ?? null,
      input: input.input ?? started?.input,
      toolName: input.toolName ?? started?.toolName,
      summary: input.summary || started?.summary || input.type,
      truncated: Boolean(input.truncated || started?.truncated),
    };
    const receipt = insertEvent.run(
      event.sourceId,
      event.eventId,
      event.botId ?? null,
      event.threadId ?? null,
      event.turnId ?? null,
      event.itemId ?? null,
      event.provider ?? thread?.provider ?? null,
      event.type,
      at,
      event.summary,
      event.toolName ?? null,
      json(event.input),
      json(event.output),
      typeof event.ok === "boolean" ? Number(event.ok) : null,
      Number(Boolean(event.truncated)),
      event.coverage || "unknown",
      event.project,
      event.environment,
      json(event.raw),
      nowIso()
    );
    const stored = eventRow(byIdentity.get(event.sourceId, event.eventId));
    if (!receipt.changes) return { inserted: false, event: stored };
    if (thread) {
      if (!thread.lastEventAt || at >= thread.lastEventAt) {
        db.prepare(
          `UPDATE wb_threads SET last_event_at=?,last_event_id=?,summary=?,updated_at=?
          WHERE source_id=? AND thread_id=?`
        ).run(at, stored.id, event.summary, nowIso(), event.sourceId, event.threadId);
      }
      if (options.live) {
        const status = eventState(event);
        const change = {
          sourceId: event.sourceId,
          threadId: event.threadId,
          botId: event.botId,
          provider: event.provider,
          statusAt: at,
          observedAt: options.observedAt ?? Date.now(),
          stateOrigin: "live",
        };
        if (status) change.status = status;
        change.metadata = {};
        if (event.type === "item.started" && event.raw?.itemType !== "reasoning") {
          change.currentTool = event.toolName || event.summary;
          change.metadata.currentItemId = event.itemId;
        }
        if (
          ["turn.completed", "session.exited"].includes(event.type) ||
          (event.type === "item.completed" &&
            (!thread.metadata.currentItemId || thread.metadata.currentItemId === event.itemId))
        ) {
          change.currentTool = null;
          change.metadata.currentItemId = null;
        }
        if (["request.opened", "turn.wait_started"].includes(event.type))
          change.metadata.waitReason = event.summary;
        if (status === "running") change.metadata.waitReason = null;
        if (status || Object.hasOwn(change, "currentTool")) upsertThread(change);
      }
    }
    return { inserted: true, event: stored };
  });

  function paged(table, options, reader) {
    const { limit, cursor } = pageOptions(options);
    const asc = options.order === "asc";
    const clauses = [],
      params = [];
    for (const [key, col] of [
      ["sourceId", "source_id"],
      ["botId", "bot_id"],
      ["threadId", "thread_id"],
      ["type", "type"],
      ["status", "status"],
    ]) {
      if (options[key] != null) {
        clauses.push(`${col}=?`);
        params.push(options[key]);
      }
    }
    if (cursor != null) {
      clauses.push(`id ${asc ? ">" : "<"} ?`);
      params.push(cursor);
    }
    if (options.afterId != null) {
      clauses.push("id > ?");
      params.push(Number(options.afterId));
    }
    // Work views and semantic review need durable work evidence, not streaming
    // fragments or provider bookkeeping. The unfiltered archive remains intact.
    if (table === "wb_events" && options.workOnly) {
      clauses.push(
        "(type NOT IN ('native.record','content.delta','thread.token-usage.updated','session.model-variants','item.updated') OR tool_name IS NOT NULL OR ok=0)"
      );
    }
    const rows = db
      .prepare(
        `SELECT * FROM ${table}${clauses.length ? " WHERE " + clauses.join(" AND ") : ""}
      ORDER BY id ${asc ? "ASC" : "DESC"} LIMIT ?`
      )
      .all(...params, limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(reader);
    return { items, hasMore, nextCursor: hasMore ? String(items.at(-1).id) : null };
  }

  function markGap(sourceId, detail = {}) {
    const eventId = `gap:${detail.key || randomUUID()}`;
    const existing = byIdentity.get(sourceId, eventId);
    if (existing) return { inserted: false, event: eventRow(existing) };
    const at = nowIso();
    const source = getSource(sourceId);
    const previous = source?.metadata?.gaps || [];
    const gap = { at, reason: detail.reason || "replay_unavailable", ...detail };
    upsertSource({
      id: sourceId,
      coverage: "gap",
      metadata: { gaps: [...previous, gap].slice(-50) },
    });
    return ingestEvent({
      sourceId,
      eventId,
      type: "observer.gap",
      at,
      summary: detail.summary || "Source history has an unfilled gap",
      coverage: "gap",
      raw: gap,
    });
  }
  function overviewStats({ sourceId } = {}) {
    const where = sourceId ? " WHERE source_id=?" : "";
    const args = sourceId ? [sourceId] : [];
    const count = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table}${where}`).get(...args).n;
    const statuses = Object.fromEntries(
      db
        .prepare(`SELECT status,COUNT(*) n FROM wb_threads${where} GROUP BY status`)
        .all(...args)
        .map((r) => [r.status, r.n])
    );
    return {
      bots: count("wb_bots"),
      threads: count("wb_threads"),
      events: count("wb_events"),
      running: statuses.running || 0,
      waiting: statuses.waiting || 0,
      completed: statuses.completed || 0,
      error: statuses.error || 0,
      idle: statuses.idle || 0,
      unknown: statuses.unknown || 0,
    };
  }
  return {
    upsertSource,
    getSource,
    listSources: () =>
      db.prepare("SELECT * FROM wb_sources ORDER BY created_at,id").all().map(sourceRow),
    upsertBot,
    getBot,
    listBots: ({ sourceId } = {}) =>
      (sourceId
        ? db.prepare("SELECT * FROM wb_bots WHERE source_id=? ORDER BY name").all(sourceId)
        : db.prepare("SELECT * FROM wb_bots ORDER BY name").all()
      ).map(botRow),
    upsertThread,
    getThread,
    listThreads: (options = {}) => paged("wb_threads", options, threadRow),
    ingestEvent,
    findItemEvent,
    listEvents: (options = {}) => paged("wb_events", options, eventRow),
    getEvent: (id) => eventRow(db.prepare("SELECT * FROM wb_events WHERE id=?").get(id)) || null,
    getEventByIdentity: (sourceId, eventId) => eventRow(byIdentity.get(sourceId, eventId)) || null,
    getCheckpoint: (sourceId, key) =>
      parse(
        db
          .prepare("SELECT value FROM wb_checkpoints WHERE source_id=? AND key=?")
          .get(sourceId, key)?.value
      ),
    setCheckpoint(sourceId, key, value) {
      db.prepare(
        `INSERT INTO wb_checkpoints(source_id,key,value,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(source_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`
      ).run(sourceId, key, json(value), nowIso());
    },
    markGap,
    overviewStats,
  };
}

module.exports = { createEventStore, eventState, iso };
