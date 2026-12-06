// Multi-component formal model of Octo's RAG v2 dual-space indexing, in-place rebuild,
// and pre-limit filtered hybrid retrieval (Slice M1 + Slice M4).
//
// Models the interaction across:
//   - Canonical tables: `octo.documents`, `octo.document_versions`, `octo.chunks`
//     (preserving `modality`, `media_file_id`, `locator`, `contentHash`)
//   - Derived dual-space embeddings: `octo.embeddings` (`text` and `multimodal` spaces)
//   - In-place rebuild & stale-config pruning (`reembedChunksInPlace`, `scripts/reembed-rag.ts`)
//   - Pre-limit filtered hybrid retrieval (`octo.match_chunks_hybrid`,
//     `db/migrations/20261205010000_rag_v2_bm25_fallback.sql`)

module RagDualSpaceRebuildBase {
  // Fault-injection parameter for negative control (false in the safe model).
  // When true, truncates to top-K BEFORE applying collection/metadata/latestVersionOnly filters.
  const POST_LIMIT_FILTER_BUG: bool

  type Workspace = str
  type DocId = str
  type VersionId = str
  type ChunkId = str
  type Collection = str // "colA" | "colB"
  type MetaTag = str    // "tag1" | "tag2"
  type Modality = str   // "text" | "image"
  type Space = str      // "text" | "multimodal"

  type DocRec = {
    workspace: Workspace,
    collection: Collection,
    tag: MetaTag
  }

  type VersionRec = {
    docId: DocId,
    versionNum: int
  }

  type ChunkRec = {
    workspace: Workspace,
    versionId: VersionId,
    modality: Modality,
    mediaFileId: str,
    locator: str,
    contentHash: int,
    // Deterministic relevance score & tie-break ordinal for ranking top-K candidates
    rankScore: int,
    ordinal: int
  }

  pure val WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val SPACES: Set[Space] = Set("text", "multimodal")
  pure val COL_FILTERS: Set[str] = Set("all", "colA", "colB")
  pure val TAG_FILTERS: Set[str] = Set("any", "tag1", "tag2")
  pure val LIMITS: Set[int] = Set(1, 2)

  // Canonical state
  var documents: DocId -> DocRec
  var versions: VersionId -> VersionRec
  var chunks: ChunkId -> ChunkRec

  // Snapshot of canonical chunks recorded at creation/ingest to verify rebuilds never mutate them
  var canonicalSnapshot: ChunkId -> ChunkRec

  // Derived dual-space embeddings: ChunkId -> configVersion (membership = indexed in that space)
  var textEmbeddings: ChunkId -> int
  var mmEmbeddings: ChunkId -> int
  var textConfigVersion: int
  var mmConfigVersion: int

  // Ghost variables for invariants (evaluated at query/rebuild execution time)
  var canonicalMutatedByRebuild: bool
  var otherSpaceTouchedByRebuild: bool
  var breachCrossWorkspace: bool
  var breachLatestVersion: bool
  var breachSpaceSeparation: bool
  var breachPreLimitRecall: bool

  // Last executed query result (for deterministic unit trace assertions)
  var lastQueryResult: Set[ChunkId]

  pure def hasEmbeddingInSpace(
    tEmb: ChunkId -> int,
    mEmb: ChunkId -> int,
    cid: ChunkId,
    space: Space
  ): bool =
    if (space == "text") cid.in(tEmb.keys()) else cid.in(mEmb.keys())

  pure def isLatestVersion(
    vers: VersionId -> VersionRec,
    vid: VersionId
  ): bool = {
    val v = vers.get(vid)
    vers.keys().forall(otherVid =>
      val ov = vers.get(otherVid)
      (ov.docId == v.docId) implies (v.versionNum >= ov.versionNum)
    )
  }

