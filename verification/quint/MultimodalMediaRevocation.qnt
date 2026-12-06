// Multi-component formal model of Octo's multimodal media revocation & GPU embedder failover.
//
// Models the interaction across:
//   - Workspace memberships (`octo.workspace_members`)
//   - Scoped API keys (`octo.api_keys`: active, expired, workspace-pinned, scopes)
//   - Files (`octo.files`: active vs deleted)
//   - HMAC-signed media URL tokens bound to `keyId` (`src/media/media-token.ts`)
//   - `POST /api/rag/query` (`includeMediaUrls: true` requiring `files` scope, `src/routes/rag.ts`)
//   - `GET /api/files/content` live re-verification (`authorizeMediaRequest`, `src/server/auth-context.ts`)
//   - Multi-endpoint GPU embedder failover (`primary` / `secondary` up/down across `text` | `multimodal` | `both`, `src/rag/embeddings.ts`)

module MultimodalMediaRevocationBase {
  // Fault-injection parameters for negative controls (both true in the safe model).
  const RECHECK_KEY_ID_ON_MEDIA_FETCH: bool
  const REQUIRE_FILES_SCOPE_FOR_MEDIA_URL: bool

  type Workspace = str
  type Principal = str
  type KeyId = str
  type Scope = str
  type FileId = str
  type QuerySpace = str // "text" | "multimodal" | "both"

  type ApiKey = {
    principal: Principal,
    workspace: Workspace,
    active: bool,
    expired: bool,
    scopes: Set[Scope]
  }

  type FileRec = {
    workspace: Workspace,
    active: bool
  }

  type MediaToken = {
    fileId: FileId,
    workspaceId: Workspace,
    principalId: Principal,
    keyId: KeyId,
    expiresAt: int
  }

  pure val WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val PRINCIPALS: Set[Principal] = Set("alice", "bob")
  pure val KEY_IDS: Set[KeyId] = Set("k_full", "k_readonly", "k_ws2")
  pure val FILE_IDS: Set[FileId] = Set("f1", "f2")
  pure val SPACES: Set[QuerySpace] = Set("text", "multimodal", "both")

  // State variables: auth & media
  var clock: int
  var members: Set[(Workspace, Principal)]
  var apiKeys: KeyId -> ApiKey
  var files: FileId -> FileRec
  var mintedTokens: Set[MediaToken]

  // State variables: embedding endpoints
  var textEmbedderUp: bool
  var gpuPrimaryUp: bool
  var gpuSecondaryUp: bool

  // Ghost variables capturing safety breaches
  var breachRevokedKey: bool
  var breachRevokedMemberOrDeletedFile: bool
  var breachScopeEscalation: bool
  var breachFailoverSafety: bool

  // Observable outcome of the last embedding query (for unit tests)
  var lastQueryOutcome: str
  var lastMultimodalDegraded: bool

  pure def keyCanReadMediaNow(
    keyMap: KeyId -> ApiKey,
    kid: KeyId,
    principalId: Principal,
    workspaceId: Workspace
  ): bool = {
    val k = keyMap.get(kid)
    k.active
    and not(k.expired)
    and k.principal == principalId
    and k.workspace == workspaceId
    and "files".in(k.scopes)
  }

