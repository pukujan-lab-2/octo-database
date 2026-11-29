# TASK-OCTO-1004 — Vault Lease Shows Injection

<!-- continuity:task {"acceptance":["replace this with observable, task-specific acceptance checks"],"depends_on":[],"goal":"Show which auth scheme a vault working key injects, and keep a scheme sent without baseUrl","id":"OCTO-1004","issue_url":"https://github.com/pukujan-lab-2/octo-database/issues/97","next_action":"define scope and observable acceptance checks, then begin bounded work","owner":"Pukujan","priority":"P2","protocol_version":"0.1.0-draft","schema":"project-continuity.task.v1","status":"active","why":"Two agents leased the TinyFish key, got a bearer injection they couldn't see, and asked the owner for the raw key"} -->

- Status: active
- Owner: Pukujan
- Priority: P2
- Depends on: none

## Goal

Show which auth scheme a vault working key injects, and keep a scheme sent without baseUrl

## Why

Two agents leased the TinyFish key, got a bearer injection they couldn't see, and asked the owner for the raw key

## Allowed files

- define bounded paths before implementation.

## Human outcome

Describe what becomes easier, safer, clearer, or possible when this task is complete.

## Scope and boundaries

- In scope:
- Out of scope:
- Dependencies/uncertainty:

## Acceptance criteria

- [ ] state observable, task-specific outcomes.

## Evidence and sources

Link repository state at a revision and cite external factual claims directly. Record commands and results for claims that need verification.

## Reproduction details (only when needed)

Starting revision, material inputs/configuration, runtime, exact command or prompt, observed result, and limitations.

## Related records

- Required leaf owning issue, parent ancestry and dependencies (or explicitly none):
- Primary writer / branch / source issue revision / as-of status:
- Related PR/CI evidence and push receipt (request ID / SHA):

## Checkpoint log

No checkpoints yet.

### 2026-11-29 06:46:47 UTC — agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c

<!-- continuity:checkpoint {"agent":"agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c","blocked":[],"changed":["src/lib/vault-policy.ts, src/routes/vault.ts, src/mcp/server.ts, docs/consuming-octo.md, tests"],"completed":["Lease response shows proxy.authScheme and proxy.authHeader; hint separates the hop to Octo from the hop to the vendor; authScheme without baseUrl is kept; MCP vault guide and consuming-octo.md updated"],"decisions":["no new decisions"],"evidence":["npm test 892 passed, typecheck and lint:imports clean locally; Playwright lease case runs in CI gates"],"evidence_class":"observed","next_action":"Let gates finish and PR 98 auto-merge, then tell the stuck agent to mint a TinyFish key with authScheme x-api-key and authHeader X-API-Key","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1004","timestamp":"2026-11-29T06:46:47Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"09957d69ff769f296a218d0d0907bee61e29c948f1fea58c3b133f6ee2872afb","request_id":"11a0fa3219c44e95b6412c073b0d3cbe","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1004"} -->

Completed:
- Lease response shows proxy.authScheme and proxy.authHeader; hint separates the hop to Octo from the hop to the vendor; authScheme without baseUrl is kept; MCP vault guide and consuming-octo.md updated

Evidence:
- npm test 892 passed, typecheck and lint:imports clean locally; Playwright lease case runs in CI gates

Decisions:
- no new decisions

Changed:
- src/lib/vault-policy.ts, src/routes/vault.ts, src/mcp/server.ts, docs/consuming-octo.md, tests

Blocked/uncertain:
- none

Next:
- Let gates finish and PR 98 auto-merge, then tell the stuck agent to mint a TinyFish key with authScheme x-api-key and authHeader X-API-Key

## Handoff

Read PROJECT → CURRENT → this task → minimum relevant spec. Checkpoint before stopping.
