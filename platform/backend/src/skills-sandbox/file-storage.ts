import { randomUUID } from "node:crypto";
import { type Dirent, constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import config from "@/config";
import type { StoredBlobRow } from "@/types";
import { resolveWithinRoot, safeSegment, UnsafePathError } from "./file-path";

/** Where a new file's bytes were persisted. */
interface StoredBlob {
  provider: "db" | "filesystem";
  /** Relative path under the storage root (filesystem); null for `db`. */
  objectKey: string | null;
  /** The bytes themselves (`db`); null when stored externally. */
  dbData: Buffer | null;
}

/**
 * Byte storage for persistent files and sandbox uploads. Two co-equal
 * implementations — Postgres `bytea` (`db`) and a mounted filesystem
 * (`filesystem`). `getFileBytesStorage()` returns a router: `put` uses the
 * configured provider for new writes, while `get`/`delete` dispatch per row on
 * its `storage_provider`, so a deployment can freely hold a mix.
 */
interface FileBytesStorage {
  put(params: {
    /** Owner folder segment (`<email>` or `<project_name>`); `db` ignores it. */
    folder: string;
    filename: string;
    data: Buffer;
  }): Promise<StoredBlob>;
  get(row: StoredBlobRow): Promise<Buffer>;
  delete(blob: { provider: string; objectKey: string | null }): Promise<void>;
  /**
   * Top-level files physically present in an owner folder (the disk overlay).
   * `db` returns `[]`; `filesystem` reads the directory, skipping subdirs and
   * symlinks. Used to surface files dropped in by hand (no DB row).
   */
  listDiskEntries(folder: string): Promise<DiskEntry[]>;
  /** Read a disk-only file by relative path. `db` → FileBytesMissingError. */
  getByPath(relPath: string): Promise<Buffer>;
  /** Delete a disk-only file by relative path. `db` → no-op. */
  deleteByPath(relPath: string): Promise<void>;
}

/** A file discovered on disk with no `files` row behind it. */
type DiskEntry = { relPath: string; sizeBytes: number; mtime: Date };

export class FileBytesMissingError extends Error {}

/** A different file already occupies the target path (exclusive create lost). */
export class FilePathConflictError extends Error {
  constructor(objectKey: string) {
    super(`a file already exists at ${objectKey}`);
    this.name = "FilePathConflictError";
  }
}

/**
 * Filename a stored file is addressed by: the caller-provided original name
 * when present, else the basename of its container path.
 */
export function storageFilename(params: {
  originalName: string | null;
  path: string;
}): string {
  if (params.originalName) return params.originalName;
  const basename = params.path.split("/").filter(Boolean).pop();
  return basename || "file";
}

export function getFileBytesStorage(): FileBytesStorage {
  return router;
}

// === internal ===

class DbFileBytesStorage implements FileBytesStorage {
  async put(
    params: Parameters<FileBytesStorage["put"]>[0],
  ): Promise<StoredBlob> {
    return { provider: "db", objectKey: null, dbData: params.data };
  }

  async get(row: StoredBlobRow): Promise<Buffer> {
    if (row.data == null) throw new FileBytesMissingError(row.id);
    // pg returns bytea as Buffer; PGlite returns Uint8Array.
    return Buffer.isBuffer(row.data)
      ? row.data
      : Buffer.from(row.data as unknown as Uint8Array);
  }

  async delete(): Promise<void> {
    // db bytes die with the row via the DELETE itself.
  }

  // The db backend has no disk overlay.
  async listDiskEntries(): Promise<DiskEntry[]> {
    return [];
  }

  async getByPath(relPath: string): Promise<Buffer> {
    throw new FileBytesMissingError(relPath);
  }

  async deleteByPath(): Promise<void> {}
}

/**
 * Bytes on a mounted filesystem, laid out `<root>/<folder>/<filename>`. Writes
 * are atomic and exclusive (temp file + `link`), reads refuse symlinks
 * (`O_NOFOLLOW`), and every path is confined to the root.
 *
 * @public — constructed directly in tests against a temp root.
 */
export class FilesystemBytesStorage implements FileBytesStorage {
  constructor(private readonly getRoot: () => string) {}

  async put(
    params: Parameters<FileBytesStorage["put"]>[0],
  ): Promise<StoredBlob> {
    const root = this.getRoot();
    const folder = safeSegment(params.folder);
    const filename = safeSegment(params.filename);
    const objectKey = `${folder}/${filename}`;
    const finalPath = resolveWithinRoot(root, folder, filename);
    const dir = path.dirname(finalPath);
    await fs.mkdir(dir, { recursive: true });
    // the owner folder itself must not be a symlink escaping the root.
    await this.assertRealWithinRoot(root, dir);

    // write fully to a temp file, then publish atomically + exclusively: link
    // fails with EEXIST if the destination is taken, so we never overwrite a
    // row-backed or hand-dropped file.
    const tmpPath = `${finalPath}.${randomUUID()}.tmp`;
    const handle = await fs.open(tmpPath, "wx");
    try {
      await handle.writeFile(params.data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(tmpPath, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new FilePathConflictError(objectKey);
      }
      throw error;
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
    return { provider: "filesystem", objectKey, dbData: null };
  }

  async get(row: StoredBlobRow): Promise<Buffer> {
    if (!row.objectKey) throw new FileBytesMissingError(row.id);
    const root = this.getRoot();
    const full = resolveWithinRoot(root, ...row.objectKey.split("/"));
    // a symlinked parent dir (or file) must not resolve outside the root.
    await this.assertRealWithinRoot(root, full);
    try {
      const handle = await fs.open(
        full,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
      );
      try {
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP") {
        throw new FileBytesMissingError(row.id);
      }
      throw error;
    }
  }

  async delete(blob: {
    provider: string;
    objectKey: string | null;
  }): Promise<void> {
    if (!blob.objectKey) return;
    const root = this.getRoot();
    const full = resolveWithinRoot(root, ...blob.objectKey.split("/"));
    await this.assertRealWithinRoot(root, path.dirname(full));
    await fs.unlink(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    // best-effort: drop the owner folder once its last file is gone.
    await fs.rmdir(path.dirname(full)).catch(() => {});
  }

  async listDiskEntries(folder: string): Promise<DiskEntry[]> {
    const root = this.getRoot();
    let safeFolder: string;
    try {
      safeFolder = safeSegment(folder);
    } catch {
      return [];
    }
    const dir = resolveWithinRoot(root, safeFolder);
    try {
      await this.assertRealWithinRoot(root, dir);
    } catch {
      // a symlinked folder escaping the root surfaces nothing, never throws.
      return [];
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    // keep only addressable, top-level regular files, then stat them in parallel.
    const names = entries
      .filter((entry) => entry.isFile()) // skips subdirectories and symlinks
      .map((entry) => entry.name)
      .filter((name) => {
        try {
          // un-addressable (control chars) or trimmed names can't round-trip.
          return safeSegment(name) === name;
        } catch {
          return false;
        }
      });
    const stats = await Promise.all(
      names.map((name) => fs.lstat(path.join(dir, name))),
    );
    return names.map((name, i) => ({
      relPath: `${safeFolder}/${name}`,
      sizeBytes: stats[i].size,
      mtime: stats[i].mtime,
    }));
  }

  async getByPath(relPath: string): Promise<Buffer> {
    const root = this.getRoot();
    const full = resolveWithinRoot(root, ...relPath.split("/"));
    await this.assertRealWithinRoot(root, full);
    try {
      const handle = await fs.open(
        full,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
      );
      try {
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP") {
        throw new FileBytesMissingError(relPath);
      }
      throw error;
    }
  }

  async deleteByPath(relPath: string): Promise<void> {
    const root = this.getRoot();
    const full = resolveWithinRoot(root, ...relPath.split("/"));
    await this.assertRealWithinRoot(root, path.dirname(full));
    await fs.unlink(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await fs.rmdir(path.dirname(full)).catch(() => {});
  }

  /**
   * Defend against a symlinked owner folder: resolve symlinks in `target` and
   * confirm the real path is still within the real root. A non-existent target
   * is fine (the lexical guard already ran; the op itself handles ENOENT). This
   * closes static-symlink escapes; a concurrent swap (TOCTOU) is out of scope.
   */
  private async assertRealWithinRoot(
    root: string,
    target: string,
  ): Promise<void> {
    const realRoot = await fs.realpath(root);
    let real: string;
    try {
      real = await fs.realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new UnsafePathError("resolved path escapes the storage root");
    }
  }
}

const dbProvider = new DbFileBytesStorage();
const filesystemProvider = new FilesystemBytesStorage(
  () => config.fileStorage.filesystemRoot,
);

const router: FileBytesStorage = {
  put: (params) => activeProvider().put(params),
  get: (row) => providerFor(row.storageProvider).get(row),
  delete: (blob) => providerFor(blob.provider).delete(blob),
  // disk overlay is a property of the active backend, not a stored row.
  listDiskEntries: (folder) => activeProvider().listDiskEntries(folder),
  getByPath: (relPath) => activeProvider().getByPath(relPath),
  deleteByPath: (relPath) => activeProvider().deleteByPath(relPath),
};

/** Provider for new writes — the configured one. */
function activeProvider(): FileBytesStorage {
  return config.fileStorage.provider === "filesystem"
    ? filesystemProvider
    : dbProvider;
}

/** Provider a stored row/blob lives in — dispatched per row, not by config. */
function providerFor(provider: string | null | undefined): FileBytesStorage {
  return provider === "filesystem" ? filesystemProvider : dbProvider;
}
