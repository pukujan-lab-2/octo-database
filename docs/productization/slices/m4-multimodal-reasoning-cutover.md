# Slice M4 — Multimodal Retrieval-to-Reasoning Loop & Live Cutover

**Status:** Draft for owner lock  
**Related Issues:** `#41` (shared embed & rerank endpoints), `#36`, `#48`, `#15` (backups)  
**Robustness Target:** Level 2 (live multi-space retrieval, signed media handles, real backfill, ArcadeDB + Postgres backup verification, production smoke)

---

## 1. PDD — Product Definition

**User / actor:** A multimodal AI agent (Gemini, Claude, Qwen-VL) or adopter app (`command-center`, `study-os`, `owlswift`) querying a workspace that mixes text documents, PDFs with diagrams/tables, screenshots, and video/audio clips — needing both fast retrieval and direct visual/media handles to reason over real pixels.

**Job:** Index uploaded images and PDF page renders into the workspace's `multimodal` embedding space (`Qwen3-VL-Embedding-2B` on GPU/Mac Pro via `OCTO_MULTIMODAL_EMBEDDING_URL`) alongside text/BM25 indexing on `octo-vps`, optionally rerank visual candidates (`OCTO_MULTIMODAL_RERANK_URL`), and return short-lived signed `mediaUrl` + structured `locator` (`page`, `timestampStart`, `timestampEnd`, `bbox`) right inside `POST /api/rag/query` so calling agents inspect the actual image/page/clip directly. Complete live 1024d backfill and ArcadeDB cutover on `octo-vps`.

**Why now:**
- Slice M1 creates the dual-space (`text` + `multimodal`) schema and `POST /api/rag/query` hooks, and Slice M2 puts ArcadeDB live.
- Without wiring the multimodal ingest job (embedding uploaded images + PDF rendered pages into `multimodal` space with `media_file_id` linked to R2) and optional visual reranking, multimodal reasoning still falls back to lossy OCR text.

**In scope:**
1. **Multimodal File Ingest (`src/rag/ingest.ts`, `src/routes/files.ts`, `src/server/queue.ts`):**
   - When `OCTO_MULTIMODAL_EMBEDDING_URL` is configured, `rag_ingest_file` jobs for images (`image/png`, `image/jpeg`, `image/webp`) create a `modality = 'image'` chunk carrying `media_file_id = fileId` (and optional caption/OCR text) and embed the image directly into `embedding_space = 'multimodal'` (1024d MRL).
   - For PDFs, when `OCTO_MULTIMODAL_EMBEDDING_URL` is configured, each rendered page PNG is stored/linked or embedded into `embedding_space = 'multimodal'` with `modality = 'pdf_page'`, `media_file_id`, and `locator: { page }` alongside the `text` space Markdown passages.
   - Graceful degradation: when the GPU/multimodal endpoint is unreachable or unset, text ingest (`text` space) still completes cleanly and records an ops note rather than failing the upload.
2. **Optional Multimodal Reranker (`src/rag/rerank.ts`):**
   - Add `OCTO_MULTIMODAL_RERANK_URL` (comma-separated failover list, matching `OCTO_RERANK_URL`) so visual hits can be reranked by `Qwen3-VL-Reranker` before handing top 3–5 signed `mediaUrl`s to the reasoning agent.
3. **Signed Media Handle Verification:**
   - Ensure `POST /api/rag/query` with `includeMediaUrls: true` returns signed `/api/files/content` URLs that respect workspace membership and expire cleanly, and that a caller without the `files` scope on their API key does **not** receive signed byte URLs (fails closed or omits `mediaUrl` with clear warning — see SDD!).
4. **Live Upgrade & Backup Runbook (`docs/self-hosting.md` / `docs/backup.md`):**
   - Document the exact `octo-vps` cutover steps: deploy PG16 ParadeDB + VectorChord image, run `npm run reembed` directly over `octo.chunks`, project existing epistemic rows into ArcadeDB `ledger` namespace, and add ArcadeDB online `BACKUP DATABASE` to the backup script (`#15`).

**Out of scope:**
- Running a reasoning LLM inside `octo-api` (reasoning belongs to the calling agent/app, not the storage control plane).
- Video frame extraction/transcoding pipelines (`#35` media conversion remains separate; apps upload keyframes/clips and pass `locator: { timestampStart, timestampEnd }`).

**Reuse:**
- Existing `OCTO_READER_URL` failover pattern (`src/rag/reader.ts`), `signMediaUrl` (`src/media/media-token.ts`), `embedMultimodalInputs` (from M1), `octo.files` R2 storage, and `scripts/reembed-rag.ts`.

**Observable success:**
- Uploading a PNG diagram/screenshot in a workspace with `OCTO_MULTIMODAL_EMBEDDING_URL` configured indexes it into `embedding_space = 'multimodal'` with `modality = 'image'` and `media_file_id = fileId`.
- Calling `POST /api/rag/query` with `{ query: "architecture diagram", space: "both", includeMediaUrls: true }` returns the visual hit with a working signed `mediaUrl` that streams HTTP 200 bytes for an authorized caller (holding `read` + `files` scopes).
- A `read`-only key **without** the `files` scope calling `includeMediaUrls: true` is refused (`403` missing `files` scope) — preserving Octo's scope boundary!

