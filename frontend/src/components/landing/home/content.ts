/** Copy and links for the signed-out home. Every claim here is checked against
 *  PROJECT.md, the project's own live pages, or the owner's public posts. */

const IMG = "/brand/home";

export const HERO_IMAGE = `${IMG}/earth-at-night.jpg`;

export const HERO_LINES = [
  "Every project gets its own room.",
  "Your agent plugs in over MCP.",
  "Database, search and memory in one place.",
  "Keys your agents use but never see.",
];

export type Feature = {
  title: string;
  line: string;
  builtOn: string;
  href: string;
  image: string;
};

export const FEATURES: Feature[] = [
  { title: "Database", line: "Its own Postgres, reached with one key", builtOn: "Postgres 16 + pgvector", href: "/docs/sql", image: `${IMG}/server-monolith.jpg` },
  { title: "Search", line: "Ask your documents by meaning and by words", builtOn: "Hybrid search + reranker", href: "/docs/retrieval", image: `${IMG}/archive-drawers.jpg` },
  { title: "Memory", line: "Claims and evidence over time, as a graph", builtOn: "Ledger + FalkorDB", href: "/docs/retrieval", image: `${IMG}/fibre-lattice.jpg` },
  { title: "AI agents", line: "MCP tools, filtered to what the key can do", builtOn: "MCP Streamable HTTP", href: "/docs/mcp", image: `${IMG}/robot-key-card.jpg` },
  { title: "Analytics", line: "Big questions on the side, results back in SQL", builtOn: "DuckDB over Parquet", href: "/docs/analytics", image: `${IMG}/radio-telescope.jpg` },
  { title: "Traces", line: "Every step your agents take, per project", builtOn: "Phoenix", href: "/docs/api", image: `${IMG}/light-trails.jpg` },
  { title: "Vault", line: "Agents use keys they never see", builtOn: "AES-256-GCM relay", href: "/credential-plane", image: `${IMG}/vault-door.jpg` },
  { title: "Files", line: "Stored, published or archived cold", builtOn: "Cloudflare R2", href: "/docs/files", image: `${IMG}/tape-archive.jpg` },
];

export const STATEMENT = "Built once. Every project after it skips straight to the fun part.";

export const PROJECTS_HEADLINE = "3 of 5 hackathons won, Oct–Nov 2026.";

export type Project = {
  name: string;
  line: string;
  story: string;
  tag: string;
  href: string;
  image: string;
};

const LAB = "https://www.design-bakery.com/lab/projects";

export const PROJECTS: Project[] = [
  {
    name: "Owlswift",
    line: "Turn any source into a course: reading, video, audio, games, quizzes and a live tutor.",
    story: "Inspired by 3percentclub and the way they teach: hands-on AI education, free and open to everyone.",
    tag: "Education",
    href: "https://owlswift.com",
    image: `${LAB}/study-os.webp`,
  },
  {
    name: "Riley",
    line: "A phone screener that makes sure nurses hear back.",
    story: "Built at the Take2 voice agent hackathon after 30 interviews with healthcare workers. Live on a real phone number the same week.",
    tag: "Voice agent",
    href: "https://riley.design-bakery.com",
    image: `${LAB}/riley.webp`,
  },
  {
    name: "NYC Map Agent",
    line: "Get around New York by chat or voice, with the answer on the map.",
    story: "Best Overall at GISMO NYC GeoAI Hackathon 2026. Best Use of Tavily at 3percentclub's Spooky Civic AI Hackathon.",
    tag: "Best Overall",
    href: "https://nyc.design-bakery.com",
    image: `${LAB}/nyc-map-agent.webp`,
  },
  {
    name: "Swarm Studio",
    line: "Describe a product and a crew of agents builds it on a canvas you can steer.",
    story: "72 merged pull requests on day one. 16 agents built a 5-page site in 27 seconds.",
    tag: "Agents",
    href: "https://swarm.design-bakery.com",
    image: `${LAB}/swarm-studio.webp`,
  },
  {
    name: "Maybe Home",
    line: "A voice guide for first-time NYC homebuyers, in their own language.",
    story: "Built at the bilt.me Build Night at Corgi Cafe.",
    tag: "Voice agent",
    href: "https://www.design-bakery.com/work/maybe-home",
    image: `${LAB}/maybe-home.webp`,
  },
  {
    name: "Precedent",
    line: "Legal research that checks every cited case came from what it retrieved.",
    story: "Top 8 of 65 submissions at Daytona HackSprint #6 × Arize AI.",
    tag: "Top 8",
    href: "https://www.design-bakery.com/work/precedent",
    image: `${LAB}/precedent.webp`,
  },
];

export type PastEvent = { name: string; result: string; project: string; href: string };

export const PAST_EVENTS: PastEvent[] = [
  { name: "GISMO NYC GeoAI Hackathon", result: "Best Overall", project: "NYC Map Agent", href: "https://nyc.design-bakery.com" },
  { name: "3percentclub Spooky Civic AI Hackathon", result: "Best Use of Tavily", project: "NYC Map Agent", href: "https://nyc.design-bakery.com" },
  { name: "Take2 voice agent hackathon", result: "Live in a week", project: "Riley", href: "https://riley.design-bakery.com" },
  { name: "Daytona HackSprint #6 × Arize AI", result: "Top 8 of 65", project: "Precedent", href: "https://www.design-bakery.com/work/precedent" },
  { name: "bilt.me Build Night", result: "Shipped", project: "Maybe Home", href: "https://www.design-bakery.com/work/maybe-home" },
];

export type UpcomingEvent = { name: string; when: string; where: string; href: string };

const THREE_PERCENT_EVENTS = "https://www.3percentclub.org/events";

export const UPCOMING_EVENTS: UpcomingEvent[] = [
  { name: "Build Something with AI", when: "Wed, Jan 13 · 6:30 PM ET", where: "3percentclub · New York", href: THREE_PERCENT_EVENTS },
  { name: "AI Literacy for Founders, Regulators and Community Members", when: "Wed, Jan 27 · 6:30 PM ET", where: "3percentclub · near NYU", href: THREE_PERCENT_EVENTS },
  { name: "AI Architect Fellowship Demo weekend", when: "Mar 5–7, 2027", where: "3percentclub · NYC + Zoom", href: "https://www.3percentclub.org/programs" },
];

export const EVENTS_POSTER = `${IMG}/community-workshop.jpg`;

export const REPO_URL = "https://github.com/pukujan-lab-2/octo-database";
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
