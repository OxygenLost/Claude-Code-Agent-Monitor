/**
 * @file Workbench.tsx
 * @description Unified external-agent monitor and persistent issue workbench.
 * Polls observed source state, preserves event provenance, and keeps optional
 * semantic review failures visible without blocking execution monitoring.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  CircleDot,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { getCurrentLocale } from "../lib/format";
import { usePaletteAction } from "../components/PaletteActionProvider";
import {
  CoverageBadge,
  WorkbenchEventRow,
  workbenchDate,
} from "../components/workbench/WorkbenchTimeline";
import {
  WorkbenchIssueDetailPanel,
  WorkbenchIssueForm,
  WorkbenchIssueList,
} from "../components/workbench/WorkbenchIssues";
import type {
  WorkbenchBot,
  WorkbenchEvent,
  WorkbenchIssueDetail,
  WorkbenchIssueInput,
  WorkbenchIssuePatch,
  WorkbenchOverview,
  WorkbenchReview,
  WorkbenchRunStatus,
  WorkbenchSource,
} from "../lib/workbench";

const statusColors: Record<WorkbenchRunStatus, string> = {
  running: "text-emerald-300 bg-emerald-500/10",
  waiting: "text-amber-300 bg-amber-500/10",
  completed: "text-gray-400 bg-surface-4",
  error: "text-red-300 bg-red-500/10",
  idle: "text-gray-400 bg-surface-4",
  unknown: "text-gray-500 bg-surface-4",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mergedEvents(previous: WorkbenchEvent[], incoming: WorkbenchEvent[]): WorkbenchEvent[] {
  const entries = new Map(previous.map((event) => [event.id, event]));
  for (const event of incoming) entries.set(event.id, event);
  return [...entries.values()].sort((left, right) => right.id - left.id);
}

export function Workbench({
  view = "overview",
}: { view?: "overview" | "sessions" | "activity" | "issues" | "connection" } = {}) {
  const { t } = useTranslation("workbench");
  const [params, setParams] = useSearchParams();
  const sourceParam = params.get("sourceId") ?? "";
  const botParam = params.get("bot") ?? "";
  const threadParam = params.get("thread") ?? "";
  const issueId = params.get("issue");
  const eventParam = params.get("event");
  const [data, setData] = useState<WorkbenchOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [live, setLive] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [search, setSearch] = useState("");
  const [threadEvents, setThreadEvents] = useState<WorkbenchEvent[]>([]);
  const [eventsKey, setEventsKey] = useState("");
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pinnedEvent, setPinnedEvent] = useState<WorkbenchEvent | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkbenchIssueDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [createEvent, setCreateEvent] = useState<WorkbenchEvent | null>(null);
  const [creating, setCreating] = useState(false);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewResult, setReviewResult] = useState<WorkbenchReview | null>(null);
  const selectedThreadRef = useRef("");
  const cursorOwnerRef = useRef("");

  const updateParams = (values: Record<string, string | null>) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      for (const [key, value] of Object.entries(values)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      return next;
    });
  };
  const refresh = () => setRefreshKey((value) => value + 1);
  usePaletteAction("page.refresh", refresh);
  const sources = data?.sources ?? (data?.source ? [data.source] : []);
  const source = sources.find((entry) => entry.id === sourceParam) ?? data?.source ?? null;
  const sourceId = source?.id ?? sourceParam;

  useEffect(() => {
    let active = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      setRefreshing(true);
      try {
        const response = await api.workbench.overview(sourceParam || undefined);
        if (active) {
          setData(response);
          setLoadError(null);
        }
      } catch (error) {
        if (active) setLoadError(errorText(error));
      } finally {
        pending = false;
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    };
    void load();
    const timer = live
      ? window.setInterval(() => {
          if (!document.hidden) void load();
        }, 5000)
      : null;
    return () => {
      active = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [sourceParam, refreshKey, live]);

  useEffect(() => {
    setReviewResult(null);
    setCreating(false);
    setCreateEvent(null);
    setActionError(null);
    setNotice(null);
  }, [sourceParam]);

  const bots = useMemo(
    () =>
      (data?.bots ?? []).map((bot): WorkbenchBot => {
        const thread = data?.threads?.find(
          (candidate) => candidate.botId === bot.botId && candidate.sourceId === bot.sourceId
        );
        return {
          ...bot,
          threadId: bot.threadId ?? thread?.threadId,
          threadTitle: bot.threadTitle ?? thread?.title,
          currentTool: bot.currentTool ?? thread?.currentTool,
          summary: bot.summary ?? thread?.summary,
          lastEventAt: bot.lastEventAt ?? thread?.lastEventAt,
          metadata: { ...thread?.metadata, ...bot.metadata },
          status: bot.status === "unknown" ? (thread?.status ?? bot.status) : bot.status,
        };
      }),
    [data]
  );
  const selectedBot = bots.find((bot) => bot.botId === botParam && bot.sourceId === sourceId);
  const selectedThread = threadParam || selectedBot?.threadId || "";
  const threadKey = selectedThread ? `${sourceId}:${selectedThread}` : "";
  selectedThreadRef.current = threadKey;

  useEffect(() => {
    if (!selectedThread || !sourceId) {
      setThreadEvents([]);
      setEventsKey("");
      setEventsError(null);
      setNextCursor(null);
      setEventsLoading(false);
      cursorOwnerRef.current = "";
      return;
    }
    let active = true;
    let pending = false;
    setEventsLoading(true);
    setEventsError(null);
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await api.workbench.threadEvents(selectedThread, { sourceId });
        if (active) {
          setThreadEvents((previous) =>
            selectedThreadRef.current === threadKey
              ? mergedEvents(
                  previous.filter(
                    (event) => event.threadId === selectedThread && event.sourceId === sourceId
                  ),
                  response.items
                )
              : response.items
          );
          setEventsKey(threadKey);
          if (cursorOwnerRef.current !== threadKey) {
            setNextCursor(response.nextCursor);
            cursorOwnerRef.current = threadKey;
          }
          setEventsError(null);
        }
      } catch (error) {
        if (active) setEventsError(errorText(error));
      } finally {
        pending = false;
        if (active) setEventsLoading(false);
      }
    };
    void load();
    const timer = live
      ? window.setInterval(() => {
          if (!document.hidden) void load();
        }, 5000)
      : null;
    return () => {
      active = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [selectedThread, sourceId, threadKey, live, refreshKey]);

  useEffect(() => {
    setPinnedEvent(null);
    setPinError(null);
    if (!eventParam || !/^\d+$/.test(eventParam)) return;
    let active = true;
    api.workbench
      .event(Number(eventParam))
      .then((event) => {
        if (active) setPinnedEvent(event);
      })
      .catch((error) => {
        if (active) setPinError(errorText(error));
      });
    return () => {
      active = false;
    };
  }, [eventParam]);

  const issueVersion = data?.issues.find((issue) => issue.id === issueId)?.version;
  useEffect(() => {
    if (!issueId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailError(null);
    api.workbench
      .issue(issueId)
      .then((issue) => {
        if (active) setDetail(issue);
      })
      .catch((error) => {
        if (active) setDetailError(errorText(error));
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [issueId, refreshKey, issueVersion]);

  const loadOlder = async () => {
    if (!nextCursor || !selectedThread || loadingOlder || eventsKey !== threadKey) return;
    const requestedThread = threadKey;
    setLoadingOlder(true);
    setEventsError(null);
    try {
      const response = await api.workbench.threadEvents(selectedThread, {
        sourceId,
        cursor: nextCursor,
      });
      if (selectedThreadRef.current === requestedThread) {
        setThreadEvents((previous) => mergedEvents(previous, response.items));
        setNextCursor(response.nextCursor);
      }
    } catch (error) {
      if (selectedThreadRef.current === requestedThread) setEventsError(errorText(error));
    } finally {
      setLoadingOlder(false);
    }
  };

  const createIssue = async (body: WorkbenchIssueInput) => {
    setMutationBusy(true);
    setActionError(null);
    try {
      const issue = await api.workbench.createIssue(body);
      setDetail(issue);
      setCreating(false);
      setCreateEvent(null);
      updateParams({ issue: issue.id });
      setNotice(t("issues.created"));
      refresh();
    } finally {
      setMutationBusy(false);
    }
  };

  const saveIssue = async (patch: WorkbenchIssuePatch) => {
    if (!issueId) return;
    setMutationBusy(true);
    setActionError(null);
    try {
      const issue = await api.workbench.updateIssue(issueId, patch);
      setDetail(issue);
      setNotice(t("issues.saved"));
      refresh();
    } finally {
      setMutationBusy(false);
    }
  };

  const linkEvidence = async (event: WorkbenchEvent, note?: string) => {
    if (!issueId || mutationBusy) return;
    setMutationBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const issue = await api.workbench.addEvidence(issueId, {
        eventId: event.id,
        ...(note ? { note } : {}),
      });
      setDetail(issue);
      setNotice(t("issues.linked"));
      refresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setMutationBusy(false);
    }
  };

  const runReview = async () => {
    if (!sourceId || reviewBusy) return;
    setReviewBusy(true);
    setActionError(null);
    try {
      const response = await api.workbench.review({ sourceId });
      setReviewResult(response);
      refresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setReviewBusy(false);
    }
  };

  const inspectEvent = (id: number) => {
    updateParams({ event: String(id) });
    document
      .getElementById("workbench-timeline")
      ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };
  const newFromEvent = (event: WorkbenchEvent) => {
    setCreateEvent(event);
    setCreating(true);
    document
      .getElementById("workbench-issues")
      ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };
  const visibleBots = bots.filter((bot) =>
    `${bot.name} ${bot.provider} ${bot.summary ?? ""}`.toLowerCase().includes(search.toLowerCase())
  );
  const activity = selectedThread
    ? eventsKey === threadKey
      ? threadEvents
      : []
    : botParam
      ? (data?.activity ?? []).filter((event) => event.botId === botParam)
      : (data?.activity ?? []);
  const review = reviewResult ?? data?.review;
  const selectedThreadInfo = data?.threads?.find((thread) => thread.threadId === selectedThread);
  const showTimeline = view === "overview" || view === "activity" || Boolean(eventParam);
  const showIssues = view === "overview" || view === "issues" || creating || Boolean(issueId);
  const showReview = view === "overview" || view === "issues" || view === "connection";
  const pageTitle =
    view === "sessions"
      ? t("nav:sessions")
      : view === "activity"
        ? t("nav:activityFeed")
        : view === "issues"
          ? t("issues.title")
          : view === "connection"
            ? t("nav:workbenchConnection")
            : t("title");

  if (loading && !data)
    return (
      <div
        className="flex min-h-[50vh] items-center justify-center gap-3 text-gray-400"
        role="status"
      >
        <Loader2 size={20} className="animate-spin" />
        {t("loading")}
      </div>
    );
  if (!data)
    return (
      <div className="rounded-xl border border-red-500/20 bg-red-500/5 p-6">
        <p role="alert" className="mb-4 break-words text-sm text-red-300">
          {loadError}
        </p>
        <button type="button" onClick={refresh} className="btn-primary">
          <RefreshCw size={14} />
          {t("retry")}
        </button>
      </div>
    );

  return (
    <div className="space-y-5 pb-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <Radio size={22} className="text-indigo-400" />
            <h1 className="text-2xl font-semibold tracking-tight text-gray-100">{pageTitle}</h1>
          </div>
          <p className="mt-2 text-sm leading-6 text-gray-400">
            {view === "overview"
              ? t("subtitle")
              : view === "connection"
                ? t("connectionHint")
                : view === "issues"
                  ? t("issues.lifecycle")
                  : view === "activity"
                    ? t("monitor.timeline")
                    : t("sessions:sessionCount", { count: data.threads?.length ?? 0 })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setLive(!live)}
            className={`btn-ghost border ${live ? "border-border" : "border-amber-500/30 text-amber-300"}`}
          >
            {live ? <Pause size={13} /> : <Play size={13} />}
            {t(live ? "pause" : "resume")}
          </button>
          <button
            type="button"
            onClick={refresh}
            disabled={refreshing}
            className="btn-ghost border border-border disabled:opacity-50"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
            {t("refresh")}
          </button>
        </div>
      </header>

      {loadError && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-sm leading-6 text-amber-200"
        >
          <p>{t("refreshFailed")}</p>
          <p className="break-words text-xs text-amber-300/80">{loadError}</p>
        </div>
      )}
      {actionError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-300"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <p className="min-w-0 flex-1 break-words leading-6">{actionError}</p>
          <button type="button" onClick={() => setActionError(null)} aria-label={t("close")}>
            <X size={15} />
          </button>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-300"
        >
          <Check size={14} />
          <span className="flex-1">{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label={t("close")}>
            <X size={14} />
          </button>
        </div>
      )}

      {source ? (
        <SourceConnection
          source={source}
          sources={sources}
          expanded={view === "connection"}
          onChange={(id) => {
            updateParams({ sourceId: id, bot: null, thread: null, issue: null, event: null });
            setThreadEvents([]);
            setNextCursor(null);
          }}
        />
      ) : (
        <div className="rounded-xl border border-border bg-surface-2 p-6">
          <Radio size={24} className="mb-3 text-gray-500" />
          <h2 className="text-base font-medium text-gray-200">{t("sources.none")}</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-gray-400">{t("sources.noneHint")}</p>
        </div>
      )}

      {view === "overview" && (
        <section
          className="grid grid-cols-2 divide-x divide-border overflow-hidden rounded-xl border border-border bg-surface-2 sm:grid-cols-4"
          aria-label={t("title")}
        >
          {(["bots", "running", "waiting", "openIssues"] as const).map((key) => (
            <div key={key} className="px-5 py-4">
              <p className="text-xs text-gray-500">{t(`counts.${key}`)}</p>
              <p
                className={`mt-2 text-2xl font-semibold tabular-nums ${key === "openIssues" && data.counts[key] > 0 ? "text-amber-300" : "text-gray-100"}`}
              >
                {data.counts[key].toLocaleString(getCurrentLocale())}
              </p>
            </div>
          ))}
        </section>
      )}

      {view === "sessions" && <WorkbenchSessionList data={data} />}
      <div
        className={`grid items-start gap-5 ${showTimeline && (showIssues || showReview) ? "xl:grid-cols-[minmax(0,1.6fr)_minmax(340px,1fr)]" : ""}`}
      >
        {showTimeline && (
          <section
            className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface-2"
            id="workbench-timeline"
          >
            <header className="border-b border-border p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-100">
                  <Activity size={16} className="text-indigo-400" />
                  {t("monitor.title")}
                </h2>
                <label className="relative">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-2.5 text-gray-500"
                  />
                  <input
                    aria-label={t("monitor.search")}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("monitor.search")}
                    className="input w-44 py-1.5 pl-8 text-xs sm:w-52"
                  />
                </label>
              </div>
              <div className="mt-4 flex gap-2 overflow-x-auto pb-1">
                <button
                  type="button"
                  onClick={() => {
                    updateParams({ bot: null, thread: null, event: null });
                    setNextCursor(null);
                  }}
                  aria-pressed={!botParam && !threadParam}
                  className={`flex min-w-[130px] shrink-0 flex-col items-start justify-center rounded-lg border px-3 py-3 text-left ${!botParam && !threadParam ? "border-accent/60 bg-accent/10 text-indigo-200" : "border-border text-gray-400 hover:bg-surface-3"}`}
                >
                  <Radio size={15} className="mb-2" />
                  <span className="text-sm">{t("monitor.all")}</span>
                </button>
                {visibleBots.map((bot) => (
                  <button
                    key={`${bot.sourceId}:${bot.botId}`}
                    type="button"
                    onClick={() => {
                      updateParams({
                        sourceId: bot.sourceId,
                        bot: bot.botId,
                        thread: null,
                        event: null,
                      });
                    }}
                    aria-pressed={botParam === bot.botId && sourceId === bot.sourceId}
                    className={`w-52 shrink-0 rounded-lg border p-3 text-left ${botParam === bot.botId && sourceId === bot.sourceId ? "border-accent/60 bg-accent/10" : "border-border hover:bg-surface-3"}`}
                  >
                    <div className="flex items-center gap-2">
                      <Bot size={14} className="shrink-0 text-gray-500" />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-200">
                        {bot.name}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <RunBadge status={bot.status} />
                      <span className="truncate text-xs text-gray-500">{bot.provider}</span>
                    </div>
                  </button>
                ))}
              </div>
              {bots.length === 0 && (
                <p className="mt-3 text-sm text-gray-500">{t("monitor.empty")}</p>
              )}
              {bots.length > 0 && visibleBots.length === 0 && (
                <p className="mt-3 text-sm text-gray-500">{t("monitor.noMatches")}</p>
              )}
            </header>
            <div className="border-b border-border bg-surface-1/40 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium text-gray-300">
                  {selectedThreadInfo?.title ||
                    selectedBot?.threadTitle ||
                    selectedBot?.name ||
                    t("monitor.timeline")}
                </h3>
                <span
                  className={`inline-flex items-center gap-1.5 text-xs ${live ? "text-gray-500" : "text-amber-300"}`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${live ? "bg-emerald-400" : "bg-amber-400"}`}
                  />
                  {t(live ? "autoRefresh" : "paused")}
                </span>
              </div>
              {(selectedThreadInfo?.summary ?? selectedBot?.summary) && (
                <p className="mt-2 break-words text-sm leading-6 text-gray-400">
                  {selectedThreadInfo?.summary ?? selectedBot?.summary}
                </p>
              )}
              {(selectedThreadInfo?.currentTool ?? selectedBot?.currentTool) && (
                <p className="mt-1 font-mono text-xs text-indigo-300">
                  {selectedThreadInfo?.currentTool ?? selectedBot?.currentTool}
                </p>
              )}
              {selectedBot?.status === "waiting" &&
                typeof selectedBot.metadata?.waitReason === "string" && (
                  <p className="mt-2 break-words text-sm leading-6 text-amber-300">
                    {t("monitor.waitReason")} · {selectedBot.metadata.waitReason}
                  </p>
                )}
            </div>
            {pinError && (
              <p role="alert" className="border-b border-border p-4 text-sm text-red-300">
                {pinError}
              </p>
            )}
            {pinnedEvent && (
              <div className="border-b border-indigo-500/30 bg-indigo-500/5">
                <div className="flex items-center justify-between gap-2 px-4 pt-3">
                  <p className="text-xs font-medium text-indigo-300">{t("monitor.pinned")}</p>
                  <button
                    type="button"
                    onClick={() => updateParams({ event: null })}
                    className="btn-ghost text-xs"
                  >
                    <ArrowLeft size={12} />
                    {t("monitor.dismissPin")}
                  </button>
                </div>
                <WorkbenchEventRow
                  key={`pinned:${pinnedEvent.id}`}
                  event={pinnedEvent}
                  expanded
                  selectedIssueId={issueId}
                  onLink={linkEvidence}
                  onCreate={newFromEvent}
                  pending={mutationBusy}
                />
              </div>
            )}
            {eventsError && (
              <p role="alert" className="p-4 text-sm text-red-300">
                {eventsError}
              </p>
            )}
            {eventsLoading && activity.length === 0 ? (
              <div
                role="status"
                className="flex items-center justify-center gap-2 p-10 text-sm text-gray-500"
              >
                <Loader2 size={16} className="animate-spin" />
                {t("loading")}
              </div>
            ) : activity.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <Activity size={26} className="mx-auto mb-3 text-gray-600" />
                <p className="text-sm leading-6 text-gray-500">
                  {t(botParam && !selectedThread ? "monitor.noThread" : "monitor.emptyEvents")}
                </p>
              </div>
            ) : (
              activity.map((event) => (
                <WorkbenchEventRow
                  key={event.id}
                  event={event}
                  selectedIssueId={issueId}
                  onLink={linkEvidence}
                  onCreate={newFromEvent}
                  pending={mutationBusy}
                />
              ))
            )}
            {selectedThread && nextCursor && (
              <div className="border-t border-border p-3">
                <button
                  type="button"
                  onClick={loadOlder}
                  disabled={loadingOlder}
                  className="btn-ghost w-full justify-center disabled:opacity-50"
                >
                  {loadingOlder ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <ChevronDown size={14} />
                  )}
                  {t("monitor.loadOlder")}
                </button>
              </div>
            )}
            <footer className="border-t border-border px-4 py-3 text-xs text-gray-500">
              {t("updated", { time: workbenchDate(data.updatedAt) })}
            </footer>
          </section>
        )}

        {(showIssues || showReview) && (
          <aside className="min-w-0 space-y-4" id="workbench-issues">
            {showIssues && (
              <WorkbenchIssueList
                issues={data.issues}
                selectedId={issueId}
                canCreate={Boolean(sourceId)}
                onSelect={(id) => {
                  setCreating(false);
                  updateParams({ issue: id });
                }}
                onCreate={() => {
                  setCreateEvent(null);
                  setCreating(true);
                }}
              />
            )}
            {creating && sourceId && (
              <WorkbenchIssueForm
                key={createEvent?.id ?? "new"}
                sourceId={createEvent?.sourceId ?? sourceId}
                event={createEvent}
                busy={mutationBusy}
                onCancel={() => {
                  setCreating(false);
                  setCreateEvent(null);
                }}
                onSubmit={createIssue}
              />
            )}
            {!creating && detailLoading && (!detail || detail.id !== issueId) && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-xl border border-border bg-surface-2 p-5 text-sm text-gray-500"
              >
                <Loader2 size={15} className="animate-spin" />
                {t("loading")}
              </div>
            )}
            {!creating && detailError && (
              <p
                role="alert"
                className="rounded-xl border border-red-500/20 p-4 text-sm text-red-300"
              >
                {detailError}
              </p>
            )}
            {!creating && detail && detail.id === issueId && (
              <WorkbenchIssueDetailPanel
                key={detail.id}
                issue={detail}
                busy={mutationBusy}
                onClose={() => updateParams({ issue: null })}
                onSave={saveIssue}
                onInspect={inspectEvent}
              />
            )}
            {showReview && (
              <ReviewPanel
                review={review ?? null}
                busy={reviewBusy}
                canReview={Boolean(sourceId)}
                onReview={runReview}
                onInspect={inspectEvent}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

/** Browse the retained OpenMaus threads without mounting the native Sessions page. */
function WorkbenchSessionList({ data }: { data: WorkbenchOverview }) {
  const { t } = useTranslation("workbench");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<WorkbenchRunStatus | "all">("all");
  const [limit, setLimit] = useState(40);
  const bots = new Map(data.bots.map((bot) => [bot.botId, bot.name]));
  const threads = data.threads ?? [];
  const visible = threads
    .filter(
      (thread) =>
        (status === "all" || thread.status === status) &&
        [
          thread.title,
          thread.threadId,
          thread.provider,
          bots.get(thread.botId),
          thread.metadata?.cwd,
        ].some(
          (value) =>
            typeof value === "string" && value.toLowerCase().includes(query.trim().toLowerCase())
        )
    )
    .sort((a, b) =>
      String(b.lastEventAt ?? b.statusAt ?? "").localeCompare(
        String(a.lastEventAt ?? a.statusAt ?? "")
      )
    );
  return (
    <section className="rounded-xl border border-border bg-surface-2 overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 p-4 border-b border-border">
        <input
          className="input flex-1 min-w-40"
          type="search"
          value={query}
          aria-label={t("sessions:searchPlaceholder")}
          placeholder={t("sessions:searchPlaceholder")}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(40);
          }}
        />
        <select
          className="input text-sm"
          aria-label={t("sessions:tableStatus")}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value as WorkbenchRunStatus | "all");
            setLimit(40);
          }}
        >
          <option value="all">{t("sessions:filterAll")}</option>
          {Object.keys(statusColors).map((value) => (
            <option key={value} value={value}>
              {t(`run.${value}`)}
            </option>
          ))}
        </select>
        <span className="text-sm text-gray-400 tabular-nums">
          {visible.length} / {threads.length}
        </span>
      </div>
      {threads.length >= 500 && (
        <p className="px-4 py-2 text-xs text-amber-300">{t("sessionLimit")}</p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-gray-500 bg-surface-1">
            <tr>
              <th className="px-4 py-3 font-medium">{t("sessions:tableSession")}</th>
              <th className="px-4 py-3 font-medium">{t("monitor.title")}</th>
              <th className="px-4 py-3 font-medium">{t("sessions:tableStatus")}</th>
              <th className="px-4 py-3 font-medium whitespace-nowrap">
                {t("sessions:tableLastActive")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {visible.slice(0, limit).map((thread) => {
              const target = new URLSearchParams({
                sourceId: thread.sourceId,
                thread: thread.threadId,
              });
              if (thread.botId) target.set("bot", thread.botId);
              return (
                <tr key={`${thread.sourceId}:${thread.threadId}`} className="hover:bg-surface-3">
                  <td className="px-4 py-3 min-w-[220px]">
                    <Link
                      className="font-medium text-gray-100 hover:text-accent"
                      to={`/workbench?${target}`}
                    >
                      {thread.title || thread.threadId}
                    </Link>
                    {thread.currentTool && (
                      <p className="text-xs font-mono text-indigo-300 truncate max-w-md mt-1">
                        {thread.currentTool}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3 text-gray-300">
                    {bots.get(thread.botId) || thread.provider || t("unknown")}
                  </td>
                  <td className="px-4 py-3">
                    <RunBadge status={thread.status} />
                  </td>
                  <td className="px-4 py-3 text-xs whitespace-nowrap text-gray-400">
                    {workbenchDate(thread.lastEventAt ?? thread.statusAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {visible.length === 0 && (
        <p className="p-8 text-sm text-gray-400 text-center">{t("sessions:noSessions")}</p>
      )}
      {visible.length > limit && (
        <button
          className="btn-ghost w-full justify-center border-t border-border py-3"
          onClick={() => setLimit(limit + 40)}
        >
          {t("common:showMore", { count: visible.length - limit })}
        </button>
      )}
    </section>
  );
}

function RunBadge({ status }: { status: WorkbenchRunStatus }) {
  const { t } = useTranslation("workbench");
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs ${statusColors[status] ?? statusColors.unknown}`}
    >
      <CircleDot size={10} />
      {t(`run.${status in statusColors ? status : "unknown"}`)}
    </span>
  );
}

function SourceConnection({
  source,
  sources,
  onChange,
  expanded = false,
}: {
  source: WorkbenchSource;
  sources: WorkbenchSource[];
  onChange: (id: string) => void;
  expanded?: boolean;
}) {
  const { t } = useTranslation("workbench");
  const gaps = source.metadata?.gaps ?? [];
  const historyErrors = source.metadata?.historyErrors ?? [];
  const pendingRanges = source.metadata?.pendingMessageRanges ?? 0;
  return (
    <section className="rounded-xl border border-border bg-surface-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${source.health === "connected" ? "bg-emerald-400" : source.health === "error" ? "bg-red-400" : "bg-amber-400"}`}
          />
          <div className="min-w-0">
            <span className="mr-2 text-xs text-gray-500">{t("sources.title")}</span>
            {sources.length > 1 ? (
              <select
                aria-label={t("sources.title")}
                value={source.id}
                onChange={(e) => onChange(e.target.value)}
                className="input max-w-full py-1 text-sm"
              >
                {sources.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="break-words text-sm font-medium text-gray-200">{source.name}</span>
            )}
          </div>
          <span className="text-xs text-gray-400">{t(`health.${source.health}`)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <CoverageBadge coverage={gaps.length ? "gap" : source.coverage} />
          <span className="text-xs text-gray-500">
            {t("sources.lastSeen")} ·{" "}
            {source.lastSeenAt ? workbenchDate(source.lastSeenAt) : t("notRecorded")}
          </span>
        </div>
      </div>
      <details open={expanded || undefined} className="mt-3 border-t border-border/60 pt-3">
        <summary className="cursor-pointer text-xs text-gray-500">{t("sources.details")}</summary>
        <div className="mt-3 space-y-2 text-sm leading-6 text-gray-400">
          {source.baseUrl && <p className="break-all font-mono text-xs">{source.baseUrl}</p>}
          <p>{t("coverage.hint")}</p>
          {pendingRanges > 0 && (
            <p className="text-amber-300">{t("sources.pending", { count: pendingRanges })}</p>
          )}
          {gaps.length > 0 && (
            <div className="rounded-lg border border-amber-500/20 p-3">
              <p className="mb-2 text-xs font-medium text-amber-300">
                {t("sources.gaps", { count: gaps.length })}
              </p>
              <ul className="max-h-48 space-y-2 overflow-auto">
                {gaps.map((gap, index) => (
                  <li
                    key={`${gap.at}:${index}`}
                    className="break-words text-xs leading-5 text-gray-400"
                  >
                    <span className="text-gray-500">{workbenchDate(gap.at)} · </span>
                    {gap.summary || gap.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {historyErrors.length > 0 && (
            <ul className="space-y-1 text-amber-300">
              {historyErrors.map((error, index) => (
                <li className="break-words" key={`${index}:${error}`}>
                  {error}
                </li>
              ))}
            </ul>
          )}
          {source.lastError && (
            <p className="break-words rounded-lg bg-amber-500/5 p-2 text-amber-300">
              {source.lastError}
            </p>
          )}
        </div>
      </details>
      {source.health === "error" && source.lastError && (
        <p role="alert" className="mt-3 break-words text-sm leading-6 text-red-300">
          {source.lastError}
        </p>
      )}
    </section>
  );
}

function ReviewPanel({
  review,
  busy,
  canReview,
  onReview,
  onInspect,
}: {
  review: WorkbenchReview | null;
  busy: boolean;
  canReview: boolean;
  onReview: () => void;
  onInspect: (id: number) => void;
}) {
  const { t } = useTranslation("workbench");
  const status = review?.status ?? "idle";
  const running = busy || review?.running || status === "busy";
  return (
    <section className="rounded-xl border border-border bg-surface-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-200">
          <Sparkles size={15} className="text-violet-400" />
          {t("review.title")}
        </h2>
        <span
          className={`text-xs ${status === "failed" ? "text-red-300" : status === "unconfigured" ? "text-amber-300" : "text-gray-500"}`}
        >
          {t(`review.${running ? "running" : status}`)}
        </span>
      </div>
      {status === "unconfigured" && (
        <p className="mt-3 text-sm leading-6 text-gray-400">{t("review.unconfiguredHint")}</p>
      )}
      {review?.model && (
        <p className="mt-3 text-xs text-gray-400">
          {t("common:cost.model")} · <span className="font-mono break-all">{review.model}</span>
        </p>
      )}
      {review?.error && (
        <p
          role="alert"
          className="mt-3 whitespace-pre-wrap break-words rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-sm leading-6 text-amber-200"
        >
          {review.error.message}
          <span className="mt-1 block font-mono text-xs text-amber-300/70">
            {review.error.code}
          </span>
        </p>
      )}
      {review?.summary && (
        <div className="mt-3">
          <p className="mb-2 text-xs leading-5 text-violet-300/80">{t("review.inference")}</p>
          <p className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-300">
            {review.summary}
          </p>
        </div>
      )}
      {Boolean(review?.ruleSignals?.length) && (
        <div className="mt-4">
          <h3 className="mb-2 text-xs text-gray-500">{t("review.ruleSignals")}</h3>
          <ul className="space-y-3">
            {review!.ruleSignals!.map((signal, index) => (
              <li key={`${signal.kind}:${index}`} className="rounded-lg border border-border p-3">
                <p className="text-sm leading-6 text-gray-300">{signal.summary}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {signal.eventIds.map((id) => (
                    <button
                      type="button"
                      key={id}
                      onClick={() => onInspect(id)}
                      className="text-xs text-indigo-300 hover:underline"
                    >
                      #{id}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {review?.lastReviewedAt && (
        <p className="mt-3 text-xs text-gray-500">
          {t("review.lastReview")} · {workbenchDate(review.lastReviewedAt)}
        </p>
      )}
      {review?.pendingMore && (
        <p className="mt-3 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-sm leading-6 text-amber-300">
          {t("review.pendingMore")}
        </p>
      )}
      <button
        type="button"
        onClick={onReview}
        disabled={!canReview || running}
        className="btn-ghost mt-4 w-full justify-center border border-violet-500/20 text-violet-300 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {running ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {t(running ? "review.running" : "review.run")}
      </button>
    </section>
  );
}
