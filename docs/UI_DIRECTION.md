# Octo UI direction

Owner correction recorded on [issue #74](github-archive/00074.md) (old numbering, archived), 2026-10-03.

## Product surface

Octo is a workspace portal for people and agents working with durable files and workspace activity. Its frontend focuses on the jobs that need an Octo-specific surface:

- workspace overview and selection;
- file browsing, upload, download, archive, restore, and removal;
- image and video gallery;
- background job review and retry;
- workspace API keys and share links.

Provider and database administration stays in the provider's own console. Show real workspace data and available actions; do not invent infrastructure status or analytics.

## Visual direction

- Start fresh. The previous dashboard is only a record of existing behavior, not a layout, style, or component template to preserve.
- Dark appearance is the default. Keep the visual system interchangeable; an alternate light appearance may be offered.
- Use clear hierarchy, generous spacing, one focused job per view, and imagery only where it helps browse actual workspace media.
- The interface must work at desktop and mobile widths, with visible keyboard focus.

## Workspace views

| View | Primary job |
| --- | --- |
| Workspaces | Full-screen searchable directory (`⌘K`/`Ctrl+K`) to filter All/Projects/Pinned/Personal workspaces, star favorites, switch between card grid and compact table, and jump directly into any workspace view. |
| Overview | Understand the current workspace, see recently added files and activity, and reach the next useful action. |
| Files | Find, upload, download, archive, restore, or remove a file. |
| Gallery | Browse actual workspace images and video in a visual layout. |
| Graph | Inspect the workspace's isolated ArcadeDB namespaces visually (pan, zoom, drag, filter, inspect node properties), browse schema, rebuild the `ledger` projection, and run read-only OpenCypher/SQL/Gremlin queries. |
| Operations | Find failed jobs, understand the failure, retry, and review recent activity. |
| Access | Manage workspace API keys, share links, and workspace details. |

## Behavior boundary

Keep the existing API and storage callbacks as the data/action boundary. A visual rebuild may replace the previous page structure and decorative assets, but it must not change the server's authorization or provider behavior. Preserve the public read-only share route and its standalone viewer.

## Client state & AI assistant architecture (locked 2026-12-10)

- **Server data caching:** **TanStack Query** owns API fetching, caching, and invalidation.
- **Multi-step client workflows:** **XState v5** (`frontend/src/machines/`) owns finite state machines where impossible or overlapping states can cause security or UX bugs—specifically session authentication & 20-minute idle lock (`sessionMachine`), destructive-action confirm challenges (`confirmChallengeMachine`), and two-factor enrollment/disablement (`mfaEnrollmentMachine`).
- **Upcoming built-in AI assistant chat:** Planned to use **TanStack AI** on top of Octo's existing authenticated API/MCP surfaces when the dashboard assistant view is built (do not install unused AI chat dependencies until that slice begins).

## Research workflow

The owner may choose any design tool, implementation stack, and visual system. Keep the same workspace data and actions across design iterations; owner taste decides visual quality.

For the owner-requested Dyad dashboard experiment, use [the Dyad dashboard brief](frontend/DYAD_DASHBOARD_BRIEF.md). It separates current API behavior from proposed quota and observability contracts so a prototype cannot mistake sample data for production capability.
