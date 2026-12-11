export interface VisualGraphNode {
  id: string;
  label: string;
  type: string;
  properties: Record<string, unknown>;
  x: number;
  y: number;
}

export interface VisualGraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface ExtractedVisualGraph {
  nodes: VisualGraphNode[];
  edges: VisualGraphEdge[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nodeIdFromRecord(rec: Record<string, unknown>, fallback: string): string {
  const rid = rec["@rid"] ?? rec["rid"] ?? rec["id"] ?? rec["key"] ?? rec["_id"];
  if (typeof rid === "string" && rid.trim()) return rid.trim();
  if (typeof rid === "number") return String(rid);
  return fallback;
}

function nodeTypeFromRecord(rec: Record<string, unknown>): string {
  const raw = rec["@type"] ?? rec["type"] ?? rec["label"] ?? rec["kind"];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return "Vertex";
}

function nodeLabelFromRecord(rec: Record<string, unknown>, fallbackId: string): string {
  for (const key of ["name", "title", "label", "key", "slug", "email", "id"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 42);
    }
  }
  return fallbackId.slice(0, 28);
}

function cleanProperties(rec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k.startsWith("@") && k !== "@type" && k !== "@rid") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Extracts visual nodes and directed edges from ArcadeDB OpenCypher / SQL rows.
 * Supports `{ a, rel, b }`, `{ source, edge, target }`, `{ n }`, or arbitrary
 * records containing vertex objects (`@rid` / `@type` / `key`).
 */
export function extractVisualGraphFromRows(
  rows: Array<Record<string, unknown>>,
  maxNodes = 80,
): ExtractedVisualGraph {
  const nodeMap = new Map<string, Omit<VisualGraphNode, "x" | "y">>();
  const edgeMap = new Map<string, VisualGraphEdge>();
  let fallbackCounter = 0;

  const registerNode = (rec: Record<string, unknown>): string | null => {
    const id = nodeIdFromRecord(rec, `node-${++fallbackCounter}`);
    if (!nodeMap.has(id)) {
      if (nodeMap.size >= maxNodes) return null;
      nodeMap.set(id, {
        id,
        label: nodeLabelFromRecord(rec, id),
        type: nodeTypeFromRecord(rec),
        properties: cleanProperties(rec),
      });
    }
    return id;
  };

  for (const row of rows) {
    // Pattern 1: explicit edge triple { a, rel/r, b } or { from, rel, to } or { source, edge, target }
    const left = row["a"] ?? row["from"] ?? row["source"] ?? row["src"];
    const right = row["b"] ?? row["to"] ?? row["target"] ?? row["dst"];
    if (isRecord(left) && isRecord(right)) {
      const sourceId = registerNode(left);
      const targetId = registerNode(right);
      if (sourceId && targetId) {
        const rawRel = row["rel"] ?? row["r"] ?? row["edge"] ?? row["relation"];
        let relLabel = "LINKS";
        if (typeof rawRel === "string" && rawRel.trim()) {
          relLabel = rawRel.trim();
        } else if (isRecord(rawRel)) {
          const t = rawRel["@type"] ?? rawRel["type"] ?? rawRel["label"];
          if (typeof t === "string" && t.trim()) relLabel = t.trim();
        }
        const edgeId = `${sourceId}::${relLabel}::${targetId}`;
        if (!edgeMap.has(edgeId)) {
          edgeMap.set(edgeId, { id: edgeId, source: sourceId, target: targetId, label: relLabel });
        }
      }
      continue;
    }

    // Pattern 2: single node column { n } / { v } / { node } or top-level ArcadeDB vertex row
    const candidate = row["n"] ?? row["v"] ?? row["node"] ?? (row["@rid"] || row["@type"] ? row : null);
    if (isRecord(candidate)) {
      registerNode(candidate);
      continue;
    }

    // Pattern 3: scan any nested vertex-like values in the row
    for (const val of Object.values(row)) {
      if (isRecord(val) && (val["@rid"] || val["@type"] || val["key"] || val["name"])) {
        registerNode(val);
      }
    }
  }

  return layoutGraph(Array.from(nodeMap.values()), Array.from(edgeMap.values()));
}

/**
 * Deterministic force-spring layout over a fixed 920×540 canvas so graphs render
 * cleanly with zero jitter and readable spacing across refreshes.
 */
export function layoutGraph(
  rawNodes: Array<Omit<VisualGraphNode, "x" | "y">>,
  edges: VisualGraphEdge[],
  width = 920,
  height = 540,
): ExtractedVisualGraph {
  const n = rawNodes.length;
  if (n === 0) return { nodes: [], edges: [] };

  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * (n <= 6 ? 0.28 : 0.36);

  // Group initial circle placement by vertex type for cleaner visual clustering.
  const sorted = [...rawNodes].sort((a, b) =>
    a.type !== b.type ? a.type.localeCompare(b.type) : a.id.localeCompare(b.id),
  );

  const nodes: VisualGraphNode[] = sorted.map((node, i) => {
    const angle = (2 * Math.PI * i) / Math.max(n, 1) - Math.PI / 2;
    return {
      ...node,
      x: n === 1 ? cx : cx + Math.cos(angle) * radius,
      y: n === 1 ? cy : cy + Math.sin(angle) * radius,
    };
  });

  if (n > 1) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const iterations = Math.min(90, 30 + n * 2);
    const pad = 54;
    const idealLen = Math.max(95, Math.min(165, 900 / Math.sqrt(n)));

    for (let iter = 0; iter < iterations; iter += 1) {
      const cool = 1 - iter / iterations;
      const fx = new Array<number>(n).fill(0);
      const fy = new Array<number>(n).fill(0);

      // Pairwise repulsion
      for (let i = 0; i < n; i += 1) {
        const a = nodes[i]!;
        for (let j = i + 1; j < n; j += 1) {
          const b = nodes[j]!;
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dist = Math.hypot(dx, dy) || 0.5;
          const force = (idealLen * idealLen) / (dist * dist) * 1.4;
          const ux = (dx / dist) * force;
          const uy = (dy / dist) * force;
          fx[i] = fx[i]! + ux;
          fy[i] = fy[i]! + uy;
          fx[j] = fx[j]! - ux;
          fy[j] = fy[j]! - uy;
        }
      }

      // Edge spring attraction
      for (const edge of edges) {
        const s = byId.get(edge.source);
        const t = byId.get(edge.target);
        if (!s || !t || s === t) continue;
        const si = nodes.indexOf(s);
        const ti = nodes.indexOf(t);
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.hypot(dx, dy) || 0.5;
        const pull = (dist - idealLen) * 0.065;
        const ux = (dx / dist) * pull;
        const uy = (dy / dist) * pull;
        fx[si] = fx[si]! + ux;
        fy[si] = fy[si]! + uy;
        fx[ti] = fx[ti]! - ux;
        fy[ti] = fy[ti]! - uy;
      }

      // Gentle gravity toward center + bounded step
      const maxStep = 16 * cool + 1.5;
      for (let i = 0; i < n; i += 1) {
        const node = nodes[i]!;
        const gx = (cx - node.x) * 0.02;
        const gy = (cy - node.y) * 0.02;
        const dx = fx[i]! + gx;
        const dy = fy[i]! + gy;
        const mag = Math.hypot(dx, dy) || 1;
        const step = Math.min(maxStep, mag);
        node.x = Math.max(pad, Math.min(width - pad, node.x + (dx / mag) * step));
        node.y = Math.max(pad, Math.min(height - pad, node.y + (dy / mag) * step));
      }
    }
  }

  const validIds = new Set(nodes.map((node) => node.id));
  const validEdges = edges.filter((e) => validIds.has(e.source) && validIds.has(e.target));
  return { nodes, edges: validEdges };
}

const TYPE_PALETTE = [
  "#38bdf8", // sky
  "#a78bfa", // violet
  "#34d399", // emerald
  "#fbbf24", // amber
  "#f472b6", // pink
  "#fb923c", // orange
  "#2dd4bf", // teal
  "#818cf8", // indigo
];

export function colorForVertexType(type: string): string {
  let hash = 0;
  for (let i = 0; i < type.length; i += 1) {
    hash = (hash * 31 + type.charCodeAt(i)) >>> 0;
  }
  return TYPE_PALETTE[hash % TYPE_PALETTE.length]!;
}
