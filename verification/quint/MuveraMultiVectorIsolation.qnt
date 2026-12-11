// Multi-component formal model of Octo's Slice M12 ColQwen3-4B + Official MUVERA
// Two-Stage Multi-Vector Visual Search (`prefetch(muvera)` -> `MaxSim(multi_vector)`).
//
// Models the interaction across:
//   - Canonical PostgreSQL state (`octo.documents`, `octo.chunks`, `octo.embeddings`
//     storing the 1024d MUVERA vector under `embedding_space = 'multimodal'`)
//   - Dedicated Qdrant search engine (`octo_chunks_v1`) with named vector lanes:
//     `text` (1024d), `muvera` (1024d HNSW prefetch), `multi_vector` (320d disk MaxSim)
//   - On-demand visual GPU runner (`ColQwen3-4B + MUVERA`, can be online or offline)
//   - Strict reranker routing boundary: BGE-Reranker polishes ONLY text-space hits;
//     visual multi-vector hits are ranked natively by ColQwen3 MaxSim and NEVER
//     passed to the text reranker.
//   - Live RLS hydration on every Qdrant search + safe offline degradation.

module MuveraMultiVectorIsolationBase {
  // Fault-injection parameters for negative controls (all false in safe model).
  const SEND_VISUAL_TO_TEXT_RERANKER_BUG: bool
  const OMIT_PREFETCH_TENANT_FILTER_BUG: bool
  const SKIP_VISUAL_RLS_HYDRATION_BUG: bool

  type Workspace = str
  type ChunkId = str
  type Space = str // "text" | "multimodal" | "both"

  type CanonicalChunk = {
    ws: Workspace,
    isVisual: bool
  }

  type QdrantVisualPoint = {
    ws: Workspace,
    hasMuvera: bool,
    hasMultiVector: bool
  }

  pure val ALL_WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val ALL_SPACES: Set[Space] = Set("text", "multimodal", "both")

  // Canonical PostgreSQL live chunks
  var pgChunks: ChunkId -> CanonicalChunk

  // Qdrant visual index points (`muvera` + `multi_vector`)
  var qdrantVisual: ChunkId -> QdrantVisualPoint

  // Runtime availability flags
  var gpuOnline: bool
  var qdrantOnline: bool

  // Ghost variables asserting per-operation safety invariants
  var breachCrossWorkspacePrefetch: bool
  var breachGhostDeletedVisual: bool
  var breachVisualSentToTextReranker: bool
  var breachUnsafeOfflineDegradation: bool
  var breachPartialVisualPoint: bool
  var lastReturnedChunks: Set[ChunkId]
  var lastTextRerankerInputs: Set[ChunkId]

  pure def removeChunk(m: ChunkId -> CanonicalChunk, cid: ChunkId): ChunkId -> CanonicalChunk =
    m.keys().exclude(Set(cid)).mapBy(k => m.get(k))

  pure def removeQPoint(m: ChunkId -> QdrantVisualPoint, cid: ChunkId): ChunkId -> QdrantVisualPoint =
    m.keys().exclude(Set(cid)).mapBy(k => m.get(k))

