// Multi-component formal model of Octo's ArcadeDB graph multi-tenancy (Slice M2).
//
// Models the interaction across:
//   - Postgres catalog (`octo.workspace_graph_namespaces`)
//   - ArcadeDB multi-database engine (`octo_ws_<workspace>__<namespace>`)
//   - Scoped least-privilege engine credentials (`_ro` in `readonly`, `_rw` in `admin`)
//   - App-owned namespace writes (`execute` / `upsert`), refusing reserved `ledger`
//   - Epistemic ledger projection (`POST /api/graph/project`), rebuilding ONLY `ledger`
//   - Mid-provision crashes and idempotent retries in `ensureNamespaceProvisioned`
//
// Source modules mirrored:
//   - src/graph/arcadedb-client.ts
//   - src/graph/projector.ts

module ArcadeDBGraphTenancyBase {
  // Fault-injection parameters for negative controls (both false in the safe model).
  const ALLOW_APP_WRITE_TO_LEDGER: bool
  const USE_SHARED_ENGINE_USER: bool

  type Workspace = str
  type Namespace = str
  type DbKey = (Workspace, Namespace)
  type ProvStage = str // "idle" | "db_created" | "users_created" | "ready"
  type UserRole = str  // "readonly" | "admin"
  type UserKey = (UserRole, Workspace, Namespace)

  type EngineUser = {
    role: UserRole,
    // Set of (workspace, namespace) DBs this engine user is granted access to.
    // Safe model: singleton Set((ws, ns)).
    // Buggy ArcadeDBSharedUser: all provisioned DBs across workspaces.
    allowedDbs: Set[DbKey]
  }

  pure val WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val APP_NAMESPACES: Set[Namespace] = Set("default", "code")
  pure val LEDGER_NS: Namespace = "ledger"
  pure val ALL_NAMESPACES: Set[Namespace] = Set("ledger", "default", "code")
  pure val ALL_DB_KEYS: Set[DbKey] = tuples(WORKSPACES, ALL_NAMESPACES)

  // State variables
  var engineDbs: Set[DbKey]               // Databases currently present in ArcadeDB
  var engineUsers: UserKey -> EngineUser  // Engine users: ("readonly"|"admin", ws, ns) or shared
  var catalog: Set[DbKey]                 // Active rows in Postgres octo.workspace_graph_namespaces
  var provStage: DbKey -> ProvStage       // Multi-step provisioning state machine per (ws, ns)
  var appData: DbKey -> int               // Version counter of app-written nodes/edges per (ws, ns)
  var ledgerVersion: Workspace -> int     // Projected ledger revision per workspace

  // Ghost variables capturing safety breaches
  var projectionTouchedApp: bool          // Ledger projection dropped or overwrote app-written data
  var crossWorkspaceBreach: bool          // Caller authenticated for wsA read/wrote wsB's DB
  var readOnlyMutated: bool               // Read-only path (_ro / roQuery) mutated DB state

  pure def roUserKey(ws: Workspace, ns: Namespace): UserKey =
    if (USE_SHARED_ENGINE_USER) ("readonly", "shared", "shared") else ("readonly", ws, ns)

  pure def rwUserKey(ws: Workspace, ns: Namespace): UserKey =
    if (USE_SHARED_ENGINE_USER) ("admin", "shared", "shared") else ("admin", ws, ns)

  pure def removeKey(m: UserKey -> EngineUser, k: UserKey): UserKey -> EngineUser =
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  pure def upsertUser(
    users: UserKey -> EngineUser,
    uname: UserKey,
    role: UserRole,
    db: DbKey
  ): UserKey -> EngineUser =
    if (USE_SHARED_ENGINE_USER) {
      val prev = if (uname.in(users.keys())) users.get(uname).allowedDbs else Set()
      users.put(uname, { role: role, allowedDbs: prev.union(Set(db)) })
    } else {
      users.put(uname, { role: role, allowedDbs: Set(db) })
    }

  action init = all {
    engineDbs' = Set(),
    engineUsers' = Map(),
    catalog' = Set(),
    provStage' = ALL_DB_KEYS.mapBy(_ => "idle"),
    appData' = ALL_DB_KEYS.mapBy(_ => 0),
    ledgerVersion' = WORKSPACES.mapBy(_ => 0),
    projectionTouchedApp' = false,
    crossWorkspaceBreach' = false,
    readOnlyMutated' = false,
  }

  // --- Provisioning lifecycle (ensureNamespaceProvisioned) ---

