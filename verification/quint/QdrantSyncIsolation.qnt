// Multi-component formal model of Octo's Slice M11 PostgreSQL <-> Qdrant
// dedicated AI search architecture (3-Engine Architecture).
//
// Models the interaction across:
//   - Canonical PostgreSQL state: live workspaces, documents (title, latest
//     version), and chunks (`octo.documents`, `octo.document_versions`, `octo.chunks`)
//   - Derived Qdrant vector index (`src/rag/qdrant-client.ts`, `octo_chunks_v1`)
//     with mandatory `workspace_id` (`is_tenant: true`) payload fencing
//   - Best-effort inline sync + durable Postgres retry jobs (`qdrant_sync_version`,
//     `qdrant_sync_rename`, `qdrant_delete_documents`) across Qdrant crashes
//   - Live RLS-enforced Postgres hydration on every Qdrant search + transparent
//     fail-open fallback to PostgreSQL hybrid search when Qdrant is down
//     (`src/server/qdrant-sync.ts`, `src/server/db.ts`)

module QdrantSyncIsolationBase {
  // Fault-injection parameters for negative controls (all false in safe model).
  const SKIP_RLS_HYDRATION: bool
  const OMIT_WORKSPACE_FILTER: bool
  const STALE_RENAME_PAYLOAD_BUG: bool

  type Workspace = str
  type DocId = str
  type ChunkId = str
  type Title = str

  type DocRec = {
    ws: Workspace,
    title: Title,
    maxVer: int
  }

  type ChunkRec = {
    ws: Workspace,
    docId: DocId,
    ver: int
  }

  type QPoint = {
    ws: Workspace,
    docId: DocId,
    ver: int,
    title: Title,
    isLatest: bool
  }

  type VersionSyncJob = {
    docId: DocId,
    ver: int
  }

  type RenameSyncJob = {
    docId: DocId,
    titleSnapshot: Title
  }

  pure val ALL_WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val ALL_TITLES: Set[Title] = Set("titleA", "titleB")

  // Canonical PostgreSQL state
  var liveWorkspaces: Set[Workspace]
  var docs: DocId -> DocRec
  var chunks: ChunkId -> ChunkRec

  // Derived Qdrant index + availability flag
  var qdrantUp: bool
  var qdrantPoints: ChunkId -> QPoint

  // Durable Postgres retry job queues
  var queuedVersionSyncs: Set[VersionSyncJob]
  var queuedRenames: Set[RenameSyncJob]
  var queuedDeletes: Set[DocId]

  // Ghost variables asserting per-query safety invariants
  var breachGhostDeleted: bool
  var breachCrossWorkspace: bool
  var breachLatestVersion: bool
  var lastSearchHits: Set[ChunkId]

  pure def chunkIdFor(did: DocId, ver: int): ChunkId =
    if (did == "d1") (if (ver == 1) "c1_v1" else "c1_v2")
    else if (did == "d2") (if (ver == 1) "c2_v1" else "c2_v2")
    else (if (ver == 1) "c3_v1" else "c3_v2")

  pure def removeKeys(m: ChunkId -> QPoint, toRemove: Set[ChunkId]): ChunkId -> QPoint =
    m.keys().exclude(toRemove).mapBy(k => m.get(k))

  pure def removeChunkKeys(m: ChunkId -> ChunkRec, toRemove: Set[ChunkId]): ChunkId -> ChunkRec =
    m.keys().exclude(toRemove).mapBy(k => m.get(k))

  pure def removeDocKeys(m: DocId -> DocRec, toRemove: Set[DocId]): DocId -> DocRec =
    m.keys().exclude(toRemove).mapBy(k => m.get(k))

  pure def applyVersionSync(
    pts: ChunkId -> QPoint,
    curDocs: DocId -> DocRec,
    curChunks: ChunkId -> ChunkRec,
    did: DocId,
    ver: int
  ): ChunkId -> QPoint = {
    val cid = chunkIdFor(did, ver)
    val withoutOld = removeKeys(pts, Set(cid))
    if (not(cid.in(curChunks.keys())) or not(did.in(curDocs.keys()))) {
      withoutOld
    } else {
      val d = curDocs.get(did)
      val c = curChunks.get(cid)
      val latest = (ver == d.maxVer)
      val demoted =
        if (latest) {
          withoutOld.keys().mapBy(k => {
            val p = withoutOld.get(k)
            if (p.docId == did and p.ws == d.ws) { ...p, isLatest: false } else p
          })
        } else {
          withoutOld
        }
      demoted.put(cid, {
        ws: c.ws,
        docId: did,
        ver: ver,
        title: d.title,
        isLatest: latest
      })
    }
  }

