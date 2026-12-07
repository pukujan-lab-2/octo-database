// Multi-component formal model of Octo's File Data Plane (Slice M6):
// selective Zstd level-3 compression, shrink-only invariant, real SHA-256
// round-trip integrity, and two-phase direct presigned R2 uploads.
//
// Models the interaction across:
//   - `octo.files` catalog rows (`upload_status`, `compression_algorithm`,
//     `original_size_bytes`, `stored_size_bytes`, `original_sha256`, `stored_sha256`)
//   - Object storage blobs (`R2StorageProvider` / `ObjectStore`)
//   - `POST /api/files/upload`, `POST /api/files/uploads/init`,
//     `POST /api/files/uploads/:id/complete`, `GET /api/files/download`, `GET /api/files/content`
//     (`src/storage/compression.ts`, `src/routes/files.ts`, `src/server/present.ts`)

module FileDataPlaneCompressionBase {
  // Fault-injection parameter for negative control (false in the safe model).
  // When true, downloadFile omits the `uploadStatus == "ready"` check and serves pending uploads.
  const SERVE_PENDING_BUG: bool

  type Workspace = str
  type FileId = str
  type UploadStatus = str // "pending" | "ready" | "failed"
  type CompressionAlg = str // "none" | "zstd"
  type PayloadKind = str // "json" | "random_text" | "png"

  type PayloadSpec = {
    compressible: bool,
    originalSize: int,
    zstdCandidateSize: int,
    originalHash: int,
    zstdHash: int
  }

  type FileRec = {
    workspace: Workspace,
    uploadStatus: UploadStatus,
    compression: CompressionAlg,
    originalSize: int,
    storedSize: int,
    originalHash: int,
    storedHash: int,
    expectedHash: int // 0 means no caller-supplied expectedSha256
  }

  type StoredBlob = {
    compression: CompressionAlg,
    size: int,
    originalHash: int,
    storedHash: int
  }

  pure val WORKSPACES: Set[Workspace] = Set("ws1", "ws2")
  pure val FILE_IDS: Set[FileId] = Set("f1", "f2", "f3")
  pure val PAYLOAD_KINDS: Set[PayloadKind] = Set("json", "random_text", "png")

  pure def specFor(kind: PayloadKind): PayloadSpec =
    if (kind == "json") {
      // Compressible JSON shrinks significantly under Zstd L3
      compressible: true,
      originalSize: 4096,
      zstdCandidateSize: 900,
      originalHash: 111,
      zstdHash: 911
    } else if (kind == "random_text") {
      // High-entropy text does NOT shrink under Zstd -> shrink-only invariant stores "none"
      compressible: true,
      originalSize: 4096,
      zstdCandidateSize: 4120,
      originalHash: 222,
      zstdHash: 922
    } else {
      // PNG is incompressible -> skipped by MIME policy
      compressible: false,
      originalSize: 2048,
      zstdCandidateSize: 2060,
      originalHash: 333,
      zstdHash: 933
    }

  // Selective Zstd L3 with shrink-only invariant (mirrors compressForStorage in src/storage/compression.ts)
  pure def chooseCompression(p: PayloadSpec): {
    alg: CompressionAlg,
    storedSize: int,
    storedHash: int
  } =
    if (p.compressible and p.originalSize >= 512 and p.zstdCandidateSize < p.originalSize) {
      alg: "zstd",
      storedSize: p.zstdCandidateSize,
      storedHash: p.zstdHash
    } else {
      alg: "none",
      storedSize: p.originalSize,
      storedHash: p.originalHash
    }

  // Transparent decompression on download (mirrors decompressFromStorage)
  pure def decompressHash(blob: StoredBlob, alg: CompressionAlg): int =
    if (alg == blob.compression) blob.originalHash else -1

  // State
  var files: FileId -> FileRec
  var blobs: FileId -> StoredBlob

  // Ghost flags for safety invariants
  var servedPendingUpload: bool
  var roundTripHashMismatch: bool
  var crossWorkspaceBreach: bool
  var lastServedHash: int

  action init = all {
    files' = Map(),
    blobs' = Map(),
    servedPendingUpload' = false,
    roundTripHashMismatch' = false,
    crossWorkspaceBreach' = false,
    lastServedHash' = 0,
  }

