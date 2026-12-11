#!/usr/bin/env bash
# Runs Quint typecheck, deterministic unit trace tests, and seeded randomized
# invariant simulation on every multi-component model, comparing each exit code
# with the expected outcome (0 = invariant holds, 1 = invariant violated).
# Mirrors verification/tla/check.sh.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
cd "$script_dir"

if [ -x "$repo_root/node_modules/.bin/quint" ]; then
  QUINT="$repo_root/node_modules/.bin/quint"
elif command -v quint >/dev/null 2>&1; then
  QUINT="$(command -v quint)"
else
  echo "FAIL  quint binary not found; run npm install first" >&2
  exit 1
fi

SEED="${QUINT_SEED:-42}"
MAX_SAMPLES="${QUINT_MAX_SAMPLES:-1000}"
MAX_STEPS="${QUINT_MAX_STEPS:-20}"
BACKEND="${QUINT_BACKEND:-typescript}"

specs=(
  "ArcadeDBGraphTenancy.qnt:ArcadeDBGraphTenancy"
  "MultimodalMediaRevocation.qnt:MultimodalMediaRevocation"
  "RagDualSpaceRebuild.qnt:RagDualSpaceRebuild"
  "FileDataPlaneCompression.qnt:FileDataPlaneCompression"
  "QdrantSyncIsolation.qnt:QdrantSyncIsolation"
  "MuveraMultiVectorIsolation.qnt:MuveraMultiVectorIsolation"
)

# Format: "<file> <main-module> <invariant> <expected-exit>"
expectations=(
  "ArcadeDBGraphTenancy.qnt ArcadeDBGraphTenancy LedgerProjectionNeverTouchesAppNamespaces 0"
  "ArcadeDBGraphTenancy.qnt ArcadeDBGraphTenancy CrossWorkspaceGraphIsolation 0"
  "ArcadeDBGraphTenancy.qnt ArcadeDBGraphTenancy ReadOnlyNeverMutates 0"
  "ArcadeDBGraphTenancy.qnt ArcadeDBGraphTenancy NoOrphanedActiveCatalog 0"
  "ArcadeDBGraphTenancy.qnt ArcadeDBNoReservedNamespaceGuard LedgerProjectionNeverTouchesAppNamespaces 1"
  "ArcadeDBGraphTenancy.qnt ArcadeDBSharedUser CrossWorkspaceGraphIsolation 1"
  "MultimodalMediaRevocation.qnt MultimodalMediaRevocation RevokedKeyCannotReadMedia 0"
  "MultimodalMediaRevocation.qnt MultimodalMediaRevocation RevokedMemberOrDeletedFileCannotReadMedia 0"
  "MultimodalMediaRevocation.qnt MultimodalMediaRevocation NoScopeEscalation 0"
  "MultimodalMediaRevocation.qnt MultimodalMediaRevocation MultiSpaceFailoverSafety 0"
  "MultimodalMediaRevocation.qnt MediaTokenNoKeyIdRecheck RevokedKeyCannotReadMedia 1"
  "MultimodalMediaRevocation.qnt MediaQueryNoFilesScope NoScopeEscalation 1"
  "RagDualSpaceRebuild.qnt RagDualSpaceRebuild RebuildPreservesCanonicalChunks 0"
  "RagDualSpaceRebuild.qnt RagDualSpaceRebuild CrossWorkspaceRagIsolation 0"
  "RagDualSpaceRebuild.qnt RagDualSpaceRebuild LatestVersionFilterSoundness 0"
  "RagDualSpaceRebuild.qnt RagDualSpaceRebuild SpaceSeparation 0"
  "RagDualSpaceRebuild.qnt RagDualSpaceRebuild PreLimitFilterRecall 0"
  "RagDualSpaceRebuild.qnt RagPostLimitFilterBug PreLimitFilterRecall 1"
  "FileDataPlaneCompression.qnt FileDataPlaneCompression StoredNeverLargerThanOriginal 0"
  "FileDataPlaneCompression.qnt FileDataPlaneCompression PendingUploadNeverServed 0"
  "FileDataPlaneCompression.qnt FileDataPlaneCompression RoundTripHashIntegrity 0"
  "FileDataPlaneCompression.qnt FileDataPlaneCompression CrossWorkspaceUploadIsolation 0"
  "FileDataPlaneCompression.qnt ServePendingUploadBug PendingUploadNeverServed 1"
  "QdrantSyncIsolation.qnt QdrantSyncIsolation NoGhostDeletedChunkReturned 0"
  "QdrantSyncIsolation.qnt QdrantSyncIsolation CrossWorkspaceQdrantIsolation 0"
  "QdrantSyncIsolation.qnt QdrantSyncIsolation LatestVersionConsistency 0"
  "QdrantSyncIsolation.qnt QdrantSyncIsolation CanonicalConvergenceAfterDrain 0"
  "QdrantSyncIsolation.qnt QdrantSkipRlsHydrationBug NoGhostDeletedChunkReturned 1"
  "QdrantSyncIsolation.qnt QdrantMissingTenantFilterBug CrossWorkspaceQdrantIsolation 1"
  "QdrantSyncIsolation.qnt QdrantStaleRenamePayloadBug CanonicalConvergenceAfterDrain 1"
  "MuveraMultiVectorIsolation.qnt MuveraMultiVectorIsolation NoCrossWorkspacePrefetchLeak 0"
  "MuveraMultiVectorIsolation.qnt MuveraMultiVectorIsolation NoGhostDeletedVisualChunk 0"
  "MuveraMultiVectorIsolation.qnt MuveraMultiVectorIsolation VisualNeverSentToTextReranker 0"
  "MuveraMultiVectorIsolation.qnt MuveraMultiVectorIsolation OfflineGpuSafeDegradation 0"
  "MuveraMultiVectorIsolation.qnt MuveraMultiVectorIsolation MuveraMultiVectorConsistency 0"
  "MuveraMultiVectorIsolation.qnt VisualSentToBgeRerankerBug VisualNeverSentToTextReranker 1"
  "MuveraMultiVectorIsolation.qnt MissingPrefetchTenantFilterBug NoCrossWorkspacePrefetchLeak 1"
  "MuveraMultiVectorIsolation.qnt SkipVisualRlsHydrationBug NoGhostDeletedVisualChunk 1"
)

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failed=0

