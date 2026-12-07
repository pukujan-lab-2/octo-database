/**
 * Opt-In Media Transcoding & Optimization Policy and Runner (Slice M7)
 *
 * Produces web-optimized variants (`web_1080p`, `web_720p`, `web_opus`, `web_webp`,
 * `pdf_optimized`) on demand without modifying original files.
 *
 * Hard invariants:
 * - OFF by default (`OCTO_VIDEO_TRANSCODE_ENABLED` defaults to false).
 * - Strict profile allowlist; zero shell interpolation (`execFile` only).
 * - Hard CPU caps: threads clamped to `1..4` (default `2`), concurrency = `1`.
 * - Shrink-only: outputs with `sizeBytes >= originalSizeBytes` are marked `skipped`.
 * - Bounded timeout with guaranteed temp-dir cleanup in `finally`.
 */

import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { ClaimedJob } from '../jobs/job-service';
import { sha256Hex } from '../storage/compression';
import type { ObjectStore } from '../storage/object-store';

const execFile = promisify(execFileCallback);

export const VARIANT_PROFILES = [
  'web_1080p',
  'web_720p',
  'web_opus',
  'web_webp',
  'pdf_optimized',
] as const;

export type VariantProfile = (typeof VARIANT_PROFILES)[number];

const VARIANT_PROFILE_SET = new Set<string>(VARIANT_PROFILES);

export const DEFAULT_TRANSCODE_THREADS = 2;
export const MIN_TRANSCODE_THREADS = 1;
export const MAX_TRANSCODE_THREADS = 4;
export const DEFAULT_TRANSCODE_TIMEOUT_MS = 600_000;

interface ProfileMetadata {
  outputMimeType: string;
  extension: string;
}

const PROFILE_METADATA: Record<VariantProfile, ProfileMetadata> = {
  web_1080p: { outputMimeType: 'video/mp4', extension: '.mp4' },
  web_720p: { outputMimeType: 'video/mp4', extension: '.mp4' },
  web_opus: { outputMimeType: 'audio/ogg', extension: '.ogg' },
  web_webp: { outputMimeType: 'image/webp', extension: '.webp' },
  pdf_optimized: { outputMimeType: 'application/pdf', extension: '.pdf' },
};

/** Validates a variant profile name against the strict allowlist. */
export function isValidVariantProfile(profile: unknown): profile is VariantProfile {
  return typeof profile === 'string' && VARIANT_PROFILE_SET.has(profile);
}

function normalizeMime(mimeType: string): string {
  const semi = mimeType.indexOf(';');
  const base = semi >= 0 ? mimeType.slice(0, semi) : mimeType;
  return base.trim().toLowerCase();
}

/** Returns true when the source file MIME type can be transcoded to `profile`. */
export function isMimeCompatibleWithProfile(mimeType: string, profile: VariantProfile): boolean {
  const mime = normalizeMime(mimeType);
  switch (profile) {
    case 'web_1080p':
    case 'web_720p':
      return mime.startsWith('video/');
    case 'web_opus':
      return mime.startsWith('audio/');
    case 'web_webp':
      return mime.startsWith('image/') && mime !== 'image/svg+xml';
    case 'pdf_optimized':
      return mime === 'application/pdf';
  }
}

export function outputMimeTypeForProfile(profile: VariantProfile): string {
  return PROFILE_METADATA[profile].outputMimeType;
}

export function derivedVariantStorageKey(
  workspaceId: string,
  fileId: string,
  profile: VariantProfile
): string {
  return `workspaces/${workspaceId}/derived/${fileId}/${profile}${PROFILE_METADATA[profile].extension}`;
}

/**
 * Media transcoding is strictly OFF by default. Enabled only when
 * `OCTO_VIDEO_TRANSCODE_ENABLED=true` or a remote offload URL is configured.
 */
export function isMediaTranscodeEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env['OCTO_VIDEO_TRANSCODE_ENABLED'] === 'true' || Boolean(getRemoteTranscodeUrl(env));
}

export function getRemoteTranscodeUrl(
  env: Record<string, string | undefined> = process.env
): string | null {
  const raw = env['OCTO_VIDEO_TRANSCODE_URL']?.trim();
  return raw ? raw.replace(/\/+$/, '') : null;
}

/**
 * Clamps thread count strictly to `1..4` (default `2`) regardless of env/caller input.
 */
