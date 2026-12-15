import type { ComponentType } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  ChevronRight,
  Database,
  HardDrive,
  KeyRound,
  Layers,
  Rocket,
  Search,
  Terminal,
} from "lucide-react";
import { C, CodeBlock, H2, P } from "@/docs/blocks";

interface GuideCardSpec {
  title: string;
  body: string;
  href: string;
  icon: ComponentType<{ className?: string }>;
  external?: boolean;
}

const CORE_GUIDES: GuideCardSpec[] = [
  {
    title: "Quickstart",
    body: "Mint a workspace key, run your first SQL query, store a file, and search across documents in five minutes.",
    href: "/docs/quickstart",
    icon: Rocket,
  },
  {
    title: "Running SQL",
    body: "Query an isolated PostgreSQL 16 database per project with parameterized statements and row-level isolation.",
    href: "/docs/sql",
    icon: Database,
  },
  {
    title: "Retrieval & Graphs",
    body: "Combine quantized Qdrant vector and visual search with live Postgres hydration and isolated ArcadeDB OpenCypher graphs.",
    href: "/docs/retrieval",
    icon: Search,
  },
  {
    title: "Files & Encrypted Archives",
    body: "Serve active media from Cloudflare R2 while encrypting external Google Drive cold archives per workspace.",
    href: "/docs/files",
    icon: HardDrive,
  },
  {
    title: "DuckLake Analytics",
    body: "Schedule Postgres-to-Parquet exports, query ACID DuckLake snapshots in DuckDB, and write rollups back to SQL.",
    href: "/docs/analytics",
    icon: BarChart3,
  },
  {
    title: "MCP & Agent Tools",
    body: "Connect agents over Streamable HTTP or Compact Thin Mode with 5 progressive discovery tools filtered by key scope.",
    href: "/docs/mcp",
    icon: Terminal,
  },
];

const REFERENCE_GUIDES: GuideCardSpec[] = [
  {
    title: "Authentication & Vault",
    body: "Configure bearer scopes, step-up MFA confirmation gates, and Vault header relays so agents never read secrets.",
    href: "/docs/authentication",
    icon: KeyRound,
  },
  {
    title: "API Reference",
    body: "Inspect every workspace HTTP route, capability action, required scope, and role rule directly from the server catalogue.",
    href: "/docs/api",
    icon: BookOpen,
  },
  {
    title: "Architecture & Stack",
    body: "Explore Octo's three-engine split, prior replaced systems like FalkorDB, and our open architecture decision log.",
    href: "/architecture",
    icon: Layers,
    external: true,
  },
];

function GuideCard({ card }: { card: GuideCardSpec }) {
  const Icon = card.icon;
  const content = (
    <div className="group flex h-full flex-col justify-between rounded-xl border border-border bg-card p-6 transition-all hover:border-primary/50 hover:shadow-md">
      <div>
        <div
          className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-lg border"
          style={{
            backgroundColor: "rgba(213, 243, 79, 0.14)",
            borderColor: "rgba(7, 94, 81, 0.35)",
          }}
        >
          <Icon className="h-5 w-5 text-primary" />
        </div>
        <h3 className="font-display text-lg font-semibold tracking-tight text-foreground">
          {card.title}
        </h3>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{card.body}</p>
      </div>
      <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-primary">
        Read More
        <ChevronRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
      </span>
    </div>
  );

  if (card.external) {
    return (
      <a href={card.href} className="block h-full">
        {content}
      </a>
    );
  }

  return (
    <Link to={card.href} className="block h-full">
      {content}
    </Link>
  );
}

