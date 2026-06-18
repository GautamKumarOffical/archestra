import config from "@/config";
import {
  FileModel,
  FileNameExistsError,
  ProjectModel,
  ProjectShareModel,
  UserModel,
} from "@/models";
import type {
  PersistedFile,
  SandboxArtifactRow,
  SandboxFileListItem,
} from "@/types";
import { safeSegment, UnsafePathError } from "./file-path";
import {
  FileBytesMissingError,
  FilePathConflictError,
  getFileBytesStorage,
} from "./file-storage";
import { mimeFromExtension, resolveArtifactMime } from "./mime-sniff";

/** Which files a `search` lists — a single owner folder. */
type FileSearchScope =
  | { kind: "personal" }
  | { kind: "project"; projectId: string; projectName: string | null };

/** A file resolved for read: bytes + display metadata. `id` is null for disk-only. */
type ResolvedFile = {
  id: string | null;
  filename: string;
  mimeType: string;
  data: Buffer;
};

type ResolvedMyFile = { data: Buffer; mimeType: string; originalName: string };
type MyFileResolutionError = {
  error: "not_found" | "ambiguous" | "missing_bytes" | "outside_project";
};

/**
 * The single entry point for persistent "My Files" access: `put`/`get`/`delete`
 * for bytes, `search` for an owner folder (personal or project), and `list` for a
 * conversation. Under the filesystem provider, `search`/`get`/`delete` also cover
 * files dropped into the folder by hand (no DB row), addressed by an `fd_` ref
 * with folder-derived access. Byte I/O goes through the `FileBytesStorage` seam;
 * rows go through `FileModel`. Consumers call this — never `FileModel` directly.
 */
class FileStore {
  /**
   * Persist bytes then insert the row, rolling the bytes back if the insert
   * fails. A duplicate name in scope — from the partial unique index or the
   * filesystem's exclusive create — surfaces as {@link FileNameExistsError}.
   */
  async put(params: {
    organizationId: string;
    userId: string;
    projectId: string | null;
    conversationId: string | null;
    sandboxId?: string | null;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    data: Buffer;
  }): Promise<PersistedFile> {
    const folder = await this.resolveFolder(params);
    let stored: Awaited<
      ReturnType<ReturnType<typeof getFileBytesStorage>["put"]>
    >;
    try {
      stored = await getFileBytesStorage().put({
        folder,
        filename: params.filename,
        data: params.data,
      });
    } catch (error) {
      if (error instanceof FilePathConflictError) {
        throw new FileNameExistsError(params.filename);
      }
      throw error;
    }
    try {
      return await FileModel.insertRow({
        organizationId: params.organizationId,
        userId: params.userId,
        projectId: params.projectId,
        conversationId: params.conversationId,
        sandboxId: params.sandboxId ?? null,
        filename: params.filename,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
        storageProvider: stored.provider,
        data: stored.dbData,
        objectKey: stored.objectKey,
      });
    } catch (error) {
      await getFileBytesStorage()
        .delete(stored)
        .catch(() => {});
      throw error;
    }
  }

