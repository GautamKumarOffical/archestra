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
import {
  FileBytesMissingError,
  FilePathConflictError,
  getFileBytesStorage,
} from "./file-storage";

/** Which files a `search` lists — a single owner folder. */
type FileSearchScope =
  | { kind: "personal" }
  | { kind: "project"; projectId: string; projectName: string | null };

type ResolvedMyFile = { data: Buffer; mimeType: string; originalName: string };
type MyFileResolutionError = {
  error: "not_found" | "ambiguous" | "missing_bytes" | "outside_project";
};

/**
 * The single entry point for persistent "My Files" access: `put`/`get`/`delete`
 * for bytes, `search` for an owner folder (personal or project), and `list` for a
 * conversation. Byte I/O goes through the `FileBytesStorage` seam; rows go through
 * `FileModel`. Consumers (search_files, My Files, the artifact routes, the chat
 * Files panel, upload) call this — never `FileModel` directly.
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
   * Fetch a file the caller may access plus its bytes. Returns null for
   * "not found" AND "not yours" alike (so 404s can't probe ids); throws
   * {@link FileBytesMissingError} when the row exists but its bytes are gone.
   */
  async get(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<{ file: PersistedFile; data: Buffer } | null> {
    const file = await this.authorizedFile(params);
    if (!file) return null;
    const data = await getFileBytesStorage().get(file);
    return { file, data };
  }

  /** Delete a file (row first, then its bytes) the caller may access. */
  async delete(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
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

  /** List one owner folder (personal or project), optionally filtered by name. */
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
    const query = params.query?.toLowerCase() ?? null;
    return rows
      .filter((r) => !query || r.filename.toLowerCase().includes(query))
      .map((r) => toListItem(r, projectName));
  }

  /**
   * List the files of one conversation. `authorUserId` set → only that author's
   * files (newest first); omitted → every author's files (oldest first, the chat
   * Files panel's "generated" section).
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
   * ambiguous rather than picking one silently.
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
    if (matches.length === 0) return { error: "not_found" };
    if (matches.length > 1) return { error: "ambiguous" };

    const file = await FileModel.findById(matches[0].id);
    if (!file) return { error: "not_found" };
    return this.readBytes(file);
  }

  // === internal ===

  /**
   * Authorize a caller for a file and return its row, else null. Read and delete
   * share the rule: the author for a personal file, or anyone with access to the
   * owning project for a project file. (UUID refs only here; the disk-only `fd_`
   * ref is added with the disk overlay.)
   */
  private async authorizedFile(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<PersistedFile | null> {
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

function toListItem(
  row: SandboxArtifactRow,
  projectName: string | null,
): SandboxFileListItem {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    downloadable: true,
    projectId: row.projectId,
    projectName,
  };
}
