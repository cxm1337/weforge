import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import * as Y from "yjs";

const server = `import { createServer } from "node:http";

const message = "你好，WeForge！";

createServer((_request, response) => {
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
  });
  response.end(\`<!doctype html>
    <html lang="zh-CN">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>WeForge · 我的第一个项目</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center;
        background: #e6f5ee; color: #12392e; font: 1.1rem system-ui; }
      main { padding: 2rem; }
      h1 { font-size: clamp(2rem, 6vw, 4rem); }
    </style>
    <main>
      <h1>\${message}</h1>
      <p>修改 server.mjs，保存后重新同步并启动服务。</p>
    </main></html>\`);
}).listen(3000, "0.0.0.0", () => console.log("预览已就绪 · 3000"));
`;

const guide = `# 我的第一个 Node.js 项目

打开 server.mjs，和队友一起改一句问候语。

1. 等状态栏显示「已保存」或「已同步」。
2. 在已配置 Docker 的环境中，点击「启动环境」。
3. 打开终端，输入 node server.mjs，再打开预览。

再次修改代码后，停止旧进程，同步文件并重新运行命令。
`;

export function initialText(content: string): Buffer {
  const doc = new Y.Doc();
  try {
    doc.getText("content").insert(0, content);
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally {
    doc.destroy();
  }
}

// Seed both documents in the transaction that creates the workspace.
export async function seedNodeTemplate(
  client: PoolClient,
  workspaceId: string,
) {
  await client.query(
    `UPDATE weforge_collab.documents
       SET revision=1, checkpoint_revision=1, checkpoint=$2
     WHERE workspace_id=$1 AND name='README.md' AND revision=0 AND NOT deleted`,
    [workspaceId, initialText(guide)],
  );
  await client.query(
    `INSERT INTO weforge_collab.documents
      (workspace_id, file_id, name, revision, checkpoint_revision, checkpoint)
     VALUES ($1,$2,'server.mjs',1,1,$3)`,
    [workspaceId, randomUUID(), initialText(server)],
  );
}