  /**
   * Fetch a file the caller may access plus its bytes. `ref` is a UUID (a row) or
   * an `fd_` disk ref (a hand-dropped file, access derived from its folder).
   * Returns null for "not found" AND "not yours" alike (so 404s can't probe);
   * throws {@link FileBytesMissingError} when the bytes are gone.
   */
  async get(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<ResolvedFile | null> {
    const disk = parseDiskRef(params.ref);
    if (disk) {
      if (!(await this.canAccessFolder({ folder: disk.folder, ...params }))) {
        return null;
      }
      let data: Buffer;
      try {
        data = await getFileBytesStorage().getByPath(disk.relPath);
      } catch (error) {
        // a symlink escaping the root reads as "not found", not a 500 — the
        // blocked path must be indistinguishable from an absent file.
        if (error instanceof UnsafePathError) return null;
        throw error;
      }
      return {
        id: null,
        filename: disk.filename,
        mimeType: resolveArtifactMime({
          buffer: data,
          claimed: mimeFromExtension(disk.filename),
        }),
        data,
      };
    }
    const file = await this.authorizedFile(params);
    if (!file) return null;
    const data = await getFileBytesStorage().get(file);
    return {
      id: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      data,
    };
  }

  /** Delete a file (row first, then its bytes) the caller may access. */
  async delete(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
    const disk = parseDiskRef(params.ref);
    if (disk) {
      if (!(await this.canAccessFolder({ folder: disk.folder, ...params }))) {
        return false;
      }
      await getFileBytesStorage()
        .deleteByPath(disk.relPath)
        .catch(() => {});
      return true;
    }
    const file = await this.authorizedFile(params);
    if (!file) return false;
    await FileModel.deleteById(file.id);
    await getFileBytesStorage()
      .delete({ provider: file.storageProvider, objectKey: file.objectKey })
      .catch(() => {});
    return true;
  }

  /**
   * Delete the stored bytes of every file in a project. Deleting the project row
   * cascade-deletes the `files` rows, but externally-stored bytes (filesystem)
   * live outside Postgres, so the caller must purge them around the delete. db
   * rows are a no-op (their bytes die with the row). Best-effort per file.
   */
  async purgeProjectBytes(params: {
    organizationId: string;
    projectId: string;
  }): Promise<void> {
    const rows = await FileModel.listByProject(params);
    await Promise.all(
      rows.map((row) =>
        getFileBytesStorage()
          .delete({ provider: row.storageProvider, objectKey: row.objectKey })
          .catch(() => {}),
      ),
    );
  }

  /**
   * List one owner folder (personal or project), optionally filtered by name.
   * Under the filesystem provider the DB rows are merged with files present on
   * disk but not in the table (hand-dropped), deduped by object key.
   */
  async search(params: {
    organizationId: string;
    userId: string;
    scope: FileSearchScope;
    query?: string;
  }): Promise<SandboxFileListItem[]> {
    const { scope } = params;
    const rows =
      scope.kind === "project"
        ? await FileModel.listByProject({
            organizationId: params.organizationId,
            projectId: scope.projectId,
          })
        : await FileModel.listForUser({
            organizationId: params.organizationId,
            userId: params.userId,
          });
    const projectName = scope.kind === "project" ? scope.projectName : null;
    const projectId = scope.kind === "project" ? scope.projectId : null;
    const query = params.query?.toLowerCase() ?? null;
    const items = rows
      .filter((r) => !query || r.filename.toLowerCase().includes(query))
      .map((r) => toListItem(r, projectName));

    const folder = await this.overlayFolder(scope, params.userId);
    if (folder) {
      const known = new Set<string>();
      for (const r of rows) if (r.objectKey) known.add(r.objectKey);
      for (const entry of await getFileBytesStorage().listDiskEntries(folder)) {
        if (known.has(entry.relPath)) continue;
        const filename = entry.relPath.split("/")[1] ?? entry.relPath;
        if (query && !filename.toLowerCase().includes(query)) continue;
        items.push({
          id: null,
          downloadRef: encodeDiskRef(entry.relPath),
          filename,
          mimeType: mimeFromExtension(filename),
          sizeBytes: entry.sizeBytes,
          createdAt: entry.mtime,
          downloadable: true,
          projectId,
          projectName,
        });
      }
    }
    return items;
  }

  /**
   * List the files of one conversation. `authorUserId` set → only that author's
   * files (newest first); omitted → every author's files (oldest first, the chat
   * Files panel's "generated" section). DB-only: a conversation is a row concept.
   */
  async list(params: {
    organizationId: string;
    conversationId: string;
    authorUserId?: string;
  }): Promise<SandboxFileListItem[]> {
    if (params.authorUserId) {
      const rows = await FileModel.listByConversation({
        organizationId: params.organizationId,
        userId: params.authorUserId,
        conversationId: params.conversationId,
      });
      return rows.map((r) => toListItem(r, null));
    }
    const meta = await FileModel.listMetadataByConversationId({
      conversationId: params.conversationId,
      organizationId: params.organizationId,
    });
    return meta.map((m) => ({
      id: m.id,
      downloadRef: m.id,
      filename: m.filename,
      mimeType: m.mimeType,
      sizeBytes: m.sizeBytes,
      createdAt: m.createdAt,
      downloadable: true,
      projectId: null,
      projectName: null,
    }));
  }

  /**
   * Resolve a `my_file` upload source (by row id, or by `filename` within the
   * chat's flat scope) to its bytes. A duplicated filename is reported as
   * ambiguous rather than picking one silently. Under the filesystem provider a
   * hand-dropped file (no row) is matched by filename too.
   */
  async resolveMyFileSource(params: {
    organizationId: string;
    userId: string;
    id?: string;
    filename?: string;
    scope?: { projectId: string } | null;
  }): Promise<ResolvedMyFile | MyFileResolutionError> {
    const scope = params.scope ?? null;

    if (params.id) {
      const file = await FileModel.findById(params.id);
      if (!file || file.organizationId !== params.organizationId) {
        return { error: "not_found" };
      }
      if (scope) {
        if (file.projectId !== scope.projectId)
          return { error: "outside_project" };
      } else if (file.userId !== params.userId || file.projectId != null) {
        return { error: "not_found" };
      }
      return this.readBytes(file);
    }

    const filename = params.filename ?? "";
    const candidates = scope
      ? await FileModel.listByProject({
          organizationId: params.organizationId,
          projectId: scope.projectId,
        })
      : await FileModel.listForUser({
          organizationId: params.organizationId,
          userId: params.userId,
        });
    const matches = candidates.filter((f) => f.filename === filename);
    if (matches.length > 1) return { error: "ambiguous" };
    if (matches.length === 1) {
      const file = await FileModel.findById(matches[0].id);
      if (!file) return { error: "not_found" };
      return this.readBytes(file);
    }
    // no row — a hand-dropped file may still satisfy it (filesystem provider).
    return this.resolveDiskFileByName({
      userId: params.userId,
      filename,
      scope,
    });
  }

  // === internal ===

  /** Owner folder for the disk overlay of a search scope; null when unavailable. */
  private async overlayFolder(
    scope: FileSearchScope,
    userId: string,
  ): Promise<string | null> {
    if (config.fileStorage.provider !== "filesystem") return null;
    if (scope.kind === "project") return scope.projectName;
    return UserModel.getEmailById(userId);
  }

  /** Disk-only by filename within the upload scope; not_found when none. */
  private async resolveDiskFileByName(params: {
    userId: string;
    filename: string;
    scope: { projectId: string } | null;
  }): Promise<ResolvedMyFile | MyFileResolutionError> {
    if (config.fileStorage.provider !== "filesystem") {
      return { error: "not_found" };
    }
    const folder = params.scope
      ? (await ProjectModel.findById(params.scope.projectId))?.name
      : await UserModel.getEmailById(params.userId);
    if (!folder) return { error: "not_found" };
    const entries = await getFileBytesStorage().listDiskEntries(folder);
    const match = entries.find(
      (e) => (e.relPath.split("/")[1] ?? "") === params.filename,
    );
    if (!match) return { error: "not_found" };
    try {
      const data = await getFileBytesStorage().getByPath(match.relPath);
      return {
        data,
        mimeType: resolveArtifactMime({
          buffer: data,
          claimed: mimeFromExtension(params.filename),
        }),
        originalName: params.filename,
      };
    } catch (error) {
      if (error instanceof FileBytesMissingError)
        return { error: "missing_bytes" };
      throw error;
    }
  }

  /** Can the caller reach an owner folder? Their own `<email>`, or a project they access. */
  private async canAccessFolder(params: {
    folder: string;
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
    const email = await UserModel.getEmailById(params.userId);
    if (email && safeFolderName(email) === params.folder) return true;
    const project = await ProjectModel.findByOrgAndName({
      organizationId: params.organizationId,
      name: params.folder,
    });
    if (!project) return false;
    return ProjectShareModel.userCanAccessProject({
      project,
      userId: params.userId,
      organizationId: params.organizationId,
    });
  }

  /**
   * Authorize a caller for a row and return it, else null. Read and delete share
   * the rule: the author for a personal file, or anyone with access to the owning
   * project for a project file.
   */
  private async authorizedFile(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<PersistedFile | null> {
    // a non-UUID ref is never a row id (and would error the uuid column query).
    if (!UUID_RE.test(params.ref)) return null;
    const file = await FileModel.findById(params.ref);
    if (!file || file.organizationId !== params.organizationId) return null;
    if (file.projectId) {
      const project = await ProjectModel.findById(file.projectId);
      if (!project) return null;
      const canAccess = await ProjectShareModel.userCanAccessProject({
        project,
        userId: params.userId,
        organizationId: params.organizationId,
      });
      return canAccess ? file : null;
    }
    return file.userId === params.userId ? file : null;
  }

  /** The owner folder a new file's bytes go under; "" under the db provider. */
  private async resolveFolder(params: {
    organizationId: string;
    userId: string;
    projectId: string | null;
  }): Promise<string> {
    if (config.fileStorage.provider !== "filesystem") return "";
    if (params.projectId) {
      const project = await ProjectModel.findById(params.projectId);
      if (!project) {
        throw new Error(`project ${params.projectId} not found for file write`);
      }
      return project.name;
    }
    const email = await UserModel.getEmailById(params.userId);
    if (!email) {
      throw new Error(`user ${params.userId} has no email for file write`);
    }
    return email;
  }

  private async readBytes(
    file: PersistedFile,
  ): Promise<ResolvedMyFile | MyFileResolutionError> {
    try {
      return {
        data: await getFileBytesStorage().get(file),
        mimeType: file.mimeType,
        originalName: file.filename,
      };
    } catch (error) {
      if (error instanceof FileBytesMissingError)
        return { error: "missing_bytes" };
      throw error;
    }
  }
}

export const fileStore = new FileStore();

// === internal ===

const DISK_REF_PREFIX = "fd_";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toListItem(
  row: SandboxArtifactRow,
  projectName: string | null,
): SandboxFileListItem {
  return {
    id: row.id,
    downloadRef: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    downloadable: true,
    projectId: row.projectId,
    projectName,
  };
}

/** Opaque download handle for a disk-only file: `fd_` + base64url of its rel path. */
function encodeDiskRef(relPath: string): string {
  return DISK_REF_PREFIX + Buffer.from(relPath, "utf8").toString("base64url");
}

/**
 * Decode + validate a disk ref into its `<folder>/<filename>` parts (top-level
 * only, each a safe segment). Returns null for a non-disk ref or anything that
 * fails validation — callers treat null as "not a disk ref".
 */
function parseDiskRef(
  ref: string,
): { folder: string; filename: string; relPath: string } | null {
  if (!ref.startsWith(DISK_REF_PREFIX)) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(
      ref.slice(DISK_REF_PREFIX.length),
      "base64url",
    ).toString("utf8");
  } catch {
    return null;
  }
  const parts = decoded.split("/");
  if (parts.length !== 2) return null; // top-level files only
  try {
    const folder = safeSegment(parts[0]);
    const filename = safeSegment(parts[1]);
    if (folder !== parts[0] || filename !== parts[1]) return null;
    return { folder, filename, relPath: `${folder}/${filename}` };
  } catch {
    return null;
  }
}

/** safeSegment that yields null instead of throwing (for email→folder compare). */
function safeFolderName(name: string): string | null {
  try {
    return safeSegment(name);
  } catch {
    return null;
  }
}