export function clampTranscodeThreads(raw?: string | number | null): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TRANSCODE_THREADS;
  }
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed)) {
    return DEFAULT_TRANSCODE_THREADS;
  }
  return Math.min(MAX_TRANSCODE_THREADS, Math.max(MIN_TRANSCODE_THREADS, Math.floor(parsed)));
}

export function getTranscodeTimeoutMs(raw?: string | number | null): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TRANSCODE_TIMEOUT_MS;
  }
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TRANSCODE_TIMEOUT_MS;
  }
  return Math.min(3_600_000, Math.max(1_000, Math.floor(parsed)));
}

/** Shrink-only invariant: only store a variant when it is strictly smaller than the original. */
export function shouldStoreVariant(originalSizeBytes: number, variantSizeBytes: number): boolean {
  return variantSizeBytes > 0 && variantSizeBytes < originalSizeBytes;
}

/** Builds safe argv array for FFmpeg video transcoding (no shell interpolation). */
export function buildVideoFfmpegArgs(
  inputPath: string,
  outputPath: string,
  profile: 'web_1080p' | 'web_720p',
  threads?: string | number | null
): string[] {
  const clampedThreads = clampTranscodeThreads(threads);
  const maxHeight = profile === 'web_1080p' ? 1080 : 720;
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-threads',
    String(clampedThreads),
    '-i',
    inputPath,
    '-c:v',
    'libx264',
    '-crf',
    '23',
    '-preset',
    'medium',
    '-pix_fmt',
    'yuv420p',
    '-vf',
    `scale=-2:min(ih\\,${maxHeight})`,
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outputPath,
  ];
}

/** Builds safe argv array for FFmpeg audio Opus transcoding (no shell interpolation). */
export function buildAudioFfmpegArgs(
  inputPath: string,
  outputPath: string,
  threads?: string | number | null
): string[] {
  const clampedThreads = clampTranscodeThreads(threads);
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-threads',
    String(clampedThreads),
    '-i',
    inputPath,
    '-vn',
    '-c:a',
    'libopus',
    '-b:a',
    '48k',
    outputPath,
  ];
}

/** Builds safe argv array for lossless QPDF linearization/recompression. */
export function buildQpdfArgs(inputPath: string, outputPath: string): string[] {
  return ['--linearize', '--object-streams=generate', '--recompress-flate', inputPath, outputPath];
}

/**
 * In-process concurrency limiter (`maxConcurrency = 1` by default) so local
 * transcoding never saturates the host CPU with parallel encodes.
 */
export function createConcurrencyLimiter(maxConcurrency = 1): <T>(fn: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrency));
  let active = 0;
  const waiters: Array<() => void> = [];

  return async function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

const localTranscodeLimiter = createConcurrencyLimiter(1);

export interface TranscodeOutput {
  bytes: Buffer;
  mimeType: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
}

/**
 * Converts a raster image to WebP using `sharp`, auto-orienting from EXIF and
 * stripping all EXIF/GPS/XMP metadata by default.
 */
export async function transcodeImageToWebp(inputBytes: Buffer): Promise<TranscodeOutput> {
  const { data, info } = await sharp(inputBytes)
    .rotate()
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  return {
    bytes: data,
    mimeType: 'image/webp',
    width: info.width ?? null,
    height: info.height ?? null,
    durationMs: null,
  };
}

async function tryRemoteTranscode(
  remoteUrl: string,
  inputBytes: Buffer,
  mimeType: string,
  profile: VariantProfile,
  timeoutMs: number,
  env: Record<string, string | undefined>
): Promise<TranscodeOutput> {
  const headers: Record<string, string> = {
    'Content-Type': mimeType || 'application/octet-stream',
    'X-Octo-Variant-Profile': profile,
  };
  const token = env['OCTO_VIDEO_TRANSCODE_TOKEN']?.trim();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${remoteUrl}/transcode`, {
    method: 'POST',
    headers,
    body: new Uint8Array(inputBytes),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Remote transcode worker returned HTTP ${response.status}`);
  }

  const outBytes = Buffer.from(await response.arrayBuffer());
  if (outBytes.byteLength === 0) {
    throw new Error('Remote transcode worker returned empty output');
  }

  const widthHeader = Number(response.headers.get('x-octo-width'));
  const heightHeader = Number(response.headers.get('x-octo-height'));
  const durationHeader = Number(response.headers.get('x-octo-duration-ms'));

  return {
    bytes: outBytes,
    mimeType: response.headers.get('content-type') || outputMimeTypeForProfile(profile),
    width: Number.isFinite(widthHeader) && widthHeader > 0 ? Math.floor(widthHeader) : null,
    height: Number.isFinite(heightHeader) && heightHeader > 0 ? Math.floor(heightHeader) : null,
    durationMs:
      Number.isFinite(durationHeader) && durationHeader > 0 ? Math.floor(durationHeader) : null,
  };
}

