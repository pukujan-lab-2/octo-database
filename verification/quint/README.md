# Quint multi-component models

Three Quint specifications modeling Octo's newer multi-component boundaries—where
PostgreSQL, ArcadeDB, signed media tokens, GPU embedding failover, and dual-space
RAG indexing interact across request lifecycles and partial failures.

## Relationship to `verification/tla/`

`verification/tla/` (TLC) remains the exhaustive small-state model checker for the
five foundational single-subsystem protocols (`WorkspaceProvisioning`, `FileLifecycle`,
`KeyRevocation`, `PhoenixGate`, `ToolScope`).

`verification/quint/` complements it with typed, modular Quint specs (`@informalsystems/quint`)
targeting multi-component data-plane invariants using deterministic `quint test` traces
and seeded randomized invariant simulation (`quint run`). Both suites run in the
required `gates` CI job.

| Model | What it follows in the code |
|---|---|
| `ArcadeDBGraphTenancy.qnt` | Postgres `workspace_graph_namespaces` catalog + ArcadeDB per-`(workspace, namespace)` DBs + `_ro`/`_rw` scoped users + reserved `ledger` projection (`src/graph/arcadedb-client.ts`, `src/graph/projector.ts`). |
| `MultimodalMediaRevocation.qnt` | `workspace_members` + `api_keys` + `files` + HMAC-signed `mediaUrl` tokens bound to `keyId` + multi-endpoint GPU embedder failover (`src/media/media-token.ts`, `src/server/auth-context.ts`, `src/routes/rag.ts`, `src/routes/files.ts`, `src/rag/embeddings.ts`). |
| `RagDualSpaceRebuild.qnt` | Canonical `documents`/`document_versions`/`chunks` + derived `text`/`multimodal` embeddings + in-place `reembedChunksInPlace` + pre-limit filtered hybrid retrieval (`scripts/reembed-rag.ts`, `db/migrations/20261205010000_rag_v2_bm25_fallback.sql`). |
| `FileDataPlaneCompression.qnt` | Selective Zstd L3 compression with shrink-only invariant + real SHA-256 round-trip integrity + two-phase direct presigned R2 uploads (`src/storage/compression.ts`, `src/routes/files.ts`, `src/server/present.ts`). |
| `QdrantSyncIsolation.qnt` | PostgreSQL <-> Qdrant dedicated AI search sync boundary: tenant-fenced queries, live RLS hydration, durable retry queue convergence across outages, and canonical title re-read on rename retries (`src/rag/qdrant-client.ts`, `src/server/qdrant-sync.ts`, `src/server/db.ts`). |
| `MuveraMultiVectorIsolation.qnt` | ColQwen3-4B + Official MUVERA two-stage visual search (`prefetch(muvera)` -> `MaxSim(multi_vector)`): double tenant fencing, ghost-delete immunity, strict no-text-reranker-on-visual boundary, offline GPU safe degradation, and atomic `muvera` + `multi_vector` point consistency (`src/rag/qdrant-client.ts`, `src/rag/embeddings.ts`, `src/routes/rag.ts`, `src/server/qdrant-sync.ts`). |

## Run

```bash
npm run verify:quint
```

Or invoke the runner directly:

```bash
bash verification/quint/check.sh
```

The runner executes `quint typecheck`, `quint test`, and seeded `quint run`
(`--seed=42 --max-samples=1000 --max-steps=20 --backend=typescript`) on every
safe module and negative-control module.

## Positive and negative control expectations

Exit `0` means the invariant held across all sampled traces. Exit `1` means Quint
found a counterexample, which is expected on negative-control modules that remove
one specific guard to prove the spec catches the bug.

