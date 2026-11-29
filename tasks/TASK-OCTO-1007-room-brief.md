# TASK-OCTO-1007 — Room Brief

<!-- continuity:task {"acceptance":["A workspace has a plain-text brief capped at 4,000 characters","An owner or admin sets or clears it from the app; a write-scope key on that workspace sets it over the API and MCP; a key on another workspace gets 403","MCP connect instructions tell the agent to read the room brief first, and room_brief returns it for the key's workspace","A change takes effect on the next agent call without a redeploy","docs/consuming-octo.md and the MCP guide say what the brief is for and that a correction belongs there"],"depends_on":[],"goal":"Give each workspace a pinned brief that every agent is told to read on MCP connect","id":"OCTO-1007","issue_url":"https://github.com/pukujan-lab-2/octo-database/issues/107","next_action":"open the PR with Closes #107 and arm auto-merge","owner":"agent:claude-code/feb58e94-0622-47bb-bbef-0354ef13c597","priority":"P1","protocol_version":"0.1.0-draft","schema":"project-continuity.task.v1","status":"active","why":"Agents join a room with no current brief and advise from old files (#107)"} -->

- Status: active
- Owner: agent:claude-code/feb58e94-0622-47bb-bbef-0354ef13c597
- Priority: P1
- Depends on: none

## Goal

Give each workspace a pinned brief that every agent is told to read on MCP connect

## Why

Agents join a room with no current brief and advise from old files (#107)

## Allowed files

- `db/migrations/20261129000000_workspace_brief.sql`, `src/server/db.ts`, `src/routes/workspaces.ts`, `src/api/capabilities.ts`, `src/server/index.ts` (CORS methods)
- `src/mcp/server.ts`, `src/mcp/client.ts`
- `frontend/src/components/portal/RoomBriefPanel.tsx`, `frontend/src/views/OverviewView.tsx`, `frontend/src/lib/{queries,types}.ts`
- `docs/consuming-octo.md`, `tests/unit/{workspace-brief,mcp-server}.test.ts`, `tests/e2e/route-table.ts`

## Human outcome

An agent joining a workspace reads the owner's current word on it first, so it stops pitching personal research repos as products from an October file.

## Scope and boundaries

- In scope: the brief column, GET/PATCH `/api/workspaces/<id>`, the connect-time line, `room_brief` and `set_room_brief`, the overview editor, docs.
- Out of scope: generating the brief from ledger beliefs; a brief per person across workspaces.
- Dependencies/uncertainty: built beside #108 without touching the shared checkout; Playwright e2e runs only in CI.

## Acceptance criteria

- [ ] A workspace has a plain-text brief capped at 4,000 characters.
- [ ] An owner or admin sets or clears it from the app; a write-scope key on that workspace sets it over the API and MCP; a key on another workspace gets 403.
- [ ] MCP connect instructions say to read the room brief first, and `room_brief` returns it.
- [ ] A change takes effect on the next agent call without a redeploy.
- [ ] `docs/consuming-octo.md` and the MCP guide say what the brief is for and that a correction belongs there.

## Evidence and sources

Link repository state at a revision and cite external factual claims directly. Record commands and results for claims that need verification.

## Reproduction details (only when needed)

Starting revision, material inputs/configuration, runtime, exact command or prompt, observed result, and limitations.

## Related records

- Required leaf owning issue, parent ancestry and dependencies (or explicitly none): #107; parent none
- Primary writer / branch / source issue revision / as-of status: agent:claude-code/feb58e94-0622-47bb-bbef-0354ef13c597 / `feat/107-room-brief` / 2026-11-29
- Related PR/CI evidence and push receipt (request ID / SHA):

## Checkpoint log

No checkpoints yet.

### 2026-11-29 22:48:39 UTC — agent:claude-code/feb58e94-0622-47bb-bbef-0354ef13c597

<!-- continuity:checkpoint {"agent":"agent:claude-code/feb58e94-0622-47bb-bbef-0354ef13c597","blocked":[],"changed":["16 files on feat/107-room-brief"],"completed":["Built the room brief: column, GET/PATCH /api/workspaces/<id>, MCP connect line, room_brief and set_room_brief, overview editor, docs, tests; opened PR #109 with auto-merge armed"],"decisions":["New brief column rather than reusing description, which is the one-line create-time summary"],"evidence":["typecheck, lint:imports, npm test (79 files, 905 tests), frontend typecheck and build pass on the PR tree; gates pending on #109"],"evidence_class":"observed","next_action":"After #109 deploys, write the owner's projects-and-rules record into the chatgpt workspace brief","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1007","timestamp":"2026-11-29T22:48:39Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"dfbedb43cd77088c4444dc2753e4976682816d6cb28120da8df8cbcdedb8c672","request_id":"40ffdc8be20040e1a4bc24a896c38064","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1007"} -->

Completed:
- Built the room brief: column, GET/PATCH /api/workspaces/<id>, MCP connect line, room_brief and set_room_brief, overview editor, docs, tests; opened PR #109 with auto-merge armed

Evidence:
- typecheck, lint:imports, npm test (79 files, 905 tests), frontend typecheck and build pass on the PR tree; gates pending on #109

Decisions:
- New brief column rather than reusing description, which is the one-line create-time summary

Changed:
- 16 files on feat/107-room-brief

Blocked/uncertain:
- none

Next:
- After #109 deploys, write the owner's projects-and-rules record into the chatgpt workspace brief

## Handoff

Read PROJECT → CURRENT → this task → minimum relevant spec. Checkpoint before stopping.
