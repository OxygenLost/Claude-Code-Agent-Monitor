/**
 * @file Observes OpenMausBot through GET requests, resumable SSE and optional
 * read-only retained logs. Durable checkpoints bound replay work; history never
 * overwrites live execution state and uncovered intervals remain visible.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const {
  createOpenMausClient,
  runtimeEvent,
  messageEvent,
  nativeEvent,
  hash,
} = require("./openmaus-client");
const { iso } = require("./event-store");

function activityStatus(record) {
  if (record.closedBy || record.archivedAt) return "completed";
  if (record.waitingForTeammates || ["waiting-on-you", "parked.computer"].includes(record.activity))
    return "waiting";
  if (record.busy || record.activity === "working") return "running";
  if (record.activity === "dead") return "error";
  if (record.activity === "no-signal") return "unknown";
  return record.activity === "idle" || record.busy === false ? "idle" : "unknown";
}
function directory(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const cwd = value.trim();
  if (path.posix.isAbsolute(cwd)) return path.posix.normalize(cwd).replace(/\/$/, "") || "/";
  if (path.win32.isAbsolute(cwd)) return path.win32.normalize(cwd);
  return null;
}
function nativeWorkingDirectory(value) {
  const message = value?.msg;
  if (!message || typeof message !== "object") return null;
  if (
    value.source === "claude.sdk.message" &&
    value.dir === "in" &&
    message.type === "system" &&
    message.subtype === "init"
  )
    return directory(message.cwd);
  if (
    value.source === "codex.app-server" &&
    value.dir === "out" &&
    ["thread/start", "thread/resume"].includes(message.method)
  )
    return directory(message.params?.cwd);
  if (
    typeof value.source === "string" &&
    value.source.endsWith(".acp") &&
    value.dir === "out" &&
    ["session/new", "session/load", "session/resume"].includes(message.method)
  )
    return directory(message.params?.cwd);
  return null;
}
function delay(ms, signal) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}

function createOpenMausObserver({
  store,
  baseUrl,
  token,
  dataDir,
  sourceId = "openmaus",
  sourceName = "OpenMausBot",
  onUpdate,
  pollMs = 30000,
  reconnectMs = 1000,
  maxReconnectMs = 30000,
  maxMessagePagesPerSync = 8,
  fileBytesPerSync = 8 * 1024 * 1024,
  includeNative = false,
  metadata = {},
  fetchImpl,
  timeoutMs = 15000,
  streamIdleMs = 60000,
}) {
  const client = createOpenMausClient({ baseUrl, token, fetchImpl, timeoutMs, streamIdleMs });
  const priorSource = store.getSource(sourceId);
  store.upsertSource({
    id: sourceId,
    name: sourceName,
    baseUrl: client.baseUrl,
    metadata,
    health: "stopped",
    coverage: priorSource?.coverage || "unknown",
  });
  let running = false,
    connected = false,
    controller = null,
    pollTimer = null;
  let streamPromise = null,
    syncPromise = null,
    replayGeneration = 1,
    importedGeneration = 0;
  let replayBoundary = null;
  const pendingEnrichment = new Set();
  // Numeric replay generations repeat across process restarts; a durable tail
  // checkpoint must never mistake a previous process's scan for this one.
  let replayEpoch = randomUUID();

  function notify(kind, value) {
    try {
      onUpdate?.({ kind, sourceId, ...value });
    } catch {
      /* viewers do not own collection */
    }
  }
  function sourceUpdate(patch) {
    const source = store.upsertSource({ id: sourceId, ...patch });
    notify("source", { source });
    return source;
  }
  function context(threadId, extra = {}) {
    const thread = threadId ? store.getThread(sourceId, threadId) : null;
    return {
      sourceId,
      threadId,
      botId: thread?.botId,
      provider: thread?.provider,
      project:
        thread?.metadata?.project || metadata.project || (threadId ? `unknown:${threadId}` : null),
      environment: metadata.environment,
      ...extra,
    };
  }
  function learnNativeProject(value, threadId) {
    if (metadata.project) return;
    const cwd = nativeWorkingDirectory(value);
    if (!cwd) return;
    const previous = store.getThread(sourceId, threadId);
    if (previous?.metadata?.project && !previous.metadata.project.startsWith("unknown:")) return;
    const thread = store.upsertThread({
      sourceId,
      threadId,
      observedAt: 0,
      stateOrigin: "history",
      metadata: { project: cwd, projectKnown: true, projectSource: "native.session", cwd },
    });
    notify("thread", { thread });
  }
  function save(event, { live = false, observedAt } = {}) {
    if (!event) return null;
    const result = store.ingestEvent(event, { live, observedAt });
    if (result.inserted) notify("event", { event: result.event });
    return result;
  }
  function saveRuntime(value, threadId, options, extra) {
    // Source journals already retain incremental transport frames. Avoid
    // duplicating them into SQLite; preserve tools, failures and lifecycle events.
    if (
      value?.ok !== false &&
      (["content.delta", "thread.token-usage.updated", "session.model-variants"].includes(
        value?.type
      ) ||
        (value?.type === "item.updated" && value.itemType !== "tool"))
    )
      return null;
    return save(runtimeEvent(value, context(threadId, extra)), options);
  }
  function gap(detail) {
    const result = store.markGap(sourceId, detail);
    if (result.inserted) notify("event", { event: result.event });
    notify("source", { source: store.getSource(sourceId) });
  }

  function persistBot(bot, observedAt, stateOrigin = "snapshot", group = false) {
    if (!bot?.id) return;
    const botId = group ? `group:${bot.id}` : bot.id;
    const existing = store.getBot(sourceId, botId);
    const provider = existing?.provider || bot.provider || bot.modelSelection?.instanceId || null;
    const stored = store.upsertBot({
      sourceId,
      botId,
      name: bot.name || bot.title || bot.id,
      provider,
      status: activityStatus(bot),
      observedAt,
      metadata: {
        kind: group ? "group" : "bot",
        title: bot.title || null,
        threadId: bot.threadId || null,
        mainThreadId: bot.mainThreadId || null,
        modelSelection: bot.modelSelection
          ? { instanceId: bot.modelSelection.instanceId, model: bot.modelSelection.model }
          : null,
        cwd: bot.cwd || null,
        deleted: false,
        memberIds: group ? bot.memberIds || [] : undefined,
      },
    });
    notify("bot", { bot: stored });
    const tasks = Array.isArray(bot.tasks) ? [...bot.tasks] : [];
    if (bot.threadId && !tasks.some((task) => task.threadId === bot.threadId)) {
      tasks.push({
        threadId: bot.threadId,
        title: bot.title || bot.name,
        busy: bot.busy,
        activity: bot.activity,
        waitingForTeammates: bot.waitingForTeammates,
      });
    }
    for (const task of tasks) {
      if (!task?.threadId) continue;
      const previous = store.getThread(sourceId, task.threadId);
      const state = activityStatus(task);
      const taskCwd = directory(task.cwd),
        botCwd = directory(bot.cwd);
      const priorScope = previous?.metadata?.project;
      const knownPrior = priorScope && !priorScope.startsWith("unknown:");
      const project =
        metadata.project ||
        taskCwd ||
        botCwd ||
        (knownPrior ? priorScope : `unknown:${task.threadId}`);
      const projectSource = metadata.project
        ? "configuration"
        : taskCwd
          ? "task.cwd"
          : botCwd
            ? "bot.cwd"
            : knownPrior
              ? previous.metadata.projectSource
              : "unknown";
      const thread = store.upsertThread({
        sourceId,
        threadId: task.threadId,
        botId,
        title: task.title || previous?.title || bot.name || task.threadId,
        provider: previous?.provider || task.modelSelection?.instanceId || provider,
        status: state,
        statusAt: observedAt,
        observedAt,
        stateOrigin,
        ...(state === "running" || state === "waiting" ? {} : { currentTool: null }),
        metadata: {
          project,
          projectKnown: !project.startsWith("unknown:"),
          projectSource,
          // OpenMaus explicitly defines projectId as an organizational group,
          // not a working directory. Keep it visible without merging projects.
          projectId: task.projectId || null,
          projectName: bot.projects?.find((item) => item.id === task.projectId)?.name || null,
          cwd: taskCwd || botCwd || previous?.metadata?.cwd || null,
          createdAt: iso(task.createdAt),
          updatedAt: iso(task.updatedAt),
          waitReason: task.waitingForTeammates
            ? "Waiting for teammates"
            : task.activity === "waiting-on-you"
              ? "Waiting for input"
              : task.activity === "parked.computer"
                ? "Waiting for a computer"
                : null,
          archived: Boolean(task.archivedAt),
          modelSelection: task.modelSelection || bot.modelSelection || null,
        },
      });
      notify("thread", { thread });
    }
  }

  async function saveMessage(message, threadId, signal) {
    let value = message;
    if (message?.tool?.clipped && message.id) {
      try {
        const detail = await client.toolOutput(threadId, message.id, { signal });
        if (typeof detail.output === "string")
          value = { ...message, tool: { ...message.tool, output: detail.output } };
      } catch (error) {
        if (signal?.aborted) throw error;
        // Keep the visible clipped evidence; an absent spill is not fabricated.
      }
    }
    return save(
      messageEvent(
        value,
        context(threadId, {
          sourceRef: `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(message.id)}/tool`,
        })
      )
    );
  }

  function handleFrame({ id, frame }, signal) {
    const observedAt = Date.now();
    if (frame.kind === "hello") {
      replayBoundary = frame.cursor || null;
      const previousCursor = store.getSource(sourceId)?.cursor;
      if (frame.resumed === false) {
        if (previousCursor)
          gap({
            reason: "sse_resume_unavailable",
            key: `sse:${previousCursor}:${frame.cursor}`,
            fromCursor: previousCursor,
            toCursor: frame.cursor,
            summary:
              "OpenMausBot could not replay the disconnected interval; retained history is being checked",
          });
        replayGeneration++;
        // Snapshot is deliberately detached; SSE ingestion must not wait for a
        // large historical conversation. Its request-start timestamp fences state.
      }
      void syncNow();
      connected = true;
      // On a successful resume the hello cursor is the END of replay. Advance
      // only with each durable frame, so a crash halfway through cannot skip it.
      sourceUpdate({
        health: "connected",
        lastSeenAt: iso(observedAt),
        lastError: null,
        ...(frame.resumed === false && typeof frame.cursor === "string"
          ? { cursor: frame.cursor }
          : {}),
      });
      return;
    }
    const boundaryParts = replayBoundary?.split(":");
    const idParts = id?.split(":");
    const replayed =
      idParts &&
      boundaryParts &&
      idParts.slice(0, -1).join(":") === boundaryParts.slice(0, -1).join(":") &&
      Number(idParts.at(-1)) <= Number(boundaryParts.at(-1));
    if (frame.kind === "runtime")
      saveRuntime(frame.event, frame.event?.threadId, {
        live: !replayed,
        observedAt,
      });
    else if (frame.kind === "bot" && !replayed) persistBot(frame.bot, observedAt, "live");
    else if (frame.kind === "group" && !replayed) persistBot(frame.group, observedAt, "live", true);
    else if (["message", "message.patch"].includes(frame.kind) && frame.message && frame.threadId) {
      save(messageEvent(frame.message, context(frame.threadId)));
      if (frame.message.tool?.clipped) {
        const work = saveMessage(frame.message, frame.threadId, signal)
          .catch(() => {})
          .finally(() => pendingEnrichment.delete(work));
        pendingEnrichment.add(work);
      }
    }
    sourceUpdate({ lastSeenAt: iso(observedAt), ...(id ? { cursor: id } : {}) });
  }

  async function streamLoop(signal) {
    let attempts = 0;
    while (!signal.aborted) {
      try {
        for await (const receipt of client.stream({
          cursor: store.getSource(sourceId)?.cursor,
          signal,
        })) {
          handleFrame(receipt, signal);
          attempts = 0;
        }
        if (!signal.aborted) throw new Error("OpenMausBot event stream disconnected");
      } catch (error) {
        if (signal.aborted) break;
        connected = false;
        const refused = error.status === 401 || error.status === 403;
        sourceUpdate({ health: refused ? "error" : "reconnecting", lastError: error.message });
        // An access refusal needs a corrected connection, not an endless retry.
        if (refused) {
          running = false;
          clearInterval(pollTimer);
          break;
        }
        attempts++;
        await delay(Math.min(maxReconnectMs, reconnectMs * 2 ** Math.min(attempts - 1, 6)), signal);
      }
    }
  }

  async function syncMessages(thread, signal) {
    const key = `messages:${thread.threadId}`;
    let checkpoint = store.getCheckpoint(sourceId, key) || {
      initialized: false,
      pending: [],
      latestId: null,
    };
    const latest = await client.messages(thread.threadId, { limit: 200, signal });
    const rows = Array.isArray(latest.messages) ? latest.messages : [];
    for (const message of rows) await saveMessage(message, thread.threadId, signal);
    const pending = [...(checkpoint.pending || [])];
    if (!checkpoint.initialized && latest.hasMore && rows.length) {
      pending.push({ before: rows[0].id, target: null });
    } else if (
      checkpoint.latestId &&
      rows.length &&
      !rows.some((row) => row.id === checkpoint.latestId) &&
      latest.hasMore
    ) {
      pending.push({ before: rows[0].id, target: checkpoint.latestId });
    }
    checkpoint = { initialized: true, latestId: rows.at(-1)?.id || checkpoint.latestId, pending };
    store.setCheckpoint(sourceId, key, checkpoint);
    for (let page = 1; page < maxMessagePagesPerSync && pending.length && !signal.aborted; page++) {
      const interval = pending[0];
      let response;
      try {
        response = await client.messages(thread.threadId, {
          before: interval.before,
          limit: 200,
          signal,
        });
      } catch (error) {
        if (error.status !== 404) throw error;
        gap({
          reason: "message_cursor_missing",
          key: `message:${thread.threadId}:${interval.before}`,
          threadId: thread.threadId,
          before: interval.before,
          summary: "A retained conversation cursor is no longer available",
        });
        pending.shift();
        store.setCheckpoint(sourceId, key, checkpoint);
        continue;
      }
      const older = Array.isArray(response.messages) ? response.messages : [];
      for (const message of older) await saveMessage(message, thread.threadId, signal);
      const reached = interval.target && older.some((row) => row.id === interval.target);
      if (reached || !response.hasMore || !older.length) pending.shift();
      else if (older[0].id === interval.before) {
        gap({
          reason: "message_cursor_stalled",
          key: `message-stalled:${thread.threadId}:${interval.before}`,
          threadId: thread.threadId,
        });
        pending.shift();
      } else interval.before = older[0].id;
      store.setCheckpoint(sourceId, key, checkpoint);
    }
    return pending.length;
  }

  async function syncEventTail(thread, signal, generation) {
    const key = `event-tail:${thread.threadId}`;
    const scan = `${replayEpoch}:${generation}`;
    if (store.getCheckpoint(sourceId, key)?.generation === scan) return;
    const response = await client.events(thread.threadId, { signal });
    const entries = Array.isArray(response.entries) ? response.entries : [];
    // Scope this batch before persisting its evidence. Once persisted, events
    // retain that scope even if a later collection identifies the directory.
    for (const entry of entries)
      if (entry.kind === "native") learnNativeProject(entry.data, thread.threadId);
    let runtimeCount = 0;
    for (const entry of entries) {
      if (entry.kind === "runtime") {
        runtimeCount++;
        saveRuntime(entry.data, thread.threadId);
      } else if (entry.kind === "native") {
        if (includeNative) save(nativeEvent(entry.data, context(thread.threadId)));
      }
    }
    if (Number(response.total?.runtime) > runtimeCount) {
      gap({
        reason: "event_tail_limit",
        key: `tail:${thread.threadId}:${response.total.runtime}`,
        threadId: thread.threadId,
        available: runtimeCount,
        retained: response.total.runtime,
        summary: "The HTTP inspector exposes only the recent runtime-event tail",
      });
    }
    store.setCheckpoint(sourceId, key, {
      generation: scan,
      at: new Date().toISOString(),
      runtimeCount,
    });
  }

  async function importFile(root, kind, file, signal) {
    const filePath = path.join(root, kind, file);
    const key = `file:${kind}/${file}`;
    let handle;
    try {
      handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (["ENOENT", "ELOOP"].includes(error.code)) return;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const previous = store.getCheckpoint(sourceId, key);
      let offset = previous?.offset || 0;
      let changed = Boolean(
        previous && (previous.dev !== stat.dev || previous.ino !== stat.ino || stat.size < offset)
      );
      if (previous?.anchor && !changed && offset) {
        const size = Math.min(128, offset),
          probe = Buffer.alloc(size);
        await handle.read(probe, 0, size, offset - size);
        changed = hash(probe) !== previous.anchor;
      }
      if (changed) {
        if (!previous.complete)
          gap({
            reason: "log_rotated_before_import_finished",
            key: `rotation:${key}:${previous.ino}:${stat.ino}:${stat.mtimeMs}`,
            file: `${kind}/${file}`,
          });
        offset = 0;
      }
      let position = offset,
        committed = offset,
        carry = Buffer.alloc(0);
      let discarding = !changed && Boolean(previous?.discarding);
      const end = Math.min(stat.size, offset + fileBytesPerSync);
      const threadId = file.slice(0, -".ndjson".length);
      const lineLimit = 2 * 1024 * 1024;
      const consume = (bytes, lineOffset) => {
        if (!bytes.toString("utf8").trim()) return;
        let value;
        try {
          value = JSON.parse(bytes.toString("utf8"));
        } catch {
          gap({
            reason: "invalid_log_line",
            key: `line:${key}:${stat.ino}:${lineOffset}`,
            file: `${kind}/${file}`,
            offset: lineOffset,
          });
          return;
        }
        if (kind === "native") learnNativeProject(value, threadId);
        const extra = { sourceRef: { path: filePath, offset: lineOffset } };
        if (kind === "events") saveRuntime(value, threadId, undefined, extra);
        else save(nativeEvent(value, context(threadId, extra)));
      };
      while (position < end && !signal.aborted) {
        const chunk = Buffer.alloc(Math.min(256 * 1024, end - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        carry = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
        let newline;
        while ((newline = carry.indexOf(10)) !== -1) {
          const line = carry.subarray(0, newline);
          if (!discarding) {
            if (line.length <= lineLimit) consume(line, committed);
            else
              gap({
                reason: "oversized_log_line",
                key: `line-size:${key}:${stat.ino}:${committed}`,
                file: `${kind}/${file}`,
                offset: committed,
              });
          }
          committed += newline + 1;
          carry = carry.subarray(newline + 1);
          discarding = false;
        }
        if (carry.length > lineLimit || discarding) {
          if (!discarding)
            gap({
              reason: "oversized_log_line",
              key: `line-size:${key}:${stat.ino}:${committed}`,
              file: `${kind}/${file}`,
              offset: committed,
            });
          discarding = true;
          committed += carry.length;
          carry = Buffer.alloc(0);
        }
      }
      // Leave an incomplete final record behind for the writer to finish. A
      // complete JSON record without a newline is safe to consume once.
      if (position === stat.size && carry.length && !discarding) {
        try {
          JSON.parse(carry.toString("utf8"));
          consume(carry, committed);
          committed += carry.length;
          carry = Buffer.alloc(0);
        } catch {
          /* incomplete append, retry from its first byte */
        }
      }
      const anchorSize = Math.min(128, committed),
        anchor = Buffer.alloc(anchorSize);
      if (anchorSize) await handle.read(anchor, 0, anchorSize, committed - anchorSize);
      store.setCheckpoint(sourceId, key, {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        offset: committed,
        anchor: anchorSize ? hash(anchor) : null,
        complete: committed === stat.size && !discarding,
        discarding,
        at: new Date().toISOString(),
      });
    } finally {
      await handle.close();
    }
  }

  async function importLocal(signal) {
    if (!dataDir) return new Set();
    const root = await fsp.realpath(dataDir);
    const runtimeFiles = new Set();
    for (const kind of includeNative ? ["native", "events"] : ["events"]) {
      let directory;
      try {
        directory = await fsp.realpath(path.join(root, kind));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (!directory.startsWith(root + path.sep))
        throw new Error("OpenMausBot log directory leaves the configured data directory");
      for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
        if (signal.aborted) break;
        if (!entry.isFile() || !/^[\w-]+\.ndjson$/.test(entry.name)) continue;
        await importFile(root, kind, entry.name, signal);
        if (kind === "events") runtimeFiles.add(entry.name.slice(0, -7));
      }
    }
    return runtimeFiles;
  }

  async function synchronize(signal) {
    const observedAt = Date.now(),
      generation = replayGeneration;
    const fleet = await client.fleet({ signal });
    const seen = new Set();
    for (const bot of Array.isArray(fleet.bots) ? fleet.bots : []) {
      persistBot(bot, observedAt);
      seen.add(bot.id);
    }
    for (const group of Array.isArray(fleet.groups) ? fleet.groups : []) {
      persistBot(group, observedAt, "snapshot", true);
      seen.add(`group:${group.id}`);
    }
    for (const bot of store.listBots({ sourceId })) {
      if (!seen.has(bot.botId))
        store.upsertBot({
          sourceId,
          botId: bot.botId,
          status: "idle",
          observedAt,
          metadata: { deleted: true },
        });
    }
    const errors = [];
    let local = new Set();
    try {
      local = await importLocal(signal);
    } catch (error) {
      errors.push(`Retained logs: ${error.message}`);
    }
    let cursor,
      pendingMessageRanges = 0;
    do {
      const page = store.listThreads({ sourceId, limit: 100, cursor, order: "asc" });
      for (const thread of page.items) {
        if (signal.aborted) return;
        // Deleted/archived history stays inspectable but unavailable threads
        // are not endlessly fetched from the running service.
        if (!thread.botId || store.getBot(sourceId, thread.botId)?.metadata?.deleted) continue;
        try {
          if (!local.has(thread.threadId)) await syncEventTail(thread, signal, generation);
          pendingMessageRanges += await syncMessages(thread, signal);
        } catch (error) {
          if (signal.aborted) return;
          errors.push(`${thread.title || thread.threadId}: ${error.message}`);
        }
      }
      cursor = page.nextCursor;
    } while (cursor && !signal.aborted);
    importedGeneration = generation;
    const current = store.getSource(sourceId);
    sourceUpdate({
      lastError: errors.length
        ? errors.slice(0, 5).join("; ")
        : current.health === "error" && !connected
          ? current.lastError
          : null,
      coverage: current.coverage === "gap" ? "gap" : "preview",
      metadata: {
        lastSyncAt: new Date().toISOString(),
        pendingMessageRanges,
        historyErrors: errors.slice(0, 20),
        localLogs: Boolean(dataDir),
        nativeLogs: includeNative,
      },
    });
  }

  function syncNow() {
    if (syncPromise) return syncPromise;
    if (!running || !controller) return Promise.resolve(status());
    const signal = controller.signal;
    syncPromise = synchronize(signal)
      .catch((error) => {
        if (!signal.aborted)
          sourceUpdate({ health: connected ? "connected" : "error", lastError: error.message });
      })
      .finally(() => {
        syncPromise = null;
        if (running && importedGeneration < replayGeneration && !signal.aborted) {
          // A hello arrived during the snapshot; the next regular poll will
          // replay its generation. Avoid recursive retries on a failed source.
          notify("source", { source: store.getSource(sourceId) });
        }
      });
    return syncPromise;
  }
  function status() {
    return { ...store.getSource(sourceId), running, connected, refreshing: Boolean(syncPromise) };
  }
  function start() {
    if (running) return status();
    replayEpoch = randomUUID();
    running = true;
    controller = new AbortController();
    const signal = controller.signal;
    sourceUpdate({ health: "starting", lastError: null });
    streamPromise = streamLoop(signal).catch((error) => {
      if (!signal.aborted) sourceUpdate({ health: "error", lastError: error.message });
    });
    void syncNow();
    pollTimer = setInterval(() => void syncNow(), Math.max(100, pollMs));
    pollTimer.unref?.();
    return status();
  }
  async function stop() {
    running = false;
    connected = false;
    clearInterval(pollTimer);
    controller?.abort();
    await Promise.allSettled([streamPromise, syncPromise, ...pendingEnrichment]);
    sourceUpdate({ health: "stopped" });
    return status();
  }
  return { start, stop, status, syncNow };
}

module.exports = { createOpenMausObserver, activityStatus };
