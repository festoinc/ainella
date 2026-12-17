import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { collectConfigSecretValues } from './config.js';
import { AppError } from './errors.js';
import { redactDeepWithSecrets, redactValueWithSecrets } from './security.js';
import { collectCredentialValuesFromFile } from './testAssets.js';

/** Maximum artifact preview bytes read from disk (1 MiB). */
export const MAX_ARTIFACT_PREVIEW_BYTES = 1024 * 1024;

export interface ArtifactRecord {
  id: string;
  requestId: string | null;
  projectId: string | null;
  kind: string;
  title: string;
  path: string;
  createdAt: string;
}

export interface ArtifactContentResult {
  artifact: ArtifactRecord;
  content: string;
  truncated: boolean;
  totalBytes: number;
  bytesRead: number;
  isJson: boolean;
}

function notFound(): AppError {
  // Intentionally generic: never disclose resolved filesystem paths.
  return new AppError('NOT_FOUND', 'Artifact content not found');
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const relative = path.relative(rootReal, candidateReal);
  if (!relative) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Resolve an artifact's recorded path to a real regular file strictly within the
 * configured artifacts directory. Relative paths are resolved under the root;
 * absolute paths and symlinks are checked using realpath so traversal and
 * symlink escapes are rejected. All failure modes surface as generic NOT_FOUND.
 */
export async function resolveArtifactFile(
  artifactsDir: string,
  recordedPath: string,
): Promise<string> {
  if (!recordedPath || recordedPath.includes('\u0000')) throw notFound();
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(artifactsDir);
  } catch {
    throw notFound();
  }
  const candidates = path.isAbsolute(recordedPath)
    ? [path.resolve(recordedPath)]
    : [
        // Primary contract: relative artifact paths resolve under artifactsDir.
        path.resolve(artifactsDir, recordedPath),
        // Compatibility for legacy records persisted while artifactsDir itself
        // was configured as a relative path (path.join left a cwd-relative path).
        path.resolve(recordedPath),
      ];
  for (const candidate of new Set(candidates)) {
    let resolvedReal: string;
    try {
      resolvedReal = await fs.promises.realpath(candidate);
    } catch {
      continue;
    }
    // Both candidates must still resolve (through symlinks) inside the real root.
    if (isInsideRoot(rootReal, resolvedReal)) return resolvedReal;
  }
  throw notFound();
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  if (buffer.includes(0)) return true;
  const sampleLength = Math.min(buffer.length, 8192);
  let controlCount = 0;
  for (let index = 0; index < sampleLength; index += 1) {
    const byte = buffer[index];
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLength > 0.1;
}

export function artifactRedactionSecrets(config: Config): string[] {
  const secrets = new Set<string>(collectConfigSecretValues(config));
  for (const value of collectCredentialValuesFromFile(config.testAssetsPath)) {
    if (value) secrets.add(value);
  }
  return [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
}

function detectJson(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely read a bounded, redacted text/UTF-8 preview of a persisted artifact.
 * Never logs or returns filesystem paths on failure and never exposes secrets.
 */
export async function readArtifactContent(
  config: Config,
  artifact: ArtifactRecord,
): Promise<ArtifactContentResult> {
  const resolvedReal = await resolveArtifactFile(config.artifactsDir, artifact.path);

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolvedReal, 'r');
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code || '')
        : '';
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') throw notFound();
    throw new AppError('INTERNAL_ERROR', 'Artifact content is unavailable');
  }

  try {
    let stat: fs.Stats;
    try {
      stat = await handle.stat();
    } catch {
      throw new AppError('INTERNAL_ERROR', 'Artifact content is unavailable');
    }
    if (!stat.isFile()) throw notFound();
    const totalBytes = Number(stat.size);
    if (!Number.isFinite(totalBytes) || totalBytes < 0) {
      throw new AppError('INTERNAL_ERROR', 'Artifact content is unavailable');
    }
    const toRead = Math.min(totalBytes, MAX_ARTIFACT_PREVIEW_BYTES);
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    try {
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
    } catch {
      throw new AppError('INTERNAL_ERROR', 'Artifact content is unavailable');
    }
    const bytesRead = offset;
    const slice = buffer.subarray(0, bytesRead);
    if (looksBinary(slice)) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Artifact is binary and cannot be previewed as text',
        { details: { reason: 'binary', artifact_id: artifact.id } },
      );
    }
    const truncated = totalBytes > bytesRead;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let content: string;
    try {
      // When truncated, keep the decoder streaming so a split multi-byte
      // sequence at the 1 MiB boundary does not produce a bogus replacement char.
      content = decoder.decode(slice, { stream: truncated });
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Artifact is not valid UTF-8 text', {
        details: { reason: 'encoding', artifact_id: artifact.id },
      });
    }
    const secrets = artifactRedactionSecrets(config);
    content = redactValueWithSecrets(content, secrets);
    const safeArtifact = redactDeepWithSecrets(artifact, secrets);
    return {
      artifact: safeArtifact,
      content,
      truncated,
      totalBytes,
      bytesRead,
      isJson: detectJson(content),
    };
  } finally {
    try {
      await handle.close();
    } catch {
      // ignore close errors
    }
  }
}
