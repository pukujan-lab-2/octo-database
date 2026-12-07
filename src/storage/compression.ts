/**
 * Selective Lossless Storage Compression & Real SHA-256 (Slice M6)
 *
 * Compresses compressible payloads with Node 22's built-in `node:zlib` Zstandard
 * (level 3) while skipping already-compressed and streaming media formats.
 * Enforces the shrink-only invariant: `storedSizeBytes <= originalSizeBytes`.
 */

import { createHash } from 'node:crypto';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export type CompressionAlgorithm = 'none' | 'zstd';

export const ZSTD_MIN_BYTES = 512;
export const ZSTD_COMPRESSION_LEVEL = 3;

export interface CompressedStoragePayload {
  storedBytes: Buffer;
  compressionAlgorithm: CompressionAlgorithm;
  originalSizeBytes: number;
  storedSizeBytes: number;
  originalSha256: string;
  storedSha256: string;
}

const INCOMPRESSIBLE_EXACT_MIMES = new Set<string>([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/jxl',
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/zstd',
  'application/x-zstd',
  'application/x-bzip2',
  'application/x-xz',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/brotli',
  'application/vnd.apache.parquet',
  'application/x-parquet',
  'application/parquet',
  'application/epub+zip',
  'application/java-archive',
  'application/wasm',
]);

const COMPRESSIBLE_EXACT_MIMES = new Set<string>([
  'application/json',
  'application/ld+json',
  'application/x-ndjson',
  'application/ndjson',
  'application/jsonl',
  'application/jsonlines',
  'application/xml',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-typescript',
  'application/sql',
  'application/x-sql',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-toml',
  'application/csv',
  'application/x-csv',
  'application/graphql',
  'application/x-sh',
  'application/x-python',
]);

const COMPRESSIBLE_EXTENSIONS = new Set<string>([
  '.txt',
  '.json',
  '.jsonl',
  '.ndjson',
  '.csv',
  '.tsv',
  '.md',
  '.markdown',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.sql',
  '.yaml',
  '.yml',
  '.toml',
  '.log',
  '.ini',
  '.conf',
  '.cfg',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.sh',
  '.qnt',
  '.tla',
]);

/** Computes a lowercase 64-character hex SHA-256 digest. */
export function sha256Hex(bytes: Uint8Array | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeMime(mimeType: string): string {
  const semi = mimeType.indexOf(';');
  const base = semi >= 0 ? mimeType.slice(0, semi) : mimeType;
  return base.trim().toLowerCase();
}

function fileExtension(filename?: string): string {
  if (!filename) return '';
  const lastDot = filename.lastIndexOf('.');
  if (lastDot < 0) return '';
  return filename.slice(lastDot).toLowerCase();
}

/**
 * Decides whether a payload is eligible for lossless Zstd storage compression.
 * Skips already-compressed and streaming media/container formats so byte-range
 * streaming and media delivery are never disrupted.
 */
export function isCompressibleMime(mimeType: string, filename?: string): boolean {
  const mime = normalizeMime(mimeType);

  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    return false;
  }
  if (
    INCOMPRESSIBLE_EXACT_MIMES.has(mime) ||
    mime.startsWith('application/vnd.openxmlformats-') ||
    mime.startsWith('application/vnd.oasis.opendocument.')
  ) {
    return false;
  }

  if (mime.startsWith('text/')) {
    return true;
  }
  if (
    COMPRESSIBLE_EXACT_MIMES.has(mime) ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return true;
  }

  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    const ext = fileExtension(filename);
    return ext !== '' && COMPRESSIBLE_EXTENSIONS.has(ext);
  }

  return false;
}

/**
 * Computes real SHA-256 and selectively compresses compressible payloads >= 512 bytes
 * with Zstd level 3. Enforces the shrink-only invariant: if compressed bytes are not
 * strictly smaller than the original bytes, stores raw bytes with `'none'`.
 */
export function compressForStorage(
  bytes: Buffer | Uint8Array,
  mimeType: string,
  filename?: string
): CompressedStoragePayload {
  const originalBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const originalSizeBytes = originalBuf.byteLength;
  const originalSha256 = sha256Hex(originalBuf);

  if (originalSizeBytes >= ZSTD_MIN_BYTES && isCompressibleMime(mimeType, filename)) {
    const compressed = Buffer.from(
      zstdCompressSync(originalBuf, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL },
      })
    );
    if (compressed.byteLength < originalSizeBytes) {
      return {
        storedBytes: compressed,
        compressionAlgorithm: 'zstd',
        originalSizeBytes,
        storedSizeBytes: compressed.byteLength,
        originalSha256,
        storedSha256: sha256Hex(compressed),
      };
    }
  }

  return {
    storedBytes: originalBuf,
    compressionAlgorithm: 'none',
    originalSizeBytes,
    storedSizeBytes: originalSizeBytes,
    originalSha256,
    storedSha256: originalSha256,
  };
}

/**
 * Transparently restores original bytes from object storage.
 * Legacy rows (`'none'`, null, undefined) are returned unchanged.
 */
export function decompressFromStorage(
  storedBytes: Buffer | Uint8Array,
  compressionAlgorithm: CompressionAlgorithm | string | null | undefined
): Buffer {
  const storedBuf = Buffer.isBuffer(storedBytes) ? storedBytes : Buffer.from(storedBytes);
  if (!compressionAlgorithm || compressionAlgorithm === 'none') {
    return storedBuf;
  }
  if (compressionAlgorithm === 'zstd') {
    return Buffer.from(zstdDecompressSync(storedBuf));
  }
  throw new Error(`UNSUPPORTED_COMPRESSION_ALGORITHM: ${compressionAlgorithm}`);
}
