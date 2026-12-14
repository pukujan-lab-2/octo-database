import { useState } from "react";
import { BookOpen, ExternalLink, Pin, RefreshCw, Sparkles, X } from "lucide-react";
import type { UniverseNode } from "@/lib/graph-universe";
import type { RelatedWorkspaceNote } from "./PlanetDossierDrawer";
import { cn } from "@/lib/utils";

export interface RelatedPlanetLink {
  relation: string;
  node: UniverseNode;
}

interface PlanetSummaryCardProps {
  node: UniverseNode;
  proseSummary: string | null;
  summaryLoading: boolean;
  summaryModel?: string | null;
  related: RelatedPlanetLink[];
  relatedNotes: RelatedWorkspaceNote[];
  isPinned: boolean;
  pinnedCount: number;
  onTogglePin: () => void;
  onOpenDossier: () => void;
  onSelectRelated: (node: UniverseNode) => void;
  onRefreshSummary: () => void;
  onClose: () => void;
}

const TECHNICAL_KEYS = new Set([
  "@rid",
  "@type",
  "@cat",
  "key",
  "id",
  "rid",
  "sql_node_type",
  "node_type",
  "vertex_type",
  "workspace_id",
  "created_at",
  "updated_at",
]);

function humanizeValue(raw: string): string {
  return raw
    .replace(/_/g, " ")
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function extractHumanFacts(props: Record<string, unknown>) {
  const company =
    typeof props.company === "string"
      ? props.company
      : typeof props.organization === "string"
        ? props.organization
        : typeof props.employer === "string"
          ? props.employer
          : null;

  const role =
    typeof props.role === "string"
      ? props.role
      : typeof props.job_title === "string"
        ? props.job_title
        : null;

  const statusRaw =
    typeof props.opportunity_status === "string"
      ? props.opportunity_status
      : typeof props.status === "string"
        ? props.status
        : null;

  const eventDate =
    typeof props.event_date === "string"
      ? props.event_date
      : typeof props.date === "string"
        ? props.date
        : typeof props.deadline === "string"
          ? props.deadline
          : null;

  const location = typeof props.location === "string" ? props.location : null;

  const url =
    typeof props.official_url === "string" && props.official_url.startsWith("http")
      ? props.official_url
      : typeof props.url === "string" && props.url.startsWith("http")
        ? props.url
        : typeof props.link === "string" && props.link.startsWith("http")
          ? props.link
          : null;

  const humanNotes: Array<{ label: string; value: string }> = [];
  for (const [k, v] of Object.entries(props)) {
    if (TECHNICAL_KEYS.has(k.toLowerCase())) continue;
    if (
      [
        "name",
        "title",
        "label",
        "company",
        "organization",
        "employer",
        "role",
        "job_title",
        "status",
        "opportunity_status",
        "event_date",
        "date",
        "deadline",
        "location",
        "official_url",
        "url",
        "link",
      ].includes(k.toLowerCase())
    ) {
      continue;
    }
    if (typeof v === "string" && v.trim().length > 0 && v.trim() !== "not_checked") {
      humanNotes.push({ label: humanizeValue(k), value: humanizeValue(v.trim()) });
    }
  }

  return {
    company,
    role,
    status: statusRaw ? humanizeValue(statusRaw) : null,
    eventDate,
    location,
    url,
    humanNotes: humanNotes.slice(0, 5),
  };
}

/**
 * Translucent glass Planet Card modeled directly on Orbitgraph's anchored card.
 * Floats beside the clicked planet and prioritizes human prose, who/where/status,
 * and clickable related planets—hiding raw technical database fields by default.
 */
export function PlanetSummaryCard({
  node,
  proseSummary,
  summaryLoading,
  summaryModel,
  related,
  relatedNotes,
  isPinned,
  pinnedCount,
  onTogglePin,
  onOpenDossier,
  onSelectRelated,
  onRefreshSummary,
  onClose,
}: PlanetSummaryCardProps) {
  const [showTech, setShowTech] = useState(false);
  const facts = extractHumanFacts(node.properties);

  // Group related planets cleanly by relation
  const grouped = new Map<string, UniverseNode[]>();
  for (const item of related) {
    const cleanRel = item.relation.replace(/_/g, " ").toLowerCase();
    const list = grouped.get(cleanRel) ?? [];
    if (!list.some((n) => n.id === item.node.id)) {
      list.push(item.node);
    }
    grouped.set(cleanRel, list);
  }
  const groupedEntries = Array.from(grouped.entries()).sort((a, b) => b[1].length - a[1].length);

  return (
    <section
      className="w-[min(86vw,350px)] overflow-y-auto overscroll-contain rounded-2xl border border-indigo-300/25 bg-[#080d22]/85 p-4 text-slate-100 shadow-[0_18px_50px_rgba(0,0,0,0.65)] backdrop-blur-xl"
      style={{ maxHeight: "460px" }}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: node.color, boxShadow: `0 0 10px ${node.color}` }}
            />
            <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-amber-300/90">
              {node.type}
            </span>
          </div>
          <h3 className="mt-1 text-base font-semibold leading-snug text-white">{node.label}</h3>
          {facts.company || facts.role ? (
            <p className="mt-0.5 text-xs text-slate-300">
              {[facts.role, facts.company ? `at ${facts.company}` : null].filter(Boolean).join(" ")}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onTogglePin}
            title={isPinned ? "Remove from multi-planet brief" : "Pin to compare multiple planets"}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] font-medium transition",
              isPinned
                ? "border-amber-300/60 bg-amber-400/20 text-amber-200"
                : "border-white/15 bg-white/5 text-slate-300 hover:border-amber-300/40 hover:text-white",
            )}
          >
            <Pin className="h-2.5 w-2.5" />
            {isPinned ? `Pinned (${pinnedCount})` : "Pin"}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close planet card"
            className="rounded-full border border-white/10 p-1.5 text-slate-400 transition hover:border-white/25 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Automated Agent-Written Prose Summary */}
      <div className="mt-3 rounded-xl border border-indigo-400/20 bg-indigo-950/35 p-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
            <Sparkles className="h-3 w-3 text-amber-300" />
            Summary
          </span>
          <button
            type="button"
            onClick={onRefreshSummary}
            disabled={summaryLoading}
            className="flex items-center gap-1 text-[10px] text-slate-400 transition hover:text-indigo-200"
            title={summaryModel ? `Written by ${summaryModel}` : "Refresh summary"}
          >
            <RefreshCw className={cn("h-2.5 w-2.5", summaryLoading && "animate-spin")} />
            {summaryLoading ? "Writing…" : "Refresh"}
          </button>
        </div>
        <p className="text-xs leading-relaxed text-slate-100">
          {summaryLoading && !proseSummary
            ? "Writing a plain-English summary from this planet and its connections…"
            : proseSummary}
        </p>
      </div>

      {/* Human-friendly badges (status, date, location, link) */}
      {facts.status || facts.eventDate || facts.location || facts.url || facts.humanNotes.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {facts.status ? (
            <span className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-200">
              {facts.status}
            </span>
          ) : null}
          {facts.eventDate ? (
            <span className="rounded-full border border-sky-400/30 bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-medium text-sky-200">
              {facts.eventDate}
            </span>
          ) : null}
          {facts.location ? (
            <span className="rounded-full border border-white/15 bg-white/5 px-2.5 py-0.5 text-[11px] text-slate-200">
              {facts.location}
            </span>
          ) : null}
          {facts.url ? (
            <a
              href={facts.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-full border border-amber-300/35 bg-amber-400/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-400/25"
            >
              Open link <ExternalLink className="h-2.5 w-2.5" />
            </a>
          ) : null}
          {facts.humanNotes.map((note) => (
            <span
              key={note.label}
              className="rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-[11px] text-slate-300"
            >
              {note.label}: {note.value}
            </span>
          ))}
        </div>
      ) : null}

      {/* Compact Connected Planets preview (cap at 5 so card stays crisp & scannable) */}
      <div className="mt-3 space-y-1.5 border-t border-white/10 pt-2.5">
        <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
          <span>Connected ({related.length})</span>
          {related.length > 5 ? (
            <button
              type="button"
              onClick={onOpenDossier}
              className="text-amber-300/90 hover:underline"
            >
              +{related.length - 5} more
            </button>
          ) : null}
        </div>
        {groupedEntries.length === 0 ? (
          <p className="text-xs text-slate-400">No direct connections in this view.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {related.slice(0, 5).map((item, idx) => (
              <button
                key={`${item.node.id}-${idx}`}
                type="button"
                onClick={() => onSelectRelated(item.node)}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-left text-[11px] text-slate-100 transition hover:border-amber-300/45 hover:bg-white/10"
                title={item.relation.replace(/_/g, " ").toLowerCase()}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: item.node.color }}
                />
                <span className="truncate">{item.node.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Matching Workspace Notes preview (if any) */}
      {relatedNotes.length > 0 ? (
        <div className="mt-2.5 space-y-1 border-t border-white/10 pt-2.5">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-indigo-300">
            <BookOpen className="h-3 w-3" />
            Workspace Notes ({relatedNotes.length})
          </div>
          {relatedNotes.slice(0, 2).map((doc) => (
            <button
              key={doc.documentId}
              type="button"
              onClick={onOpenDossier}
              className="block w-full truncate rounded-md border border-indigo-400/20 bg-indigo-500/10 px-2.5 py-1 text-left text-[11px] text-indigo-100 transition hover:bg-indigo-500/20"
            >
              {doc.title}
            </button>
          ))}
        </div>
      ) : null}

      {/* Open Full Dossier button (Orbitgraph style) */}
      <button
        type="button"
        onClick={onOpenDossier}
        className="mt-3 w-full rounded-xl border border-amber-300/35 bg-amber-400/12 px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-amber-200 transition hover:bg-amber-400/22"
      >
        Open full dossier ↗
      </button>

      {/* Collapsed Technical Details (hidden by default!) */}
      <div className="mt-3 border-t border-white/10 pt-2">
        <button
          type="button"
          onClick={() => setShowTech((v) => !v)}
          className="text-[10px] text-slate-500 transition hover:text-slate-300"
        >
          {showTech ? "Hide technical fields" : "Show technical fields"}
        </button>
        {showTech ? (
          <div className="mt-2 space-y-1 rounded-lg bg-black/35 p-2 font-mono text-[10px] text-slate-400">
            {Object.entries(node.properties).map(([k, v]) => (
              <div key={k} className="break-all">
                <span className="text-slate-500">{k}:</span>{" "}
                <span>{typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—")}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
