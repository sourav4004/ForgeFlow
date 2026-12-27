import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, posix, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_DOCUMENT_BYTES } from '@flowforge/contracts';

const STORAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/;
const WORKSPACE_ROOT_MARKER = 'pnpm-workspace.yaml';

export class DocumentStorageError extends Error {
  public readonly code:
    | 'INVALID_STORAGE_ROOT'
    | 'INVALID_STORAGE_KEY'
    | 'PATH_ESCAPE_DETECTED'
    | 'EMPTY_FILE'
    | 'FILE_TOO_LARGE'
    | 'STORAGE_FILE_NOT_FOUND'
    | 'STORAGE_IO_ERROR';

  constructor(code: DocumentStorageError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DocumentStorageError';
    this.code = code;
  }
}

export interface StoredDocumentArtifact {
  readonly storageKey: string;
  readonly fileSizeBytes: number;
  readonly sha256: string;
}

/**
 * Minimal storage abstraction allowing a future S3-compatible adapter without altering API or worker pipelines.
 */
export interface DocumentStorage {
  put(bytes: Uint8Array, options?: { readonly maxBytes?: number }): Promise<StoredDocumentArtifact>;
  get(storageKey: string): Promise<Buffer>;
  delete(storageKey: string): Promise<void>;
}

export interface StorageRootValidationOptions {
  /**
   * Optional override for tests. When omitted, walks upward from this module's location
   * (never relying on `process.cwd()` alone) to detect the FlowForge monorepo root marker.
   * Returns `null` in deployed containers where no source repository marker exists.
   */
  readonly forbiddenRepoRoot?: string | null;
}

/**
 * Walks upward from `startDir` (default: module directory) looking for `pnpm-workspace.yaml`.
 * Returns the canonical repository root path when found, or `null` when unavailable (e.g. container image).
 */
