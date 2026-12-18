import { Redo2, RotateCcw, Undo2, Wifi, WifiOff } from "lucide-react";
import { editor } from "monaco-editor/esm/vs/editor/editor.api.js";
import { useEffect, useRef, useState } from "react";
import { createDocumentEditor } from "./document-editor";
import { createPlaygroundSession } from "./playground-session";
import { samples, teammates, type Sample } from "./preview";
import "./playground.css";

editor.defineTheme("weforge-demo", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "keyword", foreground: "d4a9ff" },
    { token: "string", foreground: "a6e3a1" },
    { token: "type", foreground: "f3ba83" },
  ],
  colors: {
    "editor.background": "#14202a",
    "editor.foreground": "#e2e8ef",
    "editorLineNumber.foreground": "#849fab",
    "editor.selectionBackground": "#355869",
  },
});

type Peer = ReturnType<typeof createPlaygroundSession>["peers"][number];

function Pane({
  peer,
  index,
  sample,
}: {
  peer: Peer;
  index: number;
  sample: Sample;
}) {
  const { name, avatar } = teammates[index];
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<ReturnType<typeof createDocumentEditor> | null>(null);
  const [history, setHistory] = useState({ undo: false, redo: false });

  useEffect(() => {
    const pane = createDocumentEditor(
      host.current!,
      peer.doc,
      {
        ariaLabel: `${name} 编辑 ${sample}`,
        language: samples[sample].language,
        wordWrap: "on",
        lineNumbersMinChars: 3,
        tabFocusMode: true,
        folding: false,
        // Avoid scheduling word highlights that can outlive a quickly closed demo.
        occurrencesHighlight: "off",
        theme: "weforge-demo",
      },
      peer.awareness,
    );
    instance.current = pane;
    // On small screens the other editor may be scrolled past the change.
    const follow = pane.editor.onDidChangeModelContent(({ changes }) => {
      const change = changes[0];
      if (!change || pane.editor.hasTextFocus()) return;
      pane.editor.revealPositionInCenterIfOutsideViewport(
        pane.model.getPositionAt(change.rangeOffset + change.text.length),
        editor.ScrollType.Immediate,
      );
    });
    const refresh = () =>
      setHistory({
        undo: pane.model.canUndo(),
        redo: pane.model.canRedo(),
      });
    pane.undo.on("stack-item-added", refresh);
    pane.undo.on("stack-item-popped", refresh);
    refresh();
    return () => {
      instance.current = null;
      follow.dispose();
      pane.dispose();
    };
  }, [name, peer, sample]);

  return (
    <div className="demo-pane" data-peer={name}>
      <div className="demo-pane-heading">
        <img src={avatar} alt="" width="24" height="24" />
        <strong>{name}</strong>
        <span>{sample}</span>
        <button
          className="icon-button"
          disabled={!history.undo}
          aria-label={`撤销 ${name} 的修改`}
          title="撤销自己的修改"
          onClick={() => instance.current?.model.undo()}
        >
          <Undo2 size={16} aria-hidden="true" />
        </button>
        <button
          className="icon-button"
          disabled={!history.redo}
          aria-label={`重做 ${name} 的修改`}
          title="重做自己的修改"
          onClick={() => instance.current?.model.redo()}
        >
          <Redo2 size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="demo-editor" ref={host} />
    </div>
  );
}

export default function Playground({ sample }: { sample: Sample }) {
  const [session, setSession] =
    useState<ReturnType<typeof createPlaygroundSession>>();
  const [connected, setConnected] = useState(true);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const next = createPlaygroundSession(samples[sample].lines.join("\n"));
    setSession(next);
    setConnected(true);
    return () => next.dispose();
  }, [sample, version]);
  if (!session) return null;

  return (
    <>
      <p className="demo-hint">
        在任一编辑器中输入，观察另一边的变化。示例仅在本页运行，关闭后清空。
      </p>
      <div className="demo-panes">
        {session.peers.map((peer, index) => (
          <Pane
            key={peer.doc.clientID}
            peer={peer}
            index={index}
            sample={sample}
          />
        ))}
      </div>
      <div className="demo-controls">
        <span role="status" data-connected={connected}>
          {connected ? (
            <Wifi size={16} aria-hidden="true" />
          ) : (
            <WifiOff size={16} aria-hidden="true" />
          )}
          {connected ? "已同步" : "模拟断网中，两边可分别编辑，重连后合并"}
        </span>
        <button className="button" onClick={() => setVersion(version + 1)}>
          <RotateCcw size={15} aria-hidden="true" /> 重置示例
        </button>
        <button
          className={connected ? "button" : "button primary"}
          onClick={() => {
            session.setConnected(!connected);
            setConnected(!connected);
          }}
        >
          {connected ? "模拟断网" : "恢复连接"}
        </button>
      </div>
    </>
  );
}
