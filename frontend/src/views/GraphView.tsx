import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel, StatusPill } from "@/components/portal/Panel";
import { StatTile } from "@/components/portal/StatTile";
import { EmptyState, ErrorState } from "@/components/portal/EmptyState";
import { UniverseCanvas, type UniverseCanvasHandle } from "@/components/graph/UniverseCanvas";
import { api, errorMessage } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { extractVisualGraphFromRows } from "@/lib/graph-layout";
import {
  buildNodeStory,
  computeUniverseLayout,
  type GraphViewMode,
  type UniverseNode,
} from "@/lib/graph-universe";
import { cn } from "@/lib/utils";
import { toast } from "@/utils/toast";
import {
  ArrowLeft,
  Compass,
  Database,
  Eye,
  EyeOff,
  GitBranch,
  Globe2,
  Layers,
  Maximize2,
  Minimize2,
  Orbit,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Waypoints,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

interface GraphHealthResponse {
  workspaceId: string;
  engine: string;
  configured: boolean;
  stale: boolean;
  liveWatermark: string | null;
  namespaceCount: number;
  namespaces: string[];
}

interface GraphSchemaType {
  name: string;
  records: number;
  properties: Array<{ name: string; type: string }>;
}

interface GraphSchemaResponse {
  workspaceId: string;
  namespace: string;
  provisioned: boolean;
  vertexTypes: GraphSchemaType[];
  edgeTypes: GraphSchemaType[];
  indexes: Array<{ name: string; typeName: string; properties: string[]; unique: boolean }>;
}

interface GraphQueryResponse {
  workspaceId: string;
  namespace: string;
  language: "cypher" | "sql" | "gremlin";
  rows: Array<Record<string, unknown>>;
  metadata: string[];
}

interface GraphSummaryResponse {
  workspaceId: string;
  namespace: string;
  fingerprint: string;
  overview: string;
  galaxies: Array<{
    id: string;
    name: string;
    summary: string;
    highlights: string[];
  }>;
  model: string;
  updatedAt: string;
  cached: boolean;
}

const DEFAULT_EDGE_QUERY = "MATCH (a)-[r]->(b) RETURN a, type(r) AS rel, b LIMIT 220";
const DEFAULT_NODE_QUERY = "MATCH (n) RETURN n LIMIT 220";

const QUERY_PRESETS: Array<{ label: string; language: "cypher" | "sql"; query: string }> = [
  { label: "Connected universe", language: "cypher", query: DEFAULT_EDGE_QUERY },
  { label: "Sample vertices", language: "cypher", query: DEFAULT_NODE_QUERY },
  { label: "Counts by type", language: "cypher", query: "MATCH (n) RETURN labels(n) AS type, count(n) AS count LIMIT 50" },
];

const VIEW_MODES: Array<{ id: GraphViewMode; label: string; icon: typeof Sparkles; hint: string }> = [
  { id: "universe", label: "Universe", icon: Sparkles, hint: "Glowing 2D galaxies & constellations" },
  { id: "orbit3d", label: "3D Orbit", icon: Globe2, hint: "Drag to rotate in 3D starfield" },
  { id: "skilltree", label: "Skill Tree", icon: Waypoints, hint: "Branching paths across galaxies" },
  { id: "rings", label: "Orbit Rings", icon: Orbit, hint: "Concentric rings around selected star" },
];

export function GraphView({ workspaceId, role }: { workspaceId: string; role?: string }) {
  const [selectedNs, setSelectedNs] = useState<string>("default");
  const [language, setLanguage] = useState<"cypher" | "sql" | "gremlin">("cypher");
  const [queryText, setQueryText] = useState<string>(DEFAULT_EDGE_QUERY);
  const [searchTerm, setSearchTerm] = useState<string>("");

  // Multi-select filters (empty set = all active)
  const [excludedTypes, setExcludedTypes] = useState<Set<string>>(() => new Set());
  const [excludedRels, setExcludedRels] = useState<Set<string>>(() => new Set());

  // Universe view & interaction states
  const [viewMode, setViewMode] = useState<GraphViewMode>("universe");
  const [showNebula, setShowNebula] = useState<boolean>(true);
  const [focusHops, setFocusHops] = useState<0 | 1 | 2>(0);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedGalaxyId, setSelectedGalaxyId] = useState<string | null>(null);
  const [collapsedGalaxies, setCollapsedGalaxies] = useState<Set<string>>(() => new Set());
  const [showRawProperties, setShowRawProperties] = useState<boolean>(true);

  const [customRows, setCustomRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [customError, setCustomError] = useState<string | null>(null);
  const canvasRef = useRef<UniverseCanvasHandle | null>(null);

  const healthQuery = useQuery({
    queryKey: ["graph-health", workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: () => api.get<GraphHealthResponse>(`/api/graph/health?workspaceId=${encodeURIComponent(workspaceId)}`),
  });

  const namespaces = useMemo(() => healthQuery.data?.namespaces ?? [], [healthQuery.data?.namespaces]);

  useEffect(() => {
    if (namespaces.length === 0) return;
    if (!namespaces.includes(selectedNs)) {
      setSelectedNs(namespaces[0]!);
    }
  }, [namespaces, selectedNs]);

  useEffect(() => {
    setCustomRows(null);
    setCustomError(null);
    setSelectedNodeId(null);
    setSelectedGalaxyId(null);
    setExcludedTypes(new Set());
    setExcludedRels(new Set());
    setCollapsedGalaxies(new Set());
    setFocusHops(0);
  }, [workspaceId, selectedNs]);

  const configured = healthQuery.data?.configured ?? false;

  const schemaQuery = useQuery({
    queryKey: ["graph-schema", workspaceId, selectedNs],
    enabled: Boolean(workspaceId && configured && selectedNs),
    queryFn: () =>
      api.get<GraphSchemaResponse>(
        `/api/graph/schema?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(selectedNs)}`,
      ),
  });

  const sampleQuery = useQuery({
    queryKey: ["graph-sample", workspaceId, selectedNs],
    enabled: Boolean(workspaceId && configured && selectedNs && schemaQuery.data?.provisioned),
    queryFn: async () => {
      const edgeRes = await api.post<GraphQueryResponse>("/api/graph/query", {
        workspaceId,
        namespace: selectedNs,
        language: "cypher",
        query: DEFAULT_EDGE_QUERY,
      });
      if (edgeRes.rows.length > 0) return edgeRes;
      return api.post<GraphQueryResponse>("/api/graph/query", {
        workspaceId,
        namespace: selectedNs,
        language: "cypher",
        query: DEFAULT_NODE_QUERY,
      });
    },
  });

  const runQueryMutation = useMutation({
    mutationFn: () =>
      api.post<GraphQueryResponse>("/api/graph/query", {
        workspaceId,
        namespace: selectedNs,
        language,
        query: queryText.trim(),
      }),
    onSuccess: (res) => {
      setCustomError(null);
      setCustomRows(res.rows);
      setSelectedNodeId(null);
      setSelectedGalaxyId(null);
    },
    onError: (err) => {
      setCustomError(errorMessage(err));
    },
  });

  const rebuildLedgerMutation = useMutation({
    mutationFn: () => api.post("/api/graph/project", { workspaceId }),
    onSuccess: () => {
      toast.success("Ledger graph projection rebuilt");
      void healthQuery.refetch();
      void schemaQuery.refetch();
      void sampleQuery.refetch();
    },
    onError: (err) => {
      toast.error(errorMessage(err));
    },
  });

  const activeRows = useMemo(
    () => customRows ?? sampleQuery.data?.rows ?? [],
    [customRows, sampleQuery.data?.rows],
  );
  const rawVisualGraph = useMemo(() => extractVisualGraphFromRows(activeRows, 220), [activeRows]);

  const allVertexTypes = useMemo(() => {
    const set = new Set<string>();
    for (const node of rawVisualGraph.nodes) set.add(node.type);
    return Array.from(set).sort();
  }, [rawVisualGraph.nodes]);

  const allRelTypes = useMemo(() => {
    const set = new Set<string>();
    for (const edge of rawVisualGraph.edges) set.add(edge.label);
    return Array.from(set).sort();
  }, [rawVisualGraph.edges]);

  // Apply search, category filters, and relationship filters
  const filteredBase = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const keptNodes = rawVisualGraph.nodes
      .filter((n) => !excludedTypes.has(n.type))
      .filter((n) => {
        if (!q) return true;
        if (n.label.toLowerCase().includes(q) || n.type.toLowerCase().includes(q)) return true;
        return JSON.stringify(n.properties).toLowerCase().includes(q);
      });
    const keptIds = new Set(keptNodes.map((n) => n.id));
    const keptEdges = rawVisualGraph.edges.filter(
      (e) => keptIds.has(e.source) && keptIds.has(e.target) && !excludedRels.has(e.label),
    );
    return { nodes: keptNodes, edges: keptEdges };
  }, [rawVisualGraph.nodes, rawVisualGraph.edges, excludedTypes, excludedRels, searchTerm]);

  // Compute full multi-view Universe + Galaxies layout
  const universe = useMemo(
    () => computeUniverseLayout(filteredBase.nodes, filteredBase.edges, viewMode, selectedNodeId),
    [filteredBase.nodes, filteredBase.edges, viewMode, selectedNodeId],
  );

  const nodeMap = useMemo(
    () => new Map<string, UniverseNode>(universe.nodes.map((n) => [n.id, n])),
    [universe.nodes],
  );
  const selectedNode = selectedNodeId ? nodeMap.get(selectedNodeId) ?? null : null;

  // Compute a deterministic fingerprint for the current namespace graph so the
  // Living Universe Brief loads instantly from cache and auto-updates on changes
  const totalVertices = (schemaQuery.data?.vertexTypes ?? []).reduce((sum, t) => sum + (t.records || 0), 0);
  const totalEdges = (schemaQuery.data?.edgeTypes ?? []).reduce((sum, t) => sum + (t.records || 0), 0);
  const schemaTypeCount = (schemaQuery.data?.vertexTypes.length ?? 0) + (schemaQuery.data?.edgeTypes.length ?? 0);

  const summaryPayload = useMemo(() => {
    if (universe.nodes.length === 0) return null;
    const galInputs = universe.galaxies.slice(0, 10).map((g) => {
      const sampleLabels = g.nodeIds
        .slice(0, 6)
        .map((id) => nodeMap.get(id)?.label)
        .filter((x): x is string => Boolean(x));
      const relCounts = new Map<string, number>();
      for (const e of universe.edges) {
        if (g.nodeIds.includes(e.source) || g.nodeIds.includes(e.target)) {
          relCounts.set(e.label, (relCounts.get(e.label) ?? 0) + 1);
        }
      }
      const topRelations = Array.from(relCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([r]) => r);
      return {
        id: g.id,
        name: g.name,
        dominantType: g.dominantType,
        nodeCount: g.nodeIds.length,
        sampleLabels,
        topRelations,
        fallbackSummary: g.summary,
        highlights: g.highlights,
      };
    });

    const fingerprint = [
      selectedNs,
      totalVertices || universe.nodes.length,
      totalEdges || universe.edges.length,
      galInputs.map((g) => `${g.name}:${g.nodeCount}`).join("|"),
    ]
      .join("::")
      .slice(0, 120);

    return {
      workspaceId,
      namespace: selectedNs,
      fingerprint,
      totalVertices: totalVertices || universe.nodes.length,
      totalEdges: totalEdges || universe.edges.length,
      galaxies: galInputs,
    };
  }, [workspaceId, selectedNs, totalVertices, totalEdges, universe.nodes.length, universe.edges, universe.galaxies, nodeMap]);

  const summaryQuery = useQuery({
    queryKey: ["graph-summary", workspaceId, selectedNs, summaryPayload?.fingerprint],
    enabled: Boolean(summaryPayload && configured),
    staleTime: 60_000,
    queryFn: () => api.post<GraphSummaryResponse>("/api/graph/summary", summaryPayload!),
  });

  const refreshSummaryMutation = useMutation({
    mutationFn: () =>
      api.post<GraphSummaryResponse>("/api/graph/summary", {
        ...summaryPayload!,
        forceRefresh: true,
      }),
    onSuccess: () => {
      toast.success("Graph brief refreshed");
      void summaryQuery.refetch();
    },
    onError: (err) => {
      toast.error(errorMessage(err));
    },
  });

  const galaxySummaryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of summaryQuery.data?.galaxies ?? []) {
      map.set(g.id, g.summary);
    }
    return map;
  }, [summaryQuery.data?.galaxies]);

  // Grouped connections for the selected star
  const selectedConnections = useMemo(() => {
    if (!selectedNode) return [];
    const groups = new Map<string, Array<{ rel: string; direction: "out" | "in"; other: UniverseNode }>>();
    for (const e of universe.edges) {
      if (e.source === selectedNode.id) {
        const other = nodeMap.get(e.target);
        if (!other) continue;
        const key = e.label.replace(/_/g, " ");
        const arr = groups.get(key) ?? [];
        arr.push({ rel: e.label, direction: "out", other });
        groups.set(key, arr);
      } else if (e.target === selectedNode.id) {
        const other = nodeMap.get(e.source);
        if (!other) continue;
        const key = e.label.replace(/_/g, " ");
        const arr = groups.get(key) ?? [];
        arr.push({ rel: e.label, direction: "in", other });
        groups.set(key, arr);
      }
    }
    return Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length);
  }, [selectedNode, universe.edges, nodeMap]);

  const canProject = role === "owner" || role === "admin" || role === "operator";
  const refreshing = healthQuery.isFetching || schemaQuery.isFetching || sampleQuery.isFetching;

  function refreshAll() {
    setCustomRows(null);
    setCustomError(null);
    void healthQuery.refetch();
    void schemaQuery.refetch();
    void sampleQuery.refetch();
  }

  function toggleTypeFilter(type: string) {
    setExcludedTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else if (allVertexTypes.length - next.size > 1) next.add(type);
      return next;
    });
  }

  function toggleRelFilter(rel: string) {
    setExcludedRels((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  }

  function toggleCollapseGalaxy(galaxyId: string) {
    setCollapsedGalaxies((prev) => {
      const next = new Set(prev);
      if (next.has(galaxyId)) next.delete(galaxyId);
      else next.add(galaxyId);
      return next;
    });
  }

  function jumpToStar(node: UniverseNode) {
    setSelectedNodeId(node.id);
    setSelectedGalaxyId(null);
    setCollapsedGalaxies((prev) => {
      if (!prev.has(node.galaxyId)) return prev;
      const next = new Set(prev);
      next.delete(node.galaxyId);
      return next;
    });
    canvasRef.current?.flyTo(node.x, node.y, 1.35);
  }

  return (
    <div data-testid="view-graph" className="animate-fade-rise space-y-6">
      {/* Engine status & namespace switcher strip */}
      <div className="panel flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/12 text-primary ring-1 ring-primary/30">
            <Sparkles className="h-4 w-4" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <p className="font-display text-sm font-semibold">Octo Universe · Graph Explorer</p>
              <StatusPill tone={configured ? "success" : "warning"} dot>
                {healthQuery.isPending ? "checking" : configured ? "connected" : "not configured"}
              </StatusPill>
              {selectedNs === "ledger" && healthQuery.data ? (
                <StatusPill tone={healthQuery.data.stale ? "warning" : "info"}>
                  {healthQuery.data.stale ? "ledger stale" : "ledger synced"}
                </StatusPill>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              Explore workspaces as glowing galaxies, 3D starfields, branching skill trees, or concentric orbit rings with living briefs.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedNs === "ledger" && canProject && configured ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => rebuildLedgerMutation.mutate()}
              disabled={rebuildLedgerMutation.isPending}
              className="gap-2"
            >
              <GitBranch className="h-3.5 w-3.5" />
              {rebuildLedgerMutation.isPending ? "Rebuilding…" : "Rebuild ledger"}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" onClick={refreshAll} disabled={refreshing} className="gap-2">
            <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} /> Refresh
          </Button>
        </div>
      </div>

      {healthQuery.isError ? (
        <Panel>
          <ErrorState
            title="Could not reach the graph service"
            detail={errorMessage(healthQuery.error)}
            onRetry={() => void healthQuery.refetch()}
          />
        </Panel>
      ) : !healthQuery.isPending && !configured ? (
        <Panel>
          <EmptyState
            title="Graph engine is not enabled on this server"
            description="ArcadeDB becomes available here once OCTO_GRAPH_URL is configured on the server."
          />
        </Panel>
      ) : (
        <>
          {/* Namespace selector */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="eyebrow mr-1">Namespace</span>
            {(namespaces.length > 0 ? namespaces : ["default"]).map((ns) => (
              <button
                key={ns}
                type="button"
                onClick={() => setSelectedNs(ns)}
                className={cn(
                  "rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                  selectedNs === ns
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-muted-foreground hover:text-foreground",
                )}
              >
                {ns}
              </button>
            ))}
          </div>

          {/* KPI stats */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile
              label="Galaxies"
              value={formatCount(universe.galaxies.length)}
              tone="primary"
              icon={<Sparkles className="h-4 w-4" />}
              detail={`Auto-grouped themes in "${selectedNs}"`}
            />
            <StatTile
              label="Stars (Vertices)"
              value={schemaQuery.data?.provisioned ? formatCount(totalVertices) : "0"}
              tone="info"
              icon={<Database className="h-4 w-4" />}
              detail={`Showing ${formatCount(universe.nodes.length)} visible stars`}
            />
            <StatTile
              label="Threads (Edges)"
              value={schemaQuery.data?.provisioned ? formatCount(totalEdges) : "0"}
              tone="default"
              icon={<GitBranch className="h-4 w-4" />}
              detail={`Directed links in "${selectedNs}"`}
            />
            <StatTile
              label="Schema types"
              value={schemaQuery.data?.provisioned ? formatCount(schemaTypeCount) : "0"}
              tone="default"
              icon={<Layers className="h-4 w-4" />}
              detail={`${schemaQuery.data?.vertexTypes.length ?? 0} star · ${schemaQuery.data?.edgeTypes.length ?? 0} link types`}
            />
          </div>

          {/* Interactive Universe Canvas + Living Summary / Star Reader */}
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
            <Panel
              eyebrow={`Interactive universe · ${selectedNs}`}
              title="Constellation Explorer"
              action={
                <div className="flex flex-wrap items-center gap-1.5">
                  {/* View Mode Switcher */}
                  <div className="mr-1 flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5">
                    {VIEW_MODES.map((m) => {
                      const Icon = m.icon;
                      const active = viewMode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          title={m.hint}
                          onClick={() => setViewMode(m.id)}
                          className={cn(
                            "flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
                            active
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <Icon className="h-3 w-3" />
                          <span className="hidden sm:inline">{m.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <Button
                    size="sm"
                    variant={showNebula ? "secondary" : "ghost"}
                    onClick={() => setShowNebula((v) => !v)}
                    className="h-7 px-2 text-[11px]"
                    title="Toggle glowing galaxy nebula clouds"
                  >
                    {showNebula ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => canvasRef.current?.zoomBy(1.22)}
                    aria-label="Zoom in"
                    className="h-7 w-7 p-0"
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => canvasRef.current?.zoomBy(0.82)}
                    aria-label="Zoom out"
                    className="h-7 w-7 p-0"
                  >
                    <ZoomOut className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSelectedNodeId(null);
                      setSelectedGalaxyId(null);
                      setFocusHops(0);
                      setCollapsedGalaxies(new Set());
                      setExcludedTypes(new Set());
                      setExcludedRels(new Set());
                      setSearchTerm("");
                      canvasRef.current?.resetCamera();
                    }}
                    aria-label="Reset view"
                    className="h-7 w-7 p-0"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </Button>
                </div>
              }
            >
              {/* Search & Multi-Filter Strip */}
              <div className="space-y-2 border-b border-border/70 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[200px] flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      placeholder="Search stars by name, category, or saved note…"
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setExcludedTypes(new Set())}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
                        excludedTypes.size === 0
                          ? "border-primary/50 bg-primary/15 text-primary"
                          : "border-border text-muted-foreground hover:text-foreground",
                      )}
                    >
                      All ({rawVisualGraph.nodes.length})
                    </button>
                    {allVertexTypes.map((type) => {
                      const active = !excludedTypes.has(type);
                      const col = universe.typeColors[type] ?? "#818cf8";
                      return (
                        <button
                          key={type}
                          type="button"
                          onClick={() => toggleTypeFilter(type)}
                          className={cn(
                            "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                            active
                              ? "border-border bg-muted/60 text-foreground"
                              : "border-transparent text-muted-foreground/50 line-through hover:text-muted-foreground",
                          )}
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: col,
                              boxShadow: active ? `0 0 8px ${col}` : "none",
                              opacity: active ? 1 : 0.3,
                            }}
                          />
                          {type}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Optional Relationship Filter Row */}
                {allRelTypes.length > 1 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    <span className="mr-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                      Links:
                    </span>
                    {allRelTypes.slice(0, 10).map((rel) => {
                      const active = !excludedRels.has(rel);
                      return (
                        <button
                          key={rel}
                          type="button"
                          onClick={() => toggleRelFilter(rel)}
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                            active
                              ? "bg-muted/70 text-foreground/90"
                              : "text-muted-foreground/45 line-through hover:text-muted-foreground",
                          )}
                        >
                          {rel.replace(/_/g, " ").toLowerCase()}
                        </button>
                      );
                    })}
                    {excludedRels.size > 0 ? (
                      <button
                        type="button"
                        onClick={() => setExcludedRels(new Set())}
                        className="ml-1 text-[10px] text-primary hover:underline"
                      >
                        Show all
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {!schemaQuery.data?.provisioned && !schemaQuery.isPending ? (
                <EmptyState
                  title={`No graph data in "${selectedNs}" yet`}
                  description="Write nodes and edges into this namespace using the graph API or MCP tools, or project the epistemic ledger to explore it here."
                />
              ) : universe.nodes.length === 0 ? (
                <EmptyState
                  title={sampleQuery.isPending ? "Loading universe…" : "No matching stars"}
                  description={
                    sampleQuery.isPending
                      ? "Mapping vertices, relationships, and galaxies from ArcadeDB."
                      : "Try clearing a filter or running a custom read-only query below."
                  }
                />
              ) : (
                <div className="relative h-[560px] w-full overflow-hidden bg-[#050814]">
                  <UniverseCanvas
                    ref={canvasRef}
                    nodes={universe.nodes}
                    edges={universe.edges}
                    galaxies={universe.galaxies}
                    viewMode={viewMode}
                    showNebula={showNebula}
                    focusHops={focusHops}
                    selectedNodeId={selectedNodeId}
                    selectedGalaxyId={selectedGalaxyId}
                    collapsedGalaxies={collapsedGalaxies}
                    onSelectNode={(id) => {
                      setSelectedNodeId(id);
                      if (id) setSelectedGalaxyId(null);
                    }}
                    onSelectGalaxy={(gid) => setSelectedGalaxyId(gid)}
                    onToggleCollapseGalaxy={toggleCollapseGalaxy}
                  />

                  {/* Subtle bottom-left interaction guide */}
                  <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-lg border border-indigo-400/20 bg-slate-950/75 px-3 py-1.5 text-[11px] text-slate-300 backdrop-blur-md">
                    <Compass className="h-3.5 w-3.5 text-indigo-400" />
                    <span>
                      {viewMode === "orbit3d"
                        ? "Drag to orbit 3D · Scroll to zoom · Click any star"
                        : "Drag to pan · Scroll to zoom · Click any star or galaxy orb"}
                    </span>
                  </div>
                </div>
              )}
            </Panel>

            {/* Right-hand Living Brief & Star Story Reader */}
            <div className="space-y-6">
              <Panel
                eyebrow={selectedNode ? "Star Inspector" : "Living Universe Brief"}
                title={selectedNode ? selectedNode.label : `What "${selectedNs}" Is About`}
                action={
                  selectedNode ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 px-2 text-xs"
                      onClick={() => {
                        setSelectedNodeId(null);
                        setFocusHops(0);
                      }}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" /> Brief
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 px-2 text-xs"
                      disabled={!summaryPayload || refreshSummaryMutation.isPending}
                      onClick={() => refreshSummaryMutation.mutate()}
                      title="Refresh living summary"
                    >
                      <RefreshCw className={cn("h-3 w-3", refreshSummaryMutation.isPending && "animate-spin")} />
                      Refresh
                    </Button>
                  )
                }
              >
                <div className="max-h-[560px] space-y-4 overflow-y-auto p-4">
                  {selectedNode ? (
                    <>
                      {/* Star header & category badge */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                          style={{
                            color: selectedNode.color,
                            borderColor: `${selectedNode.color}55`,
                            backgroundColor: `${selectedNode.color}18`,
                          }}
                        >
                          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: selectedNode.color }} />
                          {selectedNode.type}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {selectedNode.degree} {selectedNode.degree === 1 ? "connection" : "connections"}
                        </span>
                      </div>

                      {/* Instant plain-English story */}
                      <div className="rounded-lg border border-border/80 bg-muted/35 p-3">
                        <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-primary">
                          Story & Context
                        </p>
                        <p className="text-xs leading-relaxed text-foreground">
                          {buildNodeStory(selectedNode, universe.edges, nodeMap)}
                        </p>
                      </div>

                      {/* Focus & Orbit Quick Actions */}
                      <div className="grid grid-cols-2 gap-2">
                        <Button
                          size="sm"
                          variant={focusHops > 0 ? "default" : "outline"}
                          className="h-8 text-xs"
                          onClick={() => setFocusHops((h) => (h === 0 ? 1 : h === 1 ? 2 : 0))}
                        >
                          {focusHops === 0 ? "Focus 1-Hop" : focusHops === 1 ? "1-Hop (Tap for 2)" : "2-Hop Focus"}
                        </Button>
                        <Button
                          size="sm"
                          variant={viewMode === "rings" ? "default" : "outline"}
                          className="h-8 gap-1.5 text-xs"
                          onClick={() => {
                            setViewMode(viewMode === "rings" ? "universe" : "rings");
                            canvasRef.current?.flyTo(0, 0, 1);
                          }}
                        >
                          <Orbit className="h-3.5 w-3.5" />
                          {viewMode === "rings" ? "Back to Universe" : "Orbit Rings"}
                        </Button>
                      </div>

                      {/* Grouped Clickable Connections */}
                      <div className="space-y-2.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Connections ({selectedConnections.reduce((acc, [, arr]) => acc + arr.length, 0)})
                        </p>
                        {selectedConnections.length === 0 ? (
                          <p className="text-xs text-muted-foreground">No visible links in the current filter.</p>
                        ) : (
                          selectedConnections.map(([relLabel, items]) => (
                            <div key={relLabel} className="space-y-1">
                              <p className="text-[11px] font-medium capitalize text-muted-foreground">
                                {relLabel.toLowerCase()} ({items.length})
                              </p>
                              <div className="space-y-1">
                                {items.slice(0, 12).map((item, idx) => (
                                  <button
                                    key={`${item.other.id}-${idx}`}
                                    type="button"
                                    onClick={() => jumpToStar(item.other)}
                                    className="flex w-full items-center justify-between gap-2 rounded-md border border-border/60 bg-card/70 px-2.5 py-1.5 text-left transition-colors hover:border-primary/40 hover:bg-muted/60"
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <span
                                        className="h-2 w-2 shrink-0 rounded-full"
                                        style={{ backgroundColor: item.other.color }}
                                      />
                                      <span className="truncate text-xs font-medium text-foreground">
                                        {item.other.label}
                                      </span>
                                    </span>
                                    <span className="shrink-0 text-[10px] text-muted-foreground">
                                      {item.other.type}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          ))
                        )}
                      </div>

                      {/* Expandable Actual Saved Properties */}
                      <div className="space-y-1.5 border-t border-border/60 pt-3">
                        <button
                          type="button"
                          onClick={() => setShowRawProperties((v) => !v)}
                          className="flex w-full items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                        >
                          <span>Saved Facts ({Object.keys(selectedNode.properties).length})</span>
                          <span>{showRawProperties ? "Hide" : "Show"}</span>
                        </button>
                        {showRawProperties ? (
                          <div className="space-y-1.5 rounded-md border border-border bg-muted/35 p-3 text-xs">
                            {Object.entries(selectedNode.properties).map(([key, val]) => (
                              <div
                                key={key}
                                className="flex flex-col border-b border-border/50 pb-1 last:border-b-0 last:pb-0"
                              >
                                <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                  {key}
                                </span>
                                <span className="num break-all text-foreground">
                                  {typeof val === "object" && val !== null ? JSON.stringify(val) : String(val ?? "—")}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <>
                      {/* Living Universe Brief */}
                      <div className="space-y-2 rounded-lg border border-primary/25 bg-primary/5 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-primary">
                            Self-Updating Brief
                          </span>
                          <StatusPill tone="success" dot>
                            {summaryQuery.isFetching
                              ? "updating"
                              : summaryQuery.data?.cached
                                ? "cached · synced"
                                : "fresh"}
                          </StatusPill>
                        </div>
                        <p className="text-xs leading-relaxed text-foreground">
                          {summaryQuery.data?.overview ??
                            (universe.nodes.length > 0
                              ? `Showing ${universe.nodes.length} stars and ${universe.edges.length} connections across ${universe.galaxies.length} galaxies. Click any galaxy below to zoom straight to it.`
                              : "Select a namespace with graph data to generate its living universe brief.")}
                        </p>
                      </div>

                      {/* Clickable Galaxy Cards */}
                      {universe.galaxies.length > 0 ? (
                        <div className="space-y-2">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                            Galaxies ({universe.galaxies.length}) — click to fly there
                          </p>
                          <div className="space-y-2">
                            {universe.galaxies.map((g) => {
                              const isSel = selectedGalaxyId === g.id;
                              const isCollapsed = collapsedGalaxies.has(g.id);
                              const summaryText = galaxySummaryMap.get(g.id) ?? g.summary;
                              return (
                                <div
                                  key={g.id}
                                  className={cn(
                                    "rounded-lg border p-3 transition-colors",
                                    isSel
                                      ? "border-primary/60 bg-primary/10"
                                      : "border-border/80 bg-card/70 hover:border-primary/35",
                                  )}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const nextSel = isSel ? null : g.id;
                                        setSelectedGalaxyId(nextSel);
                                        if (nextSel) {
                                          canvasRef.current?.flyTo(g.cx, g.cy, 1.15);
                                        }
                                      }}
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      <span
                                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                                        style={{
                                          backgroundColor: g.color,
                                          boxShadow: `0 0 10px ${g.color}`,
                                        }}
                                      />
                                      <span className="truncate text-xs font-semibold text-foreground">{g.name}</span>
                                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                        {g.nodeIds.length}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => toggleCollapseGalaxy(g.id)}
                                      title={isCollapsed ? "Expand galaxy stars" : "Collapse galaxy into orb"}
                                      className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                      {isCollapsed ? (
                                        <Maximize2 className="h-3 w-3" />
                                      ) : (
                                        <Minimize2 className="h-3 w-3" />
                                      )}
                                    </button>
                                  </div>

                                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{summaryText}</p>

                                  {isSel && g.highlights.length > 0 ? (
                                    <ul className="mt-2 space-y-1 border-t border-border/60 pt-2">
                                      {g.highlights.map((h, i) => (
                                        <li key={i} className="flex gap-1.5 text-[11px] text-foreground/90">
                                          <span style={{ color: g.color }}>✦</span>
                                          <span>{h}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </Panel>

              <Panel eyebrow={`Schema · ${selectedNs}`} title="Vertex & Edge Types">
                <div className="max-h-56 space-y-3 overflow-y-auto p-4 text-xs">
                  {schemaQuery.data?.vertexTypes.length ? (
                    <div>
                      <p className="eyebrow mb-1.5">Vertex types</p>
                      <ul className="space-y-1">
                        {schemaQuery.data.vertexTypes.map((vt) => (
                          <li key={vt.name} className="flex items-center justify-between rounded bg-muted/35 px-2.5 py-1.5">
                            <span className="flex items-center gap-2 font-medium">
                              <span
                                className="h-2 w-2 rounded-full"
                                style={{ backgroundColor: universe.typeColors[vt.name] ?? "#818cf8" }}
                              />
                              {vt.name}
                            </span>
                            <span className="num text-muted-foreground">{formatCount(vt.records)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {schemaQuery.data?.edgeTypes.length ? (
                    <div>
                      <p className="eyebrow mb-1.5">Edge types</p>
                      <ul className="space-y-1">
                        {schemaQuery.data.edgeTypes.map((et) => (
                          <li key={et.name} className="flex items-center justify-between rounded bg-muted/35 px-2.5 py-1.5">
                            <span className="font-medium">{et.name}</span>
                            <span className="num text-muted-foreground">{formatCount(et.records)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {!schemaQuery.data?.vertexTypes.length && !schemaQuery.data?.edgeTypes.length ? (
                    <p className="text-muted-foreground">No vertex or edge types defined in this namespace yet.</p>
                  ) : null}
                </div>
              </Panel>
            </div>
          </div>

          {/* Read-only query console */}
          <Panel
            eyebrow="Read-only console (_ro)"
            title="Query Graph"
            action={
              <div className="flex flex-wrap items-center gap-1.5">
                {(["cypher", "sql", "gremlin"] as const).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => setLanguage(lang)}
                    className={cn(
                      "rounded px-2 py-1 text-[11px] font-medium uppercase tracking-wider",
                      language === lang ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {lang}
                  </button>
                ))}
              </div>
            }
          >
            <div className="space-y-3 p-4">
              <div className="flex flex-wrap gap-1.5">
                {QUERY_PRESETS.map((preset) => (
                  <Button
                    key={preset.label}
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setLanguage(preset.language);
                      setQueryText(preset.query);
                    }}
                    className="h-7 text-xs"
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>

              <textarea
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                rows={3}
                spellCheck={false}
                className="num w-full rounded-md border border-border bg-background px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
                placeholder="MATCH (a)-[r]->(b) RETURN a, type(r) AS rel, b LIMIT 220"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-muted-foreground">
                  Queries execute strictly read-only against namespace <span className="font-medium text-foreground">{selectedNs}</span>.
                </p>
                <div className="flex items-center gap-2">
                  {customRows !== null ? (
                    <Button size="sm" variant="ghost" onClick={() => setCustomRows(null)}>
                      Reset to sample
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    onClick={() => runQueryMutation.mutate()}
                    disabled={runQueryMutation.isPending || !queryText.trim()}
                    className="gap-2"
                  >
                    <Play className="h-3.5 w-3.5" /> {runQueryMutation.isPending ? "Running…" : "Run query"}
                  </Button>
                </div>
              </div>

              {customError ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {customError}
                </div>
              ) : null}

              {customRows !== null ? (
                <div className="space-y-1.5">
                  <p className="eyebrow">Query rows ({customRows.length})</p>
                  <pre className="num max-h-60 overflow-auto rounded-md border border-border bg-muted/35 p-3 text-[11px]">
                    {JSON.stringify(customRows.slice(0, 50), null, 2)}
                  </pre>
                </div>
              ) : null}
            </div>
          </Panel>
        </>
      )}
    </div>
  );
}
