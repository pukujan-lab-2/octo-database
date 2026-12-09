/**
 * Server-side authenticated encryption for external cold archives (Google Drive).
 *
 * Architectural decision: Octo is an active indexed data platform (PDF OCR,
 * hybrid BM25 + vector search, visual embeddings, thumbnails), NOT a zero-knowledge
 * blind file locker. Active bytes are readable by the Octo server for indexing,
 * while cold copies written to external storage (Google Drive) are encrypted
 * server-side with per-workspace derived AES-256-GCM keys and stored under
 * opaque `<fileId>.octo.enc` names so Drive browsing never exposes real filenames,
 * photos, or PDFs.
 *
 * Binary envelope format:
 *   [0..7]   ASCII magic "OCTOENC1" (8 bytes)
 *   [8..19]  Random 96-bit IV (12 bytes)
 *   [20..35] GCM authentication tag (16 bytes)
 *   [36..]   Ciphertext (variable length)
 *
 * Additional Authenticated Data (AAD) binds `workspaceId:fileId`, so a ciphertext
 * archived under one workspace or file id cannot decrypt under another.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('OCTOENC1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.byteLength + IV_BYTES + TAG_BYTES;

export interface ArchiveCryptoContext {
  workspaceId: string;
  fileId: string;
  secret: string;
}

/**
 * Resolves the master secret used to derive per-workspace archive keys.
 * Prefers dedicated `OCTO_ARCHIVE_ENCRYPTION_KEY`, falling back to `OCTO_MFA_SECRET`
 * (already required in production for vault and MFA encryption).
 */
export function resolveArchiveEncryptionSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const dedicated = env['OCTO_ARCHIVE_ENCRYPTION_KEY']?.trim();
  if (dedicated) return dedicated;
  const shared = env['OCTO_MFA_SECRET']?.trim();
  if (shared) return shared;
  return null;
}

/** Opaque filename used in Google Drive so real user filenames are never exposed. */
export function opaqueArchiveObjectName(fileId: string): string {
  return `${fileId}.octo.enc`;
}

/** True when `bytes` begins with the `OCTOENC1` archive envelope magic header. */
export function isEncryptedArchiveEnvelope(bytes: Buffer): boolean {
  return bytes.byteLength >= HEADER_BYTES && bytes.subarray(0, MAGIC.byteLength).equals(MAGIC);
}

function deriveWorkspaceArchiveKey(secret: string, workspaceId: string): Buffer {
  return createHash('sha256')
    .update(`octo:archive-v1:${secret}:${workspaceId}`)
    .digest();
}

function aadFor(workspaceId: string, fileId: string): Buffer {
  return Buffer.from(`octo:archive-v1:${workspaceId}:${fileId}`, 'utf8');
}

/** Encrypts raw file bytes into a self-identifying `OCTOENC1` AES-256-GCM envelope. */
export function encryptArchiveBytes(plaintext: Buffer, ctx: ArchiveCryptoContext): Buffer {
  const key = deriveWorkspaceArchiveKey(ctx.secret, ctx.workspaceId);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(ctx.workspaceId, ctx.fileId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

/**
 * Decrypts an `OCTOENC1` AES-256-GCM envelope, verifying the GCM tag and
 * `workspaceId:fileId` AAD binding. Throws on tampering, wrong key, or wrong workspace.
 */
export function decryptArchiveBytes(envelope: Buffer, ctx: ArchiveCryptoContext): Buffer {
  if (!isEncryptedArchiveEnvelope(envelope)) {
    throw new Error('ARCHIVE_ENVELOPE_MALFORMED: missing OCTOENC1 header');
  }
  const ivStart = MAGIC.byteLength;
  const tagStart = ivStart + IV_BYTES;
  const dataStart = tagStart + TAG_BYTES;

  const iv = envelope.subarray(ivStart, tagStart);
  const tag = envelope.subarray(tagStart, dataStart);
  const ciphertext = envelope.subarray(dataStart);

  const key = deriveWorkspaceArchiveKey(ctx.secret, ctx.workspaceId);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aadFor(ctx.workspaceId, ctx.fileId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
