import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deriveDisplayName,
  detectSourceRepositoryRoot,
  DocumentStorageError,
  isPathInsideDirectory,
  LocalPrivateDocumentStorage,
  sanitizeDisplayFilename,
  validateDocumentUploadBytes,
  validateStorageRootPath,
  ValidationFailedError,
} from '../src/index.js';

describe('@flowforge/database - Document Storage & Upload File Validation', () => {
  let rootDir: string;
  let outsideDir: string;
  let storage: LocalPrivateDocumentStorage;

  beforeAll(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'flowforge-doc-storage-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'flowforge-doc-outside-'));
    storage = new LocalPrivateDocumentStorage(rootDir);
    await storage.ensureReady();
  });

  afterAll(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  describe('validateStorageRootPath', () => {
    it('rejects empty, relative, null-byte, and inside-repository paths', () => {
      expect(() => validateStorageRootPath(undefined)).toThrow(DocumentStorageError);
      expect(() => validateStorageRootPath('')).toThrow(DocumentStorageError);
      expect(() => validateStorageRootPath('relative/path')).toThrow(DocumentStorageError);
      expect(() => validateStorageRootPath(`${rootDir}\0bad`)).toThrow(DocumentStorageError);

      const detectedRepo = detectSourceRepositoryRoot();
      expect(detectedRepo).not.toBeNull();
      expect(() => validateStorageRootPath(detectedRepo!)).toThrow(DocumentStorageError);
      expect(() => validateStorageRootPath(join(detectedRepo!, 'tmp-docs'))).toThrow(
        DocumentStorageError,
      );

      // Returns null when no monorepo marker exists (standalone container simulation).
      expect(detectSourceRepositoryRoot(outsideDir)).toBeNull();
      expect(validateStorageRootPath(rootDir, { forbiddenRepoRoot: null })).toBe(rootDir);
      expect(() =>
        validateStorageRootPath(join(outsideDir, 'nested'), { forbiddenRepoRoot: outsideDir }),
      ).toThrow(DocumentStorageError);
    });

    it('performs segment-aware containment checks including ..-prefixed child dirs, parent, siblings, symlinks, and Windows paths (R7)', async () => {
      // POSIX-style checks
      expect(isPathInsideDirectory('/repo', '/repo', { platform: 'posix' })).toBe(true);
      expect(isPathInsideDirectory('/repo/tmp/docs', '/repo', { platform: 'posix' })).toBe(true);
      expect(isPathInsideDirectory('/repo/..cache', '/repo', { platform: 'posix' })).toBe(true);
      expect(isPathInsideDirectory('/repo/..docs/nested', '/repo', { platform: 'posix' })).toBe(
        true,
      );
      expect(isPathInsideDirectory('/repo/..', '/repo', { platform: 'posix' })).toBe(false);
      expect(isPathInsideDirectory('/', '/repo', { platform: 'posix' })).toBe(false);
      expect(isPathInsideDirectory('/repo-sibling', '/repo', { platform: 'posix' })).toBe(false);
      expect(isPathInsideDirectory('/repo-storage/docs', '/repo', { platform: 'posix' })).toBe(
        false,
      );

      // Windows-style checks (case-insensitive, backslash separator, drive letters)
      expect(isPathInsideDirectory('C:\\FlowForge', 'c:\\flowforge', { platform: 'win32' })).toBe(
        true,
      );
      expect(
        isPathInsideDirectory('C:\\FlowForge\\sub\\docs', 'C:\\FlowForge', { platform: 'win32' }),
      ).toBe(true);
      expect(
        isPathInsideDirectory('C:\\FlowForge\\..cache', 'C:\\FlowForge', { platform: 'win32' }),
      ).toBe(true);
      expect(
        isPathInsideDirectory('C:\\FlowForge\\..', 'C:\\FlowForge', { platform: 'win32' }),
      ).toBe(false);
      expect(
        isPathInsideDirectory('C:\\FlowForge-storage', 'C:\\FlowForge', { platform: 'win32' }),
      ).toBe(false);
      expect(
        isPathInsideDirectory('D:\\FlowForge\\docs', 'C:\\FlowForge', { platform: 'win32' }),
      ).toBe(false);

      // Double-dot-prefixed directory inside forbidden repo root rejected by validateStorageRootPath
      expect(() =>
        validateStorageRootPath(join(outsideDir, '..cache'), { forbiddenRepoRoot: outsideDir }),
      ).toThrow(DocumentStorageError);

      // Canonical symlink pointing inside forbidden repo root is rejected when OS allows symlinks
      const linkToRepo = join(rootDir, 'symlink-to-repo');
      let canSymlink = true;
      try {
        await symlink(outsideDir, linkToRepo, 'dir');
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'EPERM' || code === 'EACCES') {
          canSymlink = false;
        } else {
          throw err;
        }
      }
      if (canSymlink) {
        try {
          expect(() =>
            validateStorageRootPath(linkToRepo, { forbiddenRepoRoot: outsideDir }),
          ).toThrow(DocumentStorageError);
        } finally {
          await rm(linkToRepo, { force: true });
        }
      }
    });
  });

  describe('LocalPrivateDocumentStorage', () => {
    it('stores artifacts under random UUID keys with exact SHA-256 and supports get/delete', async () => {
      const payload = Buffer.from('# FlowForge Notes\nVector indexing test.', 'utf8');
      const expectedSha = createHash('sha256').update(payload).digest('hex');

      const stored = await storage.put(payload);
      expect(stored.storageKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/,
      );
      expect(stored.fileSizeBytes).toBe(payload.byteLength);
      expect(stored.sha256).toBe(expectedSha);

      const loaded = await storage.get(stored.storageKey);
      expect(loaded.equals(payload)).toBe(true);

      await storage.delete(stored.storageKey);
      await expect(storage.get(stored.storageKey)).rejects.toMatchObject({
        code: 'STORAGE_FILE_NOT_FOUND',
      });

      // Deleting an already-missing valid key is a safe no-op for compensating cleanup.
      await expect(storage.delete(stored.storageKey)).resolves.toBeUndefined();
    });

    it('rejects empty and oversized uploads without leaving files on disk', async () => {
      const before = await readdir(rootDir);
      await expect(storage.put(Buffer.alloc(0))).rejects.toMatchObject({ code: 'EMPTY_FILE' });
      await expect(storage.put(Buffer.from('123456'), { maxBytes: 4 })).rejects.toMatchObject({
        code: 'FILE_TOO_LARGE',
      });
      const after = await readdir(rootDir);
      expect(after).toEqual(before);
    });

    it('rejects traversal keys and non-UUID keys before filesystem access', async () => {
      await expect(storage.get('../secret.txt')).rejects.toMatchObject({
        code: 'INVALID_STORAGE_KEY',
      });
      await expect(storage.get('..\\secret.txt')).rejects.toMatchObject({
        code: 'INVALID_STORAGE_KEY',
      });
      await expect(storage.get('arbitrary-name.pdf')).rejects.toMatchObject({
        code: 'INVALID_STORAGE_KEY',
      });
      await expect(storage.delete('../secret.txt')).rejects.toMatchObject({
        code: 'INVALID_STORAGE_KEY',
      });
    });

    it('rejects symlinked storage roots and symlinked artifact files when OS permits symlinks', async () => {
      const outsideFile = join(outsideDir, 'outside.txt');
      await writeFile(outsideFile, 'secret', 'utf8');
      const fakeKey = '11111111-1111-1111-1111-111111111111.bin';
      const symlinkFilePath = join(rootDir, fakeKey);
      const symlinkRootPath = join(outsideDir, 'linked-root');

      let symlinksSupported = true;
      try {
        await symlink(outsideFile, symlinkFilePath, 'file');
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'EPERM' || code === 'EACCES') {
          symlinksSupported = false;
        } else {
          throw err;
        }
      }

      if (symlinksSupported) {
        await expect(storage.get(fakeKey)).rejects.toMatchObject({
          code: 'PATH_ESCAPE_DETECTED',
        });
        await expect(storage.delete(fakeKey)).rejects.toMatchObject({
          code: 'PATH_ESCAPE_DETECTED',
        });

        try {
          await symlink(rootDir, symlinkRootPath, 'dir');
          const badRootStorage = new LocalPrivateDocumentStorage(symlinkRootPath);
          await expect(badRootStorage.ensureReady()).rejects.toMatchObject({
            code: 'PATH_ESCAPE_DETECTED',
          });
        } finally {
          await rm(symlinkRootPath, { force: true });
        }
      }
    });
  });

  describe('sanitizeDisplayFilename and deriveDisplayName', () => {
    it('strips paths, control characters, and dangerous characters from filenames', () => {
      expect(sanitizeDisplayFilename('../../etc/passwd')).toBe('passwd');
      expect(sanitizeDisplayFilename('C:\\Users\\demo\\notes\u0000:v1?.md')).toBe('notes_v1_.md');
      expect(sanitizeDisplayFilename('...')).toBe('document');
      expect(deriveDisplayName(undefined, 'handbook.md')).toBe('handbook');
      expect(deriveDisplayName('  My Handbook  ', 'handbook.md')).toBe('My Handbook');
      expect(() => deriveDisplayName('bad\0name', 'handbook.md')).toThrow(ValidationFailedError);
    });
  });

  describe('validateDocumentUploadBytes', () => {
    it('accepts valid PDF, TXT, and MD uploads', () => {
      const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii');
      expect(
        validateDocumentUploadBytes({
          originalFilename: 'spec.pdf',
          declaredMimeType: 'application/pdf',
          bytes: pdfBytes,
        }),
      ).toMatchObject({
        originalFilename: 'spec.pdf',
        displayName: 'spec',
        mimeType: 'application/pdf',
      });

      expect(
        validateDocumentUploadBytes({
          originalFilename: 'guide.txt',
          declaredMimeType: 'text/plain; charset=utf-8',
          bytes: Buffer.from('Plain text content', 'utf8'),
        }).mimeType,
      ).toBe('text/plain');

      expect(
        validateDocumentUploadBytes({
          originalFilename: 'readme.md',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('# Heading\nMarkdown body', 'utf8'),
        }).mimeType,
      ).toBe('text/markdown');
    });

    it('rejects unsupported extensions, mismatched MIME types, fake PDFs, executables, archives, invalid UTF-8, null bytes, empty, and oversized files', () => {
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'script.sh',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('#!/bin/sh\necho hi', 'utf8'),
        }),
      ).toThrow(ValidationFailedError);

      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'notes.txt',
          declaredMimeType: 'application/pdf',
          bytes: Buffer.from('not pdf', 'utf8'),
        }),
      ).toThrow(ValidationFailedError);

      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'fake.pdf',
          declaredMimeType: 'application/pdf',
          bytes: Buffer.from('not really a pdf', 'utf8'),
        }),
      ).toThrow(ValidationFailedError);

      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'sneaky.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('%PDF-1.7\nhello', 'ascii'),
        }),
      ).toThrow(ValidationFailedError);

      // PE executable (MZ)
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'app.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('MZ\x90\x00test', 'latin1'),
        }),
      ).toThrow(ValidationFailedError);

      // ELF executable
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'bin.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]),
        }),
      ).toThrow(ValidationFailedError);

      // ZIP archive
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'archive.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
        }),
      ).toThrow(ValidationFailedError);

      // Invalid UTF-8 bytes
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'bad.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from([0xff, 0xfe, 0xfd]),
        }),
      ).toThrow(ValidationFailedError);

      // NUL byte inside valid UTF-8
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'nul.md',
          declaredMimeType: 'text/markdown',
          bytes: Buffer.from('hello\0world', 'utf8'),
        }),
      ).toThrow(ValidationFailedError);

      // Whitespace-only text
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'blank.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('   \n\t  ', 'utf8'),
        }),
      ).toThrow(ValidationFailedError);

      // Oversized
      expect(() =>
        validateDocumentUploadBytes({
          originalFilename: 'big.txt',
          declaredMimeType: 'text/plain',
          bytes: Buffer.from('abcdefg', 'utf8'),
          maxBytes: 4,
        }),
      ).toThrow(ValidationFailedError);
    });
  });
});