async function runLocalSubprocessTranscode(
  inputBytes: Buffer,
  profile: 'web_1080p' | 'web_720p' | 'web_opus' | 'pdf_optimized',
  threads: number,
  timeoutMs: number
): Promise<TranscodeOutput> {
  const tempDir = await mkdtemp(join(tmpdir(), 'octo-transcode-'));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const inputPath = join(tempDir, 'input.bin');
    const outputPath = join(tempDir, `output${PROFILE_METADATA[profile].extension}`);
    await writeFile(inputPath, inputBytes);

    if (profile === 'pdf_optimized') {
      const args = buildQpdfArgs(inputPath, outputPath);
      await execFile('qpdf', args, { signal: controller.signal });
    } else if (profile === 'web_opus') {
      const args = buildAudioFfmpegArgs(inputPath, outputPath, threads);
      await execFile('ffmpeg', args, { signal: controller.signal });
    } else {
      const args = buildVideoFfmpegArgs(inputPath, outputPath, profile, threads);
      await execFile('ffmpeg', args, { signal: controller.signal });
    }

    const outBytes = await readFile(outputPath);
    return {
      bytes: outBytes,
      mimeType: outputMimeTypeForProfile(profile),
      width: null,
      height: null,
      durationMs: null,
    };
  } finally {
    clearTimeout(timer);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Transcodes/optimizes `inputBytes` for `profile`.
 * Tries remote hardware offload first when `OCTO_VIDEO_TRANSCODE_URL` is configured,
 * falling back to local CPU-capped serialized execution when enabled.
 */
export async function transcodeMediaBytes(
  inputBytes: Buffer,
  mimeType: string,
  profile: VariantProfile,
  env: Record<string, string | undefined> = process.env
): Promise<TranscodeOutput> {
  const timeoutMs = getTranscodeTimeoutMs(env['OCTO_VIDEO_TRANSCODE_TIMEOUT_MS']);
  const threads = clampTranscodeThreads(env['OCTO_VIDEO_TRANSCODE_THREADS']);
  const remoteUrl = getRemoteTranscodeUrl(env);
  const localEnabled = env['OCTO_VIDEO_TRANSCODE_ENABLED'] === 'true';

  if (remoteUrl) {
    try {
      return await tryRemoteTranscode(remoteUrl, inputBytes, mimeType, profile, timeoutMs, env);
    } catch (err) {
      if (!localEnabled) {
        throw err;
      }
    }
  }

  if (!localEnabled) {
    throw new Error('VIDEO_TRANSCODE_DISABLED: Local media transcoding is disabled');
  }

  return localTranscodeLimiter(async () => {
    if (profile === 'web_webp') {
      return transcodeImageToWebp(inputBytes);
    }
    return runLocalSubprocessTranscode(inputBytes, profile, threads, timeoutMs);
  });
}

export interface MediaTranscodeFileRecord {
  id: string;
  name: string;
  mimeType: string;
  storageKey: string;
  originalSizeBytes: number;
  compressionAlgorithm: 'none' | 'zstd';
  archiveState: string;
  uploadStatus: string;
}

export interface MediaTranscodeJobDeps {
  store: ObjectStore;
  loadFile: (workspaceId: string, fileId: string) => Promise<MediaTranscodeFileRecord | null>;
  loadOriginalBytes: (workspaceId: string, file: MediaTranscodeFileRecord) => Promise<Buffer | null>;
  markVariant: (input: {
    fileId: string;
    workspaceId: string;
    variantKey: VariantProfile;
    mimeType: string;
    storageKey: string;
    sizeBytes: number;
    sha256: string | null;
    width?: number | null;
    height?: number | null;
    durationMs?: number | null;
    status: 'ready' | 'failed' | 'skipped';
    error?: string | null;
  }) => Promise<void>;
  env?: Record<string, string | undefined>;
}

/**
 * Worker handler for `media_transcode` background jobs.
 * Never mutates the original file; enforces the shrink-only invariant.
 */
export async function runMediaTranscodeJob(
  job: ClaimedJob,
  deps: MediaTranscodeJobDeps
): Promise<
  | { ok: true; detail: string }
  | { ok: false; code: string; summary: string; retryable?: boolean }
> {
  const fileId = job.payload['fileId'];
  const variantKey = job.payload['variantKey'];

  if (typeof fileId !== 'string' || !isValidVariantProfile(variantKey)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      summary: 'media_transcode payload requires valid fileId and variantKey',
      retryable: false,
    };
  }

  const env = deps.env ?? process.env;
  const targetStorageKey = derivedVariantStorageKey(job.workspaceId, fileId, variantKey);
  const targetMimeType = outputMimeTypeForProfile(variantKey);

  const file = await deps.loadFile(job.workspaceId, fileId);
  if (!file) {
    return { ok: true, detail: `no-op: file ${fileId} no longer exists` };
  }

  if (!isMimeCompatibleWithProfile(file.mimeType, variantKey)) {
    const summary = `File MIME type ${file.mimeType} is not compatible with profile ${variantKey}`;
    await deps.markVariant({
      fileId,
      workspaceId: job.workspaceId,
      variantKey,
      mimeType: targetMimeType,
      storageKey: targetStorageKey,
      sizeBytes: 0,
      sha256: null,
      status: 'failed',
      error: summary,
    });
    return { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', summary, retryable: false };
  }

  if (!isMediaTranscodeEnabled(env)) {
    const summary = 'Media transcoding is disabled on this worker';
    await deps.markVariant({
      fileId,
      workspaceId: job.workspaceId,
      variantKey,
      mimeType: targetMimeType,
      storageKey: targetStorageKey,
      sizeBytes: 0,
      sha256: null,
      status: 'failed',
      error: summary,
    });
    return { ok: false, code: 'VIDEO_TRANSCODE_DISABLED', summary, retryable: false };
  }

  const originalBytes = await deps.loadOriginalBytes(job.workspaceId, file);
  if (!originalBytes) {
    const summary = `Original bytes unavailable for file ${fileId}`;
    await deps.markVariant({
      fileId,
      workspaceId: job.workspaceId,
      variantKey,
      mimeType: targetMimeType,
      storageKey: targetStorageKey,
      sizeBytes: 0,
      sha256: null,
      status: 'failed',
      error: summary,
    });
    return { ok: false, code: 'OBJECT_MISSING', summary, retryable: true };
  }

  let output: TranscodeOutput;
  try {
    output = await transcodeMediaBytes(originalBytes, file.mimeType, variantKey, env);
  } catch (err) {
    const summary = err instanceof Error ? err.message : String(err);
    await deps.markVariant({
      fileId,
      workspaceId: job.workspaceId,
      variantKey,
      mimeType: targetMimeType,
      storageKey: targetStorageKey,
      sizeBytes: 0,
      sha256: null,
      status: 'failed',
      error: summary,
    });
    return { ok: false, code: 'TRANSCODE_FAILED', summary, retryable: false };
  }

  // Shrink-only invariant: never store an inflated variant.
  if (!shouldStoreVariant(originalBytes.byteLength, output.bytes.byteLength)) {
    const reason = `Encoded variant (${output.bytes.byteLength} bytes) was not smaller than original (${originalBytes.byteLength} bytes); skipped.`;
    await deps.markVariant({
      fileId,
      workspaceId: job.workspaceId,
      variantKey,
      mimeType: output.mimeType,
      storageKey: targetStorageKey,
      sizeBytes: output.bytes.byteLength,
      sha256: null,
      width: output.width ?? null,
      height: output.height ?? null,
      durationMs: output.durationMs ?? null,
      status: 'skipped',
      error: reason,
    });
    return { ok: true, detail: `variant ${variantKey} skipped (shrink-only)` };
  }

  const digest = sha256Hex(output.bytes);
  await deps.store.put(targetStorageKey, output.bytes, output.mimeType);

  await deps.markVariant({
    fileId,
    workspaceId: job.workspaceId,
    variantKey,
    mimeType: output.mimeType,
    storageKey: targetStorageKey,
    sizeBytes: output.bytes.byteLength,
    sha256: digest,
    width: output.width ?? null,
    height: output.height ?? null,
    durationMs: output.durationMs ?? null,
    status: 'ready',
    error: null,
  });

  return {
    ok: true,
    detail: `variant ${variantKey} ready (${output.bytes.byteLength} bytes, saved ${originalBytes.byteLength - output.bytes.byteLength} bytes)`,
  };
}