  pure def applyDeleteDoc(pts: ChunkId -> QPoint, did: DocId): ChunkId -> QPoint = {
    val dead = pts.keys().filter(k => pts.get(k).docId == did)
    removeKeys(pts, dead)
  }

  pure def applyRenameDoc(
    pts: ChunkId -> QPoint,
    did: DocId,
    newTitle: Title
  ): ChunkId -> QPoint =
    pts.keys().mapBy(k => {
      val p = pts.get(k)
      if (p.docId == did) { ...p, title: newTitle } else p
    })

  action init = all {
    liveWorkspaces' = Set("ws1", "ws2"),
    docs' = Map(
      "d1" -> { ws: "ws1", title: "init1", maxVer: 1 },
      "d2" -> { ws: "ws1", title: "init2", maxVer: 1 },
      "d3" -> { ws: "ws2", title: "init3", maxVer: 1 }
    ),
    chunks' = Map(
      "c1_v1" -> { ws: "ws1", docId: "d1", ver: 1 },
      "c2_v1" -> { ws: "ws1", docId: "d2", ver: 1 },
      "c3_v1" -> { ws: "ws2", docId: "d3", ver: 1 }
    ),
    qdrantUp' = true,
    qdrantPoints' = Map(
      "c1_v1" -> { ws: "ws1", docId: "d1", ver: 1, title: "init1", isLatest: true },
      "c2_v1" -> { ws: "ws1", docId: "d2", ver: 1, title: "init2", isLatest: true },
      "c3_v1" -> { ws: "ws2", docId: "d3", ver: 1, title: "init3", isLatest: true }
    ),
    queuedVersionSyncs' = Set(),
    queuedRenames' = Set(),
    queuedDeletes' = Set(),
    breachGhostDeleted' = false,
    breachCrossWorkspace' = false,
    breachLatestVersion' = false,
    lastSearchHits' = Set(),
  }

  // Ingest version 2 of an existing live document.
  action ingestV2(did: DocId): bool = all {
    did.in(docs.keys()),
    docs.get(did).maxVer == 1,
    val d = docs.get(did)
    val cid = chunkIdFor(did, 2)
    val nextDocs = docs.put(did, { ...d, maxVer: 2 })
    val nextChunks = chunks.put(cid, { ws: d.ws, docId: did, ver: 2 })
    all {
      liveWorkspaces' = liveWorkspaces,
      docs' = nextDocs,
      chunks' = nextChunks,
      qdrantUp' = qdrantUp,
      qdrantPoints' =
        if (qdrantUp) applyVersionSync(qdrantPoints, nextDocs, nextChunks, did, 2)
        else qdrantPoints,
      queuedVersionSyncs' =
        if (qdrantUp) queuedVersionSyncs
        else queuedVersionSyncs.union(Set({ docId: did, ver: 2 })),
      queuedRenames' = queuedRenames,
      queuedDeletes' = queuedDeletes,
      breachGhostDeleted' = breachGhostDeleted,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      lastSearchHits' = lastSearchHits,
    }
  }

  // Rename an existing live document in Postgres + best-effort inline Qdrant update.
  action renameDoc(did: DocId, newTitle: Title): bool = all {
    did.in(docs.keys()),
    docs.get(did).title != newTitle,
    val d = docs.get(did)
    val nextDocs = docs.put(did, { ...d, title: newTitle })
    all {
      liveWorkspaces' = liveWorkspaces,
      docs' = nextDocs,
      chunks' = chunks,
      qdrantUp' = qdrantUp,
      qdrantPoints' =
        if (qdrantUp) applyRenameDoc(qdrantPoints, did, newTitle)
        else qdrantPoints,
      queuedVersionSyncs' = queuedVersionSyncs,
      queuedRenames' =
        if (qdrantUp) queuedRenames
        else queuedRenames.union(Set({ docId: did, titleSnapshot: newTitle })),
      queuedDeletes' = queuedDeletes,
      breachGhostDeleted' = breachGhostDeleted,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      lastSearchHits' = lastSearchHits,
    }
  }

  // Delete a document in Postgres + best-effort inline Qdrant delete.
  action deleteDoc(did: DocId): bool = all {
    did.in(docs.keys()),
    val deadChunks = chunks.keys().filter(k => chunks.get(k).docId == did)
    all {
      liveWorkspaces' = liveWorkspaces,
      docs' = removeDocKeys(docs, Set(did)),
      chunks' = removeChunkKeys(chunks, deadChunks),
      qdrantUp' = qdrantUp,
      qdrantPoints' =
        if (qdrantUp) applyDeleteDoc(qdrantPoints, did)
        else qdrantPoints,
      queuedVersionSyncs' = queuedVersionSyncs,
      queuedRenames' = queuedRenames,
      queuedDeletes' =
        if (qdrantUp) queuedDeletes
        else queuedDeletes.union(Set(did)),
      breachGhostDeleted' = breachGhostDeleted,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      lastSearchHits' = lastSearchHits,
    }
  }

  // Delete an entire workspace in Postgres + best-effort Qdrant cleanup.
  action deleteWorkspace(ws: Workspace): bool = all {
    ws.in(liveWorkspaces),
    val deadDocs = docs.keys().filter(d => docs.get(d).ws == ws)
    val deadChunks = chunks.keys().filter(c => chunks.get(c).ws == ws)
    val deadQPoints = qdrantPoints.keys().filter(k => qdrantPoints.get(k).ws == ws)
    all {
      liveWorkspaces' = liveWorkspaces.exclude(Set(ws)),
      docs' = removeDocKeys(docs, deadDocs),
      chunks' = removeChunkKeys(chunks, deadChunks),
      qdrantUp' = qdrantUp,
      qdrantPoints' =
        if (qdrantUp) removeKeys(qdrantPoints, deadQPoints)
        else qdrantPoints,
      queuedVersionSyncs' = queuedVersionSyncs.filter(j => not(j.docId.in(deadDocs))),
      queuedRenames' = queuedRenames.filter(j => not(j.docId.in(deadDocs))),
      queuedDeletes' = queuedDeletes.exclude(deadDocs),
      breachGhostDeleted' = breachGhostDeleted,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      lastSearchHits' = lastSearchHits,
    }
  }

  action qdrantCrash: bool = all {
    qdrantUp,
    liveWorkspaces' = liveWorkspaces,
    docs' = docs,
    chunks' = chunks,
    qdrantUp' = false,
    qdrantPoints' = qdrantPoints,
    queuedVersionSyncs' = queuedVersionSyncs,
    queuedRenames' = queuedRenames,
    queuedDeletes' = queuedDeletes,
    breachGhostDeleted' = breachGhostDeleted,
    breachCrossWorkspace' = breachCrossWorkspace,
    breachLatestVersion' = breachLatestVersion,
    lastSearchHits' = lastSearchHits,
  }

  action qdrantRecover: bool = all {
    not(qdrantUp),
    liveWorkspaces' = liveWorkspaces,
    docs' = docs,
    chunks' = chunks,
    qdrantUp' = true,
    qdrantPoints' = qdrantPoints,
    queuedVersionSyncs' = queuedVersionSyncs,
    queuedRenames' = queuedRenames,
    queuedDeletes' = queuedDeletes,
    breachGhostDeleted' = breachGhostDeleted,
    breachCrossWorkspace' = breachCrossWorkspace,
    breachLatestVersion' = breachLatestVersion,
    lastSearchHits' = lastSearchHits,
  }

  // Drain a queued `qdrant_sync_version` job (reads canonical Postgres live).
  action drainVersionSync(job: VersionSyncJob): bool = all {
    qdrantUp,
    job.in(queuedVersionSyncs),
    liveWorkspaces' = liveWorkspaces,
    docs' = docs,
    chunks' = chunks,
    qdrantUp' = qdrantUp,
    qdrantPoints' = applyVersionSync(qdrantPoints, docs, chunks, job.docId, job.ver),
    queuedVersionSyncs' = queuedVersionSyncs.exclude(Set(job)),
    queuedRenames' = queuedRenames,
    queuedDeletes' = queuedDeletes,
    breachGhostDeleted' = breachGhostDeleted,
    breachCrossWorkspace' = breachCrossWorkspace,
    breachLatestVersion' = breachLatestVersion,
    lastSearchHits' = lastSearchHits,
  }

  // Drain a queued `qdrant_sync_rename` job.
  // Safe model re-reads canonical title from Postgres (or deletes if doc is gone).
  // Buggy negative control writes the stale snapshot from the job payload.
  action drainRename(job: RenameSyncJob): bool = all {
    qdrantUp,
    job.in(queuedRenames),
    val nextPoints =
      if (STALE_RENAME_PAYLOAD_BUG) {
        applyRenameDoc(qdrantPoints, job.docId, job.titleSnapshot)
      } else if (job.docId.in(docs.keys())) {
        applyRenameDoc(qdrantPoints, job.docId, docs.get(job.docId).title)
      } else {
        applyDeleteDoc(qdrantPoints, job.docId)
      }
    all {
      liveWorkspaces' = liveWorkspaces,
      docs' = docs,
      chunks' = chunks,
      qdrantUp' = qdrantUp,
      qdrantPoints' = nextPoints,
      queuedVersionSyncs' = queuedVersionSyncs,
      queuedRenames' = queuedRenames.exclude(Set(job)),
      queuedDeletes' = queuedDeletes,
      breachGhostDeleted' = breachGhostDeleted,
      breachCrossWorkspace' = breachCrossWorkspace,
      breachLatestVersion' = breachLatestVersion,
      lastSearchHits' = lastSearchHits,
    }
  }

  // Drain a queued `qdrant_delete_documents` job.
  action drainDelete(did: DocId): bool = all {
    qdrantUp,
    did.in(queuedDeletes),
    liveWorkspaces' = liveWorkspaces,
    docs' = docs,
    chunks' = chunks,
    qdrantUp' = qdrantUp,
    qdrantPoints' = applyDeleteDoc(qdrantPoints, did),
    queuedVersionSyncs' = queuedVersionSyncs,
    queuedRenames' = queuedRenames,
    queuedDeletes' = queuedDeletes.exclude(Set(did)),
    breachGhostDeleted' = breachGhostDeleted,
    breachCrossWorkspace' = breachCrossWorkspace,
    breachLatestVersion' = breachLatestVersion,
    lastSearchHits' = lastSearchHits,
  }

  // Execute a workspace-scoped hybrid search.
  // When Qdrant is up: query Qdrant -> hydrate strictly via live RLS Postgres.
  // When Qdrant is down: fall back seamlessly to canonical Postgres hybrid search.
  action searchHybrid(ws: Workspace, latestOnly: bool): bool = {
    val qdrantRaw: Set[ChunkId] =
      qdrantPoints.keys().filter(cid => {
        val p = qdrantPoints.get(cid)
        (OMIT_WORKSPACE_FILTER or p.ws == ws)
        and (not(latestOnly) or p.isLatest)
      })
    val returned: Set[ChunkId] =
      if (not(qdrantUp)) {
        // Seamless Postgres fallback under live RLS
        if (not(ws.in(liveWorkspaces))) Set()
        else chunks.keys().filter(cid => {
          val c = chunks.get(cid)
          c.ws == ws
          and c.docId.in(docs.keys())
          and (not(latestOnly) or c.ver == docs.get(c.docId).maxVer)
        })
      } else if (SKIP_RLS_HYDRATION) {
        // Negative control: return Qdrant hits directly without Postgres RLS hydration
        qdrantRaw
      } else {
        // Safe path: hydrate every Qdrant candidate strictly through live RLS Postgres
        if (not(ws.in(liveWorkspaces))) Set()
        else qdrantRaw.filter(cid => {
          cid.in(chunks.keys())
          and chunks.get(cid).ws == ws
          and chunks.get(cid).docId.in(docs.keys())
          and (not(latestOnly) or chunks.get(cid).ver == docs.get(chunks.get(cid).docId).maxVer)
        })
      }

    // Check invariants on the returned hits
    val hasGhost = returned.exists(cid =>
      not(cid.in(chunks.keys())) or not(chunks.get(cid).ws.in(liveWorkspaces))
    )
    val hasCrossWs = returned.exists(cid =>
      if (cid.in(chunks.keys())) chunks.get(cid).ws != ws
      else if (cid.in(qdrantPoints.keys())) qdrantPoints.get(cid).ws != ws
      else false
    )
    val hasStaleVer = latestOnly and returned.exists(cid =>
      cid.in(chunks.keys())
      and chunks.get(cid).docId.in(docs.keys())
      and chunks.get(cid).ver != docs.get(chunks.get(cid).docId).maxVer
    )

    all {
      liveWorkspaces' = liveWorkspaces,
      docs' = docs,
      chunks' = chunks,
      qdrantUp' = qdrantUp,
      qdrantPoints' = qdrantPoints,
      queuedVersionSyncs' = queuedVersionSyncs,
      queuedRenames' = queuedRenames,
      queuedDeletes' = queuedDeletes,
      breachGhostDeleted' = (breachGhostDeleted or hasGhost),
      breachCrossWorkspace' = (breachCrossWorkspace or hasCrossWs),
      breachLatestVersion' = (breachLatestVersion or hasStaleVer),
      lastSearchHits' = returned,
    }
  }

  action step = any {
    nondet did = Set("d1", "d2", "d3").oneOf()
    ingestV2(did),

    nondet did = Set("d1", "d2", "d3").oneOf()
    nondet t = ALL_TITLES.oneOf()
    renameDoc(did, t),

    nondet did = Set("d1", "d2", "d3").oneOf()
    deleteDoc(did),

    nondet ws = ALL_WORKSPACES.oneOf()
    deleteWorkspace(ws),

    qdrantCrash,
    qdrantRecover,

    nondet job = queuedVersionSyncs.oneOf()
    drainVersionSync(job),

    nondet job = queuedRenames.oneOf()
    drainRename(job),

    nondet did = queuedDeletes.oneOf()
    drainDelete(did),

    nondet ws = ALL_WORKSPACES.oneOf()
    nondet latestOnly = Set(true, false).oneOf()
    searchHybrid(ws, latestOnly),
  }

  // ---- Safety & Convergence Invariants ----

  // 1. Deleted documents or deleted workspaces can NEVER appear in search results,
  //    even while Qdrant lags behind PostgreSQL.
  val NoGhostDeletedChunkReturned: bool =
    not(breachGhostDeleted)

  // 2. A workspace query NEVER returns a chunk from another workspace.
  val CrossWorkspaceQdrantIsolation: bool =
    not(breachCrossWorkspace)

  // 3. Requesting latestVersionOnly NEVER returns superseded document versions.
  val LatestVersionConsistency: bool =
    not(breachLatestVersion)

  // 4. Once Qdrant is up and all queued retry jobs have drained, Qdrant's active
  //    index for every live workspace matches Postgres's canonical chunks, titles,
  //    and latest-version flags exactly.
  val CanonicalConvergenceAfterDrain: bool =
    (qdrantUp and queuedVersionSyncs == Set() and queuedRenames == Set() and queuedDeletes == Set()) implies (
      liveWorkspaces.forall(ws => {
        val pgIds = chunks.keys().filter(cid => chunks.get(cid).ws == ws)
        val qIds = qdrantPoints.keys().filter(cid => qdrantPoints.get(cid).ws == ws)
        pgIds == qIds
        and pgIds.forall(cid => {
          val c = chunks.get(cid)
          val d = docs.get(c.docId)
          val p = qdrantPoints.get(cid)
          p.title == d.title and p.isLatest == (c.ver == d.maxVer)
        })
      })
    )
}