| Spec | Main Module | Invariant | Expect | Role |
|---|---|---|---|---|
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBGraphTenancy` | `LedgerProjectionNeverTouchesAppNamespaces` | `0` | Safe: `POST /api/graph/project` rebuilds only `ledger` and never destroys app namespace data. |
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBGraphTenancy` | `CrossWorkspaceGraphIsolation` | `0` | Safe: per-DB `_ro`/`_rw` users cannot access another workspace's graph database. |
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBGraphTenancy` | `ReadOnlyNeverMutates` | `0` | Safe: `_ro` / `roQuery` never mutates graph state. |
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBGraphTenancy` | `NoOrphanedActiveCatalog` | `0` | Safe: every active Postgres catalog row points to an existing DB with live `_ro`/`_rw` users, even across mid-provision crashes and retries. |
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBNoReservedNamespaceGuard` | `LedgerProjectionNeverTouchesAppNamespaces` | `1` | Negative control: removing the reserved `ledger` guard allows app writes into `ledger`, which a ledger rebuild then wipes. |
| `ArcadeDBGraphTenancy.qnt` | `ArcadeDBSharedUser` | `CrossWorkspaceGraphIsolation` | `1` | Negative control: sharing an engine user across workspace DBs breaches cross-workspace isolation. |
| `MultimodalMediaRevocation.qnt` | `MultimodalMediaRevocation` | `RevokedKeyCannotReadMedia` | `0` | Safe: revoking or expiring an API key immediately invalidates its live signed media tokens. |
| `MultimodalMediaRevocation.qnt` | `MultimodalMediaRevocation` | `RevokedMemberOrDeletedFileCannotReadMedia` | `0` | Safe: revoking workspace membership or deleting a file immediately invalidates live media tokens. |
| `MultimodalMediaRevocation.qnt` | `MultimodalMediaRevocation` | `NoScopeEscalation` | `0` | Safe: keys without `files` scope cannot mint signed media URLs or fetch media bytes. |
| `MultimodalMediaRevocation.qnt` | `MultimodalMediaRevocation` | `MultiSpaceFailoverSafety` | `0` | Safe: GPU failover uses `secondary` when `primary` is down, fails closed on `multimodal` when both are down, and sets `multimodalDegraded` accurately on `both`. |
| `MultimodalMediaRevocation.qnt` | `MediaTokenNoKeyIdRecheck` | `RevokedKeyCannotReadMedia` | `1` | Negative control: omitting live `keyId` re-verification on `/api/files/content` lets revoked/expired keys read media until token expiry. |
| `MultimodalMediaRevocation.qnt` | `MediaQueryNoFilesScope` | `NoScopeEscalation` | `1` | Negative control: omitting the `files` scope check on `POST /api/rag/query` with `includeMediaUrls: true` lets a `read`-only key mint signed media URLs. |
| `RagDualSpaceRebuild.qnt` | `RagDualSpaceRebuild` | `RebuildPreservesCanonicalChunks` | `0` | Safe: `reembedChunksInPlace` preserves canonical chunks (`modality`, `media_file_id`, `locator`, `contentHash`). |
| `RagDualSpaceRebuild.qnt` | `RagDualSpaceRebuild` | `CrossWorkspaceRagIsolation` | `0` | Safe: hybrid retrieval never leaks chunks across workspaces. |
| `RagDualSpaceRebuild.qnt` | `RagDualSpaceRebuild` | `LatestVersionFilterSoundness` | `0` | Safe: `latestVersionOnly` excludes superseded document versions. |
| `RagDualSpaceRebuild.qnt` | `RagDualSpaceRebuild` | `SpaceSeparation` | `0` | Safe: `text` and `multimodal` queries stay within their embedding space and rebuilding one space never mutates the other. |
| `RagDualSpaceRebuild.qnt` | `RagDualSpaceRebuild` | `PreLimitFilterRecall` | `0` | Safe: applying filters before top-K truncation preserves full recall over qualifying chunks. |
| `RagDualSpaceRebuild.qnt` | `RagPostLimitFilterBug` | `PreLimitFilterRecall` | `1` | Negative control: truncating top-K before applying collection/metadata filters drops matching chunks when non-matching chunks rank higher. |
| `FileDataPlaneCompression.qnt` | `FileDataPlaneCompression` | `StoredNeverLargerThanOriginal` | `0` | Safe: selective Zstd L3 obeys the shrink-only invariant (`storedSize <= originalSize`), falling back to `'none'` when compression would inflate. |
| `FileDataPlaneCompression.qnt` | `FileDataPlaneCompression` | `PendingUploadNeverServed` | `0` | Safe: pending presigned uploads are never served before `/complete` verifies the object in storage. |
| `FileDataPlaneCompression.qnt` | `FileDataPlaneCompression` | `RoundTripHashIntegrity` | `0` | Safe: downloading any ready file transparently decompresses `'zstd'` to the exact original SHA-256. |
| `FileDataPlaneCompression.qnt` | `FileDataPlaneCompression` | `CrossWorkspaceUploadIsolation` | `0` | Safe: cross-workspace upload completion and downloads never breach workspace boundaries. |
| `FileDataPlaneCompression.qnt` | `ServePendingUploadBug` | `PendingUploadNeverServed` | `1` | Negative control: omitting the `uploadStatus == "ready"` guard on download allows unverified pending uploads to be served. |
| `QdrantSyncIsolation.qnt` | `QdrantSyncIsolation` | `NoGhostDeletedChunkReturned` | `0` | Safe: live RLS Postgres hydration drops deleted documents and deleted workspaces even while Qdrant lags. |
| `QdrantSyncIsolation.qnt` | `QdrantSyncIsolation` | `CrossWorkspaceQdrantIsolation` | `0` | Safe: tenant-fenced Qdrant queries + Postgres RLS never leak chunks across workspaces. |
| `QdrantSyncIsolation.qnt` | `QdrantSyncIsolation` | `LatestVersionConsistency` | `0` | Safe: `latestVersionOnly` never returns superseded document versions across Qdrant or fallback search. |
| `QdrantSyncIsolation.qnt` | `QdrantSyncIsolation` | `CanonicalConvergenceAfterDrain` | `0` | Safe: once Qdrant recovers and queued retry jobs drain, Qdrant's active points, titles, and `is_latest` flags match canonical Postgres. |
| `QdrantSyncIsolation.qnt` | `QdrantSkipRlsHydrationBug` | `NoGhostDeletedChunkReturned` | `1` | Negative control: trusting Qdrant hits without live RLS Postgres hydration returns ghost deleted documents. |
| `QdrantSyncIsolation.qnt` | `QdrantMissingTenantFilterBug` | `CrossWorkspaceQdrantIsolation` | `1` | Negative control: omitting `workspace_id` from Qdrant's filter breaches workspace isolation. |
| `QdrantSyncIsolation.qnt` | `QdrantStaleRenamePayloadBug` | `CanonicalConvergenceAfterDrain` | `1` | Negative control: replaying a stale rename job payload instead of re-reading canonical Postgres regresses a newer document title. |
| `MuveraMultiVectorIsolation.qnt` | `MuveraMultiVectorIsolation` | `NoCrossWorkspacePrefetchLeak` | `0` | Safe: Stage 1 `muvera` prefetch and Stage 2 `multi_vector` MaxSim never leak visual chunks across workspaces. |
| `MuveraMultiVectorIsolation.qnt` | `MuveraMultiVectorIsolation` | `NoGhostDeletedVisualChunk` | `0` | Safe: live RLS hydration drops deleted visual chunks even if stale points linger in Qdrant. |
| `MuveraMultiVectorIsolation.qnt` | `MuveraMultiVectorIsolation` | `VisualNeverSentToTextReranker` | `0` | Safe: visual multi-vector hits are ranked natively by ColQwen3 MaxSim and never sent to `BGE-Reranker`. |
| `MuveraMultiVectorIsolation.qnt` | `MuveraMultiVectorIsolation` | `OfflineGpuSafeDegradation` | `0` | Safe: when the visual GPU runner is offline, `space: 'both'` degrades cleanly to text and `space: 'multimodal'` fails closed. |
| `MuveraMultiVectorIsolation.qnt` | `MuveraMultiVectorIsolation` | `MuveraMultiVectorConsistency` | `0` | Safe: every upserted Qdrant visual point carries both `muvera` and `multi_vector` atomically. |
| `MuveraMultiVectorIsolation.qnt` | `VisualSentToBgeRerankerBug` | `VisualNeverSentToTextReranker` | `1` | Negative control: passing visual multi-vector hits into `BGE-Reranker` breaches the reranker boundary. |
| `MuveraMultiVectorIsolation.qnt` | `MissingPrefetchTenantFilterBug` | `NoCrossWorkspacePrefetchLeak` | `1` | Negative control: omitting `workspace_id` on Stage 1 `muvera` prefetch leaks cross-workspace visual candidates. |
| `MuveraMultiVectorIsolation.qnt` | `SkipVisualRlsHydrationBug` | `NoGhostDeletedVisualChunk` | `1` | Negative control: skipping live RLS hydration after Stage 2 MaxSim returns ghost-deleted visual chunks. |
