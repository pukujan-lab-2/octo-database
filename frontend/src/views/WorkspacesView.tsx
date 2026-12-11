import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel, StatusPill } from "@/components/portal/Panel";
import { StatTile } from "@/components/portal/StatTile";
import { EmptyState } from "@/components/portal/EmptyState";
import type { ViewId } from "@/components/portal/AppShell";
import { formatCount } from "@/lib/format";
import type { Workspace } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  ArrowRight,
  FolderOpen,
  LayoutGrid,
  List,
  Network,
  Plus,
  Search,
  Shield,
  Star,
  UserRound,
} from "lucide-react";

const PINNED_STORAGE_KEY = "octo_pinned_workspaces_v1";

type FilterTab = "all" | "pinned" | "projects" | "personal";
type LayoutMode = "grid" | "table";

function readPinnedIds(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writePinnedIds(ids: string[]) {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* ignore storage failures */
  }
}

function isPersonalOrGuestWorkspace(ws: Workspace): boolean {
  const slug = ws.slug.toLowerCase();
  const name = ws.name.toLowerCase();
  return (
    slug.startsWith("personal-") ||
    slug.startsWith("guest-") ||
    name === "personal" ||
    name.startsWith("personal (guest)")
  );
}

export function WorkspacesView({
  workspaces,
  activeWorkspaceId,
  onOpenWorkspace,
  onNewWorkspace,
}: {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  onOpenWorkspace: (workspaceId: string, targetView: ViewId) => void;
  onNewWorkspace: () => void;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<FilterTab>("all");
  const [layout, setLayout] = useState<LayoutMode>("grid");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedIds());
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  function togglePin(id: string) {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      writePinnedIds(next);
      return next;
    });
  }

  const counts = useMemo(() => {
    let projects = 0;
    let personal = 0;
    let pinned = 0;
    for (const ws of workspaces) {
      if (pinnedSet.has(ws.id)) pinned += 1;
      if (isPersonalOrGuestWorkspace(ws)) personal += 1;
      else projects += 1;
    }
    return { all: workspaces.length, pinned, projects, personal };
  }, [workspaces, pinnedSet]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workspaces
      .filter((ws) => {
        if (tab === "pinned") return pinnedSet.has(ws.id);
        if (tab === "projects") return !isPersonalOrGuestWorkspace(ws);
        if (tab === "personal") return isPersonalOrGuestWorkspace(ws);
        return true;
      })
      .filter((ws) => {
        if (!q) return true;
        return (
          ws.name.toLowerCase().includes(q) ||
          ws.slug.toLowerCase().includes(q) ||
          ws.role.toLowerCase().includes(q) ||
          (ws.description ?? "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const aPinned = pinnedSet.has(a.id) ? 1 : 0;
        const bPinned = pinnedSet.has(b.id) ? 1 : 0;
        if (aPinned !== bPinned) return bPinned - aPinned;
        return a.name.localeCompare(b.name);
      });
  }, [workspaces, tab, query, pinnedSet]);

  return (
    <div data-testid="view-workspaces" className="animate-fade-rise space-y-6">
      <div className="panel flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/12 text-primary ring-1 ring-primary/30">
            <LayoutGrid className="h-4 w-4" />
          </span>
          <div>
            <p className="font-display text-sm font-semibold">Workspace Directory</p>
            <p className="text-xs text-muted-foreground">
              Search, pin your daily projects, filter out guest sandboxes, and jump straight into any view.
            </p>
          </div>
        </div>
        <Button size="sm" onClick={onNewWorkspace} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Workspace
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile
          label="Total workspaces"
          value={formatCount(counts.all)}
          tone="primary"
          icon={<LayoutGrid className="h-4 w-4" />}
          detail={`${formatCount(counts.projects)} projects · ${formatCount(counts.personal)} personal/guest`}
        />
        <StatTile
          label="Pinned"
          value={formatCount(counts.pinned)}
          tone="info"
          icon={<Star className="h-4 w-4" />}
          detail="Starred workspaces stay pinned to the top"
        />
        <StatTile
          label="Personal & guest"
          value={formatCount(counts.personal)}
          tone="default"
          icon={<UserRound className="h-4 w-4" />}
          detail="Click Projects below to hide sandboxes"
        />
      </div>

      {/* Filter & search controls */}
      <Panel eyebrow="Browse & filter" title={`Workspaces (${filtered.length})`}>
        <div className="space-y-4 border-b border-border/70 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[240px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search workspaces by name, slug, role, or description…"
                className="pl-9"
              />
            </div>

            <div className="flex items-center gap-1 rounded-md border border-border bg-muted/35 p-1">
              {(
                [
                  { id: "all", label: `All (${counts.all})` },
                  { id: "projects", label: `Projects (${counts.projects})` },
                  { id: "pinned", label: `Pinned (${counts.pinned})` },
                  { id: "personal", label: `Personal/Guest (${counts.personal})` },
                ] as Array<{ id: FilterTab; label: string }>
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs font-medium transition-colors",
                    tab === item.id
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 rounded-md border border-border bg-muted/35 p-1">
              <button
                type="button"
                onClick={() => setLayout("grid")}
                aria-label="Card grid view"
                className={cn(
                  "rounded p-1.5 transition-colors",
                  layout === "grid" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <LayoutGrid className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setLayout("table")}
                aria-label="Compact table view"
                className={cn(
                  "rounded p-1.5 transition-colors",
                  layout === "table" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <List className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        {filtered.length === 0 ? (
          <EmptyState
            title="No matching workspaces"
            description={
              tab === "pinned"
                ? "Click the star icon on any workspace to pin your daily projects here."
                : "Try a different search term or switch back to All."
            }
            action={
              tab !== "all" || query ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setTab("all");
                    setQuery("");
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : layout === "grid" ? (
          <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((ws) => {
              const pinned = pinnedSet.has(ws.id);
              const isActive = ws.id === activeWorkspaceId;
              return (
                <div
                  key={ws.id}
                  className={cn(
                    "flex flex-col justify-between gap-3 rounded-lg border p-4 transition-colors",
                    isActive
                      ? "border-primary/60 bg-primary/5"
                      : "border-border bg-card/60 hover:border-ring/60",
                  )}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenWorkspace(ws.id, "overview")}
                        className="min-w-0 text-left"
                      >
                        <p className="truncate font-display text-sm font-semibold hover:text-primary">
                          {ws.name}
                        </p>
                        <p className="num truncate text-[11px] text-muted-foreground">/{ws.slug}</p>
                      </button>
                      <button
                        type="button"
                        onClick={() => togglePin(ws.id)}
                        aria-label={pinned ? `Unpin ${ws.name}` : `Pin ${ws.name}`}
                        className={cn(
                          "rounded p-1 transition-colors",
                          pinned ? "text-amber-400" : "text-muted-foreground/50 hover:text-foreground",
                        )}
                      >
                        <Star className={cn("h-4 w-4", pinned && "fill-current")} />
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusPill tone={ws.isOwner ? "primary" : "muted"}>{ws.role}</StatusPill>
                      {isActive ? <StatusPill tone="success" dot>active</StatusPill> : null}
                      {ws.retentionDays ? (
                        <StatusPill tone="info">{ws.retentionDays}d retention</StatusPill>
                      ) : null}
                    </div>

                    {ws.description ? (
                      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{ws.description}</p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-2.5">
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onOpenWorkspace(ws.id, "files")}
                      >
                        <FolderOpen className="mr-1 h-3.5 w-3.5" /> Files
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onOpenWorkspace(ws.id, "graph")}
                      >
                        <Network className="mr-1 h-3.5 w-3.5" /> Graph
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onOpenWorkspace(ws.id, "access")}
                      >
                        <Shield className="mr-1 h-3.5 w-3.5" /> Access
                      </Button>
                    </div>
                    <Button
                      size="sm"
                      variant={isActive ? "secondary" : "outline"}
                      className="h-7 gap-1 px-2.5 text-xs"
                      onClick={() => onOpenWorkspace(ws.id, "overview")}
                    >
                      Open <ArrowRight className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border/70 bg-muted/25 text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="w-10 px-4 py-2.5" />
                  <th className="px-3 py-2.5">Workspace</th>
                  <th className="px-3 py-2.5">Role</th>
                  <th className="px-3 py-2.5">Retention</th>
                  <th className="px-3 py-2.5">ID</th>
                  <th className="px-4 py-2.5 text-right">Jump to</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {filtered.map((ws) => {
                  const pinned = pinnedSet.has(ws.id);
                  const isActive = ws.id === activeWorkspaceId;
                  return (
                    <tr
                      key={ws.id}
                      className={cn(
                        "transition-colors hover:bg-muted/25",
                        isActive && "bg-primary/5",
                      )}
                    >
                      <td className="px-4 py-2.5">
                        <button
                          type="button"
                          onClick={() => togglePin(ws.id)}
                          aria-label={pinned ? `Unpin ${ws.name}` : `Pin ${ws.name}`}
                          className={cn(
                            "rounded p-1 transition-colors",
                            pinned ? "text-amber-400" : "text-muted-foreground/50 hover:text-foreground",
                          )}
                        >
                          <Star className={cn("h-3.5 w-3.5", pinned && "fill-current")} />
                        </button>
                      </td>
                      <td className="px-3 py-2.5">
                        <button
                          type="button"
                          onClick={() => onOpenWorkspace(ws.id, "overview")}
                          className="text-left"
                        >
                          <p className="font-medium text-foreground hover:text-primary">{ws.name}</p>
                          <p className="num text-[11px] text-muted-foreground">/{ws.slug}</p>
                        </button>
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusPill tone={ws.isOwner ? "primary" : "muted"}>{ws.role}</StatusPill>
                      </td>
                      <td className="num px-3 py-2.5 text-muted-foreground">
                        {ws.retentionDays ? `${ws.retentionDays}d` : "—"}
                      </td>
                      <td className="num px-3 py-2.5 text-muted-foreground">
                        {ws.id.slice(0, 8)}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onOpenWorkspace(ws.id, "files")}>
                            Files
                          </Button>
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onOpenWorkspace(ws.id, "graph")}>
                            Graph
                          </Button>
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onOpenWorkspace(ws.id, "access")}>
                            Access
                          </Button>
                          <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => onOpenWorkspace(ws.id, "overview")}>
                            Open
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
