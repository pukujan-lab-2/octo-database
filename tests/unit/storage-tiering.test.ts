import { CopyObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { buildStorageClassCopyInput, R2StorageProvider } from '../../src/storage/r2-client';
import {
  DEFAULT_MIN_IA_SIZE_BYTES,
  effectiveStorageTier,
  isEligibleForAutoTier,
  isValidStorageTier,
  r2StorageClassForTier,
  type AutoTierCandidate,
} from '../../src/storage/tiering';

describe('Slice M8: R2 Infrequent Access (STANDARD_IA) tiering policy & S3 command', () => {
  const NOW = new Date('2026-12-09T00:00:00Z');
  const OLD_DATE = '2026-10-01T00:00:00Z'; // 69 days ago
  const RECENT_DATE = '2026-12-05T00:00:00Z'; // 4 days ago

  function makeCandidate(overrides: Partial<AutoTierCandidate> = {}): AutoTierCandidate {
    return {
      status: 'active',
      uploadStatus: 'ready',
      storageTier: 'standard',
      archiveState: 'active_r2',
      sizeBytes: 256 * 1024,
      storedSizeBytes: 256 * 1024,
      lastAccessedAt: null,
      createdAt: OLD_DATE,
      ...overrides,
    };
  }

  describe('isValidStorageTier', () => {
    it('accepts standard and infrequent_access only', () => {
      expect(isValidStorageTier('standard')).toBe(true);
      expect(isValidStorageTier('infrequent_access')).toBe(true);
    });

    it('rejects unknown, uppercase, empty, and non-string values', () => {
      for (const bad of [
        'STANDARD',
        'STANDARD_IA',
        'glacier',
        'archived_drive',
        '',
        null,
        undefined,
        123,
        {},
        "standard'; DROP TABLE octo.files;--",
      ]) {
        expect(isValidStorageTier(bad)).toBe(false);
      }
    });
  });

  describe('r2StorageClassForTier & effectiveStorageTier', () => {
    it('maps logical tiers to S3/R2 StorageClass values', () => {
      expect(r2StorageClassForTier('standard')).toBe('STANDARD');
      expect(r2StorageClassForTier('infrequent_access')).toBe('STANDARD_IA');
    });

    it('derives effectiveStorageTier with archived_drive precedence', () => {
      expect(effectiveStorageTier('standard', 'active_r2')).toBe('standard');
      expect(effectiveStorageTier('infrequent_access', 'active_r2')).toBe('infrequent_access');
      expect(effectiveStorageTier('standard', 'archived_drive')).toBe('archived_drive');
      expect(effectiveStorageTier('infrequent_access', 'archived_drive')).toBe('archived_drive');
      expect(effectiveStorageTier(null, null)).toBe('standard');
    });
  });

  describe('isEligibleForAutoTier', () => {
    it('exports Cloudflare R2 IA 128 KiB minimum billable object size', () => {
      expect(DEFAULT_MIN_IA_SIZE_BYTES).toBe(131_072);
    });

    it('accepts an aged active ready standard file >= 128 KiB', () => {
      expect(isEligibleForAutoTier(makeCandidate(), { minAgeDays: 30 }, NOW)).toBe(true);
      expect(
        isEligibleForAutoTier(
          makeCandidate({ sizeBytes: DEFAULT_MIN_IA_SIZE_BYTES, storedSizeBytes: DEFAULT_MIN_IA_SIZE_BYTES }),
          { minAgeDays: 30 },
          NOW
        )
      ).toBe(true);
    });

    it('rejects files smaller than 128 KiB (including Zstd-shrunk storedSizeBytes)', () => {
      expect(
        isEligibleForAutoTier(
          makeCandidate({ sizeBytes: 131_071, storedSizeBytes: 131_071 }),
          { minAgeDays: 30 },
          NOW
        )
      ).toBe(false);
      // Original is 500 KiB, but Zstd compressed stored payload is 40 KiB -> not cost-effective for IA
      expect(
        isEligibleForAutoTier(
          makeCandidate({ sizeBytes: 512_000, storedSizeBytes: 40_960 }),
          { minAgeDays: 30 },
          NOW
        )
      ).toBe(false);
    });

    it('rejects recently accessed files even when createdAt is old', () => {
      expect(
        isEligibleForAutoTier(
          makeCandidate({ createdAt: OLD_DATE, lastAccessedAt: RECENT_DATE }),
          { minAgeDays: 30 },
          NOW
        )
      ).toBe(false);
      // Once lastAccessedAt ages past minAgeDays, it becomes eligible
      expect(
        isEligibleForAutoTier(
          makeCandidate({ createdAt: OLD_DATE, lastAccessedAt: '2026-10-15T00:00:00Z' }),
          { minAgeDays: 30 },
          NOW
        )
      ).toBe(true);
    });

    it('rejects pending, failed, deleted, already infrequent_access, and archived_drive files', () => {
      expect(isEligibleForAutoTier(makeCandidate({ uploadStatus: 'pending' }), { minAgeDays: 30 }, NOW)).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate({ uploadStatus: 'failed' }), { minAgeDays: 30 }, NOW)).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate({ status: 'pending' }), { minAgeDays: 30 }, NOW)).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate({ status: 'deleted' }), { minAgeDays: 30 }, NOW)).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate({ storageTier: 'infrequent_access' }), { minAgeDays: 30 }, NOW)
      ).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate({ archiveState: 'archived_drive' }), { minAgeDays: 30 }, NOW)
      ).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate({ archiveState: 'archiving' }), { minAgeDays: 30 }, NOW)).toBe(false);
    });

    it('rejects invalid policy age, minSizeBytes, or timestamps', () => {
      expect(isEligibleForAutoTier(makeCandidate(), { minAgeDays: -1 }, NOW)).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate(), { minAgeDays: Number.NaN }, NOW)).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate(), { minAgeDays: 30, minSizeBytes: Number.NaN }, NOW)
      ).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate(), { minAgeDays: 30, minSizeBytes: -1 }, NOW)
      ).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate(), { minAgeDays: 30, minSizeBytes: Number.NEGATIVE_INFINITY }, NOW)
      ).toBe(false);
      expect(
        isEligibleForAutoTier(makeCandidate(), { minAgeDays: 30, minSizeBytes: Number.POSITIVE_INFINITY }, NOW)
      ).toBe(false);
      expect(isEligibleForAutoTier(makeCandidate({ createdAt: 'not-a-date' }), { minAgeDays: 30 }, NOW)).toBe(false);
    });
  });

  describe('R2StorageProvider.setObjectStorageClass & CopyObjectCommand construction', () => {
    it('builds in-place CopyObjectInput with MetadataDirective COPY and encoded CopySource', () => {
      const iaInput = buildStorageClassCopyInput(
        'octo-prod',
        'workspaces/ws-1/file-1/report 2026#1.json',
        'STANDARD_IA'
      );
      expect(iaInput).toEqual({
        Bucket: 'octo-prod',
        Key: 'workspaces/ws-1/file-1/report 2026#1.json',
        CopySource: 'octo-prod/workspaces/ws-1/file-1/report%202026%231.json',
        StorageClass: 'STANDARD_IA',
        MetadataDirective: 'COPY',
      });

      const stdInput = buildStorageClassCopyInput('octo-prod', 'workspaces/ws-1/file-1/data.zst', 'STANDARD');
      expect(stdInput).toEqual({
        Bucket: 'octo-prod',
        Key: 'workspaces/ws-1/file-1/data.zst',
        CopySource: 'octo-prod/workspaces/ws-1/file-1/data.zst',
        StorageClass: 'STANDARD',
        MetadataDirective: 'COPY',
      });
    });

    it('sends CopyObjectCommand with STANDARD_IA and STANDARD via S3Client', async () => {
      const provider = new R2StorageProvider({
        endpoint: 'https://example.r2.cloudflarestorage.com',
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        bucket: 'octo-bucket',
      });

      const sendMock = vi.fn().mockResolvedValue({});
      (provider as unknown as { client: { send: typeof sendMock } }).client = { send: sendMock };

      await provider.setObjectStorageClass('workspaces/w1/f1/payload.json', 'STANDARD_IA');
      await provider.setObjectStorageClass('workspaces/w1/f1/payload.json', 'STANDARD');

      expect(sendMock).toHaveBeenCalledTimes(2);

      const firstCmd = sendMock.mock.calls[0]?.[0];
      expect(firstCmd).toBeInstanceOf(CopyObjectCommand);
      expect(firstCmd.input).toEqual({
        Bucket: 'octo-bucket',
        Key: 'workspaces/w1/f1/payload.json',
        CopySource: 'octo-bucket/workspaces/w1/f1/payload.json',
        StorageClass: 'STANDARD_IA',
        MetadataDirective: 'COPY',
      });

      const secondCmd = sendMock.mock.calls[1]?.[0];
      expect(secondCmd).toBeInstanceOf(CopyObjectCommand);
      expect(secondCmd.input).toEqual({
        Bucket: 'octo-bucket',
        Key: 'workspaces/w1/f1/payload.json',
        CopySource: 'octo-bucket/workspaces/w1/f1/payload.json',
        StorageClass: 'STANDARD',
        MetadataDirective: 'COPY',
      });
    });
  });
});