  // 1. Standard inline upload: POST /api/files/upload
  action inlineUpload(ws: Workspace, fid: FileId, kind: PayloadKind): bool = {
    val p = specFor(kind)
    val c = chooseCompression(p)
    val rec: FileRec = {
      workspace: ws,
      uploadStatus: "ready",
      compression: c.alg,
      originalSize: p.originalSize,
      storedSize: c.storedSize,
      originalHash: p.originalHash,
      storedHash: c.storedHash,
      expectedHash: 0
    }
    val blob: StoredBlob = {
      compression: c.alg,
      size: c.storedSize,
      originalHash: p.originalHash,
      storedHash: c.storedHash
    }
    all {
      not(fid.in(files.keys())),
      files' = files.put(fid, rec),
      blobs' = blobs.put(fid, blob),
      servedPendingUpload' = servedPendingUpload,
      roundTripHashMismatch' = roundTripHashMismatch,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      lastServedHash' = lastServedHash,
    }
  }

  // 2. Direct presigned upload init: POST /api/files/uploads/init
  action initPresignedUpload(ws: Workspace, fid: FileId, expectedHash: int): bool = {
    val rec: FileRec = {
      workspace: ws,
      uploadStatus: "pending",
      compression: "none",
      originalSize: 4096,
      storedSize: 4096,
      originalHash: 0,
      storedHash: 0,
      expectedHash: expectedHash
    }
    all {
      not(fid.in(files.keys())),
      files' = files.put(fid, rec),
      blobs' = blobs,
      servedPendingUpload' = servedPendingUpload,
      roundTripHashMismatch' = roundTripHashMismatch,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      lastServedHash' = lastServedHash,
    }
  }

  // 3. Client PUTs raw bytes directly to R2 for a pending presigned upload
  action clientPutToR2(fid: FileId, kind: PayloadKind): bool = {
    val p = specFor(kind)
    val rawBlob: StoredBlob = {
      compression: "none",
      size: p.originalSize,
      originalHash: p.originalHash,
      storedHash: p.originalHash
    }
    all {
      fid.in(files.keys()),
      files.get(fid).uploadStatus == "pending",
      blobs' = blobs.put(fid, rawBlob),
      files' = files,
      servedPendingUpload' = servedPendingUpload,
      roundTripHashMismatch' = roundTripHashMismatch,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      lastServedHash' = lastServedHash,
    }
  }

  // 4. Complete presigned upload: POST /api/files/uploads/:id/complete
  action completePresignedUpload(callerWs: Workspace, fid: FileId, kind: PayloadKind): bool = {
    val f = files.get(fid)
    val blob = blobs.get(fid)
    val p = specFor(kind)
    val checksumOk = (f.expectedHash == 0) or (blob.originalHash == f.expectedHash)
    val c = chooseCompression(p)
    val completedRec: FileRec = {
      workspace: f.workspace,
      uploadStatus: "ready",
      compression: c.alg,
      originalSize: p.originalSize,
      storedSize: c.storedSize,
      originalHash: p.originalHash,
      storedHash: c.storedHash,
      expectedHash: f.expectedHash
    }
    val compressedBlob: StoredBlob = {
      compression: c.alg,
      size: c.storedSize,
      originalHash: p.originalHash,
      storedHash: c.storedHash
    }
    all {
      fid.in(files.keys()),
      fid.in(blobs.keys()),
      f.workspace == callerWs,
      f.uploadStatus == "pending",
      blob.originalHash == p.originalHash,
      if (checksumOk) {
        all {
          files' = files.put(fid, completedRec),
          blobs' = blobs.put(fid, compressedBlob),
        }
      } else {
        // 422 CHECKSUM_MISMATCH: never mark ready
        all {
          files' = files,
          blobs' = blobs,
        }
      },
      servedPendingUpload' = servedPendingUpload,
      roundTripHashMismatch' = roundTripHashMismatch,
      crossWorkspaceBreach' = crossWorkspaceBreach,
      lastServedHash' = lastServedHash,
    }
  }

  // 5. Download / content serve: GET /api/files/content & GET /api/files/download
  action downloadFile(callerWs: Workspace, fid: FileId): bool = {
    val f = files.get(fid)
    val hasBlob = fid.in(blobs.keys())
    val allowedByStatus = SERVE_PENDING_BUG or (f.uploadStatus == "ready")
    val allowedByWorkspace = f.workspace == callerWs
    val served = allowedByStatus and allowedByWorkspace and hasBlob
    val returnedHash = if (served) decompressHash(blobs.get(fid), f.compression) else 0
    val badPending = served and (f.uploadStatus != "ready")
    val badHash = served and (f.uploadStatus == "ready") and (returnedHash != f.originalHash)
    val badWs = served and (f.workspace != callerWs)
    all {
      fid.in(files.keys()),
      servedPendingUpload' = (servedPendingUpload or badPending),
      roundTripHashMismatch' = (roundTripHashMismatch or badHash),
      crossWorkspaceBreach' = (crossWorkspaceBreach or badWs),
      lastServedHash' = if (served) returnedHash else lastServedHash,
      files' = files,
      blobs' = blobs,
    }
  }

