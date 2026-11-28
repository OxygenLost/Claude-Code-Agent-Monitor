/**
 * @file Reviews bounded incremental event batches without blocking ingestion.
 * Rule hints remain distinct from semantic proposals, and validated proposals
 * plus their source watermark commit together only after a successful review.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { createHash } = require("node:crypto");
const { WorkbenchError, scopeFor, scopeKey } = require("./issue-store");
const {
  createOpenAIAnalyzer,
  selectBoundedEvents,
  buildAnalysisInput,
  validateAnalysis,
} = require("./analysis");

function detectRuleSignals(events) {
  const failures = new Map();
  const completedItems = events.filter((event) => event.type === "item.completed" && event.itemId);
  for (const event of events) {
    if (event.ok !== false) continue;
    if (
      event.type === "message.tool" &&
      event.itemId &&
      completedItems.some(
        (completed) =>
          completed.sourceId === event.sourceId &&
          completed.threadId === event.threadId &&
          completed.itemId === event.itemId &&
          (!completed.turnId || !event.turnId || completed.turnId === event.turnId)
      )
    )
      continue;
    const input = event.input;
    const command =
      typeof input === "object" && input
        ? input.command || input.cmd
        : typeof input === "string"
          ? input
          : "";
    const identity = `${event.type}|${command || event.summary || ""}`
      .replace(/\b\d+\b/g, "#")
      .slice(0, 2000);
    if (!command && !event.summary) continue;
    const key = createHash("sha256").update(identity).digest("hex");
    if (!failures.has(key)) failures.set(key, []);
    failures.get(key).push(event);
  }
  const signals = [];
  for (const group of failures.values()) {
    if (group.length >= 3)
      signals.push({
        kind: "repeated_failure",
        origin: "rule",
        summary: `本批次出现 ${group.length} 次同类执行失败；请检查具体输出，决定下一次尝试需要改变什么。`,
        eventIds: group.map((event) => event.id).slice(-30),
      });
  }
  const incomplete = events.filter((event) => event.truncated);
  if (incomplete.length)
    signals.push({
      kind: "partial_evidence",
      origin: "rule",
      summary: `${incomplete.length} 条事件只有部分内容；判断时需要保留这一证据缺口。`,
      eventIds: incomplete.map((event) => event.id).slice(-30),
    });
  // No silence/elapsed-time rule: an outstanding build, training run, or a user
  // decision can legitimately produce no events. The executor owns that state.
  return signals.slice(0, 12);
}

function createSupervisor({
  eventStore,
  issueStore,
  analyzer = createOpenAIAnalyzer(),
  onUpdate = () => {},
  maxEvents = 100,
  maxInputChars = 48000,
  maxScopesPerReview = 4,
  leaseMs = 180000,
} = {}) {
  if (!eventStore || !issueStore) throw new TypeError("eventStore and issueStore are required");
  const active = new Set();
  const configured = Boolean(
    analyzer && analyzer.configured !== false && typeof analyzer.analyze === "function"
  );
  const config = {
    configured,
    model: analyzer?.model || null,
    missingConfig: configured
      ? []
      : analyzer?.missingConfig || ["WORKBENCH_ANALYSIS_BASE_URL", "WORKBENCH_ANALYSIS_MODEL"],
  };
  const batchLimit = Math.max(1, Math.min(200, Math.trunc(Number(maxEvents) || 100)));
  const scopeLimit = Math.max(1, Math.min(8, Math.trunc(Number(maxScopesPerReview) || 4)));
  const lockMs = Math.max(Number(leaseMs) || 180000, (analyzer?.timeoutMs || 60000) + 30000);

  function status(sourceId) {
    if (sourceId) return { ...config, ...issueStore.getReview(sourceId) };
    const sources = eventStore.listSources().map((source) => status(source.id));
    return { ...config, running: sources.some((source) => source.running), sources };
  }

  async function publish(sourceId, result) {
    try {
      await onUpdate({ type: "review", sourceId, review: result });
    } catch {
      /* UI listeners cannot roll back a committed review. */
    }
  }

  async function review({ sourceId } = {}) {
    if (!sourceId || typeof sourceId !== "string")
      throw new WorkbenchError("source_required", "Select a source to review");
    const source = eventStore.getSource(sourceId);
    if (!source) throw new WorkbenchError("source_not_found", "Source not found", 404);
    if (active.has(sourceId)) return { ...status(sourceId), status: "busy" };
    const token = issueStore.acquireReview(sourceId, lockMs);
    if (!token) return { ...status(sourceId), status: "busy" };
    active.add(sourceId);
    let ruleSignals = [];
    let pendingMore = false;
    await publish(sourceId, status(sourceId));
    try {
      const before = issueStore.getReview(sourceId);
      const page = await eventStore.listEvents({
        sourceId,
        afterId: before.watermark,
        order: "asc",
        limit: batchLimit,
        workOnly: true,
      });
      const available = page.items || [];
      let selected = selectBoundedEvents(available, { maxEvents: batchLimit, maxInputChars });
      const groups = new Map();
      let kept = 0;
      for (const event of selected) {
        if (
          event.sourceId !== sourceId ||
          !Number.isSafeInteger(event.id) ||
          event.id <= before.watermark
        )
          throw new WorkbenchError(
            "invalid_event_batch",
            "The event store returned an invalid incremental batch",
            500
          );
        const scope = scopeFor(event, source);
        const key = scopeKey(scope);
        if (!groups.has(key)) {
          if (groups.size >= scopeLimit) break;
          groups.set(key, { scope, events: [] });
        }
        groups.get(key).events.push(event);
        kept += 1;
      }
      selected = selected.slice(0, kept);
      pendingMore = Boolean(page.hasMore || selected.length < available.length);
      for (const group of groups.values())
        ruleSignals.push(
          ...detectRuleSignals(group.events).map((signal) => ({ ...signal, scope: group.scope }))
        );
      ruleSignals = ruleSignals.slice(0, 24);
      if (!selected.length) {
        const result = issueStore.finishReview(sourceId, token, {
          status: "no_new_events",
          summary: "没有尚未分析的新事件。",
          ruleSignals: [],
          pendingMore: false,
        });
        await publish(sourceId, { ...config, ...result });
        return { ...config, ...result };
      }
      if (!configured) {
        const result = issueStore.finishReview(sourceId, token, {
          status: "unconfigured",
          summary: "语义监督尚未配置；当前仅显示规则提示，事件保留待分析。",
          ruleSignals,
          pendingMore: true,
          error: {
            code: "analysis_unconfigured",
            message: `Configure ${config.missingConfig.join(" and ")} to enable semantic review`,
          },
        });
        await publish(sourceId, { ...config, ...result });
        return { ...config, ...result };
      }

      const batches = [];
      for (const group of groups.values()) {
        issueStore.refreshLease(sourceId, token, lockMs);
        const existing = issueStore
          .list({ ...group.scope, limit: 100 })
          .items.filter((issue) => issue.status !== "resolved")
          .map((issue) => issueStore.get(issue.id));
        const input = buildAnalysisInput({
          scope: group.scope,
          events: group.events,
          issues: existing,
          ruleSignals: detectRuleSignals(group.events),
          maxInputChars,
        });
        const proposal = await analyzer.analyze(input);
        const validated = validateAnalysis(proposal, { input, eventStore, source });
        const versions = new Map(existing.map((issue) => [issue.id, issue.version]));
        batches.push({ scope: group.scope, input, versions, ...validated });
      }

      const result = issueStore.transaction(() => {
        issueStore.refreshLease(sourceId, token, lockMs);
        const updatedIds = new Set();
        for (const batch of batches) {
          for (const proposal of batch.issues) {
            let existing = proposal.issueId
              ? issueStore.get(proposal.issueId)
              : issueStore.findOpenByTitle(batch.scope, proposal.title);
            let issue;
            if (existing) {
              const expectedVersion = proposal.issueId
                ? batch.versions.get(proposal.issueId)
                : existing.version;
              issue = issueStore.update(
                existing.id,
                {
                  title: proposal.title,
                  status: proposal.status,
                  impact: proposal.impact,
                  hypotheses: proposal.hypotheses,
                  nextAction: proposal.nextAction,
                  expectedVersion,
                  note: proposal.evidenceNote,
                },
                { actor: "supervisor" }
              );
            } else {
              issue = issueStore.create(
                {
                  ...batch.scope,
                  title: proposal.title,
                  status: proposal.status,
                  impact: proposal.impact,
                  hypotheses: proposal.hypotheses,
                  nextAction: proposal.nextAction,
                },
                { actor: "supervisor" }
              );
            }
            for (const eventId of proposal.evidenceIds)
              issueStore.addEvidence(
                issue.id,
                { eventId, note: proposal.evidenceNote },
                { actor: "supervisor" }
              );
            issueStore.markReviewed(issue.id);
            updatedIds.add(issue.id);
          }
          for (const issue of batch.input.issues) issueStore.markReviewed(issue.id);
          ruleSignals.push(...batch.signals.map((signal) => ({ ...signal, scope: batch.scope })));
        }
        return issueStore.finishReview(sourceId, token, {
          status: "completed",
          watermark: selected[selected.length - 1].id,
          summary: batches.map((batch) => batch.summary).join("\n\n"),
          ruleSignals,
          updatedIssueIds: [...updatedIds],
          pendingMore,
        });
      });
      await publish(sourceId, { ...config, ...result });
      return { ...config, ...result };
    } catch (error) {
      // Model/provider messages can include credentials or transcript text.
      // Only our structured contract errors are surfaced to the client.
      const safeError =
        error instanceof WorkbenchError
          ? { code: error.code, message: error.message }
          : {
              code: "review_failed",
              message: "The review failed; no issue changes or checkpoint were committed",
            };
      let result;
      try {
        result = issueStore.finishReview(sourceId, token, {
          status: "failed",
          error: safeError,
          ruleSignals,
          pendingMore: true,
        });
      } catch {
        result = { ...issueStore.getReview(sourceId), status: "failed", error: safeError };
      }
      await publish(sourceId, { ...config, ...result });
      return { ...config, ...result };
    } finally {
      active.delete(sourceId);
    }
  }

  return { review, status, runningSourceIds: () => [...active] };
}

module.exports = { createSupervisor, detectRuleSignals };
