/**
 * @file Composes read-only OpenMaus collection, durable issues and bounded
 * semantic reviews. Each deployment keeps its own SQLite observation history.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { createEventStore } = require("./event-store");
const { createIssueStore } = require("./issue-store");
const { createOpenMausObserver } = require("./observer");
const { createSupervisor } = require("./supervisor");
const { createOpenAIAnalyzer } = require("./analysis");

function createWorkbenchService({
  db,
  env = process.env,
  observerFactory = createOpenMausObserver,
  analyzer,
  onUpdate = () => {},
} = {}) {
  const eventStore = createEventStore(db);
  const issueStore = createIssueStore(db, { eventStore });
  const supervisor = createSupervisor({
    eventStore,
    issueStore,
    analyzer:
      analyzer ||
      createOpenAIAnalyzer({
        env,
        baseUrl: env.WORKBENCH_ANALYSIS_BASE_URL,
        model: env.WORKBENCH_ANALYSIS_MODEL,
        apiKey: env.WORKBENCH_ANALYSIS_API_KEY,
      }),
    onUpdate,
  });
  const configuredUrl = env.OPENMAUS_URL?.trim();
  let observer = null;
  if (configuredUrl) {
    try {
      observer = observerFactory({
        store: eventStore,
        baseUrl: configuredUrl,
        token: env.OPENMAUS_TOKEN,
        sourceId: env.OPENMAUS_SOURCE_ID || "openmaus",
        sourceName: "OpenMausBot",
        dataDir: env.OPENMAUS_DATA_DIR,
        includeNative: env.OPENMAUS_INCLUDE_NATIVE === "1",
        onUpdate,
        metadata: { environment: env.OPENMAUS_ENVIRONMENT || "", project: "" },
      });
    } catch {
      eventStore.upsertSource({
        id: env.OPENMAUS_SOURCE_ID || "openmaus",
        name: "OpenMausBot",
        health: "error",
        lastError: "OpenMaus source configuration is invalid",
        coverage: "unknown",
      });
    }
  }
  let timer = null;
  let started = false;
  let stopped = false;
  const reviews = new Set();
  const requestedInterval = Number(env.WORKBENCH_REVIEW_INTERVAL_MS ?? 300000);
  const intervalMs =
    Number.isFinite(requestedInterval) && requestedInterval >= 10000 ? requestedInterval : 0;

  function reviewStatus(sourceId) {
    const value = supervisor.status(sourceId);
    const status =
      value.status === "running"
        ? "busy"
        : value.status === "interrupted"
          ? "failed"
          : value.status;
    return { ...value, status };
  }
  function overview(sourceId) {
    const sources = eventStore.listSources();
    const source = sourceId ? eventStore.getSource(sourceId) : null;
    if (!source)
      return {
        source: null,
        sources,
        counts: { bots: 0, running: 0, waiting: 0, openIssues: 0 },
        bots: [],
        threads: [],
        issues: [],
        activity: [],
        review: null,
        updatedAt: new Date().toISOString(),
      };
    const threads = eventStore.listThreads({ sourceId, limit: 500 }).items;
    const bots = eventStore.listBots({ sourceId }).map((bot) => {
      const latest = threads
        .filter((thread) => thread.botId === bot.botId)
        .sort((a, b) =>
          String(b.lastEventAt || b.statusAt || "").localeCompare(
            String(a.lastEventAt || a.statusAt || "")
          )
        )[0];
      return {
        ...bot,
        threadId: latest?.threadId,
        threadTitle: latest?.title,
        currentTool: latest?.currentTool,
        lastEventAt: latest?.lastEventAt,
        summary: latest?.summary,
      };
    });
    const issues = issueStore.list({ sourceId }).items;
    const openIssues = ["open", "investigating", "validating"].reduce(
      (total, status) => total + issueStore.list({ sourceId, status, limit: 1 }).total,
      0
    );
    return {
      source,
      sources,
      bots,
      threads,
      issues,
      counts: {
        bots: bots.length,
        running: bots.filter((b) => b.status === "running").length,
        waiting: bots.filter((b) => b.status === "waiting").length,
        openIssues,
      },
      activity: eventStore.listEvents({ sourceId, limit: 80, workOnly: true }).items,
      review: reviewStatus(sourceId),
      updatedAt: new Date().toISOString(),
    };
  }
  async function review(input) {
    const promise = supervisor.review(input);
    reviews.add(promise);
    try {
      return await promise;
    } finally {
      reviews.delete(promise);
    }
  }
  async function reviewSources() {
    for (const source of eventStore.listSources()) {
      if (stopped) return;
      try {
        await review({ sourceId: source.id });
      } catch (error) {
        console.warn("[workbench] scheduled review failed:", error.code || error.name);
      }
    }
  }
  function start() {
    if (started) return;
    started = true;
    stopped = false;
    observer?.start();
    if (observer && intervalMs && supervisor.status().configured) {
      timer = setInterval(reviewSources, intervalMs);
      timer.unref?.();
    }
  }
  async function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    await observer?.stop();
    await Promise.allSettled([...reviews]);
  }
  return {
    eventStore,
    issueStore,
    supervisor,
    observer,
    overview,
    reviewStatus,
    review,
    start,
    stop,
  };
}

let singleton;
function getWorkbenchService() {
  if (!singleton) singleton = createWorkbenchService({ db: require("../db").db });
  return singleton;
}
module.exports = { createWorkbenchService, getWorkbenchService };
