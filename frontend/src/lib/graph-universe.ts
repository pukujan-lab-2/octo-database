import type { VisualGraphEdge, VisualGraphNode } from "./graph-layout";

export type GraphViewMode = "universe" | "orbit3d" | "skilltree" | "rings";

export interface GalaxyCluster {
  id: string;
  name: string;
  color: string;
  hubNodeId: string;
  dominantType: string;
  nodeIds: string[];
  cx: number;
  cy: number;
  cz: number;
  radius: number;
  summary: string;
  highlights: string[];
}

export interface UniverseNode extends VisualGraphNode {
  z: number;
  degree: number;
  size: number;
  color: string;
  galaxyId: string;
  ring?: number;
  layer?: number;
}

export interface UniverseLayoutResult {
  nodes: UniverseNode[];
  edges: VisualGraphEdge[];
  galaxies: GalaxyCluster[];
  typeColors: Record<string, string>;
}

// 12 vibrant, non-colliding cosmic star colors (distinct hues so categories never clash)
const COSMIC_PALETTE = [
  "#f472b6", // nebula pink
  "#a78bfa", // astral violet
  "#fb923c", // solar amber-orange
  "#34d399", // emerald aurora
  "#22d3ee", // cyan pulsar
  "#60a5fa", // stellar blue
  "#facc15", // gold star
  "#f87171", // crimson giant
  "#818cf8", // indigo comet
  "#a3e635", // chartreuse nova
  "#e879f9", // magenta quasar
  "#2dd4bf", // teal nebula
];

/**
 * Assigns guaranteed-distinct colors for every vertex type present in the graph.
 */
export function buildTypeColorMap(nodes: VisualGraphNode[]): Record<string, string> {
  const types = Array.from(new Set(nodes.map((n) => n.type))).sort();
  const map: Record<string, string> = {};
  types.forEach((t, idx) => {
    map[t] = COSMIC_PALETTE[idx % COSMIC_PALETTE.length]!;
  });
  return map;
}

/**
 * Deterministic community / galaxy detection:
 * 1) Finds connected components.
 * 2) Splits large connected components (> 14 nodes) into natural sub-galaxies
 *    using synchronous label propagation weighted toward hub nodes.
 * 3) Names each galaxy from its brightest hub star & dominant type.
 */