  action init = all {
    pgChunks' = Map(
      "t_ws1" -> { ws: "ws1", isVisual: false },
      "v_ws1" -> { ws: "ws1", isVisual: true },
      "t_ws2" -> { ws: "ws2", isVisual: false },
      "v_ws2" -> { ws: "ws2", isVisual: true }
    ),
    qdrantVisual' = Map(
      "v_ws1" -> { ws: "ws1", hasMuvera: true, hasMultiVector: true },
      "v_ws2" -> { ws: "ws2", hasMuvera: true, hasMultiVector: true }
    ),
    gpuOnline' = true,
    qdrantOnline' = true,
    breachCrossWorkspacePrefetch' = false,
    breachGhostDeletedVisual' = false,
    breachVisualSentToTextReranker' = false,
    breachUnsafeOfflineDegradation' = false,
    breachPartialVisualPoint' = false,
    lastReturnedChunks' = Set(),
    lastTextRerankerInputs' = Set()
  }

  // Toggle on-demand GPU runner availability (sleep / wake / offline PC).
  action toggleGpu(up: bool): bool = all {
    gpuOnline' = up,
    pgChunks' = pgChunks,
    qdrantVisual' = qdrantVisual,
    qdrantOnline' = qdrantOnline,
    breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
    breachGhostDeletedVisual' = breachGhostDeletedVisual,
    breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
    breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
    breachPartialVisualPoint' = breachPartialVisualPoint,
    lastReturnedChunks' = lastReturnedChunks,
    lastTextRerankerInputs' = lastTextRerankerInputs
  }

  // Toggle Qdrant container availability (transient restart / outage).
  action toggleQdrant(up: bool): bool = all {
    qdrantOnline' = up,
    pgChunks' = pgChunks,
    qdrantVisual' = qdrantVisual,
    gpuOnline' = gpuOnline,
    breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
    breachGhostDeletedVisual' = breachGhostDeletedVisual,
    breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
    breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
    breachPartialVisualPoint' = breachPartialVisualPoint,
    lastReturnedChunks' = lastReturnedChunks,
    lastTextRerankerInputs' = lastTextRerankerInputs
  }

  // Ingest a new visual page/image chunk via ColQwen3-4B + MUVERA.
  // Real Octo chunk IDs are globally unique UUIDv4s (never reused across workspaces).
  // When GPU is offline, visual ingest degrades gracefully (canonical text stays safe).
  // When GPU & Qdrant are online, point is upserted atomically with BOTH `muvera` and `multi_vector`.
  action ingestVisual(ws: Workspace, cid: ChunkId): bool = {
    val nextPg =
      if (gpuOnline) pgChunks.put(cid, { ws: ws, isVisual: true })
      else pgChunks
    val nextQ =
      if (gpuOnline and qdrantOnline)
        qdrantVisual.put(cid, { ws: ws, hasMuvera: true, hasMultiVector: true })
      else
        qdrantVisual
    val partial = nextQ.keys().exists(k => {
      val pt = nextQ.get(k)
      not(pt.hasMuvera and pt.hasMultiVector)
    })
    all {
      not(cid.in(pgChunks.keys())),
      not(cid.in(qdrantVisual.keys())),
      pgChunks' = nextPg,
      qdrantVisual' = nextQ,
      breachPartialVisualPoint' = (breachPartialVisualPoint or partial),
      gpuOnline' = gpuOnline,
      qdrantOnline' = qdrantOnline,
      breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
      breachGhostDeletedVisual' = breachGhostDeletedVisual,
      breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
      breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
      lastReturnedChunks' = lastReturnedChunks,
      lastTextRerankerInputs' = lastTextRerankerInputs
    }
  }

  // Delete a visual chunk canonically in PostgreSQL. If Qdrant is down, the
  // stale Qdrant point lingers temporarily (testing ghost-delete immunity).
  action deleteVisualChunk(cid: ChunkId): bool = all {
    cid.in(pgChunks.keys()),
    pgChunks.get(cid).isVisual,
    pgChunks' = removeChunk(pgChunks, cid),
    qdrantVisual' = if (qdrantOnline) removeQPoint(qdrantVisual, cid) else qdrantVisual,
    gpuOnline' = gpuOnline,
    qdrantOnline' = qdrantOnline,
    breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
    breachGhostDeletedVisual' = breachGhostDeletedVisual,
    breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
    breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
    breachPartialVisualPoint' = breachPartialVisualPoint,
    lastReturnedChunks' = lastReturnedChunks,
    lastTextRerankerInputs' = lastTextRerankerInputs
  }

  // Execute POST /api/rag/query for (ws, space) with BGE-Reranker enabled.
  action queryWorkspace(ws: Workspace, space: Space): bool = {
    val textCandidates =
      if (space == "text" or space == "both")
        pgChunks.keys().filter(cid => {
          val c = pgChunks.get(cid)
          c.ws == ws and not(c.isVisual)
        })
      else
        Set()

    // Visual retrieval: requires GPU online to encode query via ColQwen3-4B + MUVERA.
    val wantsVisual = (space == "multimodal" or space == "both")
    val visualRawPrefetch =
      if (not(wantsVisual) or not(gpuOnline)) {
        Set()
      } else if (qdrantOnline) {
        // Stage 1 MUVERA prefetch + Stage 2 MaxSim rerank in Qdrant.
        if (OMIT_PREFETCH_TENANT_FILTER_BUG) {
          qdrantVisual.keys().filter(cid => qdrantVisual.get(cid).hasMuvera and qdrantVisual.get(cid).hasMultiVector)
        } else {
          qdrantVisual.keys().filter(cid => {
            val pt = qdrantVisual.get(cid)
            pt.ws == ws and pt.hasMuvera and pt.hasMultiVector
          })
        }
      } else {
        // Transparent fallback to Postgres halfvec(1024) MUVERA search under live RLS.
        pgChunks.keys().filter(cid => {
          val c = pgChunks.get(cid)
          c.ws == ws and c.isVisual
        })
      }

    // Live RLS Postgres hydration drops any chunk absent from Postgres or owned by another workspace.
    val visualHydrated =
      if (SKIP_VISUAL_RLS_HYDRATION_BUG)
        visualRawPrefetch
      else
        visualRawPrefetch.filter(cid => cid.in(pgChunks.keys()) and pgChunks.get(cid).ws == ws)

    // Fail-closed on `space == "multimodal"` when GPU is offline (returns 503, empty results);
    // fail-open on `space == "both"` (returns text results with multimodalDegraded = true).
    val failClosed503 = (space == "multimodal" and not(gpuOnline))
    val returned = if (failClosed503) Set() else textCandidates.union(visualHydrated)

    // Reranker routing: BGE-Reranker receives ONLY textCandidates (unless bug injected).
    val sentToBge =
      if (SEND_VISUAL_TO_TEXT_RERANKER_BUG) returned
      else textCandidates

    val leakedCrossWs =
      visualRawPrefetch.exists(cid =>
        if (cid.in(qdrantVisual.keys())) qdrantVisual.get(cid).ws != ws
        else if (cid.in(pgChunks.keys())) pgChunks.get(cid).ws != ws
        else false
      ) or returned.exists(cid => cid.in(pgChunks.keys()) and pgChunks.get(cid).ws != ws)

    val leakedGhost = returned.exists(cid => not(cid.in(pgChunks.keys())))
    val visualInBge = sentToBge.exists(cid =>
      (cid.in(pgChunks.keys()) and pgChunks.get(cid).isVisual) or cid.in(qdrantVisual.keys())
    )
    val badOffline =
      (space == "multimodal" and not(gpuOnline) and returned.size() > 0) or
      (space == "both" and not(gpuOnline) and returned != textCandidates)

    all {
      pgChunks' = pgChunks,
      qdrantVisual' = qdrantVisual,
      gpuOnline' = gpuOnline,
      qdrantOnline' = qdrantOnline,
      breachCrossWorkspacePrefetch' = (breachCrossWorkspacePrefetch or leakedCrossWs),
      breachGhostDeletedVisual' = (breachGhostDeletedVisual or leakedGhost),
      breachVisualSentToTextReranker' = (breachVisualSentToTextReranker or visualInBge),
      breachUnsafeOfflineDegradation' = (breachUnsafeOfflineDegradation or badOffline),
      breachPartialVisualPoint' = breachPartialVisualPoint,
      lastReturnedChunks' = returned,
      lastTextRerankerInputs' = sentToBge
    }
  }

  action step = any {
    toggleGpu(true),
    toggleGpu(false),
    toggleQdrant(true),
    toggleQdrant(false),
    nondet ws = ALL_WORKSPACES.oneOf()
    nondet cid = Set("v_new_1", "v_new_2").oneOf()
    ingestVisual(ws, cid),
    nondet cid = Set("v_ws1", "v_ws2", "v_new_1", "v_new_2").oneOf()
    deleteVisualChunk(cid),
    nondet ws = ALL_WORKSPACES.oneOf()
    nondet sp = ALL_SPACES.oneOf()
    queryWorkspace(ws, sp)
  }

  // ---- Safety Invariants ----
  val NoCrossWorkspacePrefetchLeak: bool = not(breachCrossWorkspacePrefetch)
  val NoGhostDeletedVisualChunk: bool = not(breachGhostDeletedVisual)
  val VisualNeverSentToTextReranker: bool = not(breachVisualSentToTextReranker)
  val OfflineGpuSafeDegradation: bool = not(breachUnsafeOfflineDegradation)
  val MuveraMultiVectorConsistency: bool = not(breachPartialVisualPoint)

  // ---- Deterministic unit trace tests ----
  run dualSpaceNeverReranksVisualTest = {
    init
      .then(queryWorkspace("ws1", "both"))
      .then(all {
        assert(NoCrossWorkspacePrefetchLeak),
        assert(NoGhostDeletedVisualChunk),
        assert(VisualNeverSentToTextReranker),
        assert(lastReturnedChunks == Set("t_ws1", "v_ws1")),
        assert(lastTextRerankerInputs == Set("t_ws1")),
        pgChunks' = pgChunks,
        qdrantVisual' = qdrantVisual,
        gpuOnline' = gpuOnline,
        qdrantOnline' = qdrantOnline,
        breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
        breachGhostDeletedVisual' = breachGhostDeletedVisual,
        breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
        breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
        breachPartialVisualPoint' = breachPartialVisualPoint,
        lastReturnedChunks' = lastReturnedChunks,
        lastTextRerankerInputs' = lastTextRerankerInputs
      })
  }

  run ghostVisualDeleteAndOfflineFallbackTest = {
    init
      .then(toggleQdrant(false))
      .then(deleteVisualChunk("v_ws1"))
      .then(toggleQdrant(true))
      .then(queryWorkspace("ws1", "multimodal"))
      .then(toggleGpu(false))
      .then(queryWorkspace("ws1", "both"))
      .then(queryWorkspace("ws1", "multimodal"))
      .then(all {
        assert(NoGhostDeletedVisualChunk),
        assert(OfflineGpuSafeDegradation),
        assert(VisualNeverSentToTextReranker),
        pgChunks' = pgChunks,
        qdrantVisual' = qdrantVisual,
        gpuOnline' = gpuOnline,
        qdrantOnline' = qdrantOnline,
        breachCrossWorkspacePrefetch' = breachCrossWorkspacePrefetch,
        breachGhostDeletedVisual' = breachGhostDeletedVisual,
        breachVisualSentToTextReranker' = breachVisualSentToTextReranker,
        breachUnsafeOfflineDegradation' = breachUnsafeOfflineDegradation,
        breachPartialVisualPoint' = breachPartialVisualPoint,
        lastReturnedChunks' = lastReturnedChunks,
        lastTextRerankerInputs' = lastTextRerankerInputs
      })
  }
}