  action step = {
    nondet ws = WORKSPACES.oneOf()
    nondet fid = FILE_IDS.oneOf()
    nondet kind = PAYLOAD_KINDS.oneOf()
    nondet expectedHash = Set(0, 111, 999).oneOf()
    any {
      inlineUpload(ws, fid, kind),
      initPresignedUpload(ws, fid, expectedHash),
      clientPutToR2(fid, kind),
      completePresignedUpload(ws, fid, kind),
      downloadFile(ws, fid),
    }
  }

  // --- Safety Invariants ---

  // 1. Shrink-only invariant: stored bytes are never larger than original bytes.
  val StoredNeverLargerThanOriginal: bool =
    files.keys().forall(fid =>
      val f = files.get(fid)
      f.storedSize <= f.originalSize
    )

  // 2. Pending uploads are never served before /complete verifies them.
  val PendingUploadNeverServed: bool =
    not(servedPendingUpload)

  // 3. Downloading any ready file transparently decompresses to the exact original SHA-256.
  val RoundTripHashIntegrity: bool =
    not(roundTripHashMismatch)

  // 4. Cross-workspace upload completion and downloads never breach workspace boundaries.
  val CrossWorkspaceUploadIsolation: bool =
    not(crossWorkspaceBreach)
}

// Safe production model
module FileDataPlaneCompression {
  import FileDataPlaneCompressionBase(SERVE_PENDING_BUG = false).*

  // Trace 1: JSON compressed with Zstd L3 shrinks and round-trips to exact original hash.
  run zstdJsonRoundTripTest =
    init
      .then(inlineUpload("ws1", "f1", "json"))
      .then(downloadFile("ws1", "f1"))
      .then(all {
        assert(StoredNeverLargerThanOriginal),
        assert(RoundTripHashIntegrity),
        assert(files.get("f1").compression == "zstd"),
        assert(files.get("f1").storedSize < files.get("f1").originalSize),
        assert(lastServedHash == 111),
        files' = files,
        blobs' = blobs,
        servedPendingUpload' = servedPendingUpload,
        roundTripHashMismatch' = roundTripHashMismatch,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        lastServedHash' = lastServedHash,
      })

  // Trace 2: High-entropy random text obeys shrink-only invariant (stores "none").
  run shrinkOnlyRandomTextTest =
    init
      .then(inlineUpload("ws1", "f2", "random_text"))
      .then(downloadFile("ws1", "f2"))
      .then(all {
        assert(StoredNeverLargerThanOriginal),
        assert(files.get("f2").compression == "none"),
        assert(files.get("f2").storedSize == files.get("f2").originalSize),
        assert(lastServedHash == 222),
        files' = files,
        blobs' = blobs,
        servedPendingUpload' = servedPendingUpload,
        roundTripHashMismatch' = roundTripHashMismatch,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        lastServedHash' = lastServedHash,
      })

  // Trace 3: Pending presigned upload is refused before /complete, and served after /complete.
  run presignedPendingThenCompleteTest =
    init
      .then(initPresignedUpload("ws1", "f3", 111))
      .then(clientPutToR2("f3", "json"))
      .then(downloadFile("ws1", "f3"))
      .then(completePresignedUpload("ws1", "f3", "json"))
      .then(downloadFile("ws1", "f3"))
      .then(all {
        assert(PendingUploadNeverServed),
        assert(StoredNeverLargerThanOriginal),
        assert(RoundTripHashIntegrity),
        assert(CrossWorkspaceUploadIsolation),
        assert(files.get("f3").uploadStatus == "ready"),
        assert(files.get("f3").compression == "zstd"),
        assert(lastServedHash == 111),
        files' = files,
        blobs' = blobs,
        servedPendingUpload' = servedPendingUpload,
        roundTripHashMismatch' = roundTripHashMismatch,
        crossWorkspaceBreach' = crossWorkspaceBreach,
        lastServedHash' = lastServedHash,
      })
}

// Negative control: serving pending uploads before /complete violates PendingUploadNeverServed.
module ServePendingUploadBug {
  import FileDataPlaneCompressionBase(SERVE_PENDING_BUG = true).*
}