// Safe production model.
module QdrantSyncIsolation {
  import QdrantSyncIsolationBase(
    SKIP_RLS_HYDRATION = false,
    OMIT_WORKSPACE_FILTER = false,
    STALE_RENAME_PAYLOAD_BUG = false
  ).*

  // Trace 1: Deleting a doc during a Qdrant outage never leaks a ghost hit even
  // after Qdrant comes back up BEFORE the delete retry job drains.
  run ghostDeleteBlockedDuringOutageTest =
    init
      .then(qdrantCrash)
      .then(deleteDoc("d1"))
      .then(qdrantRecover)
      .then(searchHybrid("ws1", false))
      .then(all {
        assert(NoGhostDeletedChunkReturned),
        assert(not("c1_v1".in(lastSearchHits))),
        assert("c2_v1".in(lastSearchHits)),
        liveWorkspaces' = liveWorkspaces,
        docs' = docs,
        chunks' = chunks,
        qdrantUp' = qdrantUp,
        qdrantPoints' = qdrantPoints,
        queuedVersionSyncs' = queuedVersionSyncs,
        queuedRenames' = queuedRenames,
        queuedDeletes' = queuedDeletes,
        breachGhostDeleted' = breachGhostDeleted,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        lastSearchHits' = lastSearchHits,
      })

