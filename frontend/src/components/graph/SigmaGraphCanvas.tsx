import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import Sigma from "sigma";
import type { VisualGraphEdge } from "@/lib/graph-layout";
import type { UniverseNode } from "@/lib/graph-universe";

export interface SigmaGraphHandle {
  focusNode: (nodeId: string) => void;
  zoomBy: (factor: number) => void;
  resetCamera: () => void;
}

interface SigmaGraphCanvasProps {
  nodes: UniverseNode[];
  edges: VisualGraphEdge[];
  selectedNodeId: string | null;
  pinnedNodeIds: Set<string>;
  focusHops: 0 | 1 | 2;
  onSelectNode: (nodeId: string | null) => void;
}

function getNeighborhood(graph: Graph, startId: string, hops: number): Set<string> {
  const visited = new Set<string>([startId]);
  let frontier = new Set<string>([startId]);
  for (let h = 0; h < hops; h++) {
    const next = new Set<string>();
    for (const id of frontier) {
      if (!graph.hasNode(id)) continue;
      graph.forEachNeighbor(id, (nb) => {
        if (!visited.has(nb)) {
          visited.add(nb);
          next.add(nb);
        }
      });
    }
    frontier = next;
    if (frontier.size === 0) break;
  }
  return visited;
}

/**
 * Pure 2D WebGL knowledge graph powered by Sigma.js + Graphology ForceAtlas2.
 * Scales smoothly to thousands of nodes with anti-overlap labels, hover/click
 * neighborhood spotlight, and labeled relationship edges on selection.
 */
