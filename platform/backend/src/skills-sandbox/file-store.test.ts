import { ProjectModel } from "@/models";
import ConversationModel from "@/models/conversation";
import { FileNameExistsError } from "@/models/file";
import { projectService } from "@/services/project";
import { describe, expect, test } from "@/test";
import { fileStore } from "./file-store";

async function seed(params: {
  organizationId: string;
  userId: string;
  filename: string;
  projectId?: string | null;
  conversationId?: string | null;
  data?: Buffer;
}) {
  return fileStore.put({
    organizationId: params.organizationId,
    userId: params.userId,
    projectId: params.projectId ?? null,
    conversationId: params.conversationId ?? null,
    filename: params.filename,
    mimeType: "text/plain",
    sizeBytes: (params.data ?? Buffer.from("abc")).byteLength,
    data: params.data ?? Buffer.from("abc"),
  });
}

describe("fileStore.put (reject-on-repeat)", () => {
  test("rejects a duplicate filename for the same user (personal scope)", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await seed({ organizationId: org.id, userId: user.id, filename: "a.txt" });
    await expect(
      seed({ organizationId: org.id, userId: user.id, filename: "a.txt" }),
    ).rejects.toBeInstanceOf(FileNameExistsError);
  });

  test("rejects a duplicate filename within the same project", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: user.id,
      name: "proj",
      description: null,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "a.txt",
      projectId: project.id,
    });
    await expect(
      seed({
        organizationId: org.id,
        userId: user.id,
        filename: "a.txt",
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(FileNameExistsError);
  });

  test("allows the same filename across different scopes", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: user.id,
      name: "proj",
      description: null,
    });
    // personal + project may both hold "a.txt"
    await seed({ organizationId: org.id, userId: user.id, filename: "a.txt" });
    await expect(
      seed({
        organizationId: org.id,
        userId: user.id,
        filename: "a.txt",
        projectId: project.id,
      }),
    ).resolves.toBeTruthy();
  });
});

describe("fileStore.search", () => {
  test("personal scope returns the user's own files (no project files), filterable", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: user.id,
      name: "p",
      description: null,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "own.txt",
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "report.csv",
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "proj.txt",
      projectId: project.id,
    });

    const all = await fileStore.search({
      organizationId: org.id,
      userId: user.id,
      scope: { kind: "personal" },
    });
    expect(all.map((f) => f.filename).sort()).toEqual([
      "own.txt",
      "report.csv",
    ]);
    expect(all.every((f) => f.projectId === null)).toBe(true);

    const filtered = await fileStore.search({
      organizationId: org.id,
      userId: user.id,
      scope: { kind: "personal" },
      query: "report",
    });
    expect(filtered.map((f) => f.filename)).toEqual(["report.csv"]);
  });

  test("project scope returns the project's files tagged with the project name", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: user.id,
      name: "Demo",
      description: null,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "r.txt",
      projectId: project.id,
    });

    const files = await fileStore.search({
      organizationId: org.id,
      userId: user.id,
      scope: {
        kind: "project",
        projectId: project.id,
        projectName: project.name,
      },
    });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      filename: "r.txt",
      projectId: project.id,
      projectName: "Demo",
      downloadable: true,
    });
  });
});

describe("fileStore.list (by conversation)", () => {
  test("any-author lists the conversation's files oldest-first", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: org.id });
    const conv = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "first.txt",
      conversationId: conv.id,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "second.txt",
      conversationId: conv.id,
    });

    const items = await fileStore.list({
      organizationId: org.id,
      conversationId: conv.id,
    });
    expect(items.map((f) => f.filename).sort()).toEqual([
      "first.txt",
      "second.txt",
    ]);
    // ordered oldest-first by createdAt (tie-broken by id)
    expect(items[0].createdAt.getTime()).toBeLessThanOrEqual(
      items[1].createdAt.getTime(),
    );
    expect(items[0].downloadable).toBe(true);
  });

  test("author-scoped lists only that author's files in the conversation", async ({
    makeUser,
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: org.id });
    const conv = await ConversationModel.create({
      userId: user.id,
      organizationId: org.id,
      agentId: agent.id,
    });
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "mine.txt",
      conversationId: conv.id,
    });

    const items = await fileStore.list({
      organizationId: org.id,
      conversationId: conv.id,
      authorUserId: user.id,
    });
    expect(items.map((f) => f.filename)).toEqual(["mine.txt"]);
  });
});

