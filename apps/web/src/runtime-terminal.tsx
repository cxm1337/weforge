import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { RotateCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

type ShellState = "connecting" | "connected" | "ended";

// Hiding a terminal must leave both the socket and its server process alive.
export default function RuntimeTerminal({
  endpoint,
  expanded,
  onClose,
}: {
  endpoint: string;
  expanded: boolean;
  onClose: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const shell = useRef<Terminal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ShellState>("connecting");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const container = host.current!;
    const terminal = new Terminal({
      cursorBlink: true,
      disableStdin: true,
      fontFamily: 'Consolas, "Liberation Mono", monospace',
      fontSize: 14,
      lineHeight: 1.15,
      scrollback: 2500,
      theme: {
        background: "#142820",
        foreground: "#e1f3eb",
        cursor: "#99efd1",
        selectionBackground: "#3e6556",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    shell.current = terminal;
    const url = new URL(endpoint + "/terminal", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    let active = true;
    let exited = false;
    const finish = (message: string) => {
      if (!active || exited) return;
      exited = true;
      terminal.options.disableStdin = true;
      setState("ended");
      setNotice(message);
      ws.close();
    };
    const timeout = window.setTimeout(
      () => finish("连接超时，请检查运行环境。"),
      20_000,
    );
    function resize() {
      if (!container.clientWidth || !container.clientHeight) return;
      const { cols, rows } = terminal;
      fit.fit();
      if (
        ws.readyState === WebSocket.OPEN &&
        (cols !== terminal.cols || rows !== terminal.rows)
      )
        sendSize();
    }
    function sendSize() {
      ws.send(
        JSON.stringify({
          type: "resize",
          cols: Math.min(terminal.cols, 1000),
          rows: Math.min(terminal.rows, 500),
        }),
      );
    }
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    terminal.onData((data) => {
      if (ws.readyState !== WebSocket.OPEN || exited) return;
      const message = JSON.stringify({ type: "input", data });
      if (
        new TextEncoder().encode(message).length > 65536 ||
        ws.bufferedAmount > 256 * 1024
      ) {
        setNotice("输入过长或发送拥堵，本次输入未送达。请分段重试。");
        return;
      }
      ws.send(message);
    });
    ws.onopen = () => {
      if (!active || exited) return;
      window.clearTimeout(timeout);
      terminal.options.disableStdin = false;
      setState("connected");
      sendSize();
      if (container.clientWidth) terminal.focus();
    };
    ws.onmessage = ({ data }) => {
      if (!active || exited) return;
      try {
        const event = JSON.parse(data);
        if (event.type === "output" && typeof event.data === "string")
          terminal.write(event.data);
        else if (event.type === "exit" && Number.isInteger(event.code))
          finish("进程已退出，退出码 " + event.code + "。");
        else finish("终端会话已结束。");
      } catch {
        finish("无法读取终端输出，请重新连接。");
      }
    };
    ws.onclose = ({ code }) =>
      finish(
        code === 1008
          ? "终端权限已失效。"
          : "连接已断开。重新连接将打开新的终端。",
      );
    return () => {
      active = false;
      window.clearTimeout(timeout);
      observer.disconnect();
      ws.close();
      terminal.dispose();
      shell.current = null;
    };
  }, [endpoint, attempt]);
  useEffect(() => {
    if (expanded && state === "connected") shell.current?.focus();
  }, [expanded, state]);

  return (
    <div
      hidden={!expanded}
      className="runtime-shell"
      role="region"
      aria-label="工作区终端"
    >
      <div className="shell-bar">
        <span className="shell-title" role="status">
          {state === "connecting"
            ? "正在连接终端…"
            : state === "connected"
              ? "终端 · /workspace"
              : "终端已断开"}
        </span>
        <span className="shell-message" role="status">
          {notice}
        </span>
        {state === "connected" && (
          <button
            type="button"
            className="shell-control"
            title="发送 Ctrl+C 中断当前命令"
            onClick={() => {
              shell.current?.input("\x03");
              shell.current?.focus();
            }}
          >
            Ctrl+C
          </button>
        )}
        {state === "ended" && (
          <button
            type="button"
            className="shell-control"
            onClick={() => {
              setNotice("");
              setState("connecting");
              setAttempt((value) => value + 1);
            }}
          >
            <RotateCw size={14} aria-hidden="true" />
            重新连接
          </button>
        )}
        <button
          type="button"
          className="shell-control"
          title="关闭终端并结束其中的进程"
          aria-label="关闭终端"
          onClick={() => {
            if (
              state === "ended" ||
              window.confirm(
                "关闭终端会结束其中运行的进程。若要继续运行，请选择收起终端。确定关闭吗？",
              )
            )
              onClose();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="shell-host" ref={host} />
    </div>
  );
}
