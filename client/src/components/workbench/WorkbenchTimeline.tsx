/**
 * @file WorkbenchTimeline.tsx
 * @description Inspectable execution events with bounded-payload coverage and
 * direct links into the persistent issue ledger.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, ChevronDown, Link2, Plus, Terminal, X } from "lucide-react";
import { getCurrentLocale } from "../../lib/format";
import type { WorkbenchEvent } from "../../lib/workbench";

export function workbenchDate(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(getCurrentLocale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function bodyText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
}

export function CoverageBadge({
  coverage,
  truncated = false,
}: {
  coverage?: string;
  truncated?: boolean;
}) {
  const { t } = useTranslation("workbench");
  const known = ["preview", "retained", "gap", "unknown"].includes(coverage ?? "")
    ? coverage
    : "unknown";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs ${truncated || known === "gap" ? "bg-amber-500/10 text-amber-300" : "bg-surface-4 text-gray-400"}`}
    >
      {(truncated || known === "gap") && <AlertTriangle size={12} aria-hidden="true" />}
      {t(truncated ? "coverage.truncated" : `coverage.${known}`)}
    </span>
  );
}

interface EventRowProps {
  event: WorkbenchEvent;
  expanded?: boolean;
  selectedIssueId?: string | null;
  onLink: (event: WorkbenchEvent, note?: string) => void;
  onCreate: (event: WorkbenchEvent) => void;
  pending?: boolean;
}

export function WorkbenchEventRow({
  event,
  expanded,
  selectedIssueId,
  onLink,
  onCreate,
  pending,
}: EventRowProps) {
  const { t } = useTranslation("workbench");
  const [note, setNote] = useState("");
  const hasInput = event.input !== undefined && event.input !== null;
  const hasOutput = event.output !== undefined && event.output !== null;
  return (
    <details
      className="group border-b border-border/60 last:border-b-0"
      open={expanded || undefined}
      data-event-id={event.id}
    >
      <summary className="flex cursor-pointer list-none items-start gap-3 px-4 py-3 hover:bg-surface-3/70 [&::-webkit-details-marker]:hidden">
        <span
          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${event.ok === false ? "bg-red-500/10 text-red-400" : "bg-surface-4 text-gray-400"}`}
        >
          {event.ok === false ? <AlertTriangle size={14} /> : <Terminal size={14} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
            {event.toolName && (
              <span className="font-mono font-medium text-indigo-300">{event.toolName}</span>
            )}
            <span className="font-mono text-gray-400">{event.type}</span>
            <time dateTime={event.at}>{workbenchDate(event.at)}</time>
            <span>#{event.id}</span>
          </span>
          <span className="block break-words text-sm leading-6 text-gray-200">
            {event.summary || event.type}
          </span>
          {(event.truncated || event.coverage === "gap") && (
            <span className="mt-1 inline-block">
              <CoverageBadge coverage={event.coverage} truncated={event.truncated} />
            </span>
          )}
        </span>
        <ChevronDown
          size={15}
          className="mt-2 shrink-0 text-gray-500 transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-3 border-t border-border/40 bg-surface-1/60 px-4 py-4 sm:pl-14">
        <div className="flex flex-wrap items-center gap-2">
          <CoverageBadge coverage={event.coverage} truncated={event.truncated} />
          {event.ok !== null && event.ok !== undefined && (
            <span
              className={`inline-flex items-center gap-1 text-xs ${event.ok ? "text-emerald-400" : "text-red-400"}`}
            >
              {event.ok ? <Check size={12} /> : <X size={12} />}
              {t(event.ok ? "monitor.succeeded" : "monitor.failed")}
            </span>
          )}
          {event.provider && <span className="text-xs text-gray-500">{event.provider}</span>}
        </div>
        {hasInput && <Payload label={t("monitor.input")} value={event.input} />}
        {hasOutput && <Payload label={t("monitor.output")} value={event.output} />}
        {!hasInput && !hasOutput && <p className="text-sm text-gray-500">{t("monitor.noBody")}</p>}
        {event.raw !== undefined && (
          <details className="text-xs text-gray-500">
            <summary className="cursor-pointer py-1">{t("monitor.raw")}</summary>
            <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-3 font-mono leading-5 text-gray-400">
              {bodyText(event.raw)}
            </pre>
          </details>
        )}
        {selectedIssueId && (
          <input
            aria-label={t("issues.note")}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t("issues.note")}
            className="input w-full"
          />
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {selectedIssueId && (
            <button
              type="button"
              onClick={() => onLink(event, note.trim() || undefined)}
              disabled={pending}
              className="btn-ghost border border-accent/30 text-indigo-300 disabled:opacity-50"
            >
              <Link2 size={14} />
              {t("monitor.addEvidence")}
            </button>
          )}
          <button
            type="button"
            onClick={() => onCreate(event)}
            className="btn-ghost border border-border"
          >
            <Plus size={14} />
            {t("monitor.createFromEvent")}
          </button>
        </div>
      </div>
    </details>
  );
}

function Payload({ label, value }: { label: string; value: unknown }) {
  return (
    <section>
      <h4 className="mb-1.5 text-xs font-medium text-gray-400">{label}</h4>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs leading-6 text-gray-200">
        {bodyText(value)}
      </pre>
    </section>
  );
}
