import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { createPlaygroundSession } from "../src/playground-session.ts";

test("the demo merges disconnected edits once and keeps undo local", (t) => {
  const session = createPlaygroundSession("hello");
  t.after(session.dispose);
  const [left, right] = session.peers.map(({ doc }) => doc.getText("content"));
  const undo = new Y.UndoManager(left);
  t.after(() => undo.destroy());
  assert.equal(right.toString(), "hello");

  session.setConnected(false);
  left.insert(0, "你好 ");
  right.delete(0, 1);
  right.insert(0, "H");
  assert.equal(left.toString(), "你好 hello");
  assert.equal(right.toString(), "Hello");
  session.setConnected(true);
  assert.equal(left.toString(), right.toString());
  // Concurrent inserts can appear in either order. Undo must leave the other
  // editor's replacement intact, even across a second disconnection.
  const merged = left.toString();
  assert.ok(merged.includes("你好 "));
  session.setConnected(false);
  session.setConnected(true);
  assert.equal(left.toString(), merged);
  undo.undo();
  assert.equal(left.toString(), "Hello");
  assert.equal(right.toString(), "Hello");
  undo.redo();
  assert.equal(right.toString(), merged);
});

test("the demo hides disconnected cursors and restores the current position", (t) => {
  const session = createPlaygroundSession("hello");
  t.after(session.dispose);
  const [left, right] = session.peers;
  const remote = () => right.awareness.getStates().get(left.doc.clientID);
  left.awareness.setLocalStateField("cursor", 1);
  assert.deepEqual(remote(), { cursor: 1 });
  session.setConnected(false);
  left.awareness.setLocalStateField("cursor", 4);
  assert.equal(remote(), undefined);
  session.setConnected(true);
  assert.deepEqual(remote(), { cursor: 4 });
  session.setConnected(false);
  session.setConnected(true);
  assert.deepEqual(remote(), { cursor: 4 });
});