  // Trace 2: Out-of-order stale rename retry (titleA queued during outage,
  // titleB applied inline after recovery, then stale titleA job drains)
  // re-reads canonical Postgres and keeps titleB.
  run outOfOrderRenameConvergesTest =
    init
      .then(qdrantCrash)
      .then(renameDoc("d1", "titleA"))
      .then(qdrantRecover)
      .then(renameDoc("d1", "titleB"))
      .then(drainRename({ docId: "d1", titleSnapshot: "titleA" }))
      .then(all {
        assert(CanonicalConvergenceAfterDrain),
        assert(qdrantPoints.get("c1_v1").title == "titleB"),
        liveWorkspaces' = liveWorkspaces,
        docs' = docs,
        chunks' = chunks,
        qdrantUp' = qdrantUp,
        qdrantPoints' = qdrantPoints,
        queuedVersionSyncs' = queuedVersionSyncs,
        queuedRenames' = queuedRenames,
        queuedDeletes' = queuedDeletes,
        breachGhostDeleted' = breachGhostDeleted,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        lastSearchHits' = lastSearchHits,
      })

  // Trace 3: Ingest v2 then delete doc while Qdrant is down; draining the stale
  // v2 sync job never resurrects the deleted document.
  run deleteThenStaleVersionSyncNeverResurrectsTest =
    init
      .then(qdrantCrash)
      .then(ingestV2("d1"))
      .then(deleteDoc("d1"))
      .then(qdrantRecover)
      .then(drainVersionSync({ docId: "d1", ver: 2 }))
      .then(drainDelete("d1"))
      .then(all {
        assert(CanonicalConvergenceAfterDrain),
        assert(not("c1_v1".in(qdrantPoints.keys()))),
        assert(not("c1_v2".in(qdrantPoints.keys()))),
        liveWorkspaces' = liveWorkspaces,
        docs' = docs,
        chunks' = chunks,
        qdrantUp' = qdrantUp,
        qdrantPoints' = qdrantPoints,
        queuedVersionSyncs' = queuedVersionSyncs,
        queuedRenames' = queuedRenames,
        queuedDeletes' = queuedDeletes,
        breachGhostDeleted' = breachGhostDeleted,
        breachCrossWorkspace' = breachCrossWorkspace,
        breachLatestVersion' = breachLatestVersion,
        lastSearchHits' = lastSearchHits,
      })
}

// Negative control 1: returning Qdrant hits directly without live RLS Postgres
// hydration leaks deleted documents during sync lag.
module QdrantSkipRlsHydrationBug {
  import QdrantSyncIsolationBase(
    SKIP_RLS_HYDRATION = true,
    OMIT_WORKSPACE_FILTER = false,
    STALE_RENAME_PAYLOAD_BUG = false
  ).*
}

// Negative control 2: omitting the mandatory workspace_id filter in Qdrant
// leaks cross-workspace points when RLS hydration is also bypassed or checked.
module QdrantMissingTenantFilterBug {
  import QdrantSyncIsolationBase(
    SKIP_RLS_HYDRATION = true,
    OMIT_WORKSPACE_FILTER = true,
    STALE_RENAME_PAYLOAD_BUG = false
  ).*
}

// Negative control 3: applying a stale title snapshot from a queued rename job
// instead of re-reading canonical Postgres regresses a newer inline rename.
module QdrantStaleRenamePayloadBug {
  import QdrantSyncIsolationBase(
    SKIP_RLS_HYDRATION = false,
    OMIT_WORKSPACE_FILTER = false,
    STALE_RENAME_PAYLOAD_BUG = true
  ).*
}
