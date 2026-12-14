import { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  ExternalLink,
  GitBranch,
  Pin,
  PlusCircle,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { UniverseNode } from "@/lib/graph-universe";
import type { RelatedPlanetLink } from "./PlanetSummaryCard";
import { cn } from "@/lib/utils";

export interface RelatedWorkspaceNote {
  documentId: string;
  title: string;
  collection: string;
  snippet: string;
}

interface PlanetDossierDrawerProps {
  node: UniverseNode;
  proseSummary: string | null;
  summaryLoading: boolean;
  summaryModel?: string | null;
  related: RelatedPlanetLink[];
  twoHopPaths: string[];
  relatedNotes: RelatedWorkspaceNote[];
  isPinned: boolean;
  expanding: boolean;
  onTogglePin: () => void;
  onExpandFromDb: () => void;
  onSelectRelated: (node: UniverseNode) => void;
  onRefreshSummary: () => void;
  onClose: () => void;
}

type DossierTab = "overview" | "connections" | "notes";

const TECH_KEYS = new Set([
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
]);

function humanize(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
}

/**
 * Full-height slide-over Dossier Panel for inspecting rich or high-degree nodes
 * (hundreds of connections + workspace notes) without cramped floating scroll boxes.
 */
export function PlanetDossierDrawer({
  node,
  proseSummary,
  summaryLoading,
  summaryModel,
  related,
  twoHopPaths,
  relatedNotes,
  isPinned,
  expanding,
  onTogglePin,
  onExpandFromDb,
  onSelectRelated,
  onRefreshSummary,
  onClose,
}: PlanetDossierDrawerProps) {
  const [tab, setTab] = useState<DossierTab>("overview");
  const [connSearch, setConnSearch] = useState("");
  const [relFilter, setRelFilter] = useState<string>("all");
  const [showTech, setShowTech] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const relTypes = useMemo(() => {
    const set = new Set<string>();
    for (const r of related) set.add(r.relation);
    return Array.from(set).sort();
  }, [related]);

  const filteredConnections = useMemo(() => {
    const q = connSearch.trim().toLowerCase();
    return related.filter((item) => {
      if (relFilter !== "all" && item.relation !== relFilter) return false;
      if (!q) return true;
      return (
        item.node.label.toLowerCase().includes(q) ||
        item.node.type.toLowerCase().includes(q) ||
        item.relation.toLowerCase().includes(q)
      );
    });
  }, [related, connSearch, relFilter]);

  const humanEntries = useMemo(() => {
    const out: Array<{ label: string; value: string; isUrl: boolean }> = [];
    for (const [k, v] of Object.entries(node.properties)) {
      if (TECH_KEYS.has(k.toLowerCase())) continue;
      if (v === null || v === undefined) continue;
      const str = typeof v === "object" ? JSON.stringify(v) : String(v).trim();
      if (!str || str === "not_checked") continue;
      const isUrl = str.startsWith("http://") || str.startsWith("https://");
      out.push({ label: humanize(k), value: isUrl ? str : humanize(str), isUrl });
    }
    return out;
  }, [node.properties]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-end bg-black/35 p-3 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full max-h-[calc(100vh-24px)] w-full max-w-[420px] min-h-0 flex-col overflow-hidden rounded-2xl border border-indigo-300/25 bg-[#070b1e]/95 text-slate-100 shadow-2xl backdrop-blur-xl"
      >
        {/* Top Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/10 px-4 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: node.color, boxShadow: `0 0 10px ${node.color}` }}
              />
              <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-amber-300">
                {node.type}
              </span>
              <span className="text-[11px] text-slate-400">· {related.length} links</span>
            </div>
            <h2 className="mt-1 truncate text-base font-semibold leading-snug text-white">{node.label}</h2>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onTogglePin}
              className={cn(
                "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition",
                isPinned
                  ? "border-amber-300/60 bg-amber-400/20 text-amber-200"
                  : "border-white/15 bg-white/5 text-slate-200 hover:border-amber-300/40",
              )}
            >
              <Pin className="h-3 w-3" />
              {isPinned ? "Pinned" : "Pin"}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close dossier"
              className="rounded-lg border border-white/15 p-1.5 text-slate-400 transition hover:border-white/30 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Tab Bar */}
        <div className="flex shrink-0 items-center gap-1 border-b border-white/10 px-4 py-2">
          {(
            [
              { id: "overview", label: "Overview", icon: Sparkles },
              { id: "connections", label: `Connections (${related.length})`, icon: GitBranch },
              { id: "notes", label: `Notes & Docs (${relatedNotes.length})`, icon: BookOpen },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition",
                  active
                    ? "bg-indigo-500/25 text-white ring-1 ring-indigo-400/40"
                    : "text-slate-400 hover:bg-white/5 hover:text-slate-200",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Scrollable Tab Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
          {tab === "overview" ? (
            <>
              <div className="rounded-xl border border-indigo-400/25 bg-indigo-950/35 p-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-indigo-300">
                    <Sparkles className="h-3.5 w-3.5 text-amber-300" />
                    Automated Prose Summary
                  </span>
                  <button
                    type="button"
                    onClick={onRefreshSummary}
                    disabled={summaryLoading}
                    className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-indigo-200"
                    title={summaryModel ? `Written by ${summaryModel}` : "Refresh summary"}
                  >
                    <RefreshCw className={cn("h-3 w-3", summaryLoading && "animate-spin")} />
                    {summaryLoading ? "Writing…" : "Refresh"}
                  </button>
                </div>
                <p className="text-sm leading-relaxed text-slate-100">
                  {proseSummary || "Generating summary from this planet, its connections, and your saved notes…"}
                </p>
              </div>

              {humanEntries.length > 0 ? (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Key Details
                  </h4>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {humanEntries.map((entry) => (
                      <div
                        key={entry.label}
                        className="rounded-lg border border-white/10 bg-white/5 px-3 py-2.5"
                      >
                        <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                          {entry.label}
                        </div>
                        {entry.isUrl ? (
                          <a
                            href={entry.value}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-0.5 inline-flex items-center gap-1 break-all text-xs font-medium text-amber-300 hover:underline"
                          >
                            {entry.value} <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        ) : (
                          <div className="mt-0.5 break-words text-xs text-slate-100">{entry.value}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {twoHopPaths.length > 0 ? (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    2-Hop Reach & Bridges
                  </h4>
                  <ul className="space-y-1.5 rounded-xl border border-white/10 bg-white/5 p-3.5">
                    {twoHopPaths.map((p, idx) => (
                      <li key={idx} className="text-xs leading-relaxed text-slate-200">
                        <span className="mr-1.5 text-amber-300">✦</span>
                        {p}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="border-t border-white/10 pt-3">
                <button
                  type="button"
                  onClick={() => setShowTech((v) => !v)}
                  className="text-xs text-slate-500 hover:text-slate-300"
                >
                  {showTech ? "Hide technical fields" : "Show technical fields"}
                </button>
                {showTech ? (
                  <pre className="mt-2 overflow-x-auto rounded-lg bg-black/40 p-3 font-mono text-[11px] text-slate-400">
                    {JSON.stringify(node.properties, null, 2)}
                  </pre>
                ) : null}
              </div>
            </>
          ) : tab === "connections" ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="text"
                    value={connSearch}
                    onChange={(e) => setConnSearch(e.target.value)}
                    placeholder="Filter connections…"
                    className="w-full rounded-lg border border-white/15 bg-white/5 py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-400 focus:border-indigo-400/50 focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={onExpandFromDb}
                  disabled={expanding}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/40 bg-amber-400/15 px-3 py-1.5 text-xs font-medium text-amber-200 transition hover:bg-amber-400/25 disabled:opacity-50"
                >
                  <PlusCircle className={cn("h-3.5 w-3.5", expanding && "animate-spin")} />
                  {expanding ? "Expanding…" : "Expand from DB (+1 Hop)"}
                </button>
              </div>

              {relTypes.length > 1 ? (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setRelFilter("all")}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-[11px]",
                      relFilter === "all"
                        ? "border-indigo-400/60 bg-indigo-500/20 text-white"
                        : "border-white/10 text-slate-400 hover:text-slate-200",
                    )}
                  >
                    All ({related.length})
                  </button>
                  {relTypes.map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setRelFilter(r)}
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] capitalize",
                        relFilter === r
                          ? "border-indigo-400/60 bg-indigo-500/20 text-white"
                          : "border-white/10 text-slate-400 hover:text-slate-200",
                      )}
                    >
                      {r.replace(/_/g, " ").toLowerCase()}
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="space-y-1.5">
                {filteredConnections.length === 0 ? (
                  <p className="text-xs text-slate-400">No matching connections.</p>
                ) : (
                  filteredConnections.map((item, idx) => (
                    <button
                      key={`${item.node.id}-${item.relation}-${idx}`}
                      type="button"
                      onClick={() => {
                        onSelectRelated(item.node);
                        onClose();
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/5 px-3 py-2.5 text-left transition hover:border-amber-300/45 hover:bg-white/10"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: item.node.color }}
                        />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-white">{item.node.label}</div>
                          <div className="text-[10px] text-slate-400">{item.node.type}</div>
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full border border-white/10 bg-black/30 px-2 py-0.5 text-[10px] text-slate-300">
                        {item.relation.replace(/_/g, " ").toLowerCase()}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {relatedNotes.length === 0 ? (
                <div className="rounded-xl border border-white/10 bg-white/5 p-5 text-center">
                  <p className="text-xs text-slate-300">
                    No saved workspace notes or documents mention <strong>{node.label}</strong> yet.
                  </p>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Any document uploaded to this workspace that mentions this planet will automatically appear here and enrich its summary.
                  </p>
                </div>
              ) : (
                relatedNotes.map((doc) => (
                  <div
                    key={doc.documentId}
                    className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-xs font-semibold text-white">{doc.title}</h4>
                      <span className="shrink-0 rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] text-indigo-200">
                        {doc.collection}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-slate-300 whitespace-pre-wrap">
                      {doc.snippet}…
                    </p>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
