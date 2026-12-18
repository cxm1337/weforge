import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const envDir = fileURLToPath(new URL("../../infra/dev", import.meta.url));
  const env = loadEnv(mode, envDir, ["API_PORT"]);
  const proxy = {
    "/api": {
      target: `http://127.0.0.1:${env.API_PORT || "3001"}`,
      ws: true,
      changeOrigin: false,
    },
  };

  return {
    plugins: [react()],
    // Pre-bundle the demo's dynamic imports together to keep one Yjs instance.
    optimizeDeps: { include: ["yjs", "y-monaco", "y-protocols/awareness"] },
    envDir,
    server: { host: "127.0.0.1", proxy },
    preview: { host: "127.0.0.1", proxy },
  };
});