  pure def chunkMatchesFilter(
    docs: DocId -> DocRec,
    vers: VersionId -> VersionRec,
    chks: ChunkId -> ChunkRec,
    tEmb: ChunkId -> int,
    mEmb: ChunkId -> int,
    cid: ChunkId,
    ws: Workspace,
    space: Space,
    latestOnly: bool,
    colFilter: str,
    tagFilter: str
  ): bool = {
    val c = chks.get(cid)
    val v = vers.get(c.versionId)
    val d = docs.get(v.docId)
    c.workspace == ws
    and hasEmbeddingInSpace(tEmb, mEmb, cid, space)
    and (colFilter == "all" or d.collection == colFilter)
    and (tagFilter == "any" or d.tag == tagFilter)
    and (not(latestOnly) or isLatestVersion(vers, c.versionId))
  }

  // Deterministic top-K selection by strictly higher rankScore (tie-broken by ordinal).
  pure def topKChunks(
    chks: ChunkId -> ChunkRec,
    candidates: Set[ChunkId],
    k: int
  ): Set[ChunkId] =
    candidates.filter(cid =>
      val c = chks.get(cid)
      val strictlyBetter = candidates.filter(other =>
        val o = chks.get(other)
        o.rankScore > c.rankScore or (o.rankScore == c.rankScore and o.ordinal < c.ordinal)
      )
      strictlyBetter.size() < k
    )

  pure def minInt(a: int, b: int): int = if (a < b) a else b

  action init = {
    val initDocs: DocId -> DocRec = Map(
      "d1" -> { workspace: "ws1", collection: "colA", tag: "tag1" },
      "d2" -> { workspace: "ws1", collection: "colB", tag: "tag2" },
      "d3" -> { workspace: "ws2", collection: "colB", tag: "tag2" }
    )
    val initVersions: VersionId -> VersionRec = Map(
      "v1_1" -> { docId: "d1", versionNum: 1 },
      "v2_1" -> { docId: "d2", versionNum: 1 },
      "v3_1" -> { docId: "d3", versionNum: 1 }
    )
    // Notice c1 (colA, score 100) outranks c2 (colB, score 50) in ws1.
    // A post-limit top-1 filter for colB drops c2 and violates PreLimitFilterRecall!
    val initChunks: ChunkId -> ChunkRec = Map(
      "c1" -> {
        workspace: "ws1",
        versionId: "v1_1",
        modality: "text",
        mediaFileId: "none",
        locator: "page:1",
        contentHash: 101,
        rankScore: 100,
        ordinal: 1
      },
      "c2" -> {
        workspace: "ws1",
        versionId: "v2_1",
        modality: "image",
        mediaFileId: "file_img_2",
        locator: "page:2#bbox:0,0,10,10",
        contentHash: 202,
        rankScore: 50,
        ordinal: 2
      },
      "c3" -> {
        workspace: "ws2",
        versionId: "v3_1",
        modality: "text",
        mediaFileId: "none",
        locator: "page:1",
        contentHash: 303,
        rankScore: 120,
        ordinal: 3
      }
    )
    all {
      documents' = initDocs,
      versions' = initVersions,
      chunks' = initChunks,
      canonicalSnapshot' = initChunks,
      textEmbeddings' = Map("c1" -> 1, "c2" -> 1, "c3" -> 1),
      mmEmbeddings' = Map("c2" -> 1),
      textConfigVersion' = 1,
      mmConfigVersion' = 1,
      canonicalMutatedByRebuild' = false,
      otherSpaceTouchedByRebuild' = false,
      breachCrossWorkspace' = false,
      breachLatestVersion' = false,
      breachSpaceSeparation' = false,
      breachPreLimitRecall' = false,
      lastQueryResult' = Set(),
    }
  }