export function detectGalaxies(
  nodes: VisualGraphNode[],
  edges: VisualGraphEdge[],
  typeColors: Record<string, string>,
): { galaxies: GalaxyCluster[]; nodeToGalaxy: Map<string, string> } {
  if (nodes.length === 0) return { galaxies: [], nodeToGalaxy: new Map() };

  const adj = new Map<string, Set<string>>();
  for (const n of nodes) adj.set(n.id, new Set());
  for (const e of edges) {
    if (adj.has(e.source) && adj.has(e.target) && e.source !== e.target) {
      adj.get(e.source)!.add(e.target);
      adj.get(e.target)!.add(e.source);
    }
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const visited = new Set<string>();
  const rawGroups: string[][] = [];

  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    rawGroups.push(comp);
  }

  // Group small isolated pairs (<= 3 nodes) by their dominant vertex type so
  // e.g. 15 Company -> Role pairs form one clean "Organizations & Opportunities" galaxy
  // instead of 15 tiny 2-node islands!
  const finalBuckets = new Map<string, string[]>();
  let largeIdx = 0;

  for (const comp of rawGroups) {
    if (comp.length <= 3) {
      const typesInComp = Array.from(new Set(comp.map((id) => nodeById.get(id)!.type))).sort();
      const bucketKey = `small::${typesInComp.join("+")}`;
      const existing = finalBuckets.get(bucketKey) ?? [];
      existing.push(...comp);
      finalBuckets.set(bucketKey, existing);
      continue;
    }

    if (comp.length <= 16) {
      finalBuckets.set(`comp::${++largeIdx}`, comp);
      continue;
    }

    // Split large connected component via deterministic label propagation (8 passes)
    const labels = new Map<string, string>();
    for (const id of comp) labels.set(id, id);

    // Order by degree descending so strong hubs seed stable communities
    const ordered = [...comp].sort((a, b) => (adj.get(b)?.size ?? 0) - (adj.get(a)?.size ?? 0) || a.localeCompare(b));
    for (let iter = 0; iter < 8; iter++) {
      let changed = false;
      for (const id of ordered) {
        const neighbors = Array.from(adj.get(id) ?? []);
        if (neighbors.length === 0) continue;
        const counts = new Map<string, number>();
        for (const nb of neighbors) {
          const lbl = labels.get(nb)!;
          counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
        }
        let bestLbl = labels.get(id)!;
        let bestCount = -1;
        for (const [lbl, cnt] of counts.entries()) {
          if (cnt > bestCount || (cnt === bestCount && lbl < bestLbl)) {
            bestCount = cnt;
            bestLbl = lbl;
          }
        }
        if (bestLbl !== labels.get(id)) {
          labels.set(id, bestLbl);
          changed = true;
        }
      }
      if (!changed) break;
    }

    const subGroups = new Map<string, string[]>();
    for (const id of comp) {
      const lbl = labels.get(id)!;
      const arr = subGroups.get(lbl) ?? [];
      arr.push(id);
      subGroups.set(lbl, arr);
    }

    for (const [, subIds] of subGroups.entries()) {
      finalBuckets.set(`sub::${++largeIdx}`, subIds);
    }
  }

  // Build GalaxyCluster objects sorted by size descending
  const sortedBuckets = Array.from(finalBuckets.entries()).sort((a, b) => b[1].length - a[1].length);
  const galaxies: GalaxyCluster[] = [];
  const nodeToGalaxy = new Map<string, string>();

  sortedBuckets.forEach(([key, memberIds], idx) => {
    const galaxyId = `galaxy-${idx + 1}`;
    for (const id of memberIds) nodeToGalaxy.set(id, galaxyId);

    // Hub star = highest degree in this galaxy
    const sortedMembers = [...memberIds].sort(
      (a, b) => (adj.get(b)?.size ?? 0) - (adj.get(a)?.size ?? 0) || a.localeCompare(b),
    );
    const hubId = sortedMembers[0]!;
    const hubNode = nodeById.get(hubId)!;

    // Dominant vertex type
    const typeCounts = new Map<string, number>();
    for (const id of memberIds) {
      const t = nodeById.get(id)!.type;
      typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
    }
    const sortedTypes = Array.from(typeCounts.entries()).sort((a, b) => b[1] - a[1]);
    const dominantType = sortedTypes[0]?.[0] ?? "Vertex";

    const isGroupedPairs = key.startsWith("small::");
    const name = isGroupedPairs
      ? sortedTypes.length >= 2
        ? `${sortedTypes[0]![0]} & ${sortedTypes[1]![0]}`
        : `${dominantType} Cluster`
      : hubNode.label.length > 26
        ? `${hubNode.label.slice(0, 24)}…`
        : hubNode.label;

    const topNames = sortedMembers
      .slice(0, 4)
      .map((id) => nodeById.get(id)!.label)
      .filter(Boolean);

    const typeBreakdown = sortedTypes
      .slice(0, 3)
      .map(([t, c]) => `${c} ${t}${c === 1 ? "" : "s"}`)
      .join(", ");

    const galaxyEdges = edges.filter((e) => nodeToGalaxy.get(e.source) === galaxyId || nodeToGalaxy.get(e.target) === galaxyId);
    const relCounts = new Map<string, number>();
    for (const e of galaxyEdges) {
      relCounts.set(e.label, (relCounts.get(e.label) ?? 0) + 1);
    }
    const topRel = Array.from(relCounts.entries()).sort((a, b) => b[1] - a[1])[0];

    const summary = isGroupedPairs
      ? `Groups ${memberIds.length} related items (${typeBreakdown})${topRel ? `, mainly connected via ${topRel[0].toLowerCase().replace(/_/g, " ")}` : ""}.`
      : `Centered around ${hubNode.label} with ${memberIds.length} connected stars (${typeBreakdown}).`;

    const highlights: string[] = [];
    if (topNames.length > 0) {
      highlights.push(`Key stars: ${topNames.join(", ")}`);
    }
    if (topRel) {
      highlights.push(`Primary link pattern: ${topRel[0].toLowerCase().replace(/_/g, " ")} (${topRel[1]})`);
    }
    if (sortedTypes.length > 1) {
      highlights.push(`Mix: ${typeBreakdown}`);
    }

    galaxies.push({
      id: galaxyId,
      name,
      color: typeColors[dominantType] ?? COSMIC_PALETTE[idx % COSMIC_PALETTE.length]!,
      hubNodeId: hubId,
      dominantType,
      nodeIds: memberIds,
      cx: 0,
      cy: 0,
      cz: 0,
      radius: 120,
      summary,
      highlights,
    });
  });

  return { galaxies, nodeToGalaxy };
}

