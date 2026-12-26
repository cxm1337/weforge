import { z } from "zod";

export function collaborationPath(workspaceId: string, fileId: string): string {
  return `/api/v1/workspaces/${workspaceId}/files/${fileId}/collab`;
}

const version = z.literal(1);
const revision = z.string().regex(/^(0|[1-9][0-9]*)$/);
const fileId = z.uuid();
const updateId = z.uuid();
const update = z.base64().min(1);

export const clientUpdateSchema = z.object({
  version,
  type: z.literal("update"),
  updateId,
  update,
});

// Yjs relative positions on the single shared text. Never accept peer IDs,
// display names, HTML, or arbitrary awareness fields from the browser.
const position = z.object({
  type: z.null(),
  tname: z.literal("content"),
  item: z
    .object({ client: z.int().nonnegative(), clock: z.int().nonnegative() })
    .nullable(),
  assoc: z.literal(0),
});
export const clientPresenceSchema = z
  .object({
    version,
    type: z.literal("presence"),
    selection: z.object({ anchor: position, head: position }).nullable(),
  })
  .strict();
const peerId = z.int().positive();
export const presenceSchema = clientPresenceSchema.extend({
  fileId,
  peerId,
  login: z.string().min(1).max(255),
});
export type Presence = z.infer<typeof presenceSchema>;
export const clientMessageSchema = z.discriminatedUnion("type", [
  clientUpdateSchema,
  clientPresenceSchema,
]);
// Opt in to metadata notifications so older editors keep their v1 event set.
export const treeProtocol = "weforge.tree.v1";
const delivery = { version, fileId, revision };
const errorCode = z.enum([
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "INVALID_STATE",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
]);

export const collaborationEventSchema = z.discriminatedUnion("type", [
  presenceSchema,
  z.object({ version, type: z.literal("workspaceChanged"), fileId }),
  z.object({ version, type: z.literal("leave"), fileId, peerId }),
  z.object({
    ...delivery,
    type: z.literal("snapshot"),
    update,
    userId: z.uuid().optional(),
    role: z.enum(["owner", "editor", "viewer"]).optional(),
  }),
  z.object({ ...delivery, type: z.literal("durabilityAck"), updateId }),
  z.object({ ...delivery, type: z.literal("update"), updateId, update }),
  z.object({
    version,
    type: z.literal("error"),
    code: errorCode,
    requestId: z.uuid(),
    updateId: updateId.optional(),
  }),
]);

export type ClientUpdate = z.infer<typeof clientUpdateSchema>;
export type CollaborationEvent = z.infer<typeof collaborationEventSchema>;
export type CollaborationErrorCode = z.infer<typeof errorCode>;
