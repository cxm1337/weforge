import { z } from "zod";
import { filePathSchema } from "./workspaces.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const runtimeCommandSchema = z
  .strictObject({
    requestId: z.uuid().toLowerCase(),
    action: z.enum(["start", "stop", "preview"]),
    accept: digest.optional(),
  })
  .refine((value) => !value.accept || value.action === "start");

export type RuntimeCommand = z.infer<typeof runtimeCommandSchema>;

export interface RuntimeStatus {
  state:
    | "disabled"
    | "stopped"
    | "starting"
    | "running"
    | "stopping"
    | "failed"
    | "unavailable";
  reason?: string;
  preview: boolean;
  imported?: string[];
  copies?: string[];
  restored?: string[];
}

export interface RuntimeConflict {
  code: "CONFLICT";
  digest: string;
  files: { name: string; deleted?: boolean; untracked?: boolean }[];
}

export interface PreviewGrant {
  url: string;
  ticket: string;
}

// These fields are internal to the API / Runner transport. In particular,
// neither the mapped host port nor source text belongs in the browser DTOs.
export const runnerStatusSchema = z.object({
  state: z.enum(["stopped", "starting", "running", "stopping", "failed"]),
  reason: z.string().optional(),
  previewPort: z.int().min(1024).max(65535).optional(),
});
export type RunnerStatus = z.infer<typeof runnerStatusSchema>;
export const runnerConflictSchema = z.object({
  code: z.literal("CONFLICT"),
  files: z
    .array(
      z.object({
        id: z.uuid().toLowerCase(),
        name: filePathSchema,
        revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
        content: z.string(),
        deleted: z.boolean().optional(),
        untracked: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(256),
});
export type ExternalChange = z.infer<
  typeof runnerConflictSchema
>["files"][number];