  // --- Ingest a new superseded document version (v2 of d1) with fresh chunk ---
  action ingestD1Version2: bool = {
    val newChunk: ChunkRec = {
      workspace: "ws1",
      versionId: "v1_2",
      modality: "text",
      mediaFileId: "none",
      locator: "page:1",
      contentHash: 102,
      rankScore: 90,
      ordinal: 4
    }
    all {
      not("v1_2".in(versions.keys())),
      versions' = versions.put("v1_2", { docId: "d1", versionNum: 2 }),
      chunks' = chunks.put("c1_v2", newChunk),
      canonicalSnapshot' = canonicalSnapshot.put("c1_v2", newChunk),
      textEmbeddings' = textEmbeddings.put("c1_v2", textConfigVersion),
      mmEmbeddings' = mmEmbeddings,
      documents' = documents,
      textConfigVersion' = textConfigVersion,
      mmConfigVersion' = mmConfigVersion,
      canonicalMutatedByRebuild' = canonicalMutatedByRebuild,
      otherSpaceTouchedByRebuild' = otherSpaceTouchedByRebuild,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      breachSpaceSeparation' = breachSpaceSeparation,
      breachPreLimitRecall' = breachPreLimitRecall,
      lastQueryResult' = lastQueryResult,
    }
  }

  // --- In-place dual-space rebuild (reembedChunksInPlace in scripts/reembed-rag.ts) ---
  // Re-embeds chunks for ONE space (`text` or `multimodal`) into a bumped configVersion,
  // pruning stale configs in that space ONLY, without modifying canonical chunks or the other space.
  action reembedInPlace(wsScope: str, space: Space): bool = {
    val targetChunkIds = chunks.keys().filter(cid =>
      wsScope == "all" or chunks.get(cid).workspace == wsScope
    )
    val nextTextVer = if (space == "text") textConfigVersion + 1 else textConfigVersion
    val nextMmVer = if (space == "multimodal") mmConfigVersion + 1 else mmConfigVersion
    val updatedTextEmb =
      if (space == "text")
        textEmbeddings.keys().union(targetChunkIds).mapBy(cid =>
          if (cid.in(targetChunkIds)) nextTextVer else textEmbeddings.get(cid)
        )
      else
        textEmbeddings
    val updatedMmEmb =
      if (space == "multimodal")
        mmEmbeddings.keys().union(targetChunkIds).mapBy(cid =>
          if (cid.in(targetChunkIds)) nextMmVer else mmEmbeddings.get(cid)
        )
      else
        mmEmbeddings
    val otherSpaceChanged =
      (space == "text" and updatedMmEmb != mmEmbeddings)
      or (space == "multimodal" and updatedTextEmb != textEmbeddings)
    all {
      // Bound version counter for tidy traces
      nextTextVer <= 5,
      nextMmVer <= 5,
      textConfigVersion' = nextTextVer,
      mmConfigVersion' = nextMmVer,
      textEmbeddings' = updatedTextEmb,
      mmEmbeddings' = updatedMmEmb,
      // Canonical documents, versions, and chunks (modality, mediaFileId, locator, contentHash) untouched.
      documents' = documents,
      versions' = versions,
      chunks' = chunks,
      canonicalSnapshot' = canonicalSnapshot,
      canonicalMutatedByRebuild' = (canonicalMutatedByRebuild or chunks != canonicalSnapshot),
      otherSpaceTouchedByRebuild' = (otherSpaceTouchedByRebuild or otherSpaceChanged),
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      breachSpaceSeparation' = breachSpaceSeparation,
      breachPreLimitRecall' = breachPreLimitRecall,
      lastQueryResult' = lastQueryResult,
    }
  }