  action init = all {
    clock' = 1,
    members' = Set(("ws1", "alice"), ("ws2", "bob")),
    apiKeys' = Map(
      "k_full" -> {
        principal: "alice",
        workspace: "ws1",
        active: true,
        expired: false,
        scopes: Set("read", "files")
      },
      "k_readonly" -> {
        principal: "alice",
        workspace: "ws1",
        active: true,
        expired: false,
        scopes: Set("read")
      },
      "k_ws2" -> {
        principal: "bob",
        workspace: "ws2",
        active: true,
        expired: false,
        scopes: Set("read", "files")
      }
    ),
    files' = Map(
      "f1" -> { workspace: "ws1", active: true },
      "f2" -> { workspace: "ws2", active: true }
    ),
    mintedTokens' = Set(),
    textEmbedderUp' = true,
    gpuPrimaryUp' = true,
    gpuSecondaryUp' = true,
    breachRevokedKey' = false,
    breachRevokedMemberOrDeletedFile' = false,
    breachScopeEscalation' = false,
    breachFailoverSafety' = false,
    lastQueryOutcome' = "none",
    lastMultimodalDegraded' = false,
  }

  // --- Lifecycle mutations: clock, key revocation/expiry/narrowing, membership, files ---

  action tick: bool = all {
    clock < 12,
    clock' = clock + 1,
    members' = members,
    apiKeys' = apiKeys,
    files' = files,
    mintedTokens' = mintedTokens,
    textEmbedderUp' = textEmbedderUp,
    gpuPrimaryUp' = gpuPrimaryUp,
    gpuSecondaryUp' = gpuSecondaryUp,
    breachRevokedKey' = breachRevokedKey,
    breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
    breachScopeEscalation' = breachScopeEscalation,
    breachFailoverSafety' = breachFailoverSafety,
    lastQueryOutcome' = lastQueryOutcome,
    lastMultimodalDegraded' = lastMultimodalDegraded,
  }

  action revokeKey(kid: KeyId): bool = {
    val k = apiKeys.get(kid)
    all {
      k.active,
      apiKeys' = apiKeys.set(kid, { ...k, active: false }),
      clock' = clock,
      members' = members,
      files' = files,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachScopeEscalation' = breachScopeEscalation,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  action expireKey(kid: KeyId): bool = {
    val k = apiKeys.get(kid)
    all {
      not(k.expired),
      apiKeys' = apiKeys.set(kid, { ...k, expired: true }),
      clock' = clock,
      members' = members,
      files' = files,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachScopeEscalation' = breachScopeEscalation,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  action dropFilesScope(kid: KeyId): bool = {
    val k = apiKeys.get(kid)
    all {
      "files".in(k.scopes),
      apiKeys' = apiKeys.set(kid, { ...k, scopes: k.scopes.exclude(Set("files")) }),
      clock' = clock,
      members' = members,
      files' = files,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachScopeEscalation' = breachScopeEscalation,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  action revokeMember(ws: Workspace, p: Principal): bool = all {
    (ws, p).in(members),
    members' = members.exclude(Set((ws, p))),
    clock' = clock,
    apiKeys' = apiKeys,
    files' = files,
    mintedTokens' = mintedTokens,
    textEmbedderUp' = textEmbedderUp,
    gpuPrimaryUp' = gpuPrimaryUp,
    gpuSecondaryUp' = gpuSecondaryUp,
    breachRevokedKey' = breachRevokedKey,
    breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
    breachScopeEscalation' = breachScopeEscalation,
    breachFailoverSafety' = breachFailoverSafety,
    lastQueryOutcome' = lastQueryOutcome,
    lastMultimodalDegraded' = lastMultimodalDegraded,
  }

  action deleteFile(fid: FileId): bool = {
    val f = files.get(fid)
    all {
      f.active,
      files' = files.set(fid, { ...f, active: false }),
      clock' = clock,
      members' = members,
      apiKeys' = apiKeys,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachScopeEscalation' = breachScopeEscalation,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  // --- Minting a signed media URL via POST /api/rag/query { includeMediaUrls: true } ---
  // Safe model enforces `requireScope(auth, 'files')` BEFORE signing the HMAC token.
  // Negative control `MediaQueryNoFilesScope` omits this check -> scope escalation!
  action mintMediaUrl(kid: KeyId, fid: FileId): bool = {
    val k = apiKeys.get(kid)
    val f = files.get(fid)
    val hasFilesScope = "files".in(k.scopes)
    val tok: MediaToken = {
      fileId: fid,
      workspaceId: f.workspace,
      principalId: k.principal,
      keyId: kid,
      expiresAt: clock + 5
    }
    all {
      k.active,
      not(k.expired),
      "read".in(k.scopes),
      k.workspace == f.workspace,
      (f.workspace, k.principal).in(members),
      f.active,
      (not(REQUIRE_FILES_SCOPE_FOR_MEDIA_URL) or hasFilesScope),
      mintedTokens' = mintedTokens.union(Set(tok)),
      breachScopeEscalation' = (breachScopeEscalation or not(hasFilesScope)),
      clock' = clock,
      members' = members,
      apiKeys' = apiKeys,
      files' = files,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  // --- Fetching media bytes via GET /api/files/content (authorizeMediaRequest + dbGetFile) ---
  // Safe model verifies HMAC + expiry + live membership + live dbCheckActiveMediaApiKey(keyId) + active file.
  // Negative control `MediaTokenNoKeyIdRecheck` skips live keyId re-check -> revoked/expired key reads media!
  action fetchMediaWithToken(tok: MediaToken): bool = {
    val f = files.get(tok.fileId)
    val k = apiKeys.get(tok.keyId)
    val tokenUnexpired = clock < tok.expiresAt
    val memberLive = (tok.workspaceId, tok.principalId).in(members)
    val fileLive = f.active and f.workspace == tok.workspaceId
    val keyLive = keyCanReadMediaNow(apiKeys, tok.keyId, tok.principalId, tok.workspaceId)
    val guardPasses =
      tokenUnexpired
      and memberLive
      and fileLive
      and (not(RECHECK_KEY_ID_ON_MEDIA_FETCH) or keyLive)
    val keyDeadOrExpired = not(k.active) or k.expired or k.workspace != tok.workspaceId
    val missingFilesScope = not("files".in(k.scopes))
    all {
      tok.in(mintedTokens),
      breachRevokedKey' = (breachRevokedKey or (guardPasses and keyDeadOrExpired)),
      breachScopeEscalation' = (breachScopeEscalation or (guardPasses and missingFilesScope)),
      breachRevokedMemberOrDeletedFile' =
        (breachRevokedMemberOrDeletedFile or (guardPasses and (not(memberLive) or not(fileLive)))),
      clock' = clock,
      members' = members,
      apiKeys' = apiKeys,
      files' = files,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachFailoverSafety' = breachFailoverSafety,
      lastQueryOutcome' = lastQueryOutcome,
      lastMultimodalDegraded' = lastMultimodalDegraded,
    }
  }

  // --- GPU embedder health transitions and multi-space failover ---

  action setEndpointHealth(textUp: bool, primUp: bool, secUp: bool): bool = all {
    textEmbedderUp' = textUp,
    gpuPrimaryUp' = primUp,
    gpuSecondaryUp' = secUp,
    clock' = clock,
    members' = members,
    apiKeys' = apiKeys,
    files' = files,
    mintedTokens' = mintedTokens,
    breachRevokedKey' = breachRevokedKey,
    breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
    breachScopeEscalation' = breachScopeEscalation,
    breachFailoverSafety' = breachFailoverSafety,
    lastQueryOutcome' = lastQueryOutcome,
    lastMultimodalDegraded' = lastMultimodalDegraded,
  }

  // Models `POST /api/rag/query` dispatch over `space: 'text' | 'multimodal' | 'both'`
  // backed by `embedMultimodalInputs` failover loop [primary, secondary].
  action runMultiSpaceQuery(space: QuerySpace): bool = {
    val mmUp = gpuPrimaryUp or gpuSecondaryUp
    val outcome =
      if (space == "text") {
        if (textEmbedderUp) "ok_text" else "503_text"
      } else if (space == "multimodal") {
        if (gpuPrimaryUp) "ok_mm_primary"
        else if (gpuSecondaryUp) "ok_mm_secondary"
        else "503_mm"
      } else {
        // space == "both": text is required; multimodal fails open with multimodalDegraded = true.
        if (not(textEmbedderUp)) "503_text"
        else if (gpuPrimaryUp) "ok_both_primary"
        else if (gpuSecondaryUp) "ok_both_secondary"
        else "ok_both_degraded"
      }
    val degraded = outcome == "ok_both_degraded"
    val usedMultimodal =
      outcome.in(Set("ok_mm_primary", "ok_mm_secondary", "ok_both_primary", "ok_both_secondary"))
    val unsafeOutcome =
      (usedMultimodal and not(mmUp))
      or (space == "multimodal" and mmUp and outcome == "503_mm")
      or (space == "multimodal" and not(mmUp) and outcome != "503_mm")
      or (space == "both" and textEmbedderUp and not(mmUp) and not(degraded))
      or (space == "both" and textEmbedderUp and mmUp and degraded)
    all {
      lastQueryOutcome' = outcome,
      lastMultimodalDegraded' = degraded,
      breachFailoverSafety' = (breachFailoverSafety or unsafeOutcome),
      clock' = clock,
      members' = members,
      apiKeys' = apiKeys,
      files' = files,
      mintedTokens' = mintedTokens,
      textEmbedderUp' = textEmbedderUp,
      gpuPrimaryUp' = gpuPrimaryUp,
      gpuSecondaryUp' = gpuSecondaryUp,
      breachRevokedKey' = breachRevokedKey,
      breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
      breachScopeEscalation' = breachScopeEscalation,
    }
  }

  action step = {
    nondet kid = KEY_IDS.oneOf()
    nondet fid = FILE_IDS.oneOf()
    nondet ws = WORKSPACES.oneOf()
    nondet p = PRINCIPALS.oneOf()
    nondet space = SPACES.oneOf()
    nondet tUp = Set(true, false).oneOf()
    nondet pUp = Set(true, false).oneOf()
    nondet sUp = Set(true, false).oneOf()
    any {
      tick,
      revokeKey(kid),
      expireKey(kid),
      dropFilesScope(kid),
      revokeMember(ws, p),
      deleteFile(fid),
      mintMediaUrl(kid, fid),
      all {
        mintedTokens.size() > 0,
        nondet tok = mintedTokens.oneOf()
        fetchMediaWithToken(tok),
      },
      setEndpointHealth(tUp, pUp, sUp),
      runMultiSpaceQuery(space),
    }
  }

  // --- Safety invariants ---

  // 1. A revoked, expired, or wrong-workspace API key can never read media bytes.
  val RevokedKeyCannotReadMedia: bool = not(breachRevokedKey)

  // 2. A revoked workspace member or a deleted file can never be served via a live media token.
  val RevokedMemberOrDeletedFileCannotReadMedia: bool = not(breachRevokedMemberOrDeletedFile)

  // 3. A key missing `files` scope can never mint a signed media URL or read file bytes.
  val NoScopeEscalation: bool = not(breachScopeEscalation)

  // 4. Multi-endpoint failover never fabricates multimodal vectors when both GPU hosts are down,
  //    fails over cleanly to secondary when primary is down, and sets multimodalDegraded accurately.
  val MultiSpaceFailoverSafety: bool = not(breachFailoverSafety)
}

// Safe production model: live keyId re-verification + mandatory `files` scope guard.
module MultimodalMediaRevocation {
  import MultimodalMediaRevocationBase(
    RECHECK_KEY_ID_ON_MEDIA_FETCH = true,
    REQUIRE_FILES_SCOPE_FOR_MEDIA_URL = true
  ).*

  // Trace 1: mint token with active key, revoke key, fetch token -> denied cleanly.
  run revokeKeyInvalidatesMintedTokenTest = {
    val expectedTok: MediaToken = {
      fileId: "f1",
      workspaceId: "ws1",
      principalId: "alice",
      keyId: "k_full",
      expiresAt: 6
    }
    init
      .then(mintMediaUrl("k_full", "f1"))
      .then(fetchMediaWithToken(expectedTok))
      .then(revokeKey("k_full"))
      .then(fetchMediaWithToken(expectedTok))
      .then(all {
        assert(RevokedKeyCannotReadMedia),
        assert(NoScopeEscalation),
        clock' = clock,
        members' = members,
        apiKeys' = apiKeys,
        files' = files,
        mintedTokens' = mintedTokens,
        textEmbedderUp' = textEmbedderUp,
        gpuPrimaryUp' = gpuPrimaryUp,
        gpuSecondaryUp' = gpuSecondaryUp,
        breachRevokedKey' = breachRevokedKey,
        breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
        breachScopeEscalation' = breachScopeEscalation,
        breachFailoverSafety' = breachFailoverSafety,
        lastQueryOutcome' = lastQueryOutcome,
        lastMultimodalDegraded' = lastMultimodalDegraded,
      })
  }

  // Trace 2: member removal and file deletion both invalidate live minted media tokens.
  run memberRevokeAndFileDeleteInvalidateTokenTest = {
    val expectedTok: MediaToken = {
      fileId: "f1",
      workspaceId: "ws1",
      principalId: "alice",
      keyId: "k_full",
      expiresAt: 6
    }
    init
      .then(mintMediaUrl("k_full", "f1"))
      .then(revokeMember("ws1", "alice"))
      .then(fetchMediaWithToken(expectedTok))
      .then(deleteFile("f1"))
      .then(fetchMediaWithToken(expectedTok))
      .then(all {
        assert(RevokedMemberOrDeletedFileCannotReadMedia),
        clock' = clock,
        members' = members,
        apiKeys' = apiKeys,
        files' = files,
        mintedTokens' = mintedTokens,
        textEmbedderUp' = textEmbedderUp,
        gpuPrimaryUp' = gpuPrimaryUp,
        gpuSecondaryUp' = gpuSecondaryUp,
        breachRevokedKey' = breachRevokedKey,
        breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
        breachScopeEscalation' = breachScopeEscalation,
        breachFailoverSafety' = breachFailoverSafety,
        lastQueryOutcome' = lastQueryOutcome,
        lastMultimodalDegraded' = lastMultimodalDegraded,
      })
  }

  // Trace 3: GPU primary down -> failover to secondary; both down -> multimodal 503 & both degrades.
  run gpuFailoverAndDegradationTest =
    init
      .then(setEndpointHealth(true, false, true))
      .then(runMultiSpaceQuery("multimodal"))
      .then(all {
        assert(lastQueryOutcome == "ok_mm_secondary"),
        assert(not(lastMultimodalDegraded)),
        setEndpointHealth(true, false, false),
      })
      .then(runMultiSpaceQuery("multimodal"))
      .then(all {
        assert(lastQueryOutcome == "503_mm"),
        runMultiSpaceQuery("both"),
      })
      .then(all {
        assert(lastQueryOutcome == "ok_both_degraded"),
        assert(lastMultimodalDegraded),
        assert(MultiSpaceFailoverSafety),
        clock' = clock,
        members' = members,
        apiKeys' = apiKeys,
        files' = files,
        mintedTokens' = mintedTokens,
        textEmbedderUp' = textEmbedderUp,
        gpuPrimaryUp' = gpuPrimaryUp,
        gpuSecondaryUp' = gpuSecondaryUp,
        breachRevokedKey' = breachRevokedKey,
        breachRevokedMemberOrDeletedFile' = breachRevokedMemberOrDeletedFile,
        breachScopeEscalation' = breachScopeEscalation,
        breachFailoverSafety' = breachFailoverSafety,
        lastQueryOutcome' = lastQueryOutcome,
        lastMultimodalDegraded' = lastMultimodalDegraded,
      })
}

// Negative control 1: omitting live `keyId` re-check on `/api/files/content` allows
// revoked or expired API keys to continue reading media until HMAC expiry.
module MediaTokenNoKeyIdRecheck {
  import MultimodalMediaRevocationBase(
    RECHECK_KEY_ID_ON_MEDIA_FETCH = false,
    REQUIRE_FILES_SCOPE_FOR_MEDIA_URL = true
  ).*
}

// Negative control 2: omitting the `files` scope check on `POST /api/rag/query` with
// `includeMediaUrls: true` lets a `read`-only key mint signed media URLs (scope escalation).
module MediaQueryNoFilesScope {
  import MultimodalMediaRevocationBase(
    RECHECK_KEY_ID_ON_MEDIA_FETCH = true,
    REQUIRE_FILES_SCOPE_FOR_MEDIA_URL = false
  ).*
}