export function detectSourceRepositoryRoot(startDir?: string): string | null {
  let current = resolve(startDir ?? dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 12; depth += 1) {
    const markerPath = resolve(current, WORKSPACE_ROOT_MARKER);
    if (existsSync(markerPath)) {
      try {
        return realpathSync(current);
      } catch {
        return current;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Returns true when `candidatePath` equals or resides inside `parentDir`,
 * using path-segment-aware containment validation so double-dot-prefixed
 * child directories (e.g. `..cache`) are properly classified as descendants
 * while actual parent traversal (`..`, `../sibling`) is rejected.
 */
export function isPathInsideDirectory(
  candidatePath: string,
  parentDir: string,
  options?: { readonly platform?: 'posix' | 'win32' },
): boolean {
  const useWin32 =
    (options?.platform ?? (process.platform === 'win32' ? 'win32' : 'posix')) === 'win32';
  const pathImpl = useWin32 ? win32 : posix;
  const normCandidate = pathImpl.resolve(candidatePath);
  const normParent = pathImpl.resolve(parentDir);
  const compareCandidate = useWin32 ? normCandidate.toLowerCase() : normCandidate;
  const compareParent = useWin32 ? normParent.toLowerCase() : normParent;
  const rel = pathImpl.relative(compareParent, compareCandidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
  );
}

export function validateStorageRootPath(
  rawRoot: string | undefined,
  options?: StorageRootValidationOptions,
): string {
  const trimmed = rawRoot?.trim() ?? '';
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new DocumentStorageError(
      'INVALID_STORAGE_ROOT',
      'FLOWFORGE_STORAGE_ROOT must be set to an absolute directory path (outside the repository when running from source).',
    );
  }
  const resolved = resolve(trimmed);
  const repoRoot =
    options?.forbiddenRepoRoot !== undefined
      ? options.forbiddenRepoRoot
      : detectSourceRepositoryRoot();

  if (repoRoot !== null && isPathInsideDirectory(resolved, repoRoot)) {
    throw new DocumentStorageError(
      'INVALID_STORAGE_ROOT',
      'FLOWFORGE_STORAGE_ROOT must be located outside the FlowForge repository directory.',
    );
  }

  // Canonicalize existing path if possible to catch symlinks pointing back inside the repository.
  if (repoRoot !== null && existsSync(resolved)) {
    try {
      const realCandidate = realpathSync(resolved);
      if (isPathInsideDirectory(realCandidate, repoRoot)) {
        throw new DocumentStorageError(
          'INVALID_STORAGE_ROOT',
          'FLOWFORGE_STORAGE_ROOT resolves inside the FlowForge repository directory.',
        );
      }
    } catch (error) {
      if (error instanceof DocumentStorageError) {
        throw error;
      }
    }
  }

  return resolved;
}

/**
 * Private local filesystem document store outside Git tracking.
 *
 * SECURITY BOUNDARIES:
 * - Generates random UUID storage keys independent of user-supplied filenames.
 * - Rejects traversal keys, symlinks, and root escapes via `realpath` + `lstat`.
 * - Rejects directories inside the detected source repository (lexical and canonical checks).
 * - Enforces byte bounds before disk writes and uses exclusive file creation (`wx`, mode `0600`).
 * - Note: POSIX mode bits are advisory on Windows; configure NTFS ACLs appropriately.
 * - Cleans up partial writes on error.
 */
export class LocalPrivateDocumentStorage implements DocumentStorage {
  public readonly rootDir: string;
  private readonly forbiddenRepoRoot: string | null;
  private resolvedRootCache: string | null = null;

  constructor(storageRoot: string, options?: StorageRootValidationOptions) {
    this.forbiddenRepoRoot =
      options?.forbiddenRepoRoot !== undefined
        ? options.forbiddenRepoRoot
        : detectSourceRepositoryRoot();
    this.rootDir = validateStorageRootPath(storageRoot, {
      forbiddenRepoRoot: this.forbiddenRepoRoot,
    });
  }

  public async ensureReady(): Promise<string> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new DocumentStorageError(
        'PATH_ESCAPE_DETECTED',
        'FLOWFORGE_STORAGE_ROOT must be a real directory, not a symlink or file.',
      );
    }
    const realRoot = await realpath(this.rootDir);
    if (
      this.forbiddenRepoRoot !== null &&
      isPathInsideDirectory(realRoot, this.forbiddenRepoRoot)
    ) {
      throw new DocumentStorageError(
        'PATH_ESCAPE_DETECTED',
        'FLOWFORGE_STORAGE_ROOT resolves inside the FlowForge repository directory.',
      );
    }
    this.resolvedRootCache = realRoot;
    return this.resolvedRootCache;
  }

  public async put(
    bytes: Uint8Array,
    options?: { readonly maxBytes?: number },
  ): Promise<StoredDocumentArtifact> {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
    if (bytes.byteLength <= 0) {
      throw new DocumentStorageError('EMPTY_FILE', 'Uploaded file must not be empty.');
    }
    if (bytes.byteLength > maxBytes) {
      throw new DocumentStorageError(
        'FILE_TOO_LARGE',
        `Uploaded file exceeds maximum allowed size of ${maxBytes} bytes.`,
      );
    }

    const storageKey = `${randomUUID()}.bin`;
    const targetPath = await this.resolveSafeFilePath(storageKey);
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    try {
      await writeFile(targetPath, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      await unlink(targetPath).catch(() => undefined);
      throw new DocumentStorageError(
        'STORAGE_IO_ERROR',
        'Failed to persist uploaded document to private storage.',
        { cause: error },
      );
    }

    return {
      storageKey,
      fileSizeBytes: bytes.byteLength,
      sha256,
    };
  }

  public async get(storageKey: string): Promise<Buffer> {
    const targetPath = await this.resolveSafeFilePath(storageKey);
    try {
      const stat = await lstat(targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new DocumentStorageError(
          'PATH_ESCAPE_DETECTED',
          'Refusing to read non-regular or symlinked storage artifact.',
        );
      }
      return await readFile(targetPath);
    } catch (error) {
      if (error instanceof DocumentStorageError) {
        throw error;
      }
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        throw new DocumentStorageError(
          'STORAGE_FILE_NOT_FOUND',
          'Stored document artifact was not found.',
          { cause: error },
        );
      }
      throw new DocumentStorageError(
        'STORAGE_IO_ERROR',
        'Failed to read document artifact from private storage.',
        { cause: error },
      );
    }
  }

  public async delete(storageKey: string): Promise<void> {
    const targetPath = await this.resolveSafeFilePath(storageKey);
    try {
      const stat = await lstat(targetPath);
      if (stat.isSymbolicLink()) {
        throw new DocumentStorageError(
          'PATH_ESCAPE_DETECTED',
          'Refusing to delete symlinked path inside storage root.',
        );
      }
      await unlink(targetPath);
    } catch (error) {
      if (error instanceof DocumentStorageError) {
        throw error;
      }
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return;
      }
      throw new DocumentStorageError(
        'STORAGE_IO_ERROR',
        'Failed to delete document artifact from private storage.',
        { cause: error },
      );
    }
  }

  private async resolveSafeFilePath(storageKey: string): Promise<string> {
    if (typeof storageKey !== 'string' || !STORAGE_KEY_PATTERN.test(storageKey)) {
      throw new DocumentStorageError(
        'INVALID_STORAGE_KEY',
        'Document storage key failed safety pattern validation.',
      );
    }

    const baseRoot = this.resolvedRootCache ?? (await this.ensureReady());
    const candidate = resolve(baseRoot, storageKey);
    const rel = relative(baseRoot, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel !== storageKey) {
      throw new DocumentStorageError(
        'PATH_ESCAPE_DETECTED',
        'Resolved storage path escaped FLOWFORGE_STORAGE_ROOT.',
      );
    }
    return candidate;
  }
}
