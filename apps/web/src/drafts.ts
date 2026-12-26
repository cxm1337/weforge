import {
  clientUpdateSchema,
  type ClientUpdate,
} from "@weforge/protocol/collab";

export interface Draft {
  id: number;
  fileId: string;
  message: ClientUpdate;
}

let database: Promise<IDBDatabase> | undefined;

function open() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("weforge-drafts", 1);
    const timeout = window.setTimeout(
      () => reject(new Error("Draft storage unavailable")),
      4000,
    );
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("updates", {
        keyPath: "id",
        autoIncrement: true,
      });
      store.createIndex("workspace", ["userId", "workspaceId"]);
    };
    request.onerror = () => {
      clearTimeout(timeout);
      reject(request.error);
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  }));
}

// The request may succeed before a quota error aborts the transaction.
async function transact<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("updates", mode);
    tx.onabort = () => reject(tx.error);
    const request = run(tx.objectStore("updates"));
    tx.oncomplete = () => resolve(request.result);
  });
}

export async function loadDrafts(userId: string, workspaceId: string) {
  const records: Draft[] = await transact("readonly", (store) =>
    store.index("workspace").getAll([userId, workspaceId]),
  );
  // Equal index keys are ordered by auto-incrementing primary key. This
  // preserves dependent edits and never replaces a different window's batch.
  const files = new Map<string, Draft[]>();
  for (const record of records) {
    const group = files.get(record.fileId) ?? [];
    group.push({
      ...record,
      message: clientUpdateSchema.parse(record.message),
    });
    files.set(record.fileId, group);
  }
  return files;
}

export async function saveDraft(
  userId: string,
  workspaceId: string,
  fileId: string,
  message: ClientUpdate,
) {
  const key = await transact("readwrite", (store) =>
    store.add({ userId, workspaceId, fileId, message }),
  );
  return Number(key);
}

export function deleteDrafts(ids: number[]) {
  return transact("readwrite", (store) => {
    for (const id of ids.slice(1)) store.delete(id);
    return store.delete(ids[0]);
  });
}