  // --- Filtered hybrid retrieval (octo.match_chunks_hybrid) ---
  action queryHybrid(
    ws: Workspace,
    space: Space,
    latestOnly: bool,
    colFilter: str,
    tagFilter: str,
    limitK: int
  ): bool = {
    val qualifying = chunks.keys().filter(cid =>
      chunkMatchesFilter(
        documents, versions, chunks, textEmbeddings, mmEmbeddings,
        cid, ws, space, latestOnly, colFilter, tagFilter
      )
    )
    val expectedCount = minInt(limitK, qualifying.size())
    // Pre-limit (safe): filter first, then take top-K.
    // Post-limit (buggy negative control): take top-K across the workspace+space FIRST, then filter.
    val result =
      if (POST_LIMIT_FILTER_BUG) {
        val unfilteredSpacePool = chunks.keys().filter(cid =>
          chunks.get(cid).workspace == ws
          and hasEmbeddingInSpace(textEmbeddings, mmEmbeddings, cid, space)
        )
        val truncated = topKChunks(chunks, unfilteredSpacePool, limitK)
        truncated.filter(cid => cid.in(qualifying))
      } else {
        topKChunks(chunks, qualifying, limitK)
      }
    val badWorkspace = result.exists(cid => chunks.get(cid).workspace != ws)
    val badLatestVersion =
      latestOnly and result.exists(cid => not(isLatestVersion(versions, chunks.get(cid).versionId)))
    val badSpace =
      result.exists(cid => not(hasEmbeddingInSpace(textEmbeddings, mmEmbeddings, cid, space)))
    val badRecall =
      (result.size() != expectedCount) or result.exists(cid => not(cid.in(qualifying)))
    all {
      lastQueryResult' = result,
      breachCrossWorkspace' = (breachCrossWorkspace or badWorkspace),
      breachLatestVersion' = (breachLatestVersion or badLatestVersion),
      breachSpaceSeparation' = (breachSpaceSeparation or badSpace),
      breachPreLimitRecall' = (breachPreLimitRecall or badRecall),
      documents' = documents,
      versions' = versions,
      chunks' = chunks,
      canonicalSnapshot' = canonicalSnapshot,
      textEmbeddings' = textEmbeddings,
      mmEmbeddings' = mmEmbeddings,
      textConfigVersion' = textConfigVersion,
      mmConfigVersion' = mmConfigVersion,
      canonicalMutatedByRebuild' = canonicalMutatedByRebuild,
      otherSpaceTouchedByRebuild' = otherSpaceTouchedByRebuild,
    }
  }

  action step = {
    nondet wsScope = Set("all", "ws1", "ws2").oneOf()
    nondet ws = WORKSPACES.oneOf()
    nondet space = SPACES.oneOf()
    nondet latestOnly = Set(true, false).oneOf()
    nondet colFilter = COL_FILTERS.oneOf()
    nondet tagFilter = TAG_FILTERS.oneOf()
    nondet limitK = LIMITS.oneOf()
    any {
      ingestD1Version2,
      reembedInPlace(wsScope, space),
      queryHybrid(ws, space, latestOnly, colFilter, tagFilter, limitK),
    }
  }

  // --- Safety invariants ---

  // 1. In-place rebuild preserves every canonical chunk and its provenance
  //    (workspace, versionId, modality, mediaFileId, locator, contentHash).
  val RebuildPreservesCanonicalChunks: bool =
    not(canonicalMutatedByRebuild) and chunks == canonicalSnapshot

  // 2. Queries never leak chunks from another workspace.
  val CrossWorkspaceRagIsolation: bool =
    not(breachCrossWorkspace)

  // 3. When latestVersionOnly is true, no superseded document version chunk is returned.
  val LatestVersionFilterSoundness: bool =
    not(breachLatestVersion)

  // 4. Queries only return chunks indexed in the requested embedding space,
  //    and rebuilding one space never alters embeddings in the other space.
  val SpaceSeparation: bool =
    not(otherSpaceTouchedByRebuild) and not(breachSpaceSeparation)

  // 5. Pre-limit filtering guarantees full top-K recall over qualifying chunks:
  //    higher-ranked non-matching chunks never crowd out matching results.
  val PreLimitFilterRecall: bool =
    not(breachPreLimitRecall)
}

// Safe production model: pre-limit filtered retrieval + canonical-preserving dual-space rebuild.
module RagDualSpaceRebuild {
  import RagDualSpaceRebuildBase(POST_LIMIT_FILTER_BUG = false).*