---

## 2. SDD — System and Interface Design

### Scope & Authority Boundary (Critical Invariant)
- Signing a `/api/files/content` URL grants byte-read access to `octo.files`. Therefore, **`POST /api/rag/query` with `includeMediaUrls: true` MUST require BOTH `read` AND `files` scopes** (checked before probing providers!). Queries with `includeMediaUrls: false` (default) continue requiring only `read`.
- When `OCTO_MULTIMODAL_EMBEDDING_URL` is configured as a comma-separated list (e.g., Mac Pro GPU first, fallback second), Octo tries them in order and fails open to `text`-only on `space: 'both'` if multimodal is asleep (reporting `multimodalDegraded: true` in the response) while failing closed (`503`) if the caller explicitly requested `space: 'multimodal'`.

### Failure Boundary
- Unreachable multimodal embedder during file upload never blocks `octo.files` upload or `text`-space indexing.
- Unreachable multimodal reranker falls back to fused RRF order (matching existing `OCTO_RERANK_URL` behavior).
- Revoking a principal's workspace membership invalidates any previously returned `mediaUrl` on its next fetch (existing `verifyMediaToken` + live membership check in `src/routes/files.ts`).

---

## 3. EVAL / TDD — Completion Oracle

### Public Deterministic Evals (TDD)
1. **Unit (`tests/unit/multimodal-ingest.test.ts`):** Image file job builds `modality = 'image'`, `mediaFileId`, and embeds via mock multimodal endpoint; graceful fallback when multimodal endpoint returns 503/timeout.
2. **Scope Check:** `includeMediaUrls: true` rejected with `403` when key has `['read']` only; succeeds when key has `['read', 'files']`.

### End-to-End User Evals (`tests/e2e/rag-multimodal-reasoning.spec.ts`)
1. Seed/ingest a file in `octo.files` + linked multimodal chunk (`modality: 'image'`, `mediaFileId`, `locator: { bbox: [0,0,100,100] }`).
2. Query with `includeMediaUrls: true` using `['read', 'files']` key → follow returned `mediaUrl` without Bearer header → receives `200` and exact original PNG bytes.
3. Query with `includeMediaUrls: true` using `['read']`-only key → receives `403` (scope denied).
4. Query with `space: 'both'` when multimodal endpoint is down → degrades cleanly to `text` hits with `multimodalDegraded: true` instead of `500`.

### Metamorphic / Property Evals
- **M4-MR-1 (Scope Non-Escalation):** A key without `files` scope can never obtain a signed byte URL through any combination of `/api/rag/query` parameters (`space`, `graph`, `includeMediaUrls`).
- **M4-MR-2 (Byte Fidelity Round-Trip):** Fetching `match.mediaUrl` returned by `/api/rag/query` yields the exact SHA-256 bytes originally uploaded to `POST /api/files/upload`.
- **M4-MR-3 (Graceful Multi-Space Degradation):** Taking `OCTO_MULTIMODAL_EMBEDDING_URL` offline must never break `space: 'text'` or `space: 'both'` queries over text-indexed documents.

### Hidden Holdout
- Maintained outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M4).

### Production Smoke
- On `octo-vps`:
  1. Confirm `octo-db` runs PG16 with `vector`, `vchord`, `pg_search` active.
  2. Run `npm run reembed` directly across live workspaces and confirm 1024d `vchordrq` + ParadeDB BM25 queries pass.
  3. Confirm `octo-graph` runs ArcadeDB with ledger projection healthy + one adopter namespace working.
  4. Verify one real multimodal `includeMediaUrls: true` fetch round-trips bytes from R2.
  5. Verify backup script captures both Postgres (`pg_dump`) and ArcadeDB (`BACKUP DATABASE`).

---

## 4. Hydrogen Work Order (Slice M4)

```text
Owning packet: docs/productization/slices/m4-multimodal-reasoning-cutover.md
Repository path; base branch: ~/development/octo-db; main (after M3 merges)
One concrete user job: Wire multimodal file/image/PDF-page indexing into the multimodal embedding space, enforce `files` scope on `includeMediaUrls: true`, add optional multimodal rerank failover, and document/verify live backup & cutover.
In-scope changes:
  - src/rag/ingest.ts, src/rag/rerank.ts, src/routes/rag.ts (enforce `files` scope for `includeMediaUrls: true`; graceful `multimodalDegraded` on `space: 'both'`), src/server/queue.ts
  - docs/backup.md, docs/self-hosting.md, scripts/octo-backup.ts (include ArcadeDB backup hook)
  - tests/unit/multimodal-ingest.test.ts, tests/e2e/rag-multimodal-reasoning.spec.ts
Explicit exclusions: Do not add an LLM reasoning endpoint inside octo-api; do not implement video transcoding (#35).
Required checks: npm run typecheck, npm run lint:imports, npm test, CI gates.
Delivery: Open PR targeting main and arm `gh pr merge <n> --auto --squash`.
```
