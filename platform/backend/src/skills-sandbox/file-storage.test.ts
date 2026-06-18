import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import config from "@/config";
import { describe, expect, test } from "@/test";
import type { StoredBlobRow } from "@/types";
import { UnsafePathError } from "./file-path";
import {
  FileBytesMissingError,
  FilePathConflictError,
  FilesystemBytesStorage,
  getFileBytesStorage,
  storageFilename,
} from "./file-storage";

describe("getFileBytesStorage (db provider)", () => {
  const storage = getFileBytesStorage();

  test("put echoes bytes back as dbData with no objectKey", async () => {
    const data = Buffer.from("hello sandbox");
    const stored = await storage.put({
      folder: "user@example.com",
      filename: "out.txt",
      data,
    });
    expect(stored.objectKey).toBeNull();
    expect(stored.dbData).toBe(data);
    expect(stored.provider).toBe("db");
  });

  test("get returns row bytes as a Buffer when pg returns Buffer", async () => {
    const bytes = await storage.get({
      data: Buffer.from("abc"),
    } as StoredBlobRow);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.toString()).toBe("abc");
  });

  test("get normalizes Uint8Array rows (PGlite) to Buffer", async () => {
    const bytes = await storage.get({
      data: new Uint8Array([0x61, 0x62, 0x63]),
    } as unknown as StoredBlobRow);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.toString()).toBe("abc");
  });

  test("get throws FileBytesMissingError when the row has no bytes", async () => {
    await expect(
      storage.get({ id: "x", data: null } as StoredBlobRow),
    ).rejects.toBeInstanceOf(FileBytesMissingError);
  });

  test("delete is a no-op for db blobs", async () => {
    await expect(
      storage.delete({ provider: "db", objectKey: null }),
    ).resolves.toBeUndefined();
  });
});

describe("FilesystemBytesStorage", () => {
  let root: string;
  let storage: FilesystemBytesStorage;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "fbs-"));
    storage = new FilesystemBytesStorage(() => root);
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function fsRow(objectKey: string): StoredBlobRow {
    return {
      id: "row",
      data: null,
      storageProvider: "filesystem",
      objectKey,
    };
  }

  test("put writes the bytes under <root>/<folder>/<filename> and round-trips", async () => {
    const stored = await storage.put({
      folder: "user@example.com",
      filename: "report.pdf",
      data: Buffer.from("pdf-bytes"),
    });
    expect(stored).toEqual({
      provider: "filesystem",
      objectKey: "user@example.com/report.pdf",
      dbData: null,
    });
    const onDisk = await fs.readFile(
      path.join(root, "user@example.com", "report.pdf"),
    );
    expect(onDisk.toString()).toBe("pdf-bytes");
    const got = await storage.get(fsRow(stored.objectKey as string));
    expect(got.toString()).toBe("pdf-bytes");
    // no temp files left behind
    const entries = await fs.readdir(path.join(root, "user@example.com"));
    expect(entries).toEqual(["report.pdf"]);
  });

  test("put refuses to overwrite an existing file (exclusive create)", async () => {
    await storage.put({
      folder: "proj",
      filename: "a.txt",
      data: Buffer.from("first"),
    });
    await expect(
      storage.put({
        folder: "proj",
        filename: "a.txt",
        data: Buffer.from("second"),
      }),
    ).rejects.toBeInstanceOf(FilePathConflictError);
    // the original bytes are intact
    const got = await storage.get(fsRow("proj/a.txt"));
    expect(got.toString()).toBe("first");
  });

  test("get throws FileBytesMissingError for a missing file", async () => {
    await expect(storage.get(fsRow("proj/missing.txt"))).rejects.toBeInstanceOf(
      FileBytesMissingError,
    );
  });

  test("get refuses to follow a symlink (O_NOFOLLOW)", async () => {
    const secret = path.join(root, "secret.txt");
    await fs.writeFile(secret, "secret");
    const folderDir = path.join(root, "proj");
    await fs.mkdir(folderDir, { recursive: true });
    await fs.symlink(secret, path.join(folderDir, "link.txt"));
    await expect(storage.get(fsRow("proj/link.txt"))).rejects.toBeInstanceOf(
      FileBytesMissingError,
    );
  });

  test("rejects object keys that escape the root", async () => {
    await expect(storage.get(fsRow("../escape.txt"))).rejects.toThrow(
      /escape|illegal|separator|reserved/i,
    );
  });

  test("refuses a symlinked owner folder that escapes the root", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "fbs-outside-"));
    await fs.writeFile(path.join(outside, "f.txt"), "leak");
    // <root>/evil -> outside (a directory outside the storage root)
    await fs.symlink(outside, path.join(root, "evil"));
    try {
      await expect(storage.get(fsRow("evil/f.txt"))).rejects.toBeInstanceOf(
        UnsafePathError,
      );
      await expect(
        storage.put({
          folder: "evil",
          filename: "x.txt",
          data: Buffer.from("x"),
        }),
      ).rejects.toBeInstanceOf(UnsafePathError);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  test("delete removes the file and tolerates a missing one", async () => {
    const stored = await storage.put({
      folder: "proj",
      filename: "del.txt",
      data: Buffer.from("x"),
    });
    await storage.delete({
      provider: "filesystem",
      objectKey: stored.objectKey,
    });
    await expect(storage.get(fsRow("proj/del.txt"))).rejects.toBeInstanceOf(
      FileBytesMissingError,
    );
    // second delete is a no-op
    await expect(
      storage.delete({ provider: "filesystem", objectKey: stored.objectKey }),
    ).resolves.toBeUndefined();
  });
});

describe("getFileBytesStorage router (per-row dispatch)", () => {
  let root: string;
  let savedRoot: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "fbs-router-"));
    savedRoot = config.fileStorage.filesystemRoot;
    // point the filesystem singleton at the temp root; provider stays "db"
    // so this proves get() dispatches per ROW, not by the active provider.
    config.fileStorage.filesystemRoot = root;
  });
  afterEach(async () => {
    config.fileStorage.filesystemRoot = savedRoot;
    await fs.rm(root, { recursive: true, force: true });
  });

  test("a filesystem row reads from disk even while the active provider is db", async () => {
    expect(config.fileStorage.provider).toBe("db");
    const stored = await new FilesystemBytesStorage(() => root).put({
      folder: "user@example.com",
      filename: "a.txt",
      data: Buffer.from("from-disk"),
    });
    const bytes = await getFileBytesStorage().get({
      id: "1",
      data: null,
      storageProvider: "filesystem",
      objectKey: stored.objectKey,
    } as StoredBlobRow);
    expect(bytes.toString()).toBe("from-disk");
  });

  test("a db row reads from bytea regardless of disk", async () => {
    const bytes = await getFileBytesStorage().get({
      id: "2",
      data: Buffer.from("from-bytea"),
      storageProvider: "db",
    } as StoredBlobRow);
    expect(bytes.toString()).toBe("from-bytea");
  });
});

describe("storageFilename", () => {
  test("prefers originalName when present", () => {
    expect(
      storageFilename({ originalName: "report.csv", path: "/home/sandbox/x" }),
    ).toBe("report.csv");
  });

  test("falls back to the basename of the container path", () => {
    expect(
      storageFilename({
        originalName: null,
        path: "/home/sandbox/out/plot.png",
      }),
    ).toBe("plot.png");
  });

  test("falls back to 'file' when the path has no basename", () => {
    expect(storageFilename({ originalName: null, path: "/" })).toBe("file");
  });
});
