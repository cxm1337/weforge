import { z } from "zod";

export const workspacesPath = "/api/v1/workspaces";

const displayName = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\p{Cc}]+$/u);
export const createWorkspaceSchema = z.object({
  name: displayName.max(100),
  template: z.enum(["empty", "node"]).optional(),
});

const utf8 = new TextEncoder();
export const filePathSchema = z
  .string()
  .max(512)
  .refine((path) => {
    if (
      /^[A-Za-z]:|[\\\p{Cc}\p{Cs}]/u.test(path) ||
      utf8.encode(path).length > 512
    )
      return false;
    return path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          part.trim() === part &&
          utf8.encode(part).length <= 255,
      );
  });
const version = z
  .string()
  .max(19)
  .regex(/^(0|[1-9]\d*)$/);
export const historyRevision = version.refine(
  (value) => value.length < 19 || value <= "9223372036854775807",
);
const expected = { userId: z.uuid(), expectedRevision: historyRevision };
export const historyCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...expected,
    action: z.literal("save"),
    label: displayName.max(80),
  }),
  z.strictObject({
    ...expected,
    action: z.literal("restore"),
    revision: historyRevision,
  }),
]);
export type HistoryCommand = z.infer<typeof historyCommandSchema>;
export interface FileVersion {
  revision: string;
  label: string;
  creator: string | null;
  kind: "manual" | "auto" | "backup" | "restore";
  createdAt: string;
}
export interface VersionList {
  currentRevision: string;
  versions: FileVersion[];
}
export interface VersionComparison {
  currentRevision: string;
  original: string;
  modified: string;
}

export const createFileSchema = z.object({ name: filePathSchema });
export const moveFileSchema = createFileSchema.extend({ pathVersion: version });
export const deleteFileSchema = z.object({
  pathVersion: version,
  revision: version,
});
export const setMemberSchema = z.object({
  login: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[a-z\d_-]+$/i),
  role: z.enum(["editor", "viewer"]),
});

export type WorkspaceRole = "owner" | "editor" | "viewer";
export interface Workspace {
  id: string;
  name: string;
  role: WorkspaceRole;
}
export interface WorkspaceFile {
  id: string;
  name: string;
  pathVersion: string;
  revision: string;
}
export interface WorkspaceMember {
  id: string;
  login: string;
  role: WorkspaceRole;
}
export interface WorkspaceDetail {
  userId: string;
  workspace: Workspace;
  files: WorkspaceFile[];
  members: WorkspaceMember[];
}
