-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Filesystem file store needs filename/project-name uniqueness; the My Files surface is not in production use and the UPDATEs below dedupe any stray rows before each unique index, so index creation cannot fail.
DROP INDEX "projects_user_name_uidx";--> statement-breakpoint
-- Defensive dedup before the new UNIQUE indexes. The "My Files" / projects-files
-- surface is not in production use, so these are expected to touch zero rows;
-- they exist only so the index creation below cannot fail on a stray duplicate
-- left by dev/test data. Duplicates keep the oldest row's name; newer ones get a
-- " (<id>)" suffix (before the extension) — guaranteed unique since the id is.
UPDATE "files" AS f
SET "filename" = regexp_replace(
  ranked."filename", '(\.[^.]*)?$', ' (' || ranked."id"::text || ')\1'
)
FROM (
  SELECT "id", "filename",
    row_number() OVER (
      PARTITION BY "user_id", "filename" ORDER BY "created_at", "id"
    ) AS rn
  FROM "files"
  WHERE "project_id" IS NULL
) AS ranked
WHERE f."id" = ranked."id" AND ranked.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "files_user_filename_uidx" ON "files" USING btree ("user_id","filename") WHERE "files"."project_id" IS NULL;--> statement-breakpoint
UPDATE "files" AS f
SET "filename" = regexp_replace(
  ranked."filename", '(\.[^.]*)?$', ' (' || ranked."id"::text || ')\1'
)
FROM (
  SELECT "id", "filename",
    row_number() OVER (
      PARTITION BY "project_id", "filename" ORDER BY "created_at", "id"
    ) AS rn
  FROM "files"
  WHERE "project_id" IS NOT NULL
) AS ranked
WHERE f."id" = ranked."id" AND ranked.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "files_project_filename_uidx" ON "files" USING btree ("project_id","filename") WHERE "files"."project_id" IS NOT NULL;--> statement-breakpoint
-- Project name moves from per-user to per-organization uniqueness (the name is
-- the project's folder in the filesystem store). Dedup any same-name projects
-- across members of one org before enforcing it.
UPDATE "projects" AS p
SET "name" = ranked."name" || ' (' || ranked."id"::text || ')'
FROM (
  SELECT "id", "name",
    row_number() OVER (
      PARTITION BY "organization_id", "name" ORDER BY "created_at", "id"
    ) AS rn
  FROM "projects"
) AS ranked
WHERE p."id" = ranked."id" AND ranked.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_org_name_uidx" ON "projects" USING btree ("organization_id","name");
