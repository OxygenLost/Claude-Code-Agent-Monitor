/**
 * @file Persists project-scoped issues, immutable event references, and incremental
 * review checkpoints. Human resolution requires a recorded verification note.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { randomUUID } = require("node:crypto");

const ISSUE_STATUSES = ["open", "investigating", "validating", "resolved"];

class WorkbenchError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "WorkbenchError";
    this.code = code;
    this.status = status;
    this.statusCode = status;
  }
}

function text(value, name, max, { required = false } = {}) {
  if (value == null && !required) return "";
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new WorkbenchError(
      "invalid_field",
      `${name} must be ${required ? "non-empty " : ""}text of at most ${max} characters`
    );
  }
  return value.trim();
}

function hypotheses(value = []) {
  if (!Array.isArray(value) || value.length > 12) {
    throw new WorkbenchError("invalid_field", "hypotheses must be an array of at most 12 strings");
  }
  return value.map((item) => text(item, "hypothesis", 1500, { required: true }));
}

function scopeFor(value, source) {
  const project = text(value.project ?? source?.metadata?.project ?? "", "project", 1000);
  return {
    sourceId: text(value.sourceId || source?.id, "sourceId", 200, { required: true }),
    project:
      project ||
      (value.threadId
        ? `unknown:${text(value.threadId, "threadId", 900, { required: true })}`
        : ""),
    environment: text(value.environment ?? source?.metadata?.environment ?? "", "environment", 300),
  };
}

function sameScope(a, b) {
  return a.sourceId === b.sourceId && a.project === b.project && a.environment === b.environment;
}

function scopeKey(scope) {
  return JSON.stringify([scope.sourceId, scope.project, scope.environment]);
}

function titleKey(title) {
  return title.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function iso(value, fallback) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function createIssueStore(db, { eventStore, now = () => new Date().toISOString() } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wb_issues (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, project TEXT NOT NULL DEFAULT '',
      environment TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, title_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('open','investigating','validating','resolved')),
      impact TEXT NOT NULL DEFAULT '', hypotheses_json TEXT NOT NULL DEFAULT '[]',
      next_action TEXT NOT NULL DEFAULT '', first_seen TEXT NOT NULL,
      last_evidence_at TEXT, last_reviewed_at TEXT, updated_at TEXT NOT NULL,
      resolved_at TEXT, resolution TEXT, version INTEGER NOT NULL DEFAULT 1,
      history_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_wb_issues_scope ON wb_issues(source_id, project, environment, status);
    CREATE INDEX IF NOT EXISTS idx_wb_issues_updated ON wb_issues(updated_at DESC);
    CREATE TABLE IF NOT EXISTS wb_evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id TEXT NOT NULL REFERENCES wb_issues(id),
      event_id INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL,
      at TEXT NOT NULL, added_at TEXT NOT NULL, event_json TEXT NOT NULL,
      UNIQUE(issue_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wb_evidence_issue ON wb_evidence(issue_id, at);
    CREATE TABLE IF NOT EXISTS wb_reviews (
      source_id TEXT PRIMARY KEY, watermark INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'idle', last_attempt_at TEXT, last_reviewed_at TEXT,
      summary TEXT NOT NULL DEFAULT '', error_json TEXT, rule_signals_json TEXT NOT NULL DEFAULT '[]',
      issue_ids_json TEXT NOT NULL DEFAULT '[]', lease_token TEXT, lease_until TEXT,
      pending_more INTEGER NOT NULL DEFAULT 0
    );
  `);

  const transaction = (fn) => db.transaction(fn)();
  const rowFor = (id) => db.prepare("SELECT * FROM wb_issues WHERE id = ?").get(id);
  const evidenceCount = db.prepare("SELECT COUNT(*) AS n FROM wb_evidence WHERE issue_id = ?");

  function requireIssue(id) {
    const row = rowFor(id);
    if (!row) throw new WorkbenchError("issue_not_found", "Issue not found", 404);
    return row;
  }

  function sourceFor(sourceId) {
    if (!eventStore) return undefined;
    const source = eventStore.getSource(sourceId);
    if (!source) throw new WorkbenchError("source_not_found", "Source not found", 404);
    return source;
  }

  function mapIssue(row) {
    if (!row) return null;
    return {
      id: row.id,
      sourceId: row.source_id,
      project: row.project,
      environment: row.environment,
      title: row.title,
      status: row.status,
      impact: row.impact,
      hypotheses: JSON.parse(row.hypotheses_json),
      nextAction: row.next_action,
      firstSeen: row.first_seen,
      lastEvidenceAt: row.last_evidence_at,
      lastReviewedAt: row.last_reviewed_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at,
      resolution: row.resolution,
      version: row.version,
      evidenceCount: Number(evidenceCount.get(row.id).n),
    };
  }

  function appendHistory(row, action, actor, note, changes) {
    const history = JSON.parse(row.history_json);
    history.push({ id: randomUUID(), at: now(), actor, action, note: note || "", changes });
    return JSON.stringify(history);
  }

  function get(id) {
    const row = rowFor(id);
    if (!row) return null;
    const evidence = db
      .prepare("SELECT * FROM wb_evidence WHERE issue_id = ? ORDER BY at, id")
      .all(id)
      .map((item) => ({
        id: Number(item.id),
        eventId: Number(item.event_id),
        issueId: id,
        note: item.note,
        origin: item.origin,
        at: item.at,
        addedAt: item.added_at,
        event: JSON.parse(item.event_json),
      }));
    return { ...mapIssue(row), evidence, history: JSON.parse(row.history_json) };
  }

  function list({ sourceId, project, environment, status, limit = 100, offset = 0 } = {}) {
    const filters = [];
    const values = [];
    for (const [column, value] of [
      ["source_id", sourceId],
      ["project", project],
      ["environment", environment],
      ["status", status],
    ]) {
      if (value !== undefined && value !== "") {
        filters.push(`${column} = ?`);
        values.push(value);
      } else if (value === "" && (column === "project" || column === "environment")) {
        filters.push(`${column} = ?`);
        values.push("");
      }
    }
    const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    const total = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM wb_issues${where}`).get(...values).n
    );
    const items = db
      .prepare(
        `SELECT * FROM wb_issues${where} ORDER BY CASE WHEN status='resolved' THEN 1 ELSE 0 END, updated_at DESC, id LIMIT ? OFFSET ?`
      )
      .all(...values, cap, skip)
      .map(mapIssue);
    return { items, total };
  }

  function findOpenByTitle(scope, title) {
    return mapIssue(
      db
        .prepare(
          "SELECT * FROM wb_issues WHERE source_id=? AND project=? AND environment=? AND title_key=? AND status!='resolved' ORDER BY first_seen LIMIT 1"
        )
        .get(scope.sourceId, scope.project, scope.environment, titleKey(title))
    );
  }

  function create(input, { actor = "manual" } = {}) {
    return transaction(() => {
      const scope = scopeFor(input, sourceFor(input.sourceId));
      const title = text(input.title, "title", 240, { required: true });
      const status = input.status || "open";
      if (!ISSUE_STATUSES.includes(status) || status === "resolved") {
        throw new WorkbenchError(
          "invalid_status",
          "Create an open issue, then record verification before resolving it"
        );
      }
      const id = `iss_${randomUUID()}`;
      const at = now();
      const entry = {
        id: randomUUID(),
        at,
        actor,
        action: "created",
        note: "",
        changes: { status: { from: null, to: status } },
      };
      db.prepare(
        "INSERT INTO wb_issues(id,source_id,project,environment,title,title_key,status,impact,hypotheses_json,next_action,first_seen,updated_at,history_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).run(
        id,
        scope.sourceId,
        scope.project,
        scope.environment,
        title,
        titleKey(title),
        status,
        text(input.impact, "impact", 6000),
        JSON.stringify(hypotheses(input.hypotheses)),
        text(input.nextAction, "nextAction", 6000),
        at,
        at,
        JSON.stringify([entry])
      );
      const eventIds = input.eventIds ?? [];
      if (!Array.isArray(eventIds) || eventIds.length > 50)
        throw new WorkbenchError("invalid_evidence", "eventIds must contain at most 50 event IDs");
      for (const eventId of eventIds)
        addEvidence(id, { eventId, note: input.evidenceNote || "" }, { actor });
      return get(id);
    });
  }

  function update(id, patch, { actor = "manual" } = {}) {
    return transaction(() => {
      const row = requireIssue(id);
      if (patch.expectedVersion !== undefined && patch.expectedVersion !== row.version) {
        throw new WorkbenchError(
          "issue_changed",
          "The issue changed during review; reload and retry",
          409
        );
      }
      const current = mapIssue(row);
      if (
        ["sourceId", "project", "environment"].some(
          (key) => patch[key] !== undefined && patch[key] !== current[key]
        )
      ) {
        throw new WorkbenchError(
          "scope_immutable",
          "An issue's source, project, and environment cannot be changed"
        );
      }
      const next = { ...current };
      for (const [key, max] of [
        ["title", 240],
        ["impact", 6000],
        ["nextAction", 6000],
      ]) {
        if (patch[key] !== undefined)
          next[key] = text(patch[key], key, max, { required: key === "title" });
      }
      if (patch.hypotheses !== undefined) next.hypotheses = hypotheses(patch.hypotheses);
      if (patch.status !== undefined) {
        if (!ISSUE_STATUSES.includes(patch.status))
          throw new WorkbenchError("invalid_status", "Unknown issue status");
        if (actor !== "manual" && (patch.status === "resolved" || current.status === "resolved")) {
          throw new WorkbenchError(
            "manual_resolution_required",
            "Only a person can resolve or reopen an issue with a verification note"
          );
        }
        next.status = patch.status;
      }
      if (
        next.status === "resolved" &&
        (current.status !== "resolved" || patch.resolution !== undefined)
      ) {
        if (actor !== "manual")
          throw new WorkbenchError(
            "manual_resolution_required",
            "Only a person can resolve an issue"
          );
        next.resolution = text(patch.resolution, "resolution", 6000, { required: true });
        next.resolvedAt = now();
      } else if (next.status !== "resolved" && current.status === "resolved") {
        next.resolution = null;
        next.resolvedAt = null;
      }
      const changes = {};
      for (const key of [
        "title",
        "impact",
        "hypotheses",
        "nextAction",
        "status",
        "resolution",
        "resolvedAt",
      ]) {
        if (JSON.stringify(current[key]) !== JSON.stringify(next[key]))
          changes[key] = { from: current[key], to: next[key] };
      }
      const note = text(patch.note, "note", 6000);
      if (!Object.keys(changes).length && !note) return get(id);
      const action =
        changes.status?.to === "resolved"
          ? "resolved"
          : changes.status?.from === "resolved"
            ? "reopened"
            : "updated";
      const history = appendHistory(
        row,
        action,
        actor,
        note || (action === "resolved" ? next.resolution : ""),
        changes
      );
      db.prepare(
        "UPDATE wb_issues SET title=?,title_key=?,status=?,impact=?,hypotheses_json=?,next_action=?,resolved_at=?,resolution=?,updated_at=?,history_json=?,version=version+1 WHERE id=?"
      ).run(
        next.title,
        titleKey(next.title),
        next.status,
        next.impact,
        JSON.stringify(next.hypotheses),
        next.nextAction,
        next.resolvedAt,
        next.resolution,
        now(),
        history,
        id
      );
      return get(id);
    });
  }

  function addEvidence(id, input, { actor = "manual" } = {}) {
    return transaction(() => {
      const row = requireIssue(id);
      if (!Number.isSafeInteger(input.eventId) || input.eventId < 1)
        throw new WorkbenchError("invalid_evidence", "eventId must be a stored integer event ID");
      if (!eventStore)
        throw new WorkbenchError(
          "event_store_unconfigured",
          "Event resolution is not configured",
          503
        );
      const event = eventStore.getEvent(input.eventId);
      if (!event)
        throw new WorkbenchError("event_not_found", "The referenced event does not exist", 400);
      const eventScope = scopeFor(event, sourceFor(event.sourceId));
      const issueScope = {
        sourceId: row.source_id,
        project: row.project,
        environment: row.environment,
      };
      if (!sameScope(issueScope, eventScope))
        throw new WorkbenchError(
          "evidence_scope_mismatch",
          "Evidence must belong to the issue's source, project, and environment"
        );
      const note = text(input.note, "evidence note", 6000);
      const duplicate = db
        .prepare("SELECT id FROM wb_evidence WHERE issue_id=? AND event_id=?")
        .get(id, input.eventId);
      if (duplicate) return get(id);
      const at = iso(event.at, now());
      const snapshot = { ...event };
      delete snapshot.raw;
      db.prepare(
        "INSERT INTO wb_evidence(issue_id,event_id,note,origin,at,added_at,event_json) VALUES(?,?,?,?,?,?,?)"
      ).run(
        id,
        input.eventId,
        note,
        actor === "manual" ? "manual" : "supervisor",
        at,
        now(),
        JSON.stringify(snapshot)
      );
      const firstSeen = at < row.first_seen ? at : row.first_seen;
      const lastEvidenceAt =
        !row.last_evidence_at || at > row.last_evidence_at ? at : row.last_evidence_at;
      const history = appendHistory(row, "evidence_added", actor, note, { eventId: input.eventId });
      db.prepare(
        "UPDATE wb_issues SET first_seen=?,last_evidence_at=?,updated_at=?,history_json=?,version=version+1 WHERE id=?"
      ).run(firstSeen, lastEvidenceAt, now(), history, id);
      return get(id);
    });
  }

  function markReviewed(id, at = now()) {
    requireIssue(id);
    db.prepare("UPDATE wb_issues SET last_reviewed_at=? WHERE id=?").run(at, id);
  }

  function getReview(sourceId) {
    const row = db.prepare("SELECT * FROM wb_reviews WHERE source_id=?").get(sourceId);
    if (!row)
      return {
        sourceId,
        watermark: 0,
        status: "idle",
        lastAttemptAt: null,
        lastReviewedAt: null,
        summary: "",
        error: null,
        ruleSignals: [],
        updatedIssueIds: [],
        running: false,
        pendingMore: false,
      };
    const running = Boolean(row.lease_token && row.lease_until > now());
    return {
      sourceId,
      watermark: Number(row.watermark),
      status: row.status === "running" && !running ? "interrupted" : row.status,
      lastAttemptAt: row.last_attempt_at,
      lastReviewedAt: row.last_reviewed_at,
      summary: row.summary,
      error: row.error_json ? JSON.parse(row.error_json) : null,
      ruleSignals: JSON.parse(row.rule_signals_json),
      updatedIssueIds: JSON.parse(row.issue_ids_json),
      running,
      pendingMore: Boolean(row.pending_more),
    };
  }

  function acquireReview(sourceId, leaseMs = 180000) {
    sourceFor(sourceId);
    return transaction(() => {
      db.prepare("INSERT OR IGNORE INTO wb_reviews(source_id) VALUES(?)").run(sourceId);
      const row = db.prepare("SELECT * FROM wb_reviews WHERE source_id=?").get(sourceId);
      if (row.lease_token && row.lease_until > now()) return null;
      const token = randomUUID();
      const until = new Date(Date.parse(now()) + leaseMs).toISOString();
      db.prepare(
        "UPDATE wb_reviews SET status='running',last_attempt_at=?,lease_token=?,lease_until=?,error_json=NULL WHERE source_id=?"
      ).run(now(), token, until, sourceId);
      return token;
    });
  }

  function refreshLease(sourceId, token, leaseMs = 180000) {
    const result = db
      .prepare("UPDATE wb_reviews SET lease_until=? WHERE source_id=? AND lease_token=?")
      .run(new Date(Date.parse(now()) + leaseMs).toISOString(), sourceId, token);
    if (!result.changes)
      throw new WorkbenchError(
        "review_lock_lost",
        "Review ownership changed; retry this batch",
        409
      );
  }

  function finishReview(sourceId, token, result) {
    return transaction(() => {
      const row = db
        .prepare("SELECT * FROM wb_reviews WHERE source_id=? AND lease_token=?")
        .get(sourceId, token);
      if (!row)
        throw new WorkbenchError(
          "review_lock_lost",
          "Review ownership changed; retry this batch",
          409
        );
      const completed = result.status === "completed";
      const watermark = completed
        ? Math.max(Number(row.watermark), result.watermark)
        : Number(row.watermark);
      db.prepare(
        "UPDATE wb_reviews SET watermark=?,status=?,last_reviewed_at=?,summary=?,error_json=?,rule_signals_json=?,issue_ids_json=?,lease_token=NULL,lease_until=NULL,pending_more=? WHERE source_id=? AND lease_token=?"
      ).run(
        watermark,
        result.status,
        completed ? now() : row.last_reviewed_at,
        result.summary || "",
        result.error ? JSON.stringify(result.error) : null,
        JSON.stringify(result.ruleSignals || []),
        JSON.stringify(result.updatedIssueIds || []),
        result.pendingMore ? 1 : 0,
        sourceId,
        token
      );
      return getReview(sourceId);
    });
  }

  return {
    list,
    get,
    create,
    update,
    addEvidence,
    findOpenByTitle,
    markReviewed,
    transaction,
    getReview,
    acquireReview,
    refreshLease,
    finishReview,
  };
}

module.exports = {
  createIssueStore,
  WorkbenchError,
  ISSUE_STATUSES,
  scopeFor,
  scopeKey,
  sameScope,
};