echo "==> Quint typecheck"
for entry in "${specs[@]}"; do
  IFS=: read -r file _main_mod <<<"$entry"
  if "$QUINT" typecheck "$file" >"$tmp/typecheck-$file.log" 2>&1; then
    echo "ok    typecheck $file"
  else
    echo "FAIL  typecheck $file"
    cat "$tmp/typecheck-$file.log"
    failed=1
  fi
done

echo "==> Quint unit trace tests"
for entry in "${specs[@]}"; do
  IFS=: read -r file main_mod <<<"$entry"
  if "$QUINT" test --backend="$BACKEND" --seed="$SEED" --verbosity=1 --main="$main_mod" "$file" >"$tmp/test-$file.log" 2>&1; then
    echo "ok    test $main_mod ($file)"
  else
    echo "FAIL  test $main_mod ($file)"
    cat "$tmp/test-$file.log"
    failed=1
  fi
done

echo "==> Quint invariant simulation (seed=$SEED samples=$MAX_SAMPLES steps=$MAX_STEPS backend=$BACKEND)"
# Run simulations in bounded parallel batches and report in deterministic order.
MAX_JOBS="${QUINT_JOBS:-4}"
batch_pids=()
idx=0
for line in "${expectations[@]}"; do
  read -r file mod inv want <<<"$line"
  log="$tmp/run-${idx}.log"
  rc_file="$tmp/run-${idx}.rc"
  (
    set +e
    "$QUINT" run \
      --backend="$BACKEND" \
      --seed="$SEED" \
      --max-samples="$MAX_SAMPLES" \
      --max-steps="$MAX_STEPS" \
      --verbosity=1 \
      --main="$mod" \
      --invariant="$inv" \
      "$file" >"$log" 2>&1
    echo $? >"$rc_file"
  ) &
  batch_pids+=("$!")
  idx=$((idx + 1))
  if [ "${#batch_pids[@]}" -ge "$MAX_JOBS" ]; then
    for pid in "${batch_pids[@]}"; do
      wait "$pid" || true
    done
    batch_pids=()
  fi
done

for pid in "${batch_pids[@]}"; do
  wait "$pid" || true
done

idx=0
for line in "${expectations[@]}"; do
  read -r file mod inv want <<<"$line"
  log="$tmp/run-${idx}.log"
  got="$(cat "$tmp/run-${idx}.rc")"
  if [ "$got" = "$want" ]; then
    echo "ok    ${mod}::${inv} (exit $got)"
  else
    echo "FAIL  ${mod}::${inv}: expected exit $want, got $got"
    tail -40 "$log"
    failed=1
  fi
  idx=$((idx + 1))
done

exit "$failed"
