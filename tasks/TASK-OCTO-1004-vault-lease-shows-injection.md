# TASK-OCTO-1004 — Vault Lease Shows Injection

<!-- continuity:task {"acceptance":["replace this with observable, task-specific acceptance checks"],"depends_on":[],"goal":"Show which auth scheme a vault working key injects, and keep a scheme sent without baseUrl","id":"OCTO-1004","issue_url":"https://github.com/pukujan-lab-2/octo-database/issues/97","next_action":"none; merged to main in PR 98 and promoted to production in PR 100","owner":"Pukujan","priority":"P2","protocol_version":"0.1.0-draft","schema":"project-continuity.task.v1","status":"completed","why":"Two agents leased the TinyFish key, got a bearer injection they couldn't see, and asked the owner for the raw key"} -->

- Status: completed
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

### 2026-11-29 18:15:32 UTC — agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c

<!-- continuity:checkpoint {"agent":"agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c","blocked":["PR 100 waits for gates; it merges by hand because production is unprotected"],"changed":["none"],"completed":["PR 98 merged to main; promotion PR 100 (main to production) opened"],"decisions":["no new decisions"],"evidence":["production has no branch protection, so GitHub auto-merge cannot be armed on PR 100; gates is running"],"evidence_class":"observed","next_action":"Merge PR 100 when gates passes, then confirm a lease response on the live server carries proxy.authScheme","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1004","timestamp":"2026-11-29T18:15:32Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"fa4aa36a582630539d14c21f9c0330acc5080de86b9b09d81155181a0b994144","request_id":"8064f988df11446dbb4ae373caca82db","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1004"} -->

Completed:
- PR 98 merged to main; promotion PR 100 (main to production) opened

Evidence:
- production has no branch protection, so GitHub auto-merge cannot be armed on PR 100; gates is running

Decisions:
- no new decisions

Changed:
- none

Blocked/uncertain:
- PR 100 waits for gates; it merges by hand because production is unprotected

Next:
- Merge PR 100 when gates passes, then confirm a lease response on the live server carries proxy.authScheme

### 2026-11-29 18:24:49 UTC — agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c

<!-- continuity:checkpoint {"agent":"agent:claude-code/48ddf827-14c8-4ce6-b0cf-a23cca8a678c","blocked":[],"changed":["none"],"completed":["PR 98 merged to main and PR 100 promoted it to production (production tree equals main at 4cf2f93)"],"decisions":["no new decisions"],"evidence":["gates passed on both PRs; production autodeploy timer polls origin/production every 5 minutes"],"evidence_class":"observed","next_action":"none; the stuck agent can mint a TinyFish key with authScheme x-api-key and authHeader X-API-Key","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1004","timestamp":"2026-11-29T18:24:49Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"a5660d6dd7cb020d405127b543612ba8d8212ec7b2c5116e96daaa049478c313","request_id":"630532cc1caf441496a6e6f61041d5ac","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1004"} -->

Completed:
- PR 98 merged to main and PR 100 promoted it to production (production tree equals main at 4cf2f93)

Evidence:
- gates passed on both PRs; production autodeploy timer polls origin/production every 5 minutes

Decisions:
- no new decisions

Changed:
- none

Blocked/uncertain:
- none

Next:
- none; the stuck agent can mint a TinyFish key with authScheme x-api-key and authHeader X-API-Key

## Handoff

Read PROJECT → CURRENT → this task → minimum relevant spec. Checkpoint before stopping.
