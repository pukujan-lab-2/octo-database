# TASK-OCTO-1005 — Readme Docs Drift

<!-- continuity:task {"acceptance":["replace this with observable, task-specific acceptance checks"],"depends_on":[],"goal":"README matches main, and the broken doc links in #55 resolve","id":"OCTO-1005","issue_url":"https://github.com/pukujan-lab-2/octo-database/issues/55","next_action":"define scope and observable acceptance checks, then begin bounded work","owner":"Pukujan","priority":"P2","protocol_version":"0.1.0-draft","schema":"project-continuity.task.v1","status":"active","why":"The README said 29 MCP tools and a macOS host and left out traces, UX analytics and members, so agents could conclude Octo lacks things it ships"} -->

- Status: active
- Owner: Pukujan
- Priority: P2
- Depends on: none

## Goal

README matches main, and the broken doc links in #55 resolve

## Why

The README said 29 MCP tools and a macOS host and left out traces, UX analytics and members, so agents could conclude Octo lacks things it ships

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

### 2026-11-29 21:18:08 UTC — agent:claude-code/796f146f-250e-4f93-876d-0f4cbd9bb323

<!-- continuity:checkpoint {"agent":"agent:claude-code/796f146f-250e-4f93-876d-0f4cbd9bb323","blocked":[],"changed":["README.md, docs/UI_DIRECTION.md, docs/frontend/DYAD_DASHBOARD_BRIEF.md, docs/productization/SLICE_MAP.md"],"completed":["README tables and deploy paragraph match main; four broken doc links fixed; PR 104 open with auto-merge armed"],"decisions":["no new decisions"],"evidence":["lint:imports, typecheck, vitest (892 passed) and check_json pass locally; relative-link check finds nothing broken"],"evidence_class":"observed","next_action":"Auto-merge squashes PR 104 once gates passes, which closes #55","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1005","timestamp":"2026-11-29T21:18:08Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"f82d4d272d0dce97ca4586dffd543df8d650da4ddd8cb1bc46f1762dcb38e7d8","request_id":"00e7362ddf014beabe31942a6c822fd2","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1005"} -->

Completed:
- README tables and deploy paragraph match main; four broken doc links fixed; PR 104 open with auto-merge armed

Evidence:
- lint:imports, typecheck, vitest (892 passed) and check_json pass locally; relative-link check finds nothing broken

Decisions:
- no new decisions

Changed:
- README.md, docs/UI_DIRECTION.md, docs/frontend/DYAD_DASHBOARD_BRIEF.md, docs/productization/SLICE_MAP.md

Blocked/uncertain:
- none

Next:
- Auto-merge squashes PR 104 once gates passes, which closes #55

## Handoff

Read PROJECT → CURRENT → this task → minimum relevant spec. Checkpoint before stopping.
