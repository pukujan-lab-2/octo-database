import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  compressForStorage,
  decompressFromStorage,
  isCompressibleMime,
  sha256Hex,
  ZSTD_MIN_BYTES,
} from '../../src/storage/compression';
import { getWorkspaceGallery } from '../../src/media/gallery-service';
import { getWorkspaceFile } from '../../src/storage/file-service';
import type { R2StorageProvider } from '../../src/storage/r2-client';

describe('storage compression policy (Slice M6)', () => {
  describe('isCompressibleMime matrix', () => {
    const compressibleCases: Array<[string, string | undefined]> = [
      ['text/plain', 'notes.txt'],
      ['text/plain; charset=utf-8', 'notes.txt'],
      ['text/csv', 'report.csv'],
      ['text/markdown', 'README.md'],
      ['text/html', 'index.html'],
      ['application/json', 'data.json'],
      ['application/json; charset=utf-8', 'data.json'],
      ['application/ld+json', 'graph.jsonld'],
      ['application/x-ndjson', 'events.ndjson'],
      ['application/xml', 'feed.xml'],
      ['application/javascript', 'app.js'],
      ['application/typescript', 'app.ts'],
      ['image/svg+xml', 'diagram.svg'],
      ['application/sql', 'schema.sql'],
      ['application/yaml', 'config.yaml'],
      ['application/x-yaml', 'config.yml'],
      ['application/octet-stream', 'fallback.json'],
      ['application/octet-stream', 'fallback.csv'],
      ['application/octet-stream', 'fallback.md'],
      ['application/octet-stream', 'fallback.sql'],
    ];

    it.each(compressibleCases)('compresses %s (%s)', (mime, filename) => {
      expect(isCompressibleMime(mime, filename)).toBe(true);
    });

    const incompressibleCases: Array<[string, string | undefined]> = [
      ['image/jpeg', 'photo.jpg'],
      ['image/png', 'screenshot.png'],
      ['image/webp', 'thumb.webp'],
      ['image/avif', 'hero.avif'],
      ['image/gif', 'anim.gif'],
      ['video/mp4', 'clip.mp4'],
      ['video/webm', 'clip.webm'],
      ['audio/mpeg', 'track.mp3'],
      ['audio/ogg', 'voice.ogg'],
      ['application/pdf', 'paper.pdf'],
      ['application/zip', 'archive.zip'],
      ['application/gzip', 'bundle.tar.gz'],
      ['application/zstd', 'blob.zst'],
      ['application/vnd.apache.parquet', 'part-000.parquet'],
      ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'doc.docx'],
      ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'sheet.xlsx'],
      ['application/octet-stream', 'raw.bin'],
      ['application/octet-stream', undefined],
    ];

    it.each(incompressibleCases)('skips %s (%s)', (mime, filename) => {
      expect(isCompressibleMime(mime, filename)).toBe(false);
    });
  });

  it('achieves > 70% compression ratio on 50 KB repetitive JSON and round-trips byte-exact', () => {
    const records = Array.from({ length: 400 }, (_, i) => ({
      id: `evt_${i}`,
      workspaceId: '00000000-0000-4000-8000-000000000001',
      status: 'completed',
      category: 'analytics_pipeline',
      message: 'Repeated structured telemetry event payload for Zstd level 3 verification.',
      metrics: { latencyMs: 12 + (i % 5), retries: 0, ok: true },
    }));
    const original = Buffer.from(JSON.stringify(records, null, 2), 'utf-8');
    expect(original.byteLength).toBeGreaterThan(50_000);

    const compressed = compressForStorage(original, 'application/json', 'events.json');
    expect(compressed.compressionAlgorithm).toBe('zstd');
    expect(compressed.originalSizeBytes).toBe(original.byteLength);
    expect(compressed.storedSizeBytes).toBeLessThan(original.byteLength * 0.3);
    expect(compressed.originalSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(compressed.storedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(compressed.originalSha256).toBe(sha256Hex(original));
    expect(compressed.storedSha256).toBe(sha256Hex(compressed.storedBytes));
    expect(compressed.storedSha256).not.toBe(compressed.originalSha256);

    const restored = decompressFromStorage(compressed.storedBytes, compressed.compressionAlgorithm);
    expect(restored.equals(original)).toBe(true);
    expect(sha256Hex(restored)).toBe(compressed.originalSha256);
  });

  it('enforces shrink-only invariant on incompressible random bytes labeled text/plain', () => {
    const randomPayload = randomBytes(4096);
    const result = compressForStorage(randomPayload, 'text/plain', 'entropy.txt');
    expect(result.compressionAlgorithm).toBe('none');
    expect(result.storedSizeBytes).toBe(result.originalSizeBytes);
    expect(result.storedBytes.equals(randomPayload)).toBe(true);
    expect(result.originalSha256).toBe(result.storedSha256);
  });

  it('skips compression for small payloads below ZSTD_MIN_BYTES', () => {
    const small = Buffer.from('a'.repeat(ZSTD_MIN_BYTES - 1), 'utf-8');
    const result = compressForStorage(small, 'text/plain', 'small.txt');
    expect(result.compressionAlgorithm).toBe('none');
    expect(result.storedSizeBytes).toBe(small.byteLength);
  });

  it('preserves legacy row compatibility (none / null / undefined)', () => {
    const legacyBytes = Buffer.from('legacy uncompressed content', 'utf-8');
    expect(decompressFromStorage(legacyBytes, 'none').equals(legacyBytes)).toBe(true);
    expect(decompressFromStorage(legacyBytes, null).equals(legacyBytes)).toBe(true);
    expect(decompressFromStorage(legacyBytes, undefined).equals(legacyBytes)).toBe(true);
  });

  describe('M6-MR-1 & M6-MR-2: metamorphic byte-exact round-trip and size monotonicity', () => {
    const mimes = [
      'text/plain',
      'application/json',
      'text/csv',
      'image/png',
      'application/pdf',
      'application/octet-stream',
    ];
    const payloads: Array<{ label: string; buf: Buffer }> = [
      { label: 'empty', buf: Buffer.alloc(0) },
      { label: 'tiny-text', buf: Buffer.from('hello world', 'utf-8') },
      { label: 'repetitive-2kb', buf: Buffer.from('{"ok":true,"k":"value"}\n'.repeat(100), 'utf-8') },
      { label: 'random-2kb', buf: randomBytes(2048) },
      {
        label: 'mixed-8kb',
        buf: Buffer.concat([Buffer.from('HEADER:'.repeat(400), 'utf-8'), randomBytes(512)]),
      },
    ];

    it('holds across all (payload, mime) combinations', () => {
      for (const { buf } of payloads) {
        for (const mime of mimes) {
          const packed = compressForStorage(buf, mime);
          // M6-MR-2: storedSizeBytes <= originalSizeBytes
          expect(packed.storedSizeBytes).toBeLessThanOrEqual(packed.originalSizeBytes);
          expect(packed.originalSizeBytes).toBe(buf.byteLength);
          expect(packed.storedSizeBytes).toBe(packed.storedBytes.byteLength);

          // M6-MR-1: byte-exact round-trip & identical SHA-256
          const unpacked = decompressFromStorage(packed.storedBytes, packed.compressionAlgorithm);
          expect(unpacked.equals(buf)).toBe(true);
          expect(sha256Hex(unpacked)).toBe(packed.originalSha256);
        }
      }
    });
  });

  describe('M6-MR-3: pending isolation and zstd download routing in file-service', () => {
    const testPrincipal = {
      id: 'user-1',
      authUserId: 'auth-user-1',
      email: 'u@example.com',
      displayName: 'U',
      avatarUrl: null,
      isPlatformOwner: false,
      isGuest: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };

    function mockSupabaseWithRow(row: Record<string, unknown>) {
      const makeChain = (result: unknown) => {
        const chain: Record<string, unknown> = {};
        chain['select'] = () => chain;
        chain['eq'] = () => chain;
        chain['single'] = async () => ({ data: result, error: null });
        chain['maybeSingle'] = async () => ({ data: result, error: null });
        return chain;
      };
      return {
        auth: {
          getUser: async () => ({ data: { user: { id: 'auth-user-1' } }, error: null }),
        },
        schema: () => ({
          from: (table: string) => {
            if (table === 'workspaces') {
              return makeChain({
                id: 'ws-1',
                slug: 'ws-1',
                name: 'WS 1',
                description: null,
                created_by: 'user-1',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              });
            }
            if (table === 'principals') {
              return makeChain({ id: 'user-1' });
            }
            if (table === 'workspace_members') {
              return makeChain({ role: 'owner' });
            }
            return makeChain(row);
          },
        }),
      } as unknown as Parameters<typeof getWorkspaceFile>[0];
    }

    it('refuses pending uploads before /complete verifies them', async () => {
      const supabase = mockSupabaseWithRow({
        id: 'file-pending-1',
        workspace_id: 'ws-1',
        created_by: 'user-1',
        name: 'big.json',
        mime_type: 'application/json',
        size_bytes: 2048,
        original_size_bytes: 2048,
        stored_size_bytes: 2048,
        compression_algorithm: 'none',
        upload_status: 'pending',
        provider: 'r2',
        storage_key: 'workspaces/ws-1/file-pending-1/big.json',
        status: 'pending',
        content_hash: null,
        metadata: {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const r2 = {
        generatePresignedDownloadUrl: vi.fn(async () => 'https://r2.example/raw'),
      } as unknown as R2StorageProvider;

      await expect(
        getWorkspaceFile(supabase, r2, testPrincipal, 'ws-1', 'file-pending-1')
      ).rejects.toThrow(/UPLOAD_PENDING/);
      expect(r2.generatePresignedDownloadUrl).not.toHaveBeenCalled();
    });

    it('routes zstd-compressed files through /api/files/content instead of raw R2 presigned URL', async () => {
      const supabase = mockSupabaseWithRow({
        id: 'file-zstd-1',
        workspace_id: 'ws-1',
        created_by: 'user-1',
        name: 'data.json',
        mime_type: 'application/json',
        size_bytes: 10000,
        original_size_bytes: 10000,
        stored_size_bytes: 1200,
        compression_algorithm: 'zstd',
        upload_status: 'ready',
        provider: 'r2',
        storage_key: 'workspaces/ws-1/file-zstd-1/data.json',
        status: 'active',
        content_hash: 'a'.repeat(64),
        original_sha256: 'a'.repeat(64),
        stored_sha256: 'b'.repeat(64),
        metadata: {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const r2 = {
        generatePresignedDownloadUrl: vi.fn(async () => 'https://r2.example/raw'),
      } as unknown as R2StorageProvider;

      const result = await getWorkspaceFile(supabase, r2, testPrincipal, 'ws-1', 'file-zstd-1');
      expect(result.downloadUrl).toBe('/api/files/content?fileId=file-zstd-1&workspaceId=ws-1');
      expect(r2.generatePresignedDownloadUrl).not.toHaveBeenCalled();
    });

    it('routes zstd-compressed image/svg+xml in getWorkspaceGallery through /api/files/content instead of raw R2 URL', async () => {
      const makeChain = (result: unknown) => {
        const chain: Record<string, unknown> = {};
        chain['select'] = () => chain;
        chain['eq'] = () => chain;
        chain['order'] = async () => ({ data: result, error: null });
        chain['single'] = async () => ({ data: result, error: null });
        chain['maybeSingle'] = async () => ({ data: result, error: null });
        return chain;
      };
      const supabase = {
        auth: {
          getUser: async () => ({ data: { user: { id: 'auth-user-1' } }, error: null }),
        },
        schema: () => ({
          from: (table: string) => {
            if (table === 'workspaces') {
              return makeChain({
                id: 'ws-1',
                slug: 'ws-1',
                name: 'WS 1',
                description: null,
                created_by: 'user-1',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              });
            }
            if (table === 'principals') return makeChain({ id: 'user-1' });
            if (table === 'workspace_members') return makeChain({ role: 'owner' });
            return makeChain([
              {
                id: 'svg-zstd-1',
                workspace_id: 'ws-1',
                name: 'diagram.svg',
                mime_type: 'image/svg+xml',
                size_bytes: 4096,
                storage_key: 'workspaces/ws-1/svg-zstd-1/diagram.svg',
                archive_state: 'active_r2',
                compression_algorithm: 'zstd',
                upload_status: 'ready',
                created_at: '2026-01-01T00:00:00Z',
              },
              {
                id: 'png-raw-1',
                workspace_id: 'ws-1',
                name: 'photo.png',
                mime_type: 'image/png',
                size_bytes: 2048,
                storage_key: 'workspaces/ws-1/png-raw-1/photo.png',
                archive_state: 'active_r2',
                compression_algorithm: 'none',
                upload_status: 'ready',
                created_at: '2026-01-01T00:00:00Z',
              },
            ]);
          },
        }),
      } as unknown as Parameters<typeof getWorkspaceGallery>[0];

      const r2 = {
        generatePresignedDownloadUrl: vi.fn(async (key: string) => `https://r2.example/${key}`),
      } as unknown as R2StorageProvider;

      const items = await getWorkspaceGallery(supabase, r2, testPrincipal, 'ws-1');
      expect(items).toHaveLength(2);
      const svg = items.find((i) => i.id === 'svg-zstd-1')!;
      const png = items.find((i) => i.id === 'png-raw-1')!;
      expect(svg.fullUrl).toBe('/api/files/content?fileId=svg-zstd-1&workspaceId=ws-1');
      expect(png.fullUrl).toBe('https://r2.example/workspaces/ws-1/png-raw-1/photo.png');
      expect(r2.generatePresignedDownloadUrl).toHaveBeenCalledTimes(1);
      expect(r2.generatePresignedDownloadUrl).toHaveBeenCalledWith(
        'workspaces/ws-1/png-raw-1/photo.png',
        3600
      );
    });
  });
});