export const SigmaGraphCanvas = forwardRef<SigmaGraphHandle, SigmaGraphCanvasProps>(
  function SigmaGraphCanvas(
    { nodes, edges, selectedNodeId, pinnedNodeIds, focusHops, onSelectNode },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const sigmaRef = useRef<Sigma | null>(null);
    const graphRef = useRef<Graph | null>(null);
    const hoveredNodeRef = useRef<string | null>(null);

    const stateRef = useRef({
      selectedNodeId,
      pinnedNodeIds,
      focusHops,
      onSelectNode,
    });
    stateRef.current = { selectedNodeId, pinnedNodeIds, focusHops, onSelectNode };

    useImperativeHandle(ref, () => ({
      focusNode(nodeId: string) {
        const sigma = sigmaRef.current;
        if (!sigma) return;
        const pos = sigma.getNodeDisplayData(nodeId);
        if (!pos) return;
        void sigma.getCamera().animate(
          { x: pos.x, y: pos.y, ratio: 0.32 },
          { duration: 380 },
        );
      },
      zoomBy(factor: number) {
        const sigma = sigmaRef.current;
        if (!sigma) return;
        const cam = sigma.getCamera();
        const nextRatio = Math.max(0.08, Math.min(2.8, cam.getState().ratio / factor));
        void cam.animate({ ratio: nextRatio }, { duration: 220 });
      },
      resetCamera() {
        const sigma = sigmaRef.current;
        if (!sigma) return;
        void sigma.getCamera().animate({ x: 0.5, y: 0.5, ratio: 1 }, { duration: 300 });
      },
    }));

    // Build / rebuild Graphology graph + ForceAtlas2 layout when nodes/edges change
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      if (sigmaRef.current) {
        sigmaRef.current.kill();
        sigmaRef.current = null;
      }

      const graph = new Graph({ multi: true, allowSelfLoops: false, type: "directed" });

      // Deterministic golden-angle initial placement grouped by type so ForceAtlas2 converges cleanly
      const sorted = [...nodes].sort((a, b) =>
        a.type !== b.type ? a.type.localeCompare(b.type) : a.id.localeCompare(b.id),
      );
      sorted.forEach((n, idx) => {
        const angle = idx * 2.399963229728653;
        const r = 10 + Math.sqrt(idx + 1) * 8;
        graph.addNode(n.id, {
          label: n.label,
          x: Math.cos(angle) * r,
          y: Math.sin(angle) * r,
          size: Math.max(5, Math.min(18, 5 + Math.sqrt(n.degree) * 2.4)),
          color: n.color,
          nodeType: n.type,
        });
      });

      const seenEdgeKeys = new Set<string>();
      edges.forEach((e, idx) => {
        if (!graph.hasNode(e.source) || !graph.hasNode(e.target) || e.source === e.target) return;
        const edgeKey = `${e.id}::${idx}`;
        if (seenEdgeKeys.has(edgeKey)) return;
        seenEdgeKeys.add(edgeKey);
        graph.addEdgeWithKey(edgeKey, e.source, e.target, {
          label: e.label.replace(/_/g, " ").toLowerCase(),
          color: "rgba(148, 163, 184, 0.28)",
          size: 1.1,
          type: "arrow",
        });
      });

      // Run ForceAtlas2 with Barnes-Hut optimization for crisp, spacious 2D communities
      if (graph.order > 1) {
        const inferred = forceAtlas2.inferSettings(graph);
        forceAtlas2.assign(graph, {
          iterations: graph.order > 400 ? 75 : 120,
          settings: {
            ...inferred,
            gravity: 0.65,
            scalingRatio: graph.order > 120 ? 12 : 8,
            strongGravityMode: false,
            barnesHutOptimize: graph.order > 60,
            slowDown: 2,
          },
        });
      }

      graphRef.current = graph;

      const sigma = new Sigma(graph, container, {
        renderEdgeLabels: true,
        defaultEdgeType: "arrow",
        labelFont: "-apple-system, BlinkMacSystemFont, Inter, sans-serif",
        labelSize: 12,
        labelWeight: "500",
        labelColor: { color: "#e2e8f0" },
        edgeLabelFont: "-apple-system, BlinkMacSystemFont, Inter, sans-serif",
        edgeLabelSize: 10,
        edgeLabelWeight: "600",
        edgeLabelColor: { color: "#cbd5ff" },
        labelDensity: 0.35,
        labelGridCellSize: 85,
        labelRenderedSizeThreshold: 6,
        zIndex: true,
        minCameraRatio: 0.06,
        maxCameraRatio: 3.0,
        nodeReducer: (node, data) => {
          const { selectedNodeId: sel, pinnedNodeIds: pinned, focusHops: hops } = stateRef.current;
          const hovered = hoveredNodeRef.current;
          const focusId = hovered ?? sel;

          let highlightedSet: Set<string> | null = null;
          if (focusId && graph.hasNode(focusId)) {
            highlightedSet = getNeighborhood(graph, focusId, hovered ? 1 : Math.max(1, hops));
          }

          const isSel = node === sel;
          const isHov = node === hovered;
          const isPin = pinned.has(node);
          const inFocus = !highlightedSet || highlightedSet.has(node) || isPin;

          return {
            ...data,
            color: inFocus ? (data.color as string) : "#1e293b",
            size: isSel || isHov ? (data.size as number) * 1.35 : (data.size as number),
            highlighted: isSel || isHov || isPin,
            forceLabel: isSel || isHov || isPin || (highlightedSet !== null && highlightedSet.has(node)),
            zIndex: isSel || isHov ? 3 : isPin ? 2 : inFocus ? 1 : 0,
          };
        },
        edgeReducer: (edge, data) => {
          const { selectedNodeId: sel, focusHops: hops } = stateRef.current;
          const hovered = hoveredNodeRef.current;
          const focusId = hovered ?? sel;

          if (!focusId || !graph.hasNode(focusId)) {
            return {
              ...data,
              label: "",
              color: "rgba(148, 163, 184, 0.24)",
              size: 1,
            };
          }

          const [src, tgt] = graph.extremities(edge);
          const isDirect = src === focusId || tgt === focusId;
          const highlightedSet = getNeighborhood(graph, focusId, hovered ? 1 : Math.max(1, hops));
          const inFocus = highlightedSet.has(src) && highlightedSet.has(tgt);

          if (isDirect) {
            return {
              ...data,
              color: "#93c5fd",
              size: 2.2,
              zIndex: 2,
            };
          }
          if (inFocus) {
            return {
              ...data,
              label: "",
              color: "rgba(147, 197, 253, 0.35)",
              size: 1.2,
              zIndex: 1,
            };
          }
          return {
            ...data,
            label: "",
            color: "rgba(30, 41, 59, 0.14)",
            size: 0.6,
            zIndex: 0,
          };
        },
      });

      sigma.on("enterNode", ({ node }) => {
        hoveredNodeRef.current = node;
        container.style.cursor = "pointer";
        sigma.refresh({ skipIndexation: true });
      });

      sigma.on("leaveNode", () => {
        hoveredNodeRef.current = null;
        container.style.cursor = "grab";
        sigma.refresh({ skipIndexation: true });
      });

      sigma.on("clickNode", ({ node }) => {
        stateRef.current.onSelectNode(node);
      });

      sigma.on("clickStage", () => {
        stateRef.current.onSelectNode(null);
      });

      sigmaRef.current = sigma;

      return () => {
        sigma.kill();
        sigmaRef.current = null;
        graphRef.current = null;
      };
    }, [nodes, edges]);

    // Refresh visual emphasis when selection, pins, or focus hops change
    useEffect(() => {
      sigmaRef.current?.refresh({ skipIndexation: true });
    }, [selectedNodeId, pinnedNodeIds, focusHops]);

    return (
      <div
        ref={containerRef}
        className="h-full w-full cursor-grab bg-[#070b18] active:cursor-grabbing"
        aria-label="Interactive 2D Sigma.js Knowledge Graph"
      />
    );
  },
);