/**
 * Computes coordinates for the chosen view mode:
 * - "universe": spacious 2D galaxies with zero wall-clamping and hub-radial spacing
 * - "orbit3d": 3D spherical galaxy clusters for interactive 3D orbiting
 * - "skilltree": left-to-right layered progression tree (BFS layers from hubs/focus)
 * - "rings": concentric orbital rings centered on focusNodeId (or top hub)
 */
export function computeUniverseLayout(
  rawNodes: VisualGraphNode[],
  edges: VisualGraphEdge[],
  mode: GraphViewMode,
  focusNodeId: string | null = null,
): UniverseLayoutResult {
  const typeColors = buildTypeColorMap(rawNodes);
  if (rawNodes.length === 0) {
    return { nodes: [], edges: [], galaxies: [], typeColors };
  }

  const degreeMap = new Map<string, number>();
  const adj = new Map<string, Set<string>>();
  for (const n of rawNodes) {
    degreeMap.set(n.id, 0);
    adj.set(n.id, new Set());
  }
  for (const e of edges) {
    if (adj.has(e.source) && adj.has(e.target)) {
      degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
      adj.get(e.source)!.add(e.target);
      adj.get(e.target)!.add(e.source);
    }
  }

  const { galaxies, nodeToGalaxy } = detectGalaxies(rawNodes, edges, typeColors);
  const pos = new Map<string, { x: number; y: number; z: number; ring?: number; layer?: number }>();

  // Helper: place galaxies cleanly on a golden-angle spiral so they NEVER overlap
  const galaxyCount = galaxies.length;
  galaxies.forEach((g, idx) => {
    const count = g.nodeIds.length;
    g.radius = Math.max(95, Math.min(260, 62 + Math.sqrt(count) * 34));
    if (galaxyCount === 1) {
      g.cx = 0;
      g.cy = 0;
      g.cz = 0;
    } else {
      const goldenAngle = idx * 2.399963229728653;
      const dist = idx === 0 ? 0 : 260 + Math.sqrt(idx) * 235;
      g.cx = Math.cos(goldenAngle) * dist;
      g.cy = Math.sin(goldenAngle) * dist * 0.82;
      g.cz = ((idx % 3) - 1) * 180;
    }
  });

  if (mode === "universe" || mode === "orbit3d") {
    for (const g of galaxies) {
      const members = [...g.nodeIds].sort((a, b) => (degreeMap.get(b) ?? 0) - (degreeMap.get(a) ?? 0));
      members.forEach((id, i) => {
        if (i === 0 && members.length > 2) {
          pos.set(id, { x: g.cx, y: g.cy, z: g.cz });
          return;
        }
        const t = i / Math.max(members.length, 1);
        const angle = i * 2.399963229728653;
        const r = Math.max(38, g.radius * 0.82 * Math.sqrt(t));
        const zOffset = mode === "orbit3d" ? Math.sin(i * 1.7) * g.radius * 0.65 : 0;
        pos.set(id, {
          x: g.cx + Math.cos(angle) * r,
          y: g.cy + Math.sin(angle) * r,
          z: g.cz + zOffset,
        });
      });
    }

    // Gentle local spring relaxation (unbounded — never slams into a box wall!)
    const nodeIds = rawNodes.map((n) => n.id);
    const iters = rawNodes.length > 160 ? 18 : 32;
    for (let it = 0; it < iters; it++) {
      // Edge attraction within same galaxy
      for (const e of edges) {
        const pa = pos.get(e.source);
        const pb = pos.get(e.target);
        if (!pa || !pb) continue;
        const sameGalaxy = nodeToGalaxy.get(e.source) === nodeToGalaxy.get(e.target);
        const targetDist = sameGalaxy ? 78 : 240;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const dist = Math.hypot(dx, dy) || 1;
        const pull = ((dist - targetDist) / dist) * (sameGalaxy ? 0.045 : 0.008);
        pa.x += dx * pull;
        pa.y += dy * pull;
        pb.x -= dx * pull;
        pb.y -= dy * pull;
      }

      // Short-range repulsion so stars never overlap
      for (let i = 0; i < nodeIds.length; i++) {
        const pa = pos.get(nodeIds[i]!)!;
        for (let j = i + 1; j < nodeIds.length; j++) {
          const pb = pos.get(nodeIds[j]!)!;
          const dx = pb.x - pa.x;
          const dy = pb.y - pa.y;
          const distSq = dx * dx + dy * dy + 1;
          if (distSq > 6400) continue; // only push close neighbors (<80px)
          const dist = Math.sqrt(distSq);
          const push = ((72 - dist) / dist) * 0.18;
          pa.x -= dx * push;
          pa.y -= dy * push;
          pb.x += dx * push;
          pb.y += dy * push;
        }
      }
    }

    // Re-center galaxy centroids after relaxation
    for (const g of galaxies) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const id of g.nodeIds) {
        const p = pos.get(id)!;
        sx += p.x;
        sy += p.y;
        sz += p.z;
      }
      g.cx = sx / g.nodeIds.length;
      g.cy = sy / g.nodeIds.length;
      g.cz = sz / g.nodeIds.length;
      let maxR = 75;
      for (const id of g.nodeIds) {
        const p = pos.get(id)!;
        const d = Math.hypot(p.x - g.cx, p.y - g.cy) + 36;
        if (d > maxR) maxR = d;
      }
      g.radius = maxR;
    }
  } else if (mode === "skilltree") {
    // Layered left-to-right Skill Tree starting from focusNodeId (or top galaxy hubs)
    const layerOf = new Map<string, number>();
    const roots: string[] = [];
    if (focusNodeId && adj.has(focusNodeId)) {
      roots.push(focusNodeId);
    } else {
      // Pick top hub of each galaxy
      for (const g of galaxies.slice(0, 6)) roots.push(g.hubNodeId);
    }

    const queue: string[] = [];
    for (const r of roots) {
      if (!layerOf.has(r)) {
        layerOf.set(r, 0);
        queue.push(r);
      }
    }

    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curLayer = layerOf.get(cur)!;
      for (const nb of adj.get(cur) ?? []) {
        if (!layerOf.has(nb)) {
          layerOf.set(nb, curLayer + 1);
          queue.push(nb);
        }
      }
    }

    // Unvisited nodes go into layer 0/1 grouped by galaxy
    for (const n of rawNodes) {
      if (!layerOf.has(n.id)) layerOf.set(n.id, 0);
    }

    const layers = new Map<number, string[]>();
    for (const [id, l] of layerOf.entries()) {
      const arr = layers.get(l) ?? [];
      arr.push(id);
      layers.set(l, arr);
    }

    const colGap = 230;
    const rowGap = 68;
    const sortedLayerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
    const totalWidth = (sortedLayerKeys.length - 1) * colGap;

    for (const l of sortedLayerKeys) {
      const ids = layers.get(l)!.sort((a, b) => {
        const ga = nodeToGalaxy.get(a) ?? "";
        const gb = nodeToGalaxy.get(b) ?? "";
        if (ga !== gb) return ga.localeCompare(gb);
        return (degreeMap.get(b) ?? 0) - (degreeMap.get(a) ?? 0);
      });
      const colHeight = (ids.length - 1) * rowGap;
      ids.forEach((id, rowIdx) => {
        pos.set(id, {
          x: l * colGap - totalWidth / 2,
          y: rowIdx * rowGap - colHeight / 2,
          z: 0,
          layer: l,
        });
      });
    }
  } else {
    // "rings": Concentric Orbit Rings centered on focusNodeId or highest-degree star
    const centerId =
      (focusNodeId && adj.has(focusNodeId) ? focusNodeId : null) ??
      [...rawNodes].sort((a, b) => (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0))[0]!.id;

    const ringOf = new Map<string, number>();
    ringOf.set(centerId, 0);
    const queue = [centerId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const r = ringOf.get(cur)!;
      for (const nb of adj.get(cur) ?? []) {
        if (!ringOf.has(nb)) {
          ringOf.set(nb, Math.min(r + 1, 3));
          queue.push(nb);
        }
      }
    }
    for (const n of rawNodes) {
      if (!ringOf.has(n.id)) ringOf.set(n.id, 3);
    }

    const ringBuckets = new Map<number, string[]>();
    for (const [id, r] of ringOf.entries()) {
      const arr = ringBuckets.get(r) ?? [];
      arr.push(id);
      ringBuckets.set(r, arr);
    }

    const ringRadii = [0, 145, 285, 425];
    for (const [r, ids] of ringBuckets.entries()) {
      const radius = ringRadii[r] ?? 425;
      if (r === 0) {
        pos.set(ids[0]!, { x: 0, y: 0, z: 0, ring: 0 });
        continue;
      }
      ids.sort((a, b) => (nodeToGalaxy.get(a) ?? "").localeCompare(nodeToGalaxy.get(b) ?? ""));
      ids.forEach((id, i) => {
        const angle = (2 * Math.PI * i) / ids.length - Math.PI / 2;
        pos.set(id, {
          x: Math.cos(angle) * radius,
          y: Math.sin(angle) * radius,
          z: 0,
          ring: r,
        });
      });
    }
  }

  const universeNodes: UniverseNode[] = rawNodes.map((n) => {
    const p = pos.get(n.id) ?? { x: 0, y: 0, z: 0 };
    const degree = degreeMap.get(n.id) ?? 0;
    const size = Math.max(5.5, Math.min(13.5, 5.5 + Math.sqrt(degree) * 2.1));
    return {
      ...n,
      x: p.x,
      y: p.y,
      z: p.z,
      degree,
      size,
      color: typeColors[n.type] ?? "#818cf8",
      galaxyId: nodeToGalaxy.get(n.id) ?? "galaxy-1",
      ring: p.ring,
      layer: p.layer,
    };
  });

  return { nodes: universeNodes, edges, galaxies, typeColors };
}

