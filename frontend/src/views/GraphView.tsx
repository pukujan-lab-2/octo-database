import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel, StatusPill } from "@/components/portal/Panel";
import { StatTile } from "@/components/portal/StatTile";
import { EmptyState, ErrorState } from "@/components/portal/EmptyState";
import { api, errorMessage } from "@/lib/api";
import { formatCount } from "@/lib/format";
import {
  colorForVertexType,
  extractVisualGraphFromRows,
  type VisualGraphNode,
} from "@/lib/graph-layout";
import { cn } from "@/lib/utils";
import { toast } from "@/utils/toast";
import {
  Database,
  GitBranch,
  Layers,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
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

const DEFAULT_EDGE_QUERY = "MATCH (a)-[r]->(b) RETURN a, type(r) AS rel, b LIMIT 80";
const DEFAULT_NODE_QUERY = "MATCH (n) RETURN n LIMIT 80";

const QUERY_PRESETS: Array<{ label: string; language: "cypher" | "sql"; query: string }> = [
  { label: "Connected subgraph", language: "cypher", query: DEFAULT_EDGE_QUERY },
  { label: "Sample vertices", language: "cypher", query: DEFAULT_NODE_QUERY },
  { label: "Counts by type", language: "cypher", query: "MATCH (n) RETURN labels(n) AS type, count(n) AS count LIMIT 50" },
];

export function GraphView({ workspaceId, role }: { workspaceId: string; role?: string }) {
  const [selectedNs, setSelectedNs] = useState<string>("default");
  const [language, setLanguage] = useState<"cypher" | "sql" | "gremlin">("cypher");
  const [queryText, setQueryText] = useState<string>(DEFAULT_EDGE_QUERY);
  const [searchTerm, setSearchTerm] = useState<string>("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [customRows, setCustomRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [customError, setCustomError] = useState<string | null>(null);
  const dragNodeRef = useRef<{ id: string; startX: number; startY: number; origX: number; origY: number } | null>(null);
  const panDragRef = useRef<{ startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);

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
    setDragPositions({});
    setTypeFilter("all");
    setZoom(1);
    setPan({ x: 0, y: 0 });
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
      setDragPositions({});
      setSelectedNodeId(null);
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
  const visualGraph = useMemo(() => extractVisualGraphFromRows(activeRows, 80), [activeRows]);

  const allVertexTypes = useMemo(() => {
    const set = new Set<string>();
    for (const node of visualGraph.nodes) set.add(node.type);
    return Array.from(set).sort();
  }, [visualGraph.nodes]);

  const filteredNodes = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return visualGraph.nodes
      .filter((node) => (typeFilter === "all" ? true : node.type === typeFilter))
      .filter((node) => {
        if (!q) return true;
        if (node.label.toLowerCase().includes(q) || node.type.toLowerCase().includes(q)) return true;
        return JSON.stringify(node.properties).toLowerCase().includes(q);
      })
      .map((node) => {
        const dragged = dragPositions[node.id];
        return dragged ? { ...node, x: dragged.x, y: dragged.y } : node;
      });
  }, [visualGraph.nodes, typeFilter, searchTerm, dragPositions]);

  const filteredNodeMap = useMemo(() => new Map<string, VisualGraphNode>(filteredNodes.map((n) => [n.id, n])), [filteredNodes]);

  const filteredEdges = useMemo(
    () => visualGraph.edges.filter((e) => filteredNodeMap.has(e.source) && filteredNodeMap.has(e.target)),
    [visualGraph.edges, filteredNodeMap],
  );

  const selectedNode = selectedNodeId ? filteredNodeMap.get(selectedNodeId) ?? null : null;

  const totalVertices = (schemaQuery.data?.vertexTypes ?? []).reduce((sum, t) => sum + (t.records || 0), 0);
  const totalEdges = (schemaQuery.data?.edgeTypes ?? []).reduce((sum, t) => sum + (t.records || 0), 0);
  const schemaTypeCount = (schemaQuery.data?.vertexTypes.length ?? 0) + (schemaQuery.data?.edgeTypes.length ?? 0);
  const canProject = role === "owner" || role === "admin" || role === "operator";
  const refreshing = healthQuery.isFetching || schemaQuery.isFetching || sampleQuery.isFetching;

  function refreshAll() {
    setCustomRows(null);
    setCustomError(null);
    void healthQuery.refetch();
    void schemaQuery.refetch();
    void sampleQuery.refetch();
  }

  return (
    <div data-testid="view-graph" className="animate-fade-rise space-y-6">
      {/* Engine status & namespace switcher strip */}
      <div className="panel flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/12 text-primary ring-1 ring-primary/30">
            <Network className="h-4 w-4" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <p className="font-display text-sm font-semibold">ArcadeDB Graph Engine</p>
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
              Isolated per-workspace property graphs with read-only OpenCypher, SQL, and Gremlin exploration.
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
              label="Namespaces"
              value={formatCount(namespaces.length)}
              tone="primary"
              icon={<Layers className="h-4 w-4" />}
              detail="Isolated ArcadeDB databases in this workspace"
            />
            <StatTile
              label="Vertices"
              value={schemaQuery.data?.provisioned ? formatCount(totalVertices) : "0"}
              tone="info"
              icon={<Database className="h-4 w-4" />}
              detail={`Nodes in namespace "${selectedNs}"`}
            />
            <StatTile
              label="Edges"
              value={schemaQuery.data?.provisioned ? formatCount(totalEdges) : "0"}
              tone="default"
              icon={<GitBranch className="h-4 w-4" />}
              detail={`Directed relationships in "${selectedNs}"`}
            />
            <StatTile
              label="Schema types"
              value={schemaQuery.data?.provisioned ? formatCount(schemaTypeCount) : "0"}
              tone="default"
              icon={<Network className="h-4 w-4" />}
              detail={`${schemaQuery.data?.vertexTypes.length ?? 0} vertex · ${schemaQuery.data?.edgeTypes.length ?? 0} edge types`}
            />
          </div>

          {/* Visual Graph Explorer + Inspector */}
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
            <Panel
              eyebrow={`Interactive explorer · ${selectedNs}`}
              title="Visual Graph"
              action={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setZoom((z) => Math.min(2.4, Number((z + 0.2).toFixed(2))))} aria-label="Zoom in">
                    <ZoomIn className="h-4 w-4" />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.2).toFixed(2))))} aria-label="Zoom out">
                    <ZoomOut className="h-4 w-4" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setZoom(1);
                      setPan({ x: 0, y: 0 });
                      setDragPositions({});
                    }}
                    aria-label="Reset view"
                  >
                    <RotateCcw className="h-4 w-4" />
                  </Button>
                </div>
              }
            >
              <div className="border-b border-border/70 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[200px] flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      placeholder="Filter nodes by label, type, or property…"
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setTypeFilter("all")}
                      className={cn(
                        "rounded px-2 py-1 text-[11px] font-medium",
                        typeFilter === "all" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      All ({visualGraph.nodes.length})
                    </button>
                    {allVertexTypes.map((type) => (
                      <button
                        key={type}
                        type="button"
                        onClick={() => setTypeFilter(type)}
                        className={cn(
                          "flex items-center gap-1.5 rounded px-2 py-1 text-[11px] font-medium",
                          typeFilter === type ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorForVertexType(type) }} />
                        {type}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {!schemaQuery.data?.provisioned && !schemaQuery.isPending ? (
                <EmptyState
                  title={`No graph data in "${selectedNs}" yet`}
                  description="Write nodes and edges into this namespace using the graph API or MCP tools (upsert_graph / execute_graph), or project the epistemic ledger to explore it visually here."
                />
              ) : filteredNodes.length === 0 ? (
                <EmptyState
                  title={sampleQuery.isPending ? "Loading graph…" : "No matching nodes"}
                  description={
                    sampleQuery.isPending
                      ? "Fetching connected vertices and relationships from ArcadeDB."
                      : "Try clearing the filter or running a custom read-only query below."
                  }
                />
              ) : (
                <div className="relative h-[480px] w-full overflow-hidden bg-background/60">
                  <svg
                    viewBox="0 0 920 540"
                    className="h-full w-full cursor-grab select-none active:cursor-grabbing"
                    onPointerDown={(e) => {
                      if ((e.target as Element).closest("[data-graph-node='true']")) return;
                      panDragRef.current = {
                        startX: e.clientX,
                        startY: e.clientY,
                        origPanX: pan.x,
                        origPanY: pan.y,
                      };
                    }}
                    onPointerMove={(e) => {
                      if (dragNodeRef.current) {
                        const d = dragNodeRef.current;
                        const dx = (e.clientX - d.startX) / zoom;
                        const dy = (e.clientY - d.startY) / zoom;
                        setDragPositions((prev) => ({
                          ...prev,
                          [d.id]: { x: d.origX + dx, y: d.origY + dy },
                        }));
                      } else if (panDragRef.current) {
                        const p = panDragRef.current;
                        setPan({
                          x: p.origPanX + (e.clientX - p.startX),
                          y: p.origPanY + (e.clientY - p.startY),
                        });
                      }
                    }}
                    onPointerUp={() => {
                      dragNodeRef.current = null;
                      panDragRef.current = null;
                    }}
                    onPointerLeave={() => {
                      dragNodeRef.current = null;
                      panDragRef.current = null;
                    }}
                  >
                    <defs>
                      <marker
                        id="octo-graph-arrow"
                        viewBox="0 0 10 10"
                        refX="22"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" className="text-muted-foreground/70" />
                      </marker>
                    </defs>

                    <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
                      {filteredEdges.map((edge) => {
                        const s = filteredNodeMap.get(edge.source);
                        const t = filteredNodeMap.get(edge.target);
                        if (!s || !t) return null;
                        const mx = (s.x + t.x) / 2;
                        const my = (s.y + t.y) / 2;
                        const highlighted = selectedNodeId === edge.source || selectedNodeId === edge.target;
                        return (
                          <g key={edge.id}>
                            <line
                              x1={s.x}
                              y1={s.y}
                              x2={t.x}
                              y2={t.y}
                              stroke="currentColor"
                              strokeWidth={highlighted ? 2.2 : 1.25}
                              className={highlighted ? "text-primary" : "text-muted-foreground/45"}
                              markerEnd="url(#octo-graph-arrow)"
                            />
                            <text
                              x={mx}
                              y={my - 4}
                              textAnchor="middle"
                              className="fill-muted-foreground text-[9px] font-medium"
                            >
                              {edge.label}
                            </text>
                          </g>
                        );
                      })}

                      {filteredNodes.map((node) => {
                        const isSelected = selectedNodeId === node.id;
                        const fill = colorForVertexType(node.type);
                        return (
                          <g
                            key={node.id}
                            data-graph-node="true"
                            transform={`translate(${node.x} ${node.y})`}
                            className="cursor-pointer"
                            onClick={() => setSelectedNodeId(node.id)}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              dragNodeRef.current = {
                                id: node.id,
                                startX: e.clientX,
                                startY: e.clientY,
                                origX: node.x,
                                origY: node.y,
                              };
                            }}
                          >
                            {isSelected ? (
                              <circle r={20} fill={fill} opacity={0.22} />
                            ) : null}
                            <circle
                              r={13}
                              fill={fill}
                              stroke={isSelected ? "#ffffff" : "rgba(15,23,42,0.75)"}
                              strokeWidth={isSelected ? 2.5 : 1.5}
                            />
                            <text
                              y={25}
                              textAnchor="middle"
                              className="fill-foreground text-[10px] font-medium"
                            >
                              {node.label.length > 22 ? `${node.label.slice(0, 20)}…` : node.label}
                            </text>
                          </g>
                        );
                      })}
                    </g>
                  </svg>
                </div>
              )}
            </Panel>

            {/* Right-hand Node Inspector & Schema Panel */}
            <div className="space-y-6">
              <Panel eyebrow="Selection" title="Node Inspector">
                <div className="p-4">
                  {selectedNode ? (
                    <div className="space-y-3">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-3 w-3 shrink-0 rounded-full"
                          style={{ backgroundColor: colorForVertexType(selectedNode.type) }}
                        />
                        <p className="truncate font-display text-sm font-semibold">{selectedNode.label}</p>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Type: <span className="font-medium text-foreground">{selectedNode.type}</span>
                      </p>
                      <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-md border border-border bg-muted/35 p-3 text-xs">
                        {Object.entries(selectedNode.properties).map(([key, val]) => (
                          <div key={key} className="flex flex-col border-b border-border/50 pb-1 last:border-b-0 last:pb-0">
                            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">{key}</span>
                            <span className="num break-all text-foreground">
                              {typeof val === "object" && val !== null ? JSON.stringify(val) : String(val ?? "—")}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Click any node on the graph canvas to inspect its type, ID, and stored properties. Drag nodes to rearrange or drag the background to pan.
                    </p>
                  )}
                </div>
              </Panel>

              <Panel eyebrow={`Schema · ${selectedNs}`} title="Vertex & Edge Types">
                <div className="max-h-64 space-y-3 overflow-y-auto p-4 text-xs">
                  {schemaQuery.data?.vertexTypes.length ? (
                    <div>
                      <p className="eyebrow mb-1.5">Vertex types</p>
                      <ul className="space-y-1">
                        {schemaQuery.data.vertexTypes.map((vt) => (
                          <li key={vt.name} className="flex items-center justify-between rounded bg-muted/35 px-2.5 py-1.5">
                            <span className="flex items-center gap-2 font-medium">
                              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorForVertexType(vt.name) }} />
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
                placeholder="MATCH (a)-[r]->(b) RETURN a, type(r) AS rel, b LIMIT 50"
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
