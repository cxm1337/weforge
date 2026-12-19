import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../apps/web/", import.meta.url));
const out = fileURLToPath(new URL("../dist/playground/", import.meta.url));
// Bundle the same React guide and Monaco editor as a single file:// page.
// No dev server, environment secrets, CDN or online login is needed.
const result = await build({
  root,
  configFile: false,
  mode: "standalone",
  publicDir: false,
  envDir: false,
  plugins: [
    react(),
    {
      name: "standalone-worker",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/document-editor.ts"))
          return code.replace(
            "editor.worker.js?worker",
            "editor.worker.js?worker&inline",
          );
      },
    },
  ],
  build: {
    write: false,
    license: { fileName: "licenses.md" },
    target: "es2022",
    assetsInlineLimit: 1024 * 1024,
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(root, "src/standalone.tsx"),
      output: { inlineDynamicImports: true },
    },
  },
});
const files = [result].flat().flatMap((x) => x.output);
const scripts = files.filter((f) => f.type === "chunk");
const styles = files.filter(
  (f) => f.type === "asset" && f.fileName.endsWith(".css"),
);
const notices = files.find((f) => f.fileName === "licenses.md");
if (
  !notices ||
  scripts.length !== 1 ||
  styles.length !== 1 ||
  files.length !== 3
)
  throw Error(
    "Unexpected offline assets: " + files.map((f) => f.fileName).join(", "),
  );
const icon = await readFile(resolve(root, "src/art/mark.png"));
const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" type="image/png" href="data:image/png;base64,${icon.toString("base64")}">
  <title>WeForge · 双人编辑体验</title>
  <style>${String(styles[0].source).replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body>
  <div id="root"></div>
  <template id="third-party-licenses"><pre>${String(notices.source).replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</pre></template>
  <noscript>请在浏览器中启用 JavaScript，体验双人编辑。</noscript>
  <script type="module">${scripts[0].code.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>`;
await mkdir(out, { recursive: true });
const file = resolve(out, "WeForge.html");
await writeFile(file, html);
console.log("双击打开 " + file);