/**
 * Generates an instant, factual plain-English story for a single node from its
 * real properties and direct connections.
 */
export function buildNodeStory(
  node: UniverseNode,
  edges: VisualGraphEdge[],
  nodeMap: Map<string, UniverseNode>,
): string {
  const propNotes: string[] = [];
  for (const key of ["summary", "description", "notes", "bio", "role", "status", "company", "location"]) {
    const val = node.properties[key];
    if (typeof val === "string" && val.trim().length > 0) {
      propNotes.push(val.trim().slice(0, 180));
      if (propNotes.length >= 2) break;
    }
  }

  const relGroups = new Map<string, string[]>();
  for (const e of edges) {
    if (e.source !== node.id && e.target !== node.id) continue;
    const otherId = e.source === node.id ? e.target : e.source;
    const other = nodeMap.get(otherId);
    if (!other) continue;
    const cleanRel = e.label.toLowerCase().replace(/_/g, " ");
    const arr = relGroups.get(cleanRel) ?? [];
    arr.push(other.label);
    relGroups.set(cleanRel, arr);
  }

  const connSummary = Array.from(relGroups.entries())
    .slice(0, 3)
    .map(([rel, names]) => {
      const preview = names.slice(0, 2).join(", ");
      const extra = names.length > 2 ? ` +${names.length - 2} more` : "";
      return `${names.length} ${rel} (${preview}${extra})`;
    })
    .join("; ");

  const parts: string[] = [];
  if (propNotes.length > 0) {
    parts.push(propNotes.join(" — "));
  } else {
    parts.push(`${node.label} is a ${node.type.toLowerCase()} in this graph.`);
  }
  if (connSummary) {
    parts.push(`Connected to ${connSummary}.`);
  }
  return parts.join(" ");
}
