import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  buildAudioFfmpegArgs,
  buildQpdfArgs,
  buildVideoFfmpegArgs,
  clampTranscodeThreads,
  createConcurrencyLimiter,
  isMediaTranscodeEnabled,
  isMimeCompatibleWithProfile,
  isValidVariantProfile,
  runMediaTranscodeJob,
  shouldStoreVariant,
  transcodeImageToWebp,
  VARIANT_PROFILES,
} from '../../src/media/video-transcode';
import type { ObjectStore } from '../../src/storage/object-store';
import { sha256Hex } from '../../src/storage/compression';

function createMemoryStore(): ObjectStore & { blobs: Map<string, Buffer> } {
  const blobs = new Map<string, Buffer>();
  return {
    label: 'memory',
    blobs,
    async put(key: string, body: Buffer) {
      blobs.set(key, Buffer.from(body));
    },
    async get(key: string) {
      const val = blobs.get(key);
      return val ? Buffer.from(val) : null;
    },
    async head(key: string) {
      const val = blobs.get(key);
      return val ? val.byteLength : null;
    },
    async delete(key: string) {
      blobs.delete(key);
    },
  };
}

describe('media transcode policy & runner (Slice M7)', () => {
  describe('profile allowlist & injection rejection', () => {
    it('accepts only the 5 allowlisted variant profiles', () => {
      for (const profile of VARIANT_PROFILES) {
        expect(isValidVariantProfile(profile)).toBe(true);
      }
    });

    it('rejects unknown and shell-injection profile strings', () => {
      const badInputs: unknown[] = [
        '',
        'web_4k',
        'web_1080p; rm -rf /',
        '$(whoami)',
        '../web_1080p',
        'web_1080p\n',
        'web_1080p | cat /etc/passwd',
        null,
        undefined,
        42,
        {},
      ];
      for (const bad of badInputs) {
        expect(isValidVariantProfile(bad)).toBe(false);
      }
    });
  });

  describe('MIME compatibility matrix', () => {
    it('matches valid MIME types to their profiles and rejects mismatches', () => {
      expect(isMimeCompatibleWithProfile('video/mp4', 'web_1080p')).toBe(true);
      expect(isMimeCompatibleWithProfile('video/quicktime; codecs="avc1"', 'web_720p')).toBe(true);
      expect(isMimeCompatibleWithProfile('text/plain', 'web_1080p')).toBe(false);
      expect(isMimeCompatibleWithProfile('image/png', 'web_720p')).toBe(false);

      expect(isMimeCompatibleWithProfile('audio/wav', 'web_opus')).toBe(true);
      expect(isMimeCompatibleWithProfile('audio/mpeg', 'web_opus')).toBe(true);
      expect(isMimeCompatibleWithProfile('video/mp4', 'web_opus')).toBe(false);

      expect(isMimeCompatibleWithProfile('image/jpeg', 'web_webp')).toBe(true);
      expect(isMimeCompatibleWithProfile('image/png', 'web_webp')).toBe(true);
      expect(isMimeCompatibleWithProfile('image/svg+xml', 'web_webp')).toBe(false);
      expect(isMimeCompatibleWithProfile('application/pdf', 'web_webp')).toBe(false);

      expect(isMimeCompatibleWithProfile('application/pdf', 'pdf_optimized')).toBe(true);
      expect(isMimeCompatibleWithProfile('application/pdf; charset=binary', 'pdf_optimized')).toBe(true);
      expect(isMimeCompatibleWithProfile('text/plain', 'pdf_optimized')).toBe(false);
    });
  });

  describe('OFF-by-default flag and CPU thread clamping', () => {
    it('defaults to OFF when env vars are absent or false', () => {
      expect(isMediaTranscodeEnabled({})).toBe(false);
      expect(isMediaTranscodeEnabled({ OCTO_VIDEO_TRANSCODE_ENABLED: 'false' })).toBe(false);
      expect(isMediaTranscodeEnabled({ OCTO_VIDEO_TRANSCODE_ENABLED: 'true' })).toBe(true);
      expect(
        isMediaTranscodeEnabled({ OCTO_VIDEO_TRANSCODE_URL: 'https://transcoder.internal' })
      ).toBe(true);
    });

    it('clamps thread count strictly to 1..4 with default 2', () => {
      expect(clampTranscodeThreads(undefined)).toBe(2);
      expect(clampTranscodeThreads(null)).toBe(2);
      expect(clampTranscodeThreads('')).toBe(2);
      expect(clampTranscodeThreads('NaN')).toBe(2);
      expect(clampTranscodeThreads(Number.NaN)).toBe(2);
      expect(clampTranscodeThreads(64)).toBe(4);
      expect(clampTranscodeThreads('64')).toBe(4);
      expect(clampTranscodeThreads(0)).toBe(1);
      expect(clampTranscodeThreads('-5')).toBe(1);
      expect(clampTranscodeThreads('3')).toBe(3);
      expect(clampTranscodeThreads(1)).toBe(1);
      expect(clampTranscodeThreads(4)).toBe(4);
    });
  });

  describe('FFmpeg & QPDF arg builders (zero shell interpolation)', () => {
    it('builds safe video FFmpeg args with clamped threads and faststart', () => {
      const args1080 = buildVideoFfmpegArgs('/tmp/in.mov', '/tmp/out.mp4', 'web_1080p', 64);
      expect(args1080).toContain('-threads');
      expect(args1080[args1080.indexOf('-threads') + 1]).toBe('4');
      expect(args1080).toContain('libx264');
      expect(args1080).toContain('-crf');
      expect(args1080[args1080.indexOf('-crf') + 1]).toBe('23');
      expect(args1080).toContain('-preset');
      expect(args1080[args1080.indexOf('-preset') + 1]).toBe('medium');
      expect(args1080).toContain('yuv420p');
      expect(args1080).toContain('aac');
      expect(args1080).toContain('128k');
      expect(args1080).toContain('-movflags');
      expect(args1080[args1080.indexOf('-movflags') + 1]).toBe('+faststart');
      expect(args1080[args1080.indexOf('-vf') + 1]).toContain('1080');

      const args720 = buildVideoFfmpegArgs('/tmp/in.mov', '/tmp/out.mp4', 'web_720p', 0);
      expect(args720[args720.indexOf('-threads') + 1]).toBe('1');
      expect(args720[args720.indexOf('-vf') + 1]).toContain('720');
    });

    it('builds safe audio FFmpeg args with libopus and clamped threads', () => {
      const args = buildAudioFfmpegArgs('/tmp/in.wav', '/tmp/out.ogg', undefined);
      expect(args[args.indexOf('-threads') + 1]).toBe('2');
      expect(args).toContain('-vn');
      expect(args).toContain('libopus');
      expect(args).toContain('48k');
    });

    it('builds safe lossless QPDF args', () => {
      const args = buildQpdfArgs('/tmp/in.pdf', '/tmp/out.pdf');
      expect(args).toEqual([
        '--linearize',
        '--object-streams=generate',
        '--recompress-flate',
        '/tmp/in.pdf',
        '/tmp/out.pdf',
      ]);
    });
  });

  describe('shrink-only invariant', () => {
    it('accepts strictly smaller variants and rejects equal or larger ones', () => {
      expect(shouldStoreVariant(1000, 999)).toBe(true);
      expect(shouldStoreVariant(1000, 1000)).toBe(false);
      expect(shouldStoreVariant(1000, 1500)).toBe(false);
      expect(shouldStoreVariant(1000, 0)).toBe(false);
    });
  });

  describe('sharp WebP conversion & EXIF metadata stripping', () => {
    it('converts JPEG with EXIF metadata to WebP and strips EXIF', async () => {
      const inputWithExif = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 24, g: 120, b: 200 },
        },
      })
        .withExif({
          IFD0: {
            Make: 'OctoSecretCamera',
            Software: 'GPS-Coord-Test',
          },
        })
        .jpeg({ quality: 95 })
        .toBuffer();

      const inputMeta = await sharp(inputWithExif).metadata();
      expect(inputMeta.exif).toBeDefined();

      const result = await transcodeImageToWebp(inputWithExif);
      expect(result.mimeType).toBe('image/webp');
      expect(result.width).toBe(64);
      expect(result.height).toBe(64);

      const outputMeta = await sharp(result.bytes).metadata();
      expect(outputMeta.format).toBe('webp');
      expect(outputMeta.exif).toBeUndefined();
    });

    it('runs media_transcode job for web_webp and stores ready variant when smaller', async () => {
      const store = createMemoryStore();
      // Large uncompressed-style BMP/PNG gradient that compresses much smaller as WebP
      const pngBytes = await sharp({
        create: {
          width: 256,
          height: 256,
          channels: 4,
          background: { r: 10, g: 80, b: 190, alpha: 1 },
        },
      })
        .png({ compressionLevel: 0 })
        .toBuffer();

      const recorded: Array<{ status: string; sha256: string | null; sizeBytes: number }> = [];
      const outcome = await runMediaTranscodeJob(
        {
          jobId: 'job-1',
          workspaceId: 'ws-1',
          jobType: 'media_transcode',
          attempt: 1,
          payload: { fileId: 'file-1', variantKey: 'web_webp' },
        },
        {
          store,
          env: { OCTO_VIDEO_TRANSCODE_ENABLED: 'true' },
          loadFile: async () => ({
            id: 'file-1',
            name: 'photo.png',
            mimeType: 'image/png',
            storageKey: 'workspaces/ws-1/file-1/photo.png',
            originalSizeBytes: pngBytes.byteLength,
            compressionAlgorithm: 'none',
            archiveState: 'active_r2',
            uploadStatus: 'ready',
          }),
          loadOriginalBytes: async () => pngBytes,
          markVariant: async (input) => {
            recorded.push({
              status: input.status,
              sha256: input.sha256,
              sizeBytes: input.sizeBytes,
            });
          },
        }
      );

      expect(outcome.ok).toBe(true);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.status).toBe('ready');
      expect(recorded[0]!.sizeBytes).toBeLessThan(pngBytes.byteLength);
      const storedBlob = store.blobs.get('workspaces/ws-1/derived/file-1/web_webp.webp');
      expect(storedBlob).toBeDefined();
      expect(recorded[0]!.sha256).toBe(sha256Hex(storedBlob!));
    });

    it('marks variant skipped and stores nothing when output is not smaller than original', async () => {
      const store = createMemoryStore();
      // Tiny 1x1 WebP re-encoded at quality 82 will not shrink further
      const tinyWebp = await sharp({
        create: {
          width: 1,
          height: 1,
          channels: 3,
          background: { r: 0, g: 0, b: 0 },
        },
      })
        .webp({ quality: 10 })
        .toBuffer();

      const recorded: Array<{ status: string; error?: string | null }> = [];
      const outcome = await runMediaTranscodeJob(
        {
          jobId: 'job-2',
          workspaceId: 'ws-1',
          jobType: 'media_transcode',
          attempt: 1,
          payload: { fileId: 'file-2', variantKey: 'web_webp' },
        },
        {
          store,
          env: { OCTO_VIDEO_TRANSCODE_ENABLED: 'true' },
          loadFile: async () => ({
            id: 'file-2',
            name: 'tiny.webp',
            mimeType: 'image/webp',
            storageKey: 'workspaces/ws-1/file-2/tiny.webp',
            originalSizeBytes: tinyWebp.byteLength,
            compressionAlgorithm: 'none',
            archiveState: 'active_r2',
            uploadStatus: 'ready',
          }),
          loadOriginalBytes: async () => tinyWebp,
          markVariant: async (input) => {
            recorded.push({ status: input.status, error: input.error });
          },
        }
      );

      expect(outcome.ok).toBe(true);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.status).toBe('skipped');
      expect(store.blobs.size).toBe(0);
    });
  });

  describe('in-process concurrency=1 serialization', () => {
    it('never runs more than one local transcode concurrently', async () => {
      const limit = createConcurrencyLimiter(1);
      let active = 0;
      let maxObserved = 0;
      const order: number[] = [];

      const task = (id: number, delayMs: number) =>
        limit(async () => {
          active += 1;
          maxObserved = Math.max(maxObserved, active);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          order.push(id);
          active -= 1;
          return id;
        });

      const results = await Promise.all([task(1, 25), task(2, 15), task(3, 5)]);
      expect(results).toEqual([1, 2, 3]);
      expect(maxObserved).toBe(1);
      expect(order).toEqual([1, 2, 3]);
    });
  });
});
