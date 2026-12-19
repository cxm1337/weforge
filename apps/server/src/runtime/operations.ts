import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  ExternalChange,
  RuntimeCommand,
  RuntimeConflict,
  RuntimeStatus,
} from "@weforge/protocol/runtime";
import { roleByHash } from "../collab/access.ts";
import { CollaborationJournal, type DocumentKey } from "../collab/journal.ts";
import { transaction } from "../database.ts";
import {
  inaccessible,
  runtimeStatus,
  stale,
  RuntimeError,
  type RunnerClient,
  type RunnerCommand,
} from "./runner.ts";
import {
  conflictInfo,
  NeedsReview,
  snapshot,
  type ImportSummary,
} from "./snapshot.ts";

interface Plan {
  command: RunnerCommand;
  summary: ImportSummary;
  resolved: boolean;
}
interface Result {
  status: number;
  body: RuntimeStatus | RuntimeConflict;
}
interface Receipt {
  request_id: string;
  action: string;
  confirmation: string | null;
  pending: Buffer | null;
  result: Result | null;
}

async function lockWorkspace(client: PoolClient, id: string, hash: Buffer) {
  const role = await roleByHash(client, id, hash, true);
  if (!role || role === "viewer") throw inaccessible();
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('weforge_collab.files:' || $1, 0))",
    [id],
  );
}

export class RuntimeOperations {
  readonly #pool: Pool;
  readonly #journal: CollaborationJournal;
  readonly #runner: RunnerClient;
  readonly #refresh: (key: DocumentKey) => void;
  readonly #queues = new Map<string, Promise<void>>();
  #pending = 0;
  constructor(
    pool: Pool,
    runner: RunnerClient,
    refresh: (key: DocumentKey) => void,
  ) {
    this.#pool = pool;
    this.#journal = new CollaborationJournal(pool);
    this.#runner = runner;
    this.#refresh = refresh;
  }

  // Serialize a workspace on the single API instance without holding a
  // database connection while Docker starts. Runner also fences stale calls.
  async apply(
    id: string,
    hash: Buffer,
    request: RuntimeCommand,
    canPreview: boolean,
  ) {
    if (this.#pending >= 12)
      throw new RuntimeError(
        429,
        "RESOURCE_EXHAUSTED",
        "正在处理其他运行请求，请稍后重试。",
      );
    this.#pending++;
    const prior = this.#queues.get(id) ?? Promise.resolve();
    const next = prior.then(() => this.#execute(id, hash, request, canPreview));
    const tail = next.then(
      () => {},
      () => {},
    );
    this.#queues.set(id, tail);
    try {
      return await next;
    } finally {
      this.#pending--;
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    }
  }

  async #execute(
    id: string,
    hash: Buffer,
    request: RuntimeCommand,
    canPreview: boolean,
  ): Promise<Result> {
    const prepared = await this.#prepare(id, hash, request);
    if ("body" in prepared) return prepared;
    let plan = prepared;
    let observed = await this.#runner.apply(id, plan.command);
    // Re-scan on confirmation. The digest covers names, baseline revisions
    // and exact bytes. Never apply consent to a different set of changes.
    if (
      "files" in observed &&
      !plan.resolved &&
      (!request.accept ||
        conflictInfo(observed.files).digest === request.accept)
    ) {
      try {
        const revised = await this.#prepare(id, hash, request, observed.files);
        if ("body" in revised) return revised;
        plan = revised;
        observed = await this.#runner.apply(id, plan.command);
      } catch (error) {
        if (!(error instanceof NeedsReview)) throw error;
      }
    }
    const result: Result =
      "files" in observed
        ? { status: 409, body: conflictInfo(observed.files) }
        : {
            status: 200,
            body: { ...runtimeStatus(observed, canPreview), ...plan.summary },
          };
    const updated = await this.#pool.query(
      `UPDATE weforge_collab.runtime_operations
       SET pending=NULL, result=$4
       WHERE workspace_id=$1 AND request_id=$2 AND operation_sequence=$3 AND pending IS NOT NULL`,
      [id, request.requestId, plan.command.operationSequence, result],
    );
    if (!updated.rowCount) throw stale();
    return result;
  }

  async #prepare(
    id: string,
    hash: Buffer,
    request: RuntimeCommand,
    changes?: ExternalChange[],
  ): Promise<Plan | Result> {
    const refresh: DocumentKey[] = [];
    const prepared = await transaction(
      this.#pool,
      "write",
      async (client): Promise<Plan | Result> => {
        await lockWorkspace(client, id, hash);
        const ids = [id, request.requestId];
        const {
          rows: [existing],
        } = await client.query<Receipt>(
          `SELECT request_id,action,confirmation,pending,result
         FROM weforge_collab.runtime_operations
         WHERE workspace_id=$1 AND request_id=$2`,
          ids,
        );
        if (existing) {
          if (
            existing.action !== request.action ||
            existing.confirmation !== (request.accept ?? null)
          )
            throw stale();
          if (existing.result) return existing.result;
          if (!existing.pending) throw stale();
          const staged: Plan = JSON.parse(existing.pending.toString("utf8"));
          if (!changes || staged.resolved) return staged;
        } else {
          if (changes) throw stale();
          // Pre-dashboard workspaces may have memberships but no display name yet.
          await client.query(
            `INSERT INTO weforge_collab.workspaces (workspace_id,name)
            VALUES ($1,$1::uuid::text) ON CONFLICT DO NOTHING`,
            [id],
          );
          // Retain small request IDs to reject replay, never old project snapshots.
          await client.query(
            `UPDATE weforge_collab.runtime_operations SET pending=NULL,result=NULL
           WHERE workspace_id=$1 AND (pending IS NOT NULL OR result IS NOT NULL)`,
            [id],
          );
        }
        const seq = existing
          ? await client.query<{ seq: string }>(
              `UPDATE weforge_collab.runtime_operations SET operation_sequence=DEFAULT
            WHERE workspace_id=$1 AND request_id=$2 RETURNING operation_sequence AS seq`,
              ids,
            )
          : await client.query<{ seq: string }>(
              `INSERT INTO weforge_collab.runtime_operations (workspace_id,request_id,action,confirmation)
            VALUES ($1,$2,$3,$4) RETURNING operation_sequence AS seq`,
              [...ids, request.action, request.accept ?? null],
            );
        const command: RunnerCommand = {
          action: request.action === "start" ? "start" : "stop",
          generation: 1,
          operationSequence: Number(seq.rows[0].seq),
          requestId: request.requestId,
          idempotencyKey: changes ? randomUUID() : request.requestId,
        };
        const plan: Plan = { command, summary: {}, resolved: !!changes };
        if (command.action === "start") {
          const current = await snapshot(
            client,
            this.#journal,
            id,
            changes,
            !!changes && !request.accept,
          );
          refresh.push(...current.refresh);
          plan.summary = current.summary;
          command.files = current.files;
          if (current.accepted.length) command.accepted = current.accepted;
        }
        await client.query(
          `UPDATE weforge_collab.runtime_operations SET pending=$3
          WHERE workspace_id=$1 AND request_id=$2`,
          [...ids, Buffer.from(JSON.stringify(plan))],
        );
        return plan;
      },
    );
    for (const key of refresh) this.#refresh(key);
    return prepared;
  }
}
