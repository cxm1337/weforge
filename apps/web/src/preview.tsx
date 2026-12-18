import { ChevronDown, FolderOpen, Maximize2 } from "lucide-react";
import mia from "./art/mia.png";
import leo from "./art/leo.png";
import "./preview.css";

export const teammates = [
  { name: "Mia", avatar: mia },
  { name: "Leo", avatar: leo },
];

export const samples = {
  "main.ts": {
    language: "typescript",
    mark: "TS",
    cursors: [3, 7],
    lines: [
      'const team = ["Mia", "Leo"];',
      "",
      "function greet(name: string) {",
      "  return `Hello, ${name}!`;",
      "}",
      "",
      "for (const name of team) {",
      "  console.log(greet(name));",
      "}",
    ],
  },
  "style.css": {
    language: "css",
    mark: "#",
    cursors: [2, 7],
    lines: [
      ".workspace {",
      "  display: flex;",
      "  gap: 16px;",
      "  color: #173c36;",
      "}",
      "",
      ".cursor {",
      "  background: #45d488;",
      "}",
    ],
  },
  "README.md": {
    language: "markdown",
    mark: "M↓",
    cursors: [3, 7],
    lines: [
      "# Hello, WeForge!",
      "",
      "双人协作清单",
      "",
      "- [x] 创建第一个工作区",
      "- [x] 邀请队友",
      "- [ ] 一起完成第一行代码",
      "",
      "Happy coding!",
    ],
  },
};

export type Sample = keyof typeof samples;

// Only the three fixed snippets need highlighting before Monaco loads.
const highlight =
  /("[^"]*"|`[^`]*`|\b(?:const|function|return|for|of|string)\b|\w+(?=\()|#[\da-f]{6}|\d+px|[\w-]+(?=: )|\.[a-z]+(?= \{)|^# .*)/gi;

function SnippetLine({ line }: { line: string }) {
  return line.split(highlight).map((token, index) => {
    if (index % 2 === 0) return token;
    let style = "keyword";
    if (/^["`#\d]/.test(token)) style = "literal";
    else if (/^(greet|log|\.)/.test(token)) style = "function";
    else if (/^(string|name|display|gap|color|background)$/.test(token))
      style = "property";
    return (
      <span key={index} className={`syntax-${style}`}>
        {token}
      </span>
    );
  });
}

export function CodePreview({
  sample,
  onSelect,
  onOpen,
}: {
  sample: Sample;
  onSelect: (file: Sample) => void;
  onOpen: () => void;
}) {
  const file = samples[sample];
  return (
    <section className="code-preview" aria-label="协作示例">
      <div className="preview-toolbar">
        <div className="window-lights" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        <span className="preview-project">
          <FolderOpen size={16} aria-hidden="true" />
          weforge-demo
        </span>
        <div className="preview-people">
          {teammates.map(({ name, avatar }) => (
            <img key={name} src={avatar} alt={name} width="28" height="28" />
          ))}
          <button
            type="button"
            onClick={onOpen}
            aria-label="打开双人编辑体验"
            title="打开双人编辑体验"
          >
            <Maximize2 size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="preview-main">
        <div className="preview-files" role="group" aria-label="示例文件">
          <span className="preview-directory">
            <ChevronDown size={15} aria-hidden="true" /> 文件
          </span>
          {(Object.keys(samples) as Sample[]).map((filename) => (
            <button
              type="button"
              key={filename}
              onClick={() => onSelect(filename)}
              aria-pressed={filename === sample}
            >
              <span
                className={`file-mark ${samples[filename].language}`}
                aria-hidden="true"
              >
                {samples[filename].mark}
              </span>
              {filename}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="preview-code"
          aria-label={`在双人编辑器中体验 ${sample}`}
          onClick={onOpen}
        >
          <code aria-hidden="true">
            {file.lines.map((line, index) => {
              const peer = teammates[file.cursors.indexOf(index + 1)];
              return (
                <span className="preview-line" key={index}>
                  <span className="line-number">{index + 1}</span>
                  <span>
                    <SnippetLine line={line} />
                  </span>
                  {peer && (
                    <span className="preview-cursor" data-peer={peer.name}>
                      {peer.name}
                    </span>
                  )}
                </span>
              );
            })}
          </code>
        </button>
      </div>
    </section>
  );
}