// Safe production model: all five invariants MUST hold (exit 0).
module MuveraMultiVectorIsolation {
  import MuveraMultiVectorIsolationBase(
    SEND_VISUAL_TO_TEXT_RERANKER_BUG = false,
    OMIT_PREFETCH_TENANT_FILTER_BUG = false,
    SKIP_VISUAL_RLS_HYDRATION_BUG = false
  ).*
}

// Negative control 1: routing visual hits into BGE-Reranker MUST violate VisualNeverSentToTextReranker (exit 1).
module VisualSentToBgeRerankerBug {
  import MuveraMultiVectorIsolationBase(
    SEND_VISUAL_TO_TEXT_RERANKER_BUG = true,
    OMIT_PREFETCH_TENANT_FILTER_BUG = false,
    SKIP_VISUAL_RLS_HYDRATION_BUG = false
  ).*
}

// Negative control 2: omitting workspace_id on MUVERA prefetch MUST violate NoCrossWorkspacePrefetchLeak (exit 1).
module MissingPrefetchTenantFilterBug {
  import MuveraMultiVectorIsolationBase(
    SEND_VISUAL_TO_TEXT_RERANKER_BUG = false,
    OMIT_PREFETCH_TENANT_FILTER_BUG = true,
    SKIP_VISUAL_RLS_HYDRATION_BUG = false
  ).*
}

// Negative control 3: skipping live RLS hydration after MaxSim MUST violate NoGhostDeletedVisualChunk (exit 1).
module SkipVisualRlsHydrationBug {
  import MuveraMultiVectorIsolationBase(
    SEND_VISUAL_TO_TEXT_RERANKER_BUG = false,
    OMIT_PREFETCH_TENANT_FILTER_BUG = false,
    SKIP_VISUAL_RLS_HYDRATION_BUG = true
  ).*
}
