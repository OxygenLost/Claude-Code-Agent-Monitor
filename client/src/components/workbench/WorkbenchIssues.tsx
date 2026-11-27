/**
 * @file WorkbenchIssues.tsx
 * @description Persistent issue views and explicit user edits. Closing an issue
 * requires verification text and never follows an agent's execution status.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, CircleDot, FileCheck2, Link2, Loader2, Pencil, Plus, X } from "lucide-react";
import type {
  WorkbenchEvent,
  WorkbenchIssue,
  WorkbenchIssueDetail,
  WorkbenchIssueInput,
  WorkbenchIssuePatch,
  WorkbenchIssueStatus,
} from "../../lib/workbench";
import { CoverageBadge, workbenchDate } from "./WorkbenchTimeline";

const issueColors: Record<WorkbenchIssueStatus, string> = {
  open: "text-amber-300 bg-amber-500/10",
  investigating: "text-indigo-300 bg-indigo-500/10",
  validating: "text-sky-300 bg-sky-500/10",
  resolved: "text-emerald-300 bg-emerald-500/10",
};

export function IssueBadge({ status }: { status: WorkbenchIssueStatus }) {
  const { t } = useTranslation("workbench");
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs ${issueColors[status]}`}
    >
      <CircleDot size={11} />
      {t(`status.${status}`)}
    </span>
  );
}

interface IssueListProps {
  issues: WorkbenchIssue[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  canCreate: boolean;
}

export function WorkbenchIssueList({
  issues,
  selectedId,
  onSelect,
  onCreate,
  canCreate,
}: IssueListProps) {
  const { t } = useTranslation("workbench");
  const [showResolved, setShowResolved] = useState(false);
  const visible = issues.filter((issue) => showResolved || issue.status !== "resolved");
  const hasResolved = issues.some((issue) => issue.status === "resolved");
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-surface-2">
      <header className="flex items-center justify-between gap-3 border-b border-border p-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-100">{t("issues.title")}</h2>
          <p className="mt-1 text-xs leading-5 text-gray-500">{t("issues.lifecycle")}</p>
        </div>
        <button
          type="button"
          onClick={onCreate}
          disabled={!canCreate}
          className="btn-ghost shrink-0 border border-border disabled:opacity-40"
        >
          <Plus size={14} />
          {t("issues.new")}
        </button>
      </header>
      <div className="max-h-[380px] overflow-auto">
        {visible.length === 0 ? (
          <div className="p-6">
            <CircleDot size={23} className="mb-3 text-gray-600" />
            <p className="text-sm text-gray-300">{t("issues.empty")}</p>
            <p className="mt-2 text-sm leading-6 text-gray-500">{t("issues.emptyHint")}</p>
          </div>
        ) : (
          visible.map((issue) => (
            <button
              key={issue.id}
              type="button"
              onClick={() => onSelect(issue.id)}
              aria-pressed={selectedId === issue.id}
              className={`block w-full border-b border-border/60 px-4 py-3.5 text-left last:border-0 ${selectedId === issue.id ? "bg-accent/10 ring-1 ring-inset ring-accent/40" : "hover:bg-surface-3"}`}
            >
              <div className="flex items-start gap-3">
                <span className="min-w-0 flex-1 break-words text-sm font-medium leading-6 text-gray-200">
                  {issue.title}
                </span>
                <IssueBadge status={issue.status} />
              </div>
              {issue.nextAction && (
                <p className="mt-2 line-clamp-2 text-sm leading-6 text-gray-400">
                  <span className="text-gray-500">{t("issues.nextAction")} · </span>
                  {issue.nextAction}
                </p>
              )}
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-500">
                <span>
                  {t("issues.firstSeen")} {workbenchDate(issue.firstSeen)}
                </span>
                <span>{t("issues.evidenceCount", { count: issue.evidenceCount })}</span>
              </div>
            </button>
          ))
        )}
      </div>
      {hasResolved && (
        <button
          type="button"
          onClick={() => setShowResolved(!showResolved)}
          className="w-full border-t border-border px-4 py-2.5 text-left text-xs text-gray-400 hover:bg-surface-3"
        >
          {t(showResolved ? "issues.hideResolved" : "issues.showResolved")}
        </button>
      )}
    </section>
  );
}

interface IssueDetailProps {
  issue: WorkbenchIssueDetail;
  onClose: () => void;
  onSave: (patch: WorkbenchIssuePatch) => Promise<void>;
  onInspect: (id: number) => void;
  busy: boolean;
}

export function WorkbenchIssueDetailPanel({
  issue,
  onClose,
  onSave,
  onInspect,
  busy,
}: IssueDetailProps) {
  const { t } = useTranslation("workbench");
  const [editing, setEditing] = useState(false);
  if (editing)
    return (
      <WorkbenchIssueForm
        sourceId={issue.sourceId}
        issue={issue}
        busy={busy}
        onCancel={() => setEditing(false)}
        onSubmit={async (body) => {
          await onSave({
            title: body.title,
            impact: body.impact,
            hypotheses: body.hypotheses,
            nextAction: body.nextAction,
            status: body.status,
            expectedVersion: body.expectedVersion,
            ...(body.resolution ? { resolution: body.resolution } : {}),
          });
          setEditing(false);
        }}
      />
    );
  return (
    <section
      className="overflow-hidden rounded-xl border border-accent/30 bg-surface-2"
      aria-label={issue.title}
    >
      <header className="border-b border-border p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <IssueBadge status={issue.status} />
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-500 hover:bg-surface-4 hover:text-gray-200"
            aria-label={t("close")}
          >
            <X size={16} />
          </button>
        </div>
        <h3 className="break-words text-base font-semibold leading-7 text-gray-100">
          {issue.title}
        </h3>
        {(issue.project || issue.environment) && (
          <p className="mt-1 break-words text-xs text-gray-500">
            {[
              issue.project.startsWith("unknown:") ? t("issues.projectUnknown") : issue.project,
              issue.environment,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
          <div>
            <dt className="mb-1 text-gray-500">{t("issues.firstSeen")}</dt>
            <dd className="text-gray-300">{workbenchDate(issue.firstSeen)}</dd>
          </div>
          <div>
            <dt className="mb-1 text-gray-500">{t("issues.lastEvidence")}</dt>
            <dd className="text-gray-300">
              {issue.lastEvidenceAt ? workbenchDate(issue.lastEvidenceAt) : t("notRecorded")}
            </dd>
          </div>
        </dl>
      </header>
      <div className="space-y-5 p-4">
        {issue.impact && (
          <DetailSection title={t("issues.impact")}>
            <p className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-300">
              {issue.impact}
            </p>
          </DetailSection>
        )}
        <DetailSection title={t("issues.nextAction")}>
          <p
            className={`whitespace-pre-wrap break-words rounded-lg border px-3 py-2.5 text-sm leading-6 ${issue.nextAction ? "border-indigo-500/20 bg-indigo-500/5 text-indigo-200" : "border-border text-gray-500"}`}
          >
            {issue.nextAction || t("issues.noAction")}
          </p>
        </DetailSection>
        {issue.hypotheses.length > 0 && (
          <DetailSection title={t("issues.hypotheses")}>
            <ul className="space-y-2">
              {issue.hypotheses.map((hypothesis, index) => (
                <li
                  key={`${index}:${hypothesis}`}
                  className="flex gap-2 text-sm leading-6 text-gray-400"
                >
                  <span className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-gray-600" />
                  <span className="break-words">{hypothesis}</span>
                </li>
              ))}
            </ul>
          </DetailSection>
        )}
        {issue.status === "resolved" && issue.resolution && (
          <DetailSection title={t("issues.resolution")}>
            <p className="whitespace-pre-wrap break-words text-sm leading-6 text-emerald-300">
              {issue.resolution}
            </p>
          </DetailSection>
        )}
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="btn-ghost w-full justify-center border border-border"
        >
          <Pencil size={14} />
          {t("issues.edit")}
        </button>
        <DetailSection title={t("issues.evidence")}>
          {issue.evidence.length === 0 ? (
            <p className="text-sm text-gray-500">{t("issues.noEvidence")}</p>
          ) : (
            <ol className="space-y-2">
              {issue.evidence.map((evidence) => (
                <li
                  key={evidence.id}
                  className="rounded-lg border border-border bg-surface-1/40 p-3"
                >
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <span
                      className={`text-xs ${evidence.origin === "supervisor" ? "text-violet-300" : "text-gray-500"}`}
                    >
                      {t(evidence.origin === "supervisor" ? "issues.supervisor" : "issues.manual")}
                    </span>
                    {evidence.event && (
                      <CoverageBadge
                        coverage={evidence.event.coverage}
                        truncated={evidence.event.truncated}
                      />
                    )}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-300">
                    {evidence.note || evidence.event?.summary || `#${evidence.eventId}`}
                  </p>
                  <button
                    type="button"
                    onClick={() => onInspect(evidence.eventId)}
                    className="mt-2 inline-flex items-center gap-1.5 text-xs text-indigo-300 hover:text-indigo-200"
                  >
                    <Link2 size={12} />
                    {t("monitor.inspect")} #{evidence.eventId}
                    <ChevronRight size={12} />
                  </button>
                  <time className="mt-1 block text-xs text-gray-500" dateTime={evidence.at}>
                    {workbenchDate(evidence.at)}
                  </time>
                </li>
              ))}
            </ol>
          )}
        </DetailSection>
        {issue.history.length > 0 && (
          <details>
            <summary className="cursor-pointer text-xs text-gray-500">
              {t("issues.history")}
            </summary>
            <ol className="mt-3 space-y-3">
              {issue.history
                .slice()
                .reverse()
                .map((entry) => (
                  <li key={entry.id} className="border-l border-border pl-3">
                    <p className="text-xs text-gray-500">
                      {workbenchDate(entry.at)} · {entry.actor} · {entry.action}
                    </p>
                    {entry.note && (
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-gray-400">
                        {entry.note}
                      </p>
                    )}
                  </li>
                ))}
            </ol>
          </details>
        )}
      </div>
    </section>
  );
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h4 className="mb-2 text-xs font-medium text-gray-500">{title}</h4>
      {children}
    </section>
  );
}

interface IssueFormProps {
  sourceId: string;
  issue?: WorkbenchIssueDetail;
  event?: WorkbenchEvent | null;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (body: WorkbenchIssueInput & WorkbenchIssuePatch) => Promise<void>;
}

export function WorkbenchIssueForm({
  sourceId,
  issue,
  event,
  busy,
  onCancel,
  onSubmit,
}: IssueFormProps) {
  const { t } = useTranslation("workbench");
  const [title, setTitle] = useState(issue?.title ?? "");
  const [impact, setImpact] = useState(issue?.impact ?? "");
  const [hypotheses, setHypotheses] = useState(issue?.hypotheses.join("\n") ?? "");
  const [nextAction, setNextAction] = useState(issue?.nextAction ?? "");
  const [project, setProject] = useState(issue?.project ?? event?.project ?? "");
  const [environment, setEnvironment] = useState(issue?.environment ?? event?.environment ?? "");
  const [status, setStatus] = useState<WorkbenchIssueStatus>(issue?.status ?? "open");
  const [resolution, setResolution] = useState(issue?.resolution ?? "");
  const [baseVersion] = useState(issue?.version);
  const [error, setError] = useState<string | null>(null);
  const missingResolution = status === "resolved" && !resolution.trim();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || missingResolution || busy) return;
    setError(null);
    try {
      await onSubmit({
        sourceId,
        title: title.trim(),
        impact: impact.trim(),
        hypotheses: hypotheses
          .split("\n")
          .map((value) => value.trim())
          .filter(Boolean),
        nextAction: nextAction.trim(),
        project: project.trim(),
        environment: environment.trim(),
        ...(event ? { eventIds: [event.id] } : {}),
        ...(issue
          ? {
              status,
              expectedVersion: baseVersion,
              ...(status === "resolved" ? { resolution: resolution.trim() } : {}),
            }
          : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <form
      onSubmit={submit}
      className="rounded-xl border border-accent/40 bg-surface-2 p-4"
      aria-label={t(issue ? "issues.edit" : "issues.new")}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-100">
          {t(issue ? "issues.edit" : "issues.new")}
        </h3>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-md p-1 text-gray-500 hover:bg-surface-4"
          aria-label={t("cancel")}
        >
          <X size={16} />
        </button>
      </div>
      <div className="space-y-4">
        <label className="block">
          <span className="mb-1.5 block text-xs text-gray-400">{t("issues.titleLabel")}</span>
          <input
            autoFocus
            required
            maxLength={300}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("issues.titlePlaceholder")}
            className="input w-full"
          />
        </label>
        {event && (
          <p className="rounded-lg bg-indigo-500/10 px-3 py-2 text-xs leading-5 text-indigo-300">
            {t("issues.eventAttached", { id: event.id })}
          </p>
        )}
        <label className="block">
          <span className="mb-1.5 block text-xs text-gray-400">{t("issues.impact")}</span>
          <textarea
            value={impact}
            onChange={(e) => setImpact(e.target.value)}
            rows={2}
            className="input w-full resize-y"
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs text-gray-400">{t("issues.nextAction")}</span>
          <textarea
            value={nextAction}
            onChange={(e) => setNextAction(e.target.value)}
            rows={2}
            className="input w-full resize-y"
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs text-gray-400">{t("issues.hypotheses")}</span>
          <textarea
            aria-label={t("issues.hypotheses")}
            value={hypotheses}
            onChange={(e) => setHypotheses(e.target.value)}
            rows={3}
            className="input w-full resize-y"
          />
          <span className="mt-1 block text-xs leading-5 text-gray-500">
            {t("issues.hypothesesHint")}
          </span>
        </label>
        {!issue && (
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1.5 block text-xs text-gray-400">{t("issues.project")}</span>
              <input
                value={project.startsWith("unknown:") ? t("issues.projectUnknown") : project}
                readOnly={Boolean(event?.project)}
                onChange={(e) => setProject(e.target.value)}
                className="input w-full"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-xs text-gray-400">{t("issues.environment")}</span>
              <input
                value={environment}
                readOnly={Boolean(event?.environment)}
                onChange={(e) => setEnvironment(e.target.value)}
                className="input w-full"
              />
            </label>
          </div>
        )}
        {issue && (
          <label className="block">
            <span className="mb-1.5 block text-xs text-gray-400">{t("issues.status")}</span>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as WorkbenchIssueStatus)}
              className="input w-full"
            >
              {(["open", "investigating", "validating", "resolved"] as const).map((value) => (
                <option key={value} value={value}>
                  {t(`status.${value}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        {issue && status === "resolved" && (
          <label className="block">
            <span className="mb-1.5 block text-xs text-gray-400">{t("issues.resolution")}</span>
            <textarea
              required
              aria-label={t("issues.resolution")}
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              rows={3}
              className="input w-full resize-y"
            />
            {missingResolution && (
              <span className="mt-1 block text-xs leading-5 text-amber-300">
                {t("issues.resolutionRequired")}
              </span>
            )}
          </label>
        )}
        {error && (
          <p role="alert" className="break-words text-sm leading-6 text-red-300">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={busy} className="btn-ghost">
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !title.trim() || missingResolution}
            className="btn-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <FileCheck2 size={14} />}
            {t(busy ? "saving" : issue ? "save" : "issues.new")}
          </button>
        </div>
      </div>
    </form>
  );
}
