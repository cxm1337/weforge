import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker.js?worker";
import "monaco-editor/esm/vs/editor/browser/coreCommands.js";
import "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import "monaco-editor/esm/vs/basic-languages/css/css.contribution.js";
import "monaco-editor/esm/vs/basic-languages/html/html.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import { MonacoBinding } from "y-monaco";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };

export function createDocumentEditor(
  host: HTMLDivElement,
  doc: Y.Doc,
  options: monaco.editor.IStandaloneEditorConstructionOptions,
  awareness?: Awareness,
) {
  const content = doc.getText("content");
  const model = monaco.editor.createModel("", options.language);
  // All Y.Text indexes count one unit for a newline, including on Windows.
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  const editor = monaco.editor.create(host, {
    automaticLayout: true,
    minimap: { enabled: false },
    fontSize: 14,
    lineHeight: 23,
    fontFamily: 'Consolas, "Liberation Mono", monospace',
    lineNumbersMinChars: 3,
    scrollBeyondLastLine: false,
    tabSize: 2,
    padding: { top: 14, bottom: 14 },
    overviewRulerLanes: 0,
    renderLineHighlight: "gutter",
    ...options,
    model,
  });
  const binding = new MonacoBinding(
    content,
    model,
    new Set([editor]),
    awareness,
  );
  const undo = new Y.UndoManager(content, {
    trackedOrigins: new Set([binding]),
  });
  // Both keyboard shortcuts and toolbar actions use only this editor's history.
  const writable = () => !editor.getOption(monaco.editor.EditorOption.readOnly);
  model.undo = () => {
    if (writable()) undo.undo();
  };
  model.redo = () => {
    if (writable()) undo.redo();
  };
  model.canUndo = () => writable() && undo.canUndo();
  model.canRedo = () => writable() && undo.canRedo();
  return {
    editor,
    model,
    undo,
    dispose() {
      undo.destroy();
      binding.destroy();
      editor.dispose();
      model.dispose();
    },
  };
}
