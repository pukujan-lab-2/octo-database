import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel, StatusPill } from "@/components/portal/Panel";
import { StatTile } from "@/components/portal/StatTile";
import { EmptyState, ErrorState } from "@/components/portal/EmptyState";
import {
  OrbitSolarScene,
  type OrbitSolarHandle,
  type OrbitViewPreset,
  type PlanetAnchor,
} from "@/components/graph/OrbitSolarScene";
import { PlanetDossierDrawer, type RelatedWorkspaceNote } from "@/components/graph/PlanetDossierDrawer";
import { PlanetSummaryCard, type RelatedPlanetLink } from "@/components/graph/PlanetSummaryCard";
import { UniverseCanvas, type UniverseCanvasHandle } from "@/components/graph/UniverseCanvas";
import { api, errorMessage } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { extractVisualGraphFromRows } from "@/lib/graph-layout";
import {
  buildNodeStory,
  computeUniverseLayout,
  type UniverseNode,
} from "@/lib/graph-universe";
import { cn } from "@/lib/utils";
import { toast } from "@/utils/toast";
import {
  ArrowLeft,
  Compass,
  Database,
  GitBranch,
  Layers,
  Maximize2,
  Minimize2,
  Orbit,
  Pause,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  X,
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

interface NodeSummaryResponse {
  nodeId: string;
  summary: string;
  relatedNotes?: RelatedWorkspaceNote[];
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

const ORBIT_PRESETS: Array<{ id: OrbitViewPreset; label: string }> = [
  { id: "angle", label: "Orbit" },
  { id: "top", label: "Plan" },
  { id: "edge", label: "Edge" },
];

/** Ported from Orbitgraph's anchor.ts: keeps the floating PlanetCard beside its planet without clipping. */
function placeBeside(
  anchor: PlanetAnchor,
  card: { w: number; h: number },
  view: { w: number; h: number },
): { left: number; top: number } {
  const GAP = 18;
  const MARGIN = 14;
  const lo = MARGIN;
  const hi = Math.max(lo, view.h - MARGIN - card.h);
  const clampTop = (t: number) => Math.min(Math.max(t, lo), hi);
  const clampLeft = (l: number) => Math.min(Math.max(l, MARGIN), Math.max(MARGIN, view.w - MARGIN - card.w));

  const right = anchor.x + anchor.radiusPx + GAP;
  if (right + card.w <= view.w - MARGIN) return { left: right, top: clampTop(anchor.y - card.h / 2) };

  const left = anchor.x - anchor.radiusPx - GAP - card.w;
  if (left >= MARGIN) return { left, top: clampTop(anchor.y - card.h / 2) };

  const above = anchor.y > view.h / 2;
  const top = above ? anchor.y - anchor.radiusPx - GAP - card.h : anchor.y + anchor.radiusPx + GAP;
  return { left: clampLeft(anchor.x - card.w / 2), top: clampTop(top) };
}

function pickBestDefaultNamespace(namespaces: string[]): string {
  if (namespaces.length === 0) return "default";
  for (const preferred of ["relationships", "default", "knowledge", "main"]) {
    if (namespaces.includes(preferred)) return preferred;
  }
  const nonEval = namespaces.find((ns) => !ns.toLowerCase().includes("eval") && ns !== "ledger");
  return nonEval ?? namespaces[0]!;
}

export function GraphView({ workspaceId, role }: { workspaceId: string; role?: string }) {
  const [selectedNs, setSelectedNs] = useState<string>("default");
  const [language, setLanguage] = useState<"cypher" | "sql" | "gremlin">("cypher");
  const [queryText, setQueryText] = useState<string>(DEFAULT_EDGE_QUERY);
  const [searchTerm, setSearchTerm] = useState<string>("");

  // Multi-select filters (empty set = all active)
  const [excludedTypes, setExcludedTypes] = useState<Set<string>>(() => new Set());
  const [excludedRels, setExcludedRels] = useState<Set<string>>(() => new Set());

  // Orbitgraph 3D Solar System vs 2D Galaxies Map
  const [sceneMode, setSceneMode] = useState<"orbit3d" | "galaxies2d">("orbit3d");
  const [orbitPreset, setOrbitPreset] = useState<OrbitViewPreset>("angle");
  const [orbitPaused, setOrbitPaused] = useState<boolean>(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [activeGalaxyId, setActiveGalaxyId] = useState<string | null>(null);
  const [selectedGalaxyId, setSelectedGalaxyId] = useState<string | null>(null);
  const [pinnedNodeIds, setPinnedNodeIds] = useState<Set<string>>(() => new Set());
  const [collapsedGalaxies, setCollapsedGalaxies] = useState<Set<string>>(() => new Set());
  const [dossierOpen, setDossierOpen] = useState<boolean>(false);
  const [extraRows, setExtraRows] = useState<Array<Record<string, unknown>>>([]);

  const [customRows, setCustomRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [customError, setCustomError] = useState<string | null>(null);

  const solarRef = useRef<OrbitSolarHandle | null>(null);
  const canvas2dRef = useRef<UniverseCanvasHandle | null>(null);
  const floatingCardRef = useRef<HTMLDivElement | null>(null);
  const lastAnchorRef = useRef<PlanetAnchor | null>(null);
  const cardSizeRef = useRef({ w: 350, h: 360 });

  const healthQuery = useQuery({
    queryKey: ["graph-health", workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: () => api.get<GraphHealthResponse>(`/api/graph/health?workspaceId=${encodeURIComponent(workspaceId)}`),
  });

  const namespaces = useMemo(() => healthQuery.data?.namespaces ?? [], [healthQuery.data?.namespaces]);

  useEffect(() => {
    if (namespaces.length === 0) return;
    if (!namespaces.includes(selectedNs)) {
      setSelectedNs(pickBestDefaultNamespace(namespaces));
    }
  }, [namespaces, selectedNs]);

  useEffect(() => {
    setCustomRows(null);
    setCustomError(null);
    setSelectedNodeId(null);
    setActiveGalaxyId(null);
    setSelectedGalaxyId(null);
    setPinnedNodeIds(new Set());
    setDossierOpen(false);
    setExtraRows([]);
    setExcludedTypes(new Set());
    setExcludedRels(new Set());
    setCollapsedGalaxies(new Set());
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

  const expandNodeMutation = useMutation({
    mutationFn: async (node: UniverseNode) => {
      const safeLabel = node.label.replace(/'/g, "\\'");
      const keyVal = typeof node.properties.key === "string" ? node.properties.key.replace(/'/g, "\\'") : "";
      const whereClause = keyVal
        ? `a.key = '${keyVal}' OR a.name = '${safeLabel}' OR a.title = '${safeLabel}'`
        : `a.name = '${safeLabel}' OR a.title = '${safeLabel}'`;
      return api.post<GraphQueryResponse>("/api/graph/query", {
        workspaceId,
        namespace: selectedNs,
        language: "cypher",
        query: `MATCH (a)-[r]-(b) WHERE ${whereClause} RETURN a, type(r) AS rel, b LIMIT 80`,
      });
    },
    onSuccess: (res) => {
      if (res.rows.length > 0) {
        setExtraRows((prev) => [...prev, ...res.rows]);
        toast.success(`Loaded ${res.rows.length} connections from database`);
      } else {
        toast.success("All connections for this planet are already loaded");
      }
    },
    onError: (err) => {
      toast.error(errorMessage(err));
    },
  });

  const searchDbMutation = useMutation({
    mutationFn: async (term: string) => {
      const clean = term.trim().replace(/'/g, "\\'");
      return api.post<GraphQueryResponse>("/api/graph/query", {
        workspaceId,
        namespace: selectedNs,
        language: "cypher",
        query: `MATCH (a)-[r]-(b) WHERE toLower(coalesce(a.name, a.title, '')) CONTAINS toLower('${clean}') RETURN a, type(r) AS rel, b LIMIT 100`,
      });
    },
    onSuccess: (res) => {
      if (res.rows.length > 0) {
        setExtraRows((prev) => [...prev, ...res.rows]);
        toast.success(`Found ${res.rows.length} matching links across the full database`);
      } else {
        toast.error("No matching entities found in the full database");
      }
    },
    onError: (err) => {
      toast.error(errorMessage(err));
    },
  });

  const activeRows = useMemo(
    () => [...(customRows ?? sampleQuery.data?.rows ?? []), ...extraRows],
    [customRows, sampleQuery.data?.rows, extraRows],
  );
  const rawVisualGraph = useMemo(() => extractVisualGraphFromRows(activeRows, 300), [activeRows]);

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

  const universe = useMemo(
    () => computeUniverseLayout(filteredBase.nodes, filteredBase.edges, "universe", selectedNodeId),
    [filteredBase.nodes, filteredBase.edges, selectedNodeId],
  );

  const nodeMap = useMemo(
    () => new Map<string, UniverseNode>(universe.nodes.map((n) => [n.id, n])),
    [universe.nodes],
  );
  const selectedNode = selectedNodeId ? nodeMap.get(selectedNodeId) ?? null : null;

  // Connected planets (1-hop) and 2-hop chains for the clicked planet
  const selectedRelated: RelatedPlanetLink[] = useMemo(() => {
    if (!selectedNode) return [];
    const out: RelatedPlanetLink[] = [];
    for (const e of universe.edges) {
      if (e.source === selectedNode.id) {
        const other = nodeMap.get(e.target);
        if (other) out.push({ relation: e.label, node: other });
      } else if (e.target === selectedNode.id) {
        const other = nodeMap.get(e.source);
        if (other) out.push({ relation: e.label, node: other });
      }
    }
    return out;
  }, [selectedNode, universe.edges, nodeMap]);

  const selectedTwoHopPaths: string[] = useMemo(() => {
    if (!selectedNode) return [];
    const directIds = new Set(selectedRelated.map((r) => r.node.id));
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const rel1 of selectedRelated) {
      for (const e of universe.edges) {
        const hop2Id =
          e.source === rel1.node.id
            ? e.target
            : e.target === rel1.node.id
              ? e.source
              : null;
        if (!hop2Id || hop2Id === selectedNode.id || directIds.has(hop2Id)) continue;
        const hop2Node = nodeMap.get(hop2Id);
        if (!hop2Node) continue;
        const text = `via ${rel1.node.label} → ${hop2Node.label} (${e.label.replace(/_/g, " ").toLowerCase()})`;
        if (!seen.has(text)) {
          seen.add(text);
          paths.push(text);
          if (paths.length >= 8) return paths;
        }
      }
    }
    return paths;
  }, [selectedNode, selectedRelated, universe.edges, nodeMap]);

  // Multi-planet pinned synthesis payload (when 2+ planets are pinned)
  const pinnedNodesList = useMemo(
    () => Array.from(pinnedNodeIds).map((id) => nodeMap.get(id)).filter((n): n is UniverseNode => Boolean(n)),
    [pinnedNodeIds, nodeMap],
  );

  const multiNodeSummaryPayload = useMemo(() => {
    if (pinnedNodesList.length < 2) return null;
    const pinnedSet = new Set(pinnedNodesList.map((n) => n.id));
    const connectingPaths: string[] = [];
    const seen = new Set<string>();

    // Direct links between pinned planets + 2-hop shared bridges
    for (const e of universe.edges) {
      if (pinnedSet.has(e.source) && pinnedSet.has(e.target)) {
        const a = nodeMap.get(e.source);
        const b = nodeMap.get(e.target);
        if (a && b) {
          const t = `${a.label} → ${b.label} (${e.label.replace(/_/g, " ").toLowerCase()})`;
          if (!seen.has(t)) {
            seen.add(t);
            connectingPaths.push(t);
          }
        }
      }
    }
    // 2-hop shared neighbors between any two pinned planets
    const neighborMap = new Map<string, Set<string>>();
    for (const p of pinnedNodesList) neighborMap.set(p.id, new Set());
    for (const e of universe.edges) {
      if (pinnedSet.has(e.source)) neighborMap.get(e.source)!.add(e.target);
      if (pinnedSet.has(e.target)) neighborMap.get(e.target)!.add(e.source);
    }
    for (let i = 0; i < pinnedNodesList.length; i++) {
      for (let j = i + 1; j < pinnedNodesList.length; j++) {
        const a = pinnedNodesList[i]!;
        const b = pinnedNodesList[j]!;
        const na = neighborMap.get(a.id)!;
        const nb = neighborMap.get(b.id)!;
        for (const mid of na) {
          if (nb.has(mid)) {
            const mNode = nodeMap.get(mid);
            if (mNode) {
              const t = `${a.label} ↔ ${mNode.label} ↔ ${b.label}`;
              if (!seen.has(t)) {
                seen.add(t);
                connectingPaths.push(t);
              }
            }
          }
        }
      }
    }

    const sortedIds = pinnedNodesList.map((n) => n.id).sort();
    return {
      workspaceId,
      namespace: selectedNs,
      nodeId: `multi::${sortedIds.join("+")}`.slice(0, 76),
      label: pinnedNodesList.map((n) => n.label).join(" + ").slice(0, 110),
      nodeType: "Multi-Planet",
      fingerprint: `multi::${sortedIds.join("+")}::${connectingPaths.length}`.slice(0, 120),
      pinnedNodes: pinnedNodesList.map((n) => ({ label: n.label, type: n.type })),
      twoHopPaths: connectingPaths.slice(0, 10),
      related: [],
    };
  }, [workspaceId, selectedNs, pinnedNodesList, universe.edges, nodeMap]);

  const multiSummaryQuery = useQuery({
    queryKey: ["graph-multi-summary", workspaceId, selectedNs, multiNodeSummaryPayload?.fingerprint],
    enabled: Boolean(multiNodeSummaryPayload && configured),
    staleTime: 120_000,
    queryFn: () => api.post<NodeSummaryResponse>("/api/graph/node-summary", multiNodeSummaryPayload!),
  });

  // Direct DOM positioning of floating anchored PlanetSummaryCard (Orbitgraph style)
  const positionFloatingCard = useCallback(() => {
    const el = floatingCardRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const anchor = lastAnchorRef.current;
    if (!anchor) {
      // Fallback placement (e.g., in 2D Galaxies mode): top-right floating glass card
      el.style.transform = `translate3d(${Math.max(14, parent.clientWidth - cardSizeRef.current.w - 16)}px, 16px, 0)`;
      return;
    }
    const { left, top } = placeBeside(
      anchor,
      cardSizeRef.current,
      { w: parent.clientWidth, h: parent.clientHeight },
    );
    el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }, []);

  const handleAnchor = useCallback(
    (anchor: PlanetAnchor | null) => {
      lastAnchorRef.current = anchor;
      if (anchor) positionFloatingCard();
    },
    [positionFloatingCard],
  );

  useEffect(() => {
    const el = floatingCardRef.current;
    if (!el || !selectedNode) return;
    const measure = () => {
      cardSizeRef.current = { w: el.offsetWidth || 350, h: el.offsetHeight || 340 };
      positionFloatingCard();
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [selectedNode, positionFloatingCard, sceneMode]);

  // Overall Universe & Galaxies Living Brief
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

  // Per-Planet Automated AI Prose Summary (cached in Postgres by node fingerprint)
  const nodeSummaryPayload = useMemo(() => {
    if (!selectedNode) return null;
    const rels = selectedRelated.slice(0, 16).map((r) => ({
      relation: r.relation,
      label: r.node.label,
      type: r.node.type,
    }));
    const fp = `${selectedNode.label}::${selectedNode.type}::${rels.length}::${selectedTwoHopPaths.length}::${Object.keys(selectedNode.properties).length}`.slice(0, 120);
    return {
      workspaceId,
      namespace: selectedNs,
      nodeId: selectedNode.id,
      label: selectedNode.label,
      nodeType: selectedNode.type,
      fingerprint: fp,
      properties: selectedNode.properties,
      related: rels,
      twoHopPaths: selectedTwoHopPaths,
    };
  }, [workspaceId, selectedNs, selectedNode, selectedRelated, selectedTwoHopPaths]);

  const nodeSummaryQuery = useQuery({
    queryKey: ["graph-node-summary", workspaceId, selectedNs, nodeSummaryPayload?.nodeId, nodeSummaryPayload?.fingerprint],
    enabled: Boolean(nodeSummaryPayload && configured),
    staleTime: 120_000,
    queryFn: () => api.post<NodeSummaryResponse>("/api/graph/node-summary", nodeSummaryPayload!),
  });

  const refreshNodeSummaryMutation = useMutation({
    mutationFn: () =>
      api.post<NodeSummaryResponse>("/api/graph/node-summary", {
        ...nodeSummaryPayload!,
        forceRefresh: true,
      }),
    onSuccess: () => {
      void nodeSummaryQuery.refetch();
    },
  });

  const galaxySummaryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of summaryQuery.data?.galaxies ?? []) {
      map.set(g.id, g.summary);
    }
    return map;
  }, [summaryQuery.data?.galaxies]);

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

  return (
    <div data-testid="view-graph" className="animate-fade-rise space-y-6">
      {/* Engine status & namespace switcher strip */}
      <div className="panel flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-md bg-amber-400/15 text-amber-300 ring-1 ring-amber-400/35">
            <Orbit className="h-4 w-4" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <p className="font-display text-sm font-semibold">Octo Orbitgraph</p>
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
              3D solar-system explorer with orbiting planets, anchored summary cards, and self-updating galaxy briefs.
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
              detail={`Themes detected in "${selectedNs}"`}
            />
            <StatTile
              label="Planets"
              value={schemaQuery.data?.provisioned ? formatCount(totalVertices) : "0"}
              tone="info"
              icon={<Database className="h-4 w-4" />}
              detail={`Showing ${formatCount(universe.nodes.length)} active planets`}
            />
            <StatTile
              label="Connections"
              value={schemaQuery.data?.provisioned ? formatCount(totalEdges) : "0"}
              tone="default"
              icon={<GitBranch className="h-4 w-4" />}
              detail={`Relationships in "${selectedNs}"`}
            />
            <StatTile
              label="Categories"
              value={schemaQuery.data?.provisioned ? formatCount(schemaTypeCount) : "0"}
              tone="default"
              icon={<Layers className="h-4 w-4" />}
              detail={`${schemaQuery.data?.vertexTypes.length ?? 0} planet · ${schemaQuery.data?.edgeTypes.length ?? 0} link types`}
            />
          </div>

          {/* Main 3D Orbitgraph Solar System + Living Brief Sidebar */}
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
            <Panel
              eyebrow={`Orbitgraph · ${selectedNs}`}
              title={sceneMode === "orbit3d" ? "3D Solar System" : "2D Galaxies Map"}
              action={
                <div className="flex flex-wrap items-center gap-1.5">
                  {/* 3D Solar vs 2D Galaxies switch */}
                  <div className="mr-1 flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5">
                    <button
                      type="button"
                      onClick={() => setSceneMode("orbit3d")}
                      className={cn(
                        "flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
                        sceneMode === "orbit3d"
                          ? "bg-primary text-primary-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Orbit className="h-3 w-3" /> 3D Orbit
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSceneMode("galaxies2d");
                        lastAnchorRef.current = null;
                      }}
                      className={cn(
                        "flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
                        sceneMode === "galaxies2d"
                          ? "bg-primary text-primary-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Sparkles className="h-3 w-3" /> Galaxies
                    </button>
                  </div>

                  {/* Orbitgraph Camera Presets (Orbit / Plan / Edge) + Pause */}
                  {sceneMode === "orbit3d" ? (
                    <>
                      <div className="flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5">
                        {ORBIT_PRESETS.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setOrbitPreset(p.id);
                              solarRef.current?.setView(p.id);
                            }}
                            className={cn(
                              "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                              orbitPreset === p.id
                                ? "bg-amber-400/20 text-amber-300"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                      <Button
                        size="sm"
                        variant={orbitPaused ? "secondary" : "ghost"}
                        onClick={() => setOrbitPaused((v) => !v)}
                        aria-label={orbitPaused ? "Resume orbits" : "Pause orbits"}
                        title={orbitPaused ? "Resume orbiting" : "Pause orbiting"}
                        className="h-7 w-7 p-0"
                      >
                        {orbitPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                      </Button>
                    </>
                  ) : null}

                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      sceneMode === "orbit3d"
                        ? solarRef.current?.zoomBy(1.22)
                        : canvas2dRef.current?.zoomBy(1.22)
                    }
                    aria-label="Zoom in"
                    className="h-7 w-7 p-0"
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      sceneMode === "orbit3d"
                        ? solarRef.current?.zoomBy(0.82)
                        : canvas2dRef.current?.zoomBy(0.82)
                    }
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
                      setCollapsedGalaxies(new Set());
                      setExcludedTypes(new Set());
                      setExcludedRels(new Set());
                      setSearchTerm("");
                      setOrbitPreset("angle");
                      solarRef.current?.resetCamera();
                      canvas2dRef.current?.resetCamera();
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
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && searchTerm.trim().length >= 2) {
                          searchDbMutation.mutate(searchTerm.trim());
                        }
                      }}
                      placeholder="Search people, companies, projects… (Enter to search full DB)"
                      className="h-8 pl-8 pr-24 text-xs"
                    />
                    {searchTerm.trim().length >= 2 ? (
                      <button
                        type="button"
                        disabled={searchDbMutation.isPending}
                        onClick={() => searchDbMutation.mutate(searchTerm.trim())}
                        className="absolute right-1.5 top-1 rounded bg-primary/15 px-2 py-1 text-[10px] font-medium text-primary hover:bg-primary/25"
                      >
                        {searchDbMutation.isPending ? "Searching…" : "Search DB"}
                      </button>
                    ) : null}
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
                  title={sampleQuery.isPending ? "Loading solar system…" : "No matching planets"}
                  description={
                    sampleQuery.isPending
                      ? "Plotting planets, orbits, and relationships from ArcadeDB."
                      : "Try clearing a filter or running a custom read-only query below."
                  }
                />
              ) : (
                <div className="relative h-[600px] w-full overflow-hidden bg-[#05071a]">
                  {sceneMode === "orbit3d" ? (
                    <OrbitSolarScene
                      ref={solarRef}
                      nodes={universe.nodes}
                      edges={universe.edges}
                      galaxies={universe.galaxies}
                      activeGalaxyId={activeGalaxyId}
                      selectedNodeId={selectedNodeId}
                      pinnedNodeIds={pinnedNodeIds}
                      paused={orbitPaused}
                      onSelectNode={(id) => {
                        setSelectedNodeId(id);
                        if (id) setSelectedGalaxyId(null);
                      }}
                      onEnterGalaxy={(gid) => {
                        setActiveGalaxyId((cur) => (cur === gid ? null : gid));
                        setSelectedGalaxyId(gid);
                        setSelectedNodeId(null);
                      }}
                      onAnchor={handleAnchor}
                    />
                  ) : (
                    <UniverseCanvas
                      ref={canvas2dRef}
                      nodes={
                        activeGalaxyId
                          ? universe.nodes.filter((n) => n.galaxyId === activeGalaxyId)
                          : universe.nodes
                      }
                      edges={
                        activeGalaxyId
                          ? universe.edges.filter((e) => {
                              const a = nodeMap.get(e.source);
                              const b = nodeMap.get(e.target);
                              return a?.galaxyId === activeGalaxyId && b?.galaxyId === activeGalaxyId;
                            })
                          : universe.edges
                      }
                      galaxies={
                        activeGalaxyId
                          ? universe.galaxies.filter((g) => g.id === activeGalaxyId)
                          : universe.galaxies
                      }
                      viewMode="universe"
                      showNebula
                      focusHops={0}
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
                  )}

                  {/* Top-left Galaxy Breadcrumb when zoomed inside one galaxy */}
                  {activeGalaxyId ? (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveGalaxyId(null);
                        setSelectedNodeId(null);
                      }}
                      className="absolute left-3 top-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-amber-300/45 bg-[#080d22]/85 px-3 py-1.5 text-xs font-medium text-amber-200 shadow-lg backdrop-blur-md transition hover:bg-amber-400/20"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      All Galaxies ({universe.galaxies.length})
                    </button>
                  ) : null}

                  {/* Floating Translucent Glass Planet Card anchored right beside the clicked planet! */}
                  {selectedNode ? (
                    <div
                      ref={floatingCardRef}
                      className="absolute left-0 top-0 z-20 will-change-transform"
                    >
                      <PlanetSummaryCard
                        node={selectedNode}
                        proseSummary={
                          nodeSummaryQuery.data?.summary ??
                          buildNodeStory(selectedNode, universe.edges, nodeMap)
                        }
                        summaryLoading={
                          nodeSummaryQuery.isFetching || refreshNodeSummaryMutation.isPending
                        }
                        summaryModel={nodeSummaryQuery.data?.model ?? null}
                        related={selectedRelated}
                        relatedNotes={nodeSummaryQuery.data?.relatedNotes ?? []}
                        isPinned={pinnedNodeIds.has(selectedNode.id)}
                        pinnedCount={pinnedNodeIds.size}
                        onTogglePin={() => {
                          setPinnedNodeIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(selectedNode.id)) next.delete(selectedNode.id);
                            else next.add(selectedNode.id);
                            return next;
                          });
                        }}
                        onOpenDossier={() => setDossierOpen(true)}
                        onSelectRelated={(target) => {
                          setSelectedNodeId(target.id);
                          if (activeGalaxyId && target.galaxyId !== activeGalaxyId) {
                            setActiveGalaxyId(target.galaxyId);
                          }
                          if (sceneMode === "galaxies2d") {
                            canvas2dRef.current?.flyTo(target.x, target.y, 1.3);
                          }
                        }}
                        onRefreshSummary={() => refreshNodeSummaryMutation.mutate()}
                        onClose={() => {
                          setSelectedNodeId(null);
                          setDossierOpen(false);
                        }}
                      />
                    </div>
                  ) : null}

                  {/* Bottom-left navigation hint */}
                  <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-lg border border-indigo-300/20 bg-[#070b1e]/80 px-3 py-1.5 text-[11px] text-slate-300 backdrop-blur-md">
                    <Compass className="h-3.5 w-3.5 text-amber-300" />
                    <span>
                      {sceneMode === "orbit3d"
                        ? "Drag to orbit · Scroll to zoom · Click any planet to open its summary card right beside it"
                        : "Drag to pan · Scroll to zoom · Click any planet or collapsed galaxy orb"}
                    </span>
                  </div>
                </div>
              )}
            </Panel>

            {/* Right-hand Living Universe Brief & Galaxies Panel */}
            <div className="space-y-6">
              <Panel
                eyebrow="Living Brief"
                title={`About "${selectedNs}"`}
                action={
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={!summaryPayload || refreshSummaryMutation.isPending}
                    onClick={() => refreshSummaryMutation.mutate()}
                    title="Refresh automated brief"
                  >
                    <RefreshCw className={cn("h-3 w-3", refreshSummaryMutation.isPending && "animate-spin")} />
                    Refresh
                  </Button>
                }
              >
                <div className="max-h-[600px] space-y-4 overflow-y-auto p-4">
                  {/* Multi-Planet & Multi-Hop Synthesis Card (appears when 2+ planets are pinned) */}
                  {pinnedNodesList.length > 0 ? (
                    <div className="space-y-2 rounded-lg border border-indigo-400/35 bg-indigo-500/10 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
                          <Pin className="h-3 w-3" />
                          Multi-Planet Brief ({pinnedNodesList.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => setPinnedNodeIds(new Set())}
                          className="text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          Clear
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {pinnedNodesList.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => setSelectedNodeId(p.id)}
                            className="inline-flex items-center gap-1 rounded-full border border-indigo-300/30 bg-background/60 px-2 py-0.5 text-[10px] font-medium"
                          >
                            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.color }} />
                            {p.label}
                            <X
                              className="h-2.5 w-2.5 text-muted-foreground hover:text-foreground"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                setPinnedNodeIds((prev) => {
                                  const next = new Set(prev);
                                  next.delete(p.id);
                                  return next;
                                });
                              }}
                            />
                          </button>
                        ))}
                      </div>
                      {pinnedNodesList.length < 2 ? (
                        <p className="text-[11px] text-muted-foreground">
                          Pin one more planet to automatically synthesize how they connect across hops.
                        </p>
                      ) : (
                        <p className="text-xs leading-relaxed text-foreground">
                          {multiSummaryQuery.isFetching
                            ? "Synthesizing multi-hop connections across your pinned planets…"
                            : multiSummaryQuery.data?.summary ??
                              "Comparing your pinned planets across direct and 2-hop connections."}
                        </p>
                      )}
                    </div>
                  ) : null}

                  <div className="space-y-2 rounded-lg border border-amber-400/25 bg-amber-400/5 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                        Automated Summary
                      </span>
                      <StatusPill tone="success" dot>
                        {summaryQuery.isFetching
                          ? "writing"
                          : summaryQuery.data?.cached
                            ? "synced"
                            : "fresh"}
                      </StatusPill>
                    </div>
                    <p className="text-xs leading-relaxed text-foreground">
                      {summaryQuery.data?.overview ??
                        (universe.nodes.length > 0
                          ? `This solar system maps ${universe.nodes.length} planets and ${universe.edges.length} connections across ${universe.galaxies.length} themes. Click any planet to open its summary card right beside it.`
                          : "Select a namespace with graph data to read its living brief.")}
                    </p>
                  </div>

                  {universe.galaxies.length > 0 ? (
                    <div className="space-y-2">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Themes & Galaxies ({universe.galaxies.length})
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
                                  ? "border-amber-400/55 bg-amber-400/10"
                                  : "border-border/80 bg-card/70 hover:border-amber-400/35",
                              )}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    const entering = activeGalaxyId !== g.id;
                                    setActiveGalaxyId(entering ? g.id : null);
                                    setSelectedGalaxyId(entering ? g.id : null);
                                    setSelectedNodeId(null);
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
                                  <span className="ml-auto shrink-0 text-[10px] font-medium text-amber-300/90">
                                    {activeGalaxyId === g.id ? "Exit" : "Enter →"}
                                  </span>
                                </button>
                                {sceneMode === "galaxies2d" ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleCollapseGalaxy(g.id)}
                                    title={isCollapsed ? "Expand galaxy" : "Collapse galaxy into orb"}
                                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                                  >
                                    {isCollapsed ? (
                                      <Maximize2 className="h-3 w-3" />
                                    ) : (
                                      <Minimize2 className="h-3 w-3" />
                                    )}
                                  </button>
                                ) : null}
                              </div>
                              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{summaryText}</p>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              </Panel>

              <Panel eyebrow={`Schema · ${selectedNs}`} title="Planet & Link Types">
                <div className="max-h-52 space-y-3 overflow-y-auto p-4 text-xs">
                  {schemaQuery.data?.vertexTypes.length ? (
                    <div>
                      <p className="eyebrow mb-1.5">Planet types</p>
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
                      <p className="eyebrow mb-1.5">Link types</p>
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
          {/* Full-Height Slide-Over Dossier Drawer for huge nodes & workspace notes */}
          {dossierOpen && selectedNode ? (
            <PlanetDossierDrawer
              node={selectedNode}
              proseSummary={
                nodeSummaryQuery.data?.summary ??
                buildNodeStory(selectedNode, universe.edges, nodeMap)
              }
              summaryLoading={
                nodeSummaryQuery.isFetching || refreshNodeSummaryMutation.isPending
              }
              summaryModel={nodeSummaryQuery.data?.model ?? null}
              related={selectedRelated}
              twoHopPaths={selectedTwoHopPaths}
              relatedNotes={nodeSummaryQuery.data?.relatedNotes ?? []}
              isPinned={pinnedNodeIds.has(selectedNode.id)}
              expanding={expandNodeMutation.isPending}
              onTogglePin={() => {
                setPinnedNodeIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(selectedNode.id)) next.delete(selectedNode.id);
                  else next.add(selectedNode.id);
                  return next;
                });
              }}
              onExpandFromDb={() => expandNodeMutation.mutate(selectedNode)}
              onSelectRelated={(target) => {
                setSelectedNodeId(target.id);
                if (activeGalaxyId && target.galaxyId !== activeGalaxyId) {
                  setActiveGalaxyId(target.galaxyId);
                }
              }}
              onRefreshSummary={() => refreshNodeSummaryMutation.mutate()}
              onClose={() => setDossierOpen(false)}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
