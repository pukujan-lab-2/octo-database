/**
 * Cloudflare R2 Infrequent Access (STANDARD_IA) Tiering Policy (Slice M8)
 *
 * Pure policy helpers for storage-tier validation, effective tier reporting
 * (combining R2 tier + legacy archive_state), and auto-tiering eligibility.
 */

export type StorageTier = 'standard' | 'infrequent_access';

export const STORAGE_TIERS: readonly StorageTier[] = ['standard', 'infrequent_access'] as const;

export type EffectiveStorageTier = StorageTier | 'archived_drive';

/** Cloudflare R2 Infrequent Access minimum billable object size (128 KiB). */
export const DEFAULT_MIN_IA_SIZE_BYTES = 131_072;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface AutoTierCandidate {
  status: string;
  uploadStatus?: string | null;
  storageTier?: string | null;
  archiveState?: string | null;
  sizeBytes: number;
  storedSizeBytes?: number | null;
  lastAccessedAt?: string | Date | null;
  createdAt: string | Date;
}

export interface AutoTierPolicy {
  minAgeDays: number;
  minSizeBytes?: number;
}

/** Returns true only for supported R2 storage tiers ('standard' | 'infrequent_access'). */
export function isValidStorageTier(tier: unknown): tier is StorageTier {
  return tier === 'standard' || tier === 'infrequent_access';
}

/** Maps a logical storage tier to the S3/R2 StorageClass header value. */
export function r2StorageClassForTier(tier: StorageTier): 'STANDARD' | 'STANDARD_IA' {
  return tier === 'infrequent_access' ? 'STANDARD_IA' : 'STANDARD';
}

/**
 * Derives the effective storage tier surfaced to callers (e.g., RAG multimodal matches).
 * Files archived to Google Drive report 'archived_drive'; active R2 files report their
 * live R2 tier ('standard' or 'infrequent_access').
 */
export function effectiveStorageTier(
  storageTier: string | null | undefined,
  archiveState: string | null | undefined
): EffectiveStorageTier {
  if (archiveState === 'archived_drive') {
    return 'archived_drive';
  }
  return storageTier === 'infrequent_access' ? 'infrequent_access' : 'standard';
}

function toTimestampMs(value: string | Date | null | undefined): number {
  if (value === null || value === undefined) return Number.NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Determines whether a file is eligible for automatic transition from STANDARD to
 * STANDARD_IA. Never auto-tiers pending/deleted files, small objects (< 128 KiB by
 * default), archived files, files already in IA, or recently accessed files.
 */
export function isEligibleForAutoTier(
  file: AutoTierCandidate,
  policy: AutoTierPolicy,
  now: Date = new Date()
): boolean {
  if (file.status !== 'active') return false;
  if ((file.uploadStatus ?? 'ready') !== 'ready') return false;
  if ((file.storageTier ?? 'standard') !== 'standard') return false;
  if ((file.archiveState ?? 'active_r2') !== 'active_r2') return false;

  const effectiveSize = file.storedSizeBytes ?? file.sizeBytes;
  const minSize = policy.minSizeBytes ?? DEFAULT_MIN_IA_SIZE_BYTES;
  if (!Number.isFinite(minSize) || minSize < 0) return false;
  if (!Number.isFinite(effectiveSize) || effectiveSize < minSize) return false;

  if (!Number.isFinite(policy.minAgeDays) || policy.minAgeDays < 0) return false;

  const refTimestamp = toTimestampMs(file.lastAccessedAt ?? file.createdAt);
  if (Number.isNaN(refTimestamp)) return false;

  const ageMs = now.getTime() - refTimestamp;
  return ageMs >= policy.minAgeDays * MS_PER_DAY;
}
