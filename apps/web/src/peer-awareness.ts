import { Awareness } from "y-protocols/awareness";
import type { Presence } from "@weforge/protocol/collab";

// Only the server assigns remote identities. On disconnect the owner of the
// WebSocket removes these entries; no remote state is saved in the Y.Doc.
export class PeerAwareness extends Awareness {
  setActive(active: boolean) {
    // Keep Monaco's relative selection locally while the tab is hidden.
    // The local awareness update also schedules a presence message on return.
    this.setLocalStateField("active", active);
  }
  get visibleSelection() {
    const state = this.getLocalState();
    return state?.active ? (state.selection ?? null) : null;
  }
  receive(event: Presence) {
    const existed = this.states.has(event.peerId);
    this.states.set(event.peerId, {
      selection: event.selection,
      login: event.login,
    });
    this.emit("change", [
      {
        added: existed ? [] : [event.peerId],
        updated: existed ? [event.peerId] : [],
        removed: [],
      },
      "remote",
    ]);
  }
  leave(id?: number) {
    const removed = [...this.states.keys()].filter(
      (key) => key !== this.clientID && (id === undefined || key === id),
    );
    for (const key of removed) this.states.delete(key);
    if (removed.length)
      this.emit("change", [{ added: [], updated: [], removed }, "remote"]);
  }
  get logins() {
    return [
      ...new Set(
        [...this.states.values()]
          .map((s) => s.login)
          .filter((value): value is string => typeof value === "string"),
      ),
    ];
  }
}