  // Step 1: Create ArcadeDB database idempotently (root admin call).
  action provisionCreateDb(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    all {
      provStage.get(db) == "idle",
      engineDbs' = engineDbs.union(Set(db)),
      provStage' = provStage.set(db, "db_created"),
      engineUsers' = engineUsers,
      catalog' = catalog,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // Step 2: Upsert dedicated _ro (readonly) and _rw (admin) engine users.
  action provisionCreateUsers(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    val u1 = upsertUser(engineUsers, roUserKey(ws, ns), "readonly", db)
    val u2 = upsertUser(u1, rwUserKey(ws, ns), "admin", db)
    all {
      provStage.get(db) == "db_created",
      db.in(engineDbs),
      engineUsers' = u2,
      provStage' = provStage.set(db, "users_created"),
      engineDbs' = engineDbs,
      catalog' = catalog,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // Step 3: Commit active catalog row into Postgres ONLY after DB and users exist.
  action provisionRecordCatalog(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    all {
      provStage.get(db) == "users_created",
      db.in(engineDbs),
      roUserKey(ws, ns).in(engineUsers.keys()),
      rwUserKey(ws, ns).in(engineUsers.keys()),
      catalog' = catalog.union(Set(db)),
      provStage' = provStage.set(db, "ready"),
      engineDbs' = engineDbs,
      engineUsers' = engineUsers,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // Mid-provision crash: fails before Postgres catalog commit; leaves engine artifacts
  // that a subsequent retry will idempotently adopt without leaving an orphaned active catalog row.
  action provisionCrash(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    all {
      provStage.get(db).in(Set("db_created", "users_created")),
      not(db.in(catalog)),
      provStage' = provStage.set(db, "idle"),
      engineDbs' = engineDbs,
      engineUsers' = engineUsers,
      catalog' = catalog,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // --- App mutations: execute / upsert ---
  // Safe model refuses `ledger` (RESERVED_NAMESPACE).
  // Buggy ArcadeDBNoReservedNamespaceGuard omits the guard and allows writing app data into `ledger`.
  action appMutate(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    val rwUser = rwUserKey(ws, ns)
    all {
      db.in(catalog),
      db.in(engineDbs),
      rwUser.in(engineUsers.keys()),
      db.in(engineUsers.get(rwUser).allowedDbs),
      engineUsers.get(rwUser).role == "admin",
      ALLOW_APP_WRITE_TO_LEDGER or ns != LEDGER_NS,
      appData' = appData.set(db, appData.get(db) + 1),
      engineDbs' = engineDbs,
      engineUsers' = engineUsers,
      catalog' = catalog,
      provStage' = provStage,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // --- Epistemic ledger projection: POST /api/graph/project ---
  // Drops ONLY (ws, "ledger"), recreates it with its scoped _ro/_rw users, and projects
  // canonical Postgres ledger rows. Never touches any app namespace (`default`, `code`).
  // If app data was erroneously written into `ledger` (missing reserved guard), the rebuild
  // destroys that app data, setting `projectionTouchedApp = true`.
  action projectLedger(ws: Workspace): bool = {
    val ledgerDb = (ws, LEDGER_NS)
    val hadAppDataInLedger = appData.get(ledgerDb) > 0
    val u1 = upsertUser(engineUsers, roUserKey(ws, LEDGER_NS), "readonly", ledgerDb)
    val u2 = upsertUser(u1, rwUserKey(ws, LEDGER_NS), "admin", ledgerDb)
    all {
      engineDbs' = engineDbs.union(Set(ledgerDb)),
      engineUsers' = u2,
      catalog' = catalog.union(Set(ledgerDb)),
      provStage' = provStage.set(ledgerDb, "ready"),
      appData' = appData.set(ledgerDb, 0),
      ledgerVersion' = ledgerVersion.set(ws, ledgerVersion.get(ws) + 1),
      projectionTouchedApp' = (projectionTouchedApp or hadAppDataInLedger),
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // --- Read-only query / schema introspection (roQuery / getSchema) ---
  // Uses _ro user (group `readonly`) and static assertReadOnlyQuery guard.
  // An adversarial mutating statement is always rejected before touching engine state.
  action roQueryAttempt(ws: Workspace, ns: Namespace, isMutating: bool): bool = {
    val db = (ws, ns)
    val roUser = roUserKey(ws, ns)
    val canAccess =
      db.in(catalog)
      and db.in(engineDbs)
      and roUser.in(engineUsers.keys())
      and db.in(engineUsers.get(roUser).allowedDbs)
    val engineAllowsMutation =
      canAccess and isMutating and engineUsers.get(roUser).role == "admin"
    all {
      // Static guard + readonly role refuse mutating statements; reads leave DB state intact.
      readOnlyMutated' = (readOnlyMutated or engineAllowsMutation),
      engineDbs' = engineDbs,
      engineUsers' = engineUsers,
      catalog' = catalog,
      provStage' = provStage,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
    }
  }

  // --- Cross-workspace access probe ---
  // A caller holding credentials minted for (callerWs, callerNs) attempts to authenticate
  // against another workspace's database (targetWs, targetNs).
  // In the safe model, per-DB user grants reject this at the ArcadeDB engine boundary.
  // With USE_SHARED_ENGINE_USER, the shared credential is granted access to targetDb -> breach!
  action crossWorkspaceAccessAttempt(
    callerWs: Workspace,
    callerNs: Namespace,
    targetWs: Workspace,
    targetNs: Namespace
  ): bool = {
    val callerDb = (callerWs, callerNs)
    val targetDb = (targetWs, targetNs)
    val callerRw = rwUserKey(callerWs, callerNs)
    val callerRo = roUserKey(callerWs, callerNs)
    val rwCanReachTarget =
      callerRw.in(engineUsers.keys()) and targetDb.in(engineUsers.get(callerRw).allowedDbs)
    val roCanReachTarget =
      callerRo.in(engineUsers.keys()) and targetDb.in(engineUsers.get(callerRo).allowedDbs)
    all {
      callerWs != targetWs,
      callerDb.in(catalog),
      targetDb.in(catalog),
      targetDb.in(engineDbs),
      crossWorkspaceBreach' = (crossWorkspaceBreach or rwCanReachTarget or roCanReachTarget),
      engineDbs' = engineDbs,
      engineUsers' = engineUsers,
      catalog' = catalog,
      provStage' = provStage,
      appData' = appData,
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  // --- Namespace / workspace teardown (deleteGraph with deleteUsers = true) ---
  // Removes catalog entry, drops database, and deletes scoped users (when dedicated).
  action teardownNamespace(ws: Workspace, ns: Namespace): bool = {
    val db = (ws, ns)
    val usersAfter =
      if (USE_SHARED_ENGINE_USER) engineUsers
      else removeKey(removeKey(engineUsers, roUserKey(ws, ns)), rwUserKey(ws, ns))
    all {
      db.in(catalog),
      catalog' = catalog.exclude(Set(db)),
      engineDbs' = engineDbs.exclude(Set(db)),
      engineUsers' = usersAfter,
      provStage' = provStage.set(db, "idle"),
      appData' = appData.set(db, 0),
      ledgerVersion' = ledgerVersion,
      projectionTouchedApp' = projectionTouchedApp,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      readOnlyMutated' = readOnlyMutated,
    }
  }

  action step = {
    nondet ws = WORKSPACES.oneOf()
    nondet ns = ALL_NAMESPACES.oneOf()
    nondet ws2 = WORKSPACES.oneOf()
    nondet ns2 = ALL_NAMESPACES.oneOf()
    nondet isMutating = Set(true, false).oneOf()
    any {
      provisionCreateDb(ws, ns),
      provisionCreateUsers(ws, ns),
      provisionRecordCatalog(ws, ns),
      provisionCrash(ws, ns),
      appMutate(ws, ns),
      projectLedger(ws),
      roQueryAttempt(ws, ns, isMutating),
      crossWorkspaceAccessAttempt(ws, ns, ws2, ns2),
      teardownNamespace(ws, ns),
    }
  }

  // --- Safety invariants ---

  // 1. POST /api/graph/project never destroys or overwrites app-owned namespace data.
  val LedgerProjectionNeverTouchesAppNamespaces: bool =
    not(projectionTouchedApp)

  // 2. Engine credentials for one workspace can never access another workspace's graph DB.
  val CrossWorkspaceGraphIsolation: bool =
    not(crossWorkspaceBreach) and
    engineUsers.keys().forall(uname =>
      val grantedWs = engineUsers.get(uname).allowedDbs.map(db => db._1)
      grantedWs.size() <= 1
    )

  // 3. Read-only queries (_ro user / roQuery) never mutate graph state.
  val ReadOnlyNeverMutates: bool =
    not(readOnlyMutated) and
    ALL_DB_KEYS.forall(db =>
      val ro = roUserKey(db._1, db._2)
      ro.in(engineUsers.keys()) implies engineUsers.get(ro).role == "readonly"
    )

  // 4. Every active Postgres catalog entry points to an existing ArcadeDB database
  //    with both its _ro and _rw users provisioned and authorized for that DB.
  val NoOrphanedActiveCatalog: bool =
    catalog.forall(db =>
      val ro = roUserKey(db._1, db._2)
      val rw = rwUserKey(db._1, db._2)
      db.in(engineDbs)
      and ro.in(engineUsers.keys())
      and rw.in(engineUsers.keys())
      and db.in(engineUsers.get(ro).allowedDbs)
      and db.in(engineUsers.get(rw).allowedDbs)
    )
}

// Safe production model: reserved `ledger` guard enabled + dedicated per-DB _ro/_rw users.
module ArcadeDBGraphTenancy {
  import ArcadeDBGraphTenancyBase(
    ALLOW_APP_WRITE_TO_LEDGER = false,
    USE_SHARED_ENGINE_USER = false
  ).*

  // Deterministic trace: provision app namespace, write app data, rebuild ledger -> app data intact.
  run ledgerRebuildPreservesAppNamespaceTest =
    init
      .then(provisionCreateDb("ws1", "default"))
      .then(provisionCreateUsers("ws1", "default"))
      .then(provisionRecordCatalog("ws1", "default"))
      .then(appMutate("ws1", "default"))
      .then(projectLedger("ws1"))
      .then(all {
        assert(appData.get(("ws1", "default")) == 1),
        assert(ledgerVersion.get("ws1") == 1),
        assert(LedgerProjectionNeverTouchesAppNamespaces),
        assert(NoOrphanedActiveCatalog),
        engineDbs' = engineDbs,
        engineUsers' = engineUsers,
        catalog' = catalog,
        provStage' = provStage,
        appData' = appData,
        ledgerVersion' = ledgerVersion,
        projectionTouchedApp' = projectionTouchedApp,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        readOnlyMutated' = readOnlyMutated,
      })

  // Deterministic trace: mid-provision crash leaves no active catalog row; retry succeeds cleanly.
  run midProvisionCrashAndRetryTest =
    init
      .then(provisionCreateDb("ws1", "code"))
      .then(provisionCrash("ws1", "code"))
      .then(all {
        assert(not(("ws1", "code").in(catalog))),
        assert(NoOrphanedActiveCatalog),
        provisionCreateDb("ws1", "code"),
      })
      .then(provisionCreateUsers("ws1", "code"))
      .then(provisionRecordCatalog("ws1", "code"))
      .then(all {
        assert(("ws1", "code").in(catalog)),
        assert(NoOrphanedActiveCatalog),
        engineDbs' = engineDbs,
        engineUsers' = engineUsers,
        catalog' = catalog,
        provStage' = provStage,
        appData' = appData,
        ledgerVersion' = ledgerVersion,
        projectionTouchedApp' = projectionTouchedApp,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        readOnlyMutated' = readOnlyMutated,
      })

  // Deterministic trace: two workspaces provisioned -> cross-workspace access probe is denied.
  run crossWorkspaceIsolationTest =
    init
      .then(provisionCreateDb("ws1", "default"))
      .then(provisionCreateUsers("ws1", "default"))
      .then(provisionRecordCatalog("ws1", "default"))
      .then(provisionCreateDb("ws2", "default"))
      .then(provisionCreateUsers("ws2", "default"))
      .then(provisionRecordCatalog("ws2", "default"))
      .then(crossWorkspaceAccessAttempt("ws1", "default", "ws2", "default"))
      .then(roQueryAttempt("ws1", "default", true))
      .then(all {
        assert(CrossWorkspaceGraphIsolation),
        assert(ReadOnlyNeverMutates),
        engineDbs' = engineDbs,
        engineUsers' = engineUsers,
        catalog' = catalog,
        provStage' = provStage,
        appData' = appData,
        ledgerVersion' = ledgerVersion,
        projectionTouchedApp' = projectionTouchedApp,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        readOnlyMutated' = readOnlyMutated,
      })
}

// Negative control 1: omitting the reserved `ledger` guard allows app writes into `ledger`,
// which a subsequent `POST /api/graph/project` destroys (violates LedgerProjectionNeverTouchesAppNamespaces).
module ArcadeDBNoReservedNamespaceGuard {
  import ArcadeDBGraphTenancyBase(
    ALLOW_APP_WRITE_TO_LEDGER = true,
    USE_SHARED_ENGINE_USER = false
  ).*
}

// Negative control 2: sharing engine credentials across workspace DBs violates CrossWorkspaceGraphIsolation.
module ArcadeDBSharedUser {
  import ArcadeDBGraphTenancyBase(
    ALLOW_APP_WRITE_TO_LEDGER = false,
    USE_SHARED_ENGINE_USER = true
  ).*
}
