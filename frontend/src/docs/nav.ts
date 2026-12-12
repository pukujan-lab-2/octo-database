/** The docs table of contents, in reading order.
 *
 *  `href` is the whole truth about a page's address, so the sidebar, the
 *  top tabs, instant search, the previous/next footer and the router all read
 *  the same list.
 */

export type DocsTab = "start" | "guides" | "reference";

export interface DocsPageEntry {
  /** Route segment. Empty for the index page. */
  slug: string;
  href: string;
  title: string;
  tab: DocsTab;
  summary: string;
  keywords: string[];
}

export interface DocsSection {
  label: string;
  pages: DocsPageEntry[];
}

export interface DocsTopTab {
  label: string;
  href: string;
  external?: boolean;
  matchTab?: DocsTab;
}

export const DOCS_TOP_TABS: DocsTopTab[] = [
  { label: "Start", href: "/docs", matchTab: "start" },
  { label: "Guides", href: "/docs/sql", matchTab: "guides" },
  { label: "Architecture", href: "/architecture", external: true },
  { label: "API Reference", href: "/docs/api", matchTab: "reference" },
  { label: "Latest", href: "/latest", external: true },
];

export const DOCS_SECTIONS: DocsSection[] = [
  {
    label: "Getting started",
    pages: [
      {
        slug: "",
        href: "/docs",
        title: "Overview",
        tab: "start",
        summary: "Understand Octo's three-engine workspace model, scoped API keys, and capability discovery.",
        keywords: ["overview", "workspace", "three engines", "postgres", "qdrant", "arcadedb", "capabilities"],
      },
      {
        slug: "quickstart",
        href: "/docs/quickstart",
        title: "Quickstart",
        tab: "start",
        summary: "Mint a workspace key, run your first SQL query, upload a file, and search in five minutes.",
        keywords: ["quickstart", "getting started", "first query", "curl", "setup", "key", "token"],
      },
      {
        slug: "authentication",
        href: "/docs/authentication",
        title: "Authentication",
        tab: "start",
        summary: "Configure workspace keys, capability scopes, role checks, and OAuth 2.1 tokens.",
        keywords: ["auth", "api key", "bearer", "scopes", "read", "write", "mfa", "totp", "oauth"],
      },
    ],
  },
  {
    label: "Guides",
    pages: [
      {
        slug: "sql",
        href: "/docs/sql",
        title: "Running SQL",
        tab: "guides",
        summary: "Query each project's isolated PostgreSQL 16 database with parameterized statements and row limits.",
        keywords: ["sql", "postgres", "postgresql", "database", "query", "parameterized", "rls", "migrations"],
      },
      {
        slug: "files",
        href: "/docs/files",
        title: "Files and publishing",
        tab: "guides",
        summary: "Store active bytes in Cloudflare R2, encrypt cold Google Drive archives, and publish public files.",
        keywords: ["files", "r2", "cloudflare r2", "google drive", "encrypted archive", "octoenc1", "thumbnails", "upload"],
      },
      {
        slug: "analytics",
        href: "/docs/analytics",
        title: "Analytics",
        tab: "guides",
        summary: "Schedule Postgres-to-Parquet exports, query DuckLake ACID snapshots with DuckDB, and write rollups back.",
        keywords: ["analytics", "duckdb", "ducklake", "parquet", "zstd", "snapshots", "export", "scheduled"],
      },
      {
        slug: "retrieval",
        href: "/docs/retrieval",
        title: "Retrieval and graph",
        tab: "guides",
        summary: "Run quantized Qdrant hybrid & visual search alongside isolated ArcadeDB OpenCypher graphs.",
        keywords: ["search", "rag", "qdrant", "vector", "multimodal", "bm25", "arcadedb", "opencypher", "graph", "ledger"],
      },
      {
        slug: "vault",
        href: "/docs/vault",
        title: "Vault",
        tab: "guides",
        summary: "Save vendor secrets once and relay outbound requests cleanly without exposing keys to agents.",
        keywords: ["vault", "relay", "secrets", "aes-256-gcm", "credentials", "lease", "proxy"],
      },
      {
        slug: "mcp",
        href: "/docs/mcp",
        title: "MCP",
        tab: "guides",
        summary: "Connect agents over Streamable HTTP or Compact Thin Mode with capability-filtered tool discovery.",
        keywords: ["mcp", "thin mode", "agents", "streamable http", "tools", "stdio", "surfaces"],
      },
    ],
  },
  {
    label: "Reference",
    pages: [
      {
        slug: "api",
        href: "/docs/api",
        title: "API reference",
        tab: "reference",
        summary: "Browse every workspace HTTP route, capability action, caller role, and scope preset.",
        keywords: ["api", "endpoints", "routes", "capabilities", "scopes", "roles", "health"],
      },
      {
        slug: "policy",
        href: "/docs/policy",
        title: "Adopter policy",
        tab: "reference",
        summary: "Learn how downstream apps connect to Octo, isolate environments, and avoid duplicating storage.",
        keywords: ["policy", "adopter", "isolation", "security", "integration", "best practices"],
      },
    ],
  },
];

export const DOCS_PAGES: DocsPageEntry[] = DOCS_SECTIONS.flatMap((section) => section.pages);

export function findDocsPage(slug: string): DocsPageEntry | undefined {
  return DOCS_PAGES.find((page) => page.slug === slug);
}

/** The pages on either side of this one in reading order. */
export function docNeighbours(slug: string): {
  previous: DocsPageEntry | null;
  next: DocsPageEntry | null;
} {
  const index = DOCS_PAGES.findIndex((page) => page.slug === slug);
  if (index === -1) return { previous: null, next: null };
  return {
    previous: index > 0 ? DOCS_PAGES[index - 1] : null,
    next: index < DOCS_PAGES.length - 1 ? DOCS_PAGES[index + 1] : null,
  };
}
