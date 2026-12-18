import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import * as Y from "yjs";

function createPeer() {
  const doc = new Y.Doc();
  return { doc, awareness: new Awareness(doc) };
}

// Two independent replicas in memory. The demo has no workspace, server or storage.
export function createPlaygroundSession(source: string) {
  const peers = [createPeer(), createPeer()];
  const [left, right] = peers;
  left.doc.getText("content").insert(0, source);
  Y.applyUpdate(right.doc, Y.encodeStateAsUpdate(left.doc));

  let connected = true;
  const remote = Symbol("remote");
  for (const [index, peer] of peers.entries()) {
    const other = peers[1 - index];
    peer.doc.on("update", (update, origin) => {
      if (connected && origin !== remote)
        Y.applyUpdate(other.doc, update, remote);
    });
    peer.awareness.on("update", (_: unknown, origin: unknown) => {
      if (connected && origin === "local") {
        const update = encodeAwarenessUpdate(peer.awareness, [
          peer.doc.clientID,
        ]);
        applyAwarenessUpdate(other.awareness, update, remote);
      }
    });
  }
  return {
    peers,
    setConnected(value: boolean) {
      if (connected === value) return;
      connected = value;
      for (const [index, peer] of peers.entries()) {
        const other = peers[1 - index];
        if (connected) {
          const missing = Y.encodeStateAsUpdate(
            peer.doc,
            Y.encodeStateVector(other.doc),
          );
          Y.applyUpdate(other.doc, missing, remote);
          peer.awareness.setLocalState(peer.awareness.getLocalState());
        } else {
          removeAwarenessStates(peer.awareness, [other.doc.clientID], remote);
        }
      }
    },
    dispose() {
      connected = false;
      for (const { doc } of peers) doc.destroy();
    },
  };
}
