import { EXTRA_ROUTES, capabilityGroups } from "./api-catalogue";
import { DOCS_PAGES } from "./nav";

export type DocsSearchCategory = "Page" | "Architecture" | "API Route";

export interface DocsSearchItem {
  id: string;
  title: string;
  subtitle: string;
  category: DocsSearchCategory;
  href: string;
  external?: boolean;
  keywords: string[];
}

const ARCHITECTURE_SEARCH_ITEMS: DocsSearchItem[] = [
  {
    id: "arch:overview",
    title: "Architecture & Stack Overview",
    subtitle: "How Octo separates PostgreSQL 16, Qdrant, ArcadeDB, and prior replaced engines.",
    category: "Architecture",
    href: "/architecture",
    external: true,
    keywords: ["architecture", "stack", "three engines", "decisions", "alternatives"],
  },
  {
    id: "arch:postgresql",
    title: "PostgreSQL 16 (+ ParadeDB & VectorChord)",
    subtitle: "Canonical source of truth, row-level security, per-workspace SQL, and lexical BM25.",
    category: "Architecture",
    href: "/architecture/postgresql",
    external: true,
    keywords: ["postgres", "postgresql", "paradedb", "vectorchord", "bm25", "rls"],
  },
  {
    id: "arch:qdrant",
    title: "Qdrant Vector & Multimodal Search",
    subtitle: "Dedicated quantized vector index with mandatory workspace fencing and daily drift repair.",
    category: "Architecture",
    href: "/architecture/qdrant",
    external: true,
    keywords: ["qdrant", "vector", "multimodal", "drift", "quantization", "multi_vector"],
  },
  {
    id: "arch:arcadedb",
    title: "ArcadeDB Graph Engine",
    subtitle: "Per-workspace, per-namespace isolated OpenCypher property graphs replacing FalkorDB.",
    category: "Architecture",
    href: "/architecture/arcadedb",
    external: true,
    keywords: ["arcadedb", "graph", "opencypher", "gremlin", "falkordb", "knowledge graph"],
  },
  {
    id: "arch:ducklake",
    title: "DuckDB & DuckLake (Zstd Parquet)",
    subtitle: "ACID analytical snapshots and scheduled Postgres-to-Parquet exports on R2.",
    category: "Architecture",
    href: "/architecture/duckdb-ducklake",
    external: true,
    keywords: ["duckdb", "ducklake", "parquet", "zstd", "analytics", "snapshots"],
  },
  {
    id: "arch:r2-drive",
    title: "Cloudflare R2 & Encrypted Drive Archives",
    subtitle: "Active indexed media on R2 paired with per-workspace AES-256-GCM Google Drive archives.",
    category: "Architecture",
    href: "/architecture/r2-encrypted-drive",
    external: true,
    keywords: ["r2", "cloudflare r2", "google drive", "encrypted", "archive", "cold storage"],
  },
  {
    id: "arch:vault-relay",
    title: "Octo Vault Relay",
    subtitle: "Server-side vendor credential injection so agents use APIs without seeing raw keys.",
    category: "Architecture",
    href: "/architecture/vault-relay",
    external: true,
    keywords: ["vault", "relay", "credentials", "secrets", "aes-256-gcm"],
  },
  {
    id: "arch:mcp-thin",
    title: "MCP Streamable HTTP & Thin Mode",
    subtitle: "Progressive tool discovery cutting initial tool schema overhead by 94%.",
    category: "Architecture",
    href: "/architecture/mcp-thin-mode",
    external: true,
    keywords: ["mcp", "thin mode", "tools", "streamable http", "agents"],
  },
  {
    id: "arch:xstate",
    title: "XState v5 & TanStack Query",
    subtitle: "State-machine-hardened security flows and built-in Knowledge Graph Explorer.",
    category: "Architecture",
    href: "/architecture/xstate-tanstack",
    external: true,
    keywords: ["xstate", "tanstack query", "state machine", "mfa", "workspaces"],
  },
  {
    id: "arch:quint",
    title: "Quint & TLA+ Formal Verification",
    subtitle: "Design-time sync proofs, 500-step crash simulator, and live 3-container tests.",
    category: "Architecture",
    href: "/architecture/quint-tlaplus",
    external: true,
    keywords: ["quint", "tla+", "verification", "formal", "simulator", "dafny", "antithesis"],
  },
  {
    id: "arch:falkordb",
    title: "FalkorDB (Replaced Engine)",
    subtitle: "Why Octo replaced FalkorDB with ArcadeDB for namespace isolation and Apache 2.0 licensing.",
    category: "Architecture",
    href: "/architecture/falkordb",
    external: true,
    keywords: ["falkordb", "replaced", "arcadedb", "history"],
  },
];

function buildSearchIndex(): DocsSearchItem[] {
  const pageItems: DocsSearchItem[] = DOCS_PAGES.map((page) => ({
    id: `page:${page.slug || "overview"}`,
    title: page.title,
    subtitle: page.summary,
    category: "Page",
    href: page.href,
    keywords: page.keywords,
  }));

  const routeItems: DocsSearchItem[] = [
    ...capabilityGroups().flatMap((group) =>
      group.capabilities.map((cap) => ({
        id: `cap:${cap.action}`,
        title: `${cap.method} ${cap.path}`,
        subtitle: `${group.label} · ${cap.description}`,
        category: "API Route" as const,
        href: "/docs/api",
        keywords: [cap.action, group.key, group.label.toLowerCase(), cap.requiredScope, cap.method.toLowerCase()],
      })),
    ),
    ...EXTRA_ROUTES.map((route) => ({
      id: `route:${route.method}:${route.path}`,
      title: `${route.method} ${route.path}`,
      subtitle: route.summary,
      category: "API Route" as const,
      href: "/docs/api",
      keywords: [route.path, route.scope, route.method.toLowerCase()],
    })),
  ];

  return [...pageItems, ...ARCHITECTURE_SEARCH_ITEMS, ...routeItems];
}

export const DOCS_SEARCH_INDEX: DocsSearchItem[] = buildSearchIndex();

function scoreItem(item: DocsSearchItem, tokens: string[]): number {
  const title = item.title.toLowerCase();
  const subtitle = item.subtitle.toLowerCase();
  const keywords = item.keywords.map((k) => k.toLowerCase());
  const category = item.category.toLowerCase();

  let total = 0;
  for (const token of tokens) {
    let best = 0;
    if (title === token) best = 120;
    else if (title.startsWith(token)) best = 85;
    else if (title.includes(token)) best = 60;
    else if (keywords.some((k) => k === token)) best = 55;
    else if (keywords.some((k) => k.includes(token))) best = 40;
    else if (subtitle.includes(token) || category.includes(token)) best = 20;
    if (best === 0) return 0;
    total += best;
  }

  // Slightly favor primary guides/pages over individual endpoint entries on ties.
  if (item.category === "Page") total += 10;
  else if (item.category === "Architecture") total += 5;
  return total;
}

export function searchDocsCatalog(query: string, limit = 12): DocsSearchItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return DOCS_SEARCH_INDEX.filter((item) => item.category === "Page").slice(0, limit);
  }
  const tokens = normalized.split(/\s+/).filter(Boolean);
  return DOCS_SEARCH_INDEX.map((item) => ({ item, score: scoreItem(item, tokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}