  // Trace 1: in-place text rebuild preserves canonical image chunk metadata and multimodal space.
  run inPlaceRebuildPreservesCanonicalAndOtherSpaceTest =
    init
      .then(reembedInPlace("ws1", "text"))
      .then(queryHybrid("ws1", "multimodal", false, "all", "any", 2))
      .then(all {
        assert(RebuildPreservesCanonicalChunks),
        assert(SpaceSeparation),
        assert(textEmbeddings.get("c2") == 2),
        assert(mmEmbeddings.get("c2") == 1),
        assert(chunks.get("c2").mediaFileId == "file_img_2"),
        assert(lastQueryResult == Set("c2")),
        documents' = documents,
        versions' = versions,
        chunks' = chunks,
        canonicalSnapshot' = canonicalSnapshot,
        textEmbeddings' = textEmbeddings,
        mmEmbeddings' = mmEmbeddings,
        textConfigVersion' = textConfigVersion,
        mmConfigVersion' = mmConfigVersion,
        canonicalMutatedByRebuild' = canonicalMutatedByRebuild,
        otherSpaceTouchedByRebuild' = otherSpaceTouchedByRebuild,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        breachSpaceSeparation' = breachSpaceSeparation,
        breachPreLimitRecall' = breachPreLimitRecall,
        lastQueryResult' = lastQueryResult,
      })

  // Trace 2: ingesting v2 of d1 + latestVersionOnly excludes superseded v1 chunk c1.
  run latestVersionOnlyExcludesSupersededTest =
    init
      .then(ingestD1Version2)
      .then(queryHybrid("ws1", "text", true, "colA", "any", 2))
      .then(all {
        assert(LatestVersionFilterSoundness),
        assert(PreLimitFilterRecall),
        assert(lastQueryResult == Set("c1_v2")),
        documents' = documents,
        versions' = versions,
        chunks' = chunks,
        canonicalSnapshot' = canonicalSnapshot,
        textEmbeddings' = textEmbeddings,
        mmEmbeddings' = mmEmbeddings,
        textConfigVersion' = textConfigVersion,
        mmConfigVersion' = mmConfigVersion,
        canonicalMutatedByRebuild' = canonicalMutatedByRebuild,
        otherSpaceTouchedByRebuild' = otherSpaceTouchedByRebuild,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        breachSpaceSeparation' = breachSpaceSeparation,
        breachPreLimitRecall' = breachPreLimitRecall,
        lastQueryResult' = lastQueryResult,
      })

  // Trace 3: pre-limit collection filter finds lower-ranked colB chunk even with limit = 1.
  run preLimitCollectionFilterRecallTest =
    init
      .then(queryHybrid("ws1", "text", false, "colB", "tag2", 1))
      .then(all {
        assert(PreLimitFilterRecall),
        assert(CrossWorkspaceRagIsolation),
        assert(lastQueryResult == Set("c2")),
        documents' = documents,
        versions' = versions,
        chunks' = chunks,
        canonicalSnapshot' = canonicalSnapshot,
        textEmbeddings' = textEmbeddings,
        mmEmbeddings' = mmEmbeddings,
        textConfigVersion' = textConfigVersion,
        mmConfigVersion' = mmConfigVersion,
        canonicalMutatedByRebuild' = canonicalMutatedByRebuild,
        otherSpaceTouchedByRebuild' = otherSpaceTouchedByRebuild,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        breachSpaceSeparation' = breachSpaceSeparation,
        breachPreLimitRecall' = breachPreLimitRecall,
        lastQueryResult' = lastQueryResult,
      })
}

// Negative control: truncating to top-K before applying collection/metadata/latestVersionOnly
// filters drops matching chunks when higher-ranked non-matching chunks fill top-K.
module RagPostLimitFilterBug {
  import RagDualSpaceRebuildBase(POST_LIMIT_FILTER_BUG = true).*
}
