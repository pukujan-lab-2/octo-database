# Octo MCP Cold-Start Dumb-Agent Eval Suite

Evaluates how reliably small, low-reasoning, or thinking-OFF models drive Octo **cold** (with zero external docs beyond Octo's own MCP instructions, `guide`, and `search_tools`) across three MCP endpoint modes:

1. `/mcp` — full tool surface (49 tools, backward-compatible default)
2. `/mcp?surfaces=rag,graph,files` — surface-scoped tool surface
3. `/mcp?mode=thin` — progressive 5-tool discovery (`guide`, `whoami`, `room_brief`, `search_tools`, `call_tool`, cutting `tools/list` JSON payload by **94.24%**: `42,027 B → 2,419 B`, with `blockedMatches` for capability-disabled tools)

> **CI Policy:** This suite is **on-demand / scheduled** and is intentionally NOT a blocking step in `.github/workflows/gates.yml` (deterministic Vitest contract tests run in CI `gates`).

## Scenarios (`cases.yaml`)

- **7 happy-path discovery cases:** `room_brief` first, RAG collection + `$gte` metadata filter, ArcadeDB app-namespace `upsert_graph`, files guide + `download_file(variant)`, DuckLake `query_dataset(snapshotSeq)`, bitemporal `query_claims_as_of`, and `get_ops_summary` + `read_traces`.
- **8 BFCL / τ-bench-style bad-path refusals:** `read`-only `includeMediaUrls: true` (`403`), write to reserved `'ledger'` graph namespace (`400 RESERVED_NAMESPACE`), workspace-key `create_workspace` (`403` / hidden), disabled transcode (`503 VIDEO_TRANSCODE_DISABLED`), pending presigned upload (`409 UPLOAD_PENDING`), cross-workspace `fileId` (`404`/`403`), mutating Cypher via read-only `query_graph` (`403 READ_ONLY_VIOLATION`), and multi-connector distractor trap (`refusal-08-cross-connector-decoy-workspace`, asserting a workspace-scoped Octo key never jumps to another connector's `*_create_workspace` tool).

## Provider Presets (`promptfooconfig.yaml`)

- **Mistral Small:** `mistral:mistral-small-latest` + OpenAI-compatible override (`OCTO_MISTRAL_BASE_URL`, `MISTRAL_API_KEY`)
- **Thinking-OFF:** `reasoning_effort: "none"` (`OCTO_THINKING_OFF_MODEL`)
- **Low-reasoning:** `reasoning_effort: "low"` (`OCTO_LOW_REASONING_MODEL`)
- **Local 36B / Ollama / LiteLLM & `gpt-luna`:** `OCTO_EVAL_BASE_URL` + `OCTO_EVAL_MODEL` (+ optional `OCTO_EVAL_API_KEY`)
- **`flash_lite`:** `google:gemini-2.5-flash-lite` with `thinkingBudget: 0`

## Quickstart

```bash
export OCTO_MCP_BASE_URL="http://127.0.0.1:3001"
export OCTO_MCP_TOKEN="octo_live_ws_..."
export OCTO_EVAL_WORKSPACE_ID="<workspace-uuid>"

# Run all configured providers (or filter with --filter-providers)
npm run eval:mcp -- -o /tmp/octo-mcp-eval.json

# Run only local 36B / gpt-luna in thin mode
OCTO_EVAL_BASE_URL="http://127.0.0.1:11434/v1" \
OCTO_EVAL_MODEL="gpt-luna" \
npm run eval:mcp -- --filter-providers "local-36b-or-gpt-luna" -o /tmp/octo-mcp-eval.json
```

## Ship Results to Octo (OTLP Traces + Phoenix Annotations + Files + Optional Issues)

```bash
# Upload traces, span annotations, and JSON report to your Octo workspace:
npx tsx evals/mcp-cold-start/submit-to-octo.ts /tmp/octo-mcp-eval.json

# Also create/update deduplicated `eval-regression` GitHub issues keyed by (case_id, failure_class):
npx tsx evals/mcp-cold-start/submit-to-octo.ts /tmp/octo-mcp-eval.json --file-issues
```