describe("fileStore.get access", () => {
  test("author sees own personal file (with bytes); a stranger does not", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const file = await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "secret.txt",
    });

    const seen = await fileStore.get({
      ref: file.id,
      organizationId: org.id,
      userId: user.id,
    });
    expect(seen?.file.id).toBe(file.id);
    expect(seen?.data.toString()).toBe("abc");

    const stranger = await makeUser({ email: "stranger@test.com" });
    expect(
      await fileStore.get({
        ref: file.id,
        organizationId: org.id,
        userId: stranger.id,
      }),
    ).toBeNull();
  });

  test("project file: a member is allowed, a cross-org user is denied", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: owner.id,
      name: "shared",
      description: null,
    });
    await projectService.setShare({
      id: project.id,
      organizationId: org.id,
      userId: owner.id,
      visibility: "organization",
      teamIds: [],
    });
    const file = await seed({
      organizationId: org.id,
      userId: owner.id,
      filename: "r.txt",
      projectId: project.id,
    });

    const member = await makeUser({ email: "proj-member@test.com" });
    const seen = await fileStore.get({
      ref: file.id,
      organizationId: org.id,
      userId: member.id,
    });
    expect(seen?.file.id).toBe(file.id);

    const otherOrg = await makeOrganization();
    const outsider = await makeUser({ email: "cross-org@test.com" });
    expect(
      await fileStore.get({
        ref: file.id,
        organizationId: otherOrg.id,
        userId: outsider.id,
      }),
    ).toBeNull();
  });

  test("project file: a user with no project access is denied; the owner is allowed", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: owner.id,
      name: "owner-only",
      description: null,
    });
    const file = await seed({
      organizationId: org.id,
      userId: owner.id,
      filename: "r.txt",
      projectId: project.id,
    });

    const nonMember = await makeUser({ email: "non-member@test.com" });
    expect(
      await fileStore.get({
        ref: file.id,
        organizationId: org.id,
        userId: nonMember.id,
      }),
    ).toBeNull();
    const seenByOwner = await fileStore.get({
      ref: file.id,
      organizationId: org.id,
      userId: owner.id,
    });
    expect(seenByOwner?.file.id).toBe(file.id);
  });
});

describe("fileStore.delete", () => {
  test("the author can delete their file; afterwards it is gone", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const file = await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "del.txt",
    });
    expect(
      await fileStore.delete({
        ref: file.id,
        organizationId: org.id,
        userId: user.id,
      }),
    ).toBe(true);
    expect(
      await fileStore.get({
        ref: file.id,
        organizationId: org.id,
        userId: user.id,
      }),
    ).toBeNull();
  });

  test("a stranger cannot delete another user's file", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const file = await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "keep.txt",
    });
    const stranger = await makeUser({ email: "del-stranger@test.com" });
    expect(
      await fileStore.delete({
        ref: file.id,
        organizationId: org.id,
        userId: stranger.id,
      }),
    ).toBe(false);
  });
});

describe("fileStore.resolveMyFileSource", () => {
  test("resolves a personal file by id; rejects a stranger and a project file", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const file = await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "data.txt",
    });

    const ok = await fileStore.resolveMyFileSource({
      organizationId: org.id,
      userId: user.id,
      id: file.id,
    });
    expect("data" in ok && ok.data.toString()).toBe("abc");
    expect("originalName" in ok && ok.originalName).toBe("data.txt");

    const stranger = await makeUser({ email: "rs-stranger@test.com" });
    expect(
      await fileStore.resolveMyFileSource({
        organizationId: org.id,
        userId: stranger.id,
        id: file.id,
      }),
    ).toEqual({ error: "not_found" });

    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: user.id,
      name: "pp",
      description: null,
    });
    const projFile = await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "p.txt",
      projectId: project.id,
    });
    expect(
      await fileStore.resolveMyFileSource({
        organizationId: org.id,
        userId: user.id,
        id: projFile.id,
      }),
    ).toEqual({ error: "not_found" });
  });

  test("resolves by filename; a missing name is not_found", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    // Per-scope filename uniqueness (reject-on-repeat) means two same-named
    // files can't coexist in one scope, so the resolver finds at most one.
    await seed({
      organizationId: org.id,
      userId: user.id,
      filename: "report.txt",
    });
    const byName = await fileStore.resolveMyFileSource({
      organizationId: org.id,
      userId: user.id,
      filename: "report.txt",
    });
    expect("data" in byName && byName.data.toString()).toBe("abc");

    expect(
      await fileStore.resolveMyFileSource({
        organizationId: org.id,
        userId: user.id,
        filename: "nope.txt",
      }),
    ).toEqual({ error: "not_found" });
  });

  test("project scope: a personal file is rejected as outside_project by id", async ({
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: owner.id,
      name: "scope-proj",
      description: null,
    });
    const inProj = await seed({
      organizationId: org.id,
      userId: owner.id,
      filename: "in.txt",
      projectId: project.id,
    });
    const personal = await seed({
      organizationId: org.id,
      userId: owner.id,
      filename: "out.txt",
    });

    const ok = await fileStore.resolveMyFileSource({
      organizationId: org.id,
      userId: owner.id,
      id: inProj.id,
      scope: { projectId: project.id },
    });
    expect("data" in ok && ok.data.toString()).toBe("abc");

    expect(
      await fileStore.resolveMyFileSource({
        organizationId: org.id,
        userId: owner.id,
        id: personal.id,
        scope: { projectId: project.id },
      }),
    ).toEqual({ error: "outside_project" });
  });
});