function HeroWorkspacePreview() {
  return (
    <div
      className="relative overflow-hidden rounded-xl border border-[#F6F5EF]/15 bg-[#0A1915]/95 p-4 shadow-2xl"
      aria-hidden="true"
    >
      <div className="mb-3.5 flex items-center justify-between border-b border-[#F6F5EF]/10 pb-2.5">
        <div className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[#F6F5EF]/20" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#F6F5EF]/20" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#F6F5EF]/20" />
        </div>
        <span className="font-mono text-[10px] tracking-wider text-[#F6F5EF]/55">
          workspace · nyc-map-agent
        </span>
      </div>

      <div className="space-y-2.5">
        <div className="flex items-center justify-between rounded-lg border border-[#D5F34F]/30 bg-[#122823] px-3 py-2">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-[#D5F34F]">
              01 Canonical State
            </p>
            <p className="text-xs font-semibold text-[#F6F5EF]">PostgreSQL 16 + RLS</p>
          </div>
          <span className="rounded bg-[#D5F34F] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#122823]">
            LIVE
          </span>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-[#F6F5EF]/12 bg-[#122823]/75 px-3 py-2">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-[#F6F5EF]/60">
              02 AI Search
            </p>
            <p className="text-xs font-semibold text-[#F6F5EF]">Qdrant · Hybrid &amp; Visual</p>
          </div>
          <span className="font-mono text-[10px] text-[#D5F34F]">0 drift</span>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-[#F6F5EF]/12 bg-[#122823]/75 px-3 py-2">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-[#F6F5EF]/60">
              03 Knowledge Graph
            </p>
            <p className="text-xs font-semibold text-[#F6F5EF]">ArcadeDB · OpenCypher</p>
          </div>
          <span className="font-mono text-[10px] text-[#F6F5EF]/65">isolated ns</span>
        </div>
      </div>

      <div className="mt-3.5 flex items-center justify-between border-t border-[#F6F5EF]/10 pt-2.5 font-mono text-[10px] text-[#F6F5EF]/60">
        <span>MCP Thin Mode · 5 tools</span>
        <span className="text-[#D5F34F]">Vault Relay active</span>
      </div>
    </div>
  );
}

export function OverviewPage() {
  return (
    <div className="space-y-14">
      <section
        className="relative overflow-hidden rounded-2xl border border-[#1d3a32] px-6 py-8 sm:px-10 sm:py-10"
        style={{
          background:
            "radial-gradient(circle at 82% 24%, rgba(213, 243, 79, 0.16), transparent 44%), linear-gradient(135deg, #122823 0%, #0d1f1b 55%, #081411 100%)",
        }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 opacity-20"
          style={{
            backgroundImage: "radial-gradient(rgba(246, 245, 239, 0.28) 1px, transparent 1px)",
            backgroundSize: "24px 24px",
          }}
        />
        <div className="relative grid items-center gap-8 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.95fr)]">
          <div>
            <p className="inline-flex items-center gap-2 rounded-full border border-[#D5F34F]/35 bg-[#075E51]/45 px-3 py-1 font-mono text-[11px] uppercase tracking-[0.14em] text-[#D5F34F]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#D5F34F]" />
              Three-engine data platform · Apache 2.0
            </p>
            <h1 className="mt-4 font-display text-3xl font-bold tracking-tight text-[#F6F5EF] sm:text-5xl">
              Build with Octo
            </h1>
            <p className="mt-3 max-w-xl text-base leading-relaxed text-[#F6F5EF]/80 sm:text-lg">
              One workspace per project, one scoped API key across PostgreSQL 16, Qdrant search,
              ArcadeDB graphs, DuckLake analytics, and R2 files with encrypted cold archives.
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <Link
                to="/docs/quickstart"
                className="inline-flex h-10 items-center gap-2 rounded-lg px-5 text-sm font-semibold transition-transform hover:brightness-95"
                style={{ backgroundColor: "#D5F34F", color: "#122823" }}
              >
                Get Started
                <ArrowRight className="h-4 w-4" />
              </Link>
              <a
                href="/architecture"
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-[#F6F5EF]/25 bg-[#F6F5EF]/5 px-5 text-sm font-medium text-[#F6F5EF] transition-colors hover:border-[#D5F34F]/60 hover:bg-[#F6F5EF]/10"
              >
                Explore Architecture
              </a>
            </div>
          </div>

          <HeroWorkspacePreview />
        </div>
      </section>

      <section aria-labelledby="capabilities">
        <div className="mb-6">
          <h2
            id="capabilities"
            className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl"
          >
            Core capabilities
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground sm:text-base">
            Set up your first workspace and connect your application or coding agents on one key.
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {CORE_GUIDES.map((card) => (
            <GuideCard key={card.title} card={card} />
          ))}
        </div>
      </section>

      <section aria-labelledby="reference">
        <div className="mb-6">
          <h2
            id="reference"
            className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl"
          >
            Security, Reference &amp; Architecture
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground sm:text-base">
            Permission boundaries, complete endpoint specifications, and open engine tradeoffs.
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {REFERENCE_GUIDES.map((card) => (
            <GuideCard key={card.title} card={card} />
          ))}
        </div>
      </section>

      <section className="max-w-3xl border-t border-border pt-8">
        <H2 id="the-model">The workspace model</H2>
        <P>
          A <strong>workspace</strong> is Octo&apos;s tenancy boundary. Every project owns its own
          Postgres database, Qdrant search partition, isolated ArcadeDB graph namespaces, Cloudflare R2
          files, DuckLake analytics snapshots, and OpenTelemetry trace project. Nothing crosses
          between workspaces: another workspace&apos;s resource always answers <C>404</C>, never{" "}
          <C>403</C>.
        </P>
        <P>
          <strong>Platform vs. app boundary:</strong> Octo provisions the generic data, search,
          analytics, storage, and vault shelves plus built-in file indexing. Each project runs its
          own custom background workers and ingestion pipelines alongside it over Octo&apos;s public
          surfaces, while app hosting and server operations live outside Octo.
        </P>
        <CodeBlock
          label="text"
          code={`account
└── workspace            <- strict tenancy boundary
    ├── database         <- PostgreSQL 16 + row-level security + lexical BM25
    ├── search           <- Qdrant quantized dense & multimodal index (0 drift)
    ├── graph            <- ArcadeDB per-namespace OpenCypher + epistemic ledger
    ├── files            <- Cloudflare R2 active storage + AES-256-GCM Drive archives
    ├── analytics        <- DuckLake ACID snapshots + Zstd Parquet rollups
    └── vault & traces   <- AES-256-GCM credential relay + Phoenix OTLP traces`}
        />

        <H2 id="first-call">The shape of every call</H2>
        <P>
          Present your key as a bearer token. Paths are organized by capability family and return
          clean JSON. Run SQL straight against your workspace&apos;s isolated Postgres database:
        </P>
        <CodeBlock
          label="bash"
          code={`curl -s https://octodb.design-bakery.com/api/workspaces/$OCTO_WORKSPACE_ID/query \\
  -H "Authorization: Bearer $OCTO_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"sql": "select 1 as ok"}'`}
        />

        <H2 id="discovery">Live capability discovery</H2>
        <P>
          Never guess what a key can run: <C>GET /api/capabilities</C> returns the exact list of
          actions allowed for your bearer key&apos;s scopes and workspace role.
        </P>
        <CodeBlock
          label="bash"
          code={`curl -s https://octodb.design-bakery.com/api/capabilities?workspaceId=$OCTO_WORKSPACE_ID \\
  -H "Authorization: Bearer $OCTO_API_KEY"`}
          caption="Actions missing from this list are blocked for the presented key; unavailable lists optional integrations not configured on the host."
        />
      </section>
    </div>
  );
}
