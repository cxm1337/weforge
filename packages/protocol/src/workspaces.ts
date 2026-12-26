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
