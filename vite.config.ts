import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        ws: true
      }
    }
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (
            id.includes("/node_modules/react-markdown/") ||
            id.includes("/node_modules/remark-") ||
            id.includes("/node_modules/unified/") ||
            id.includes("/node_modules/micromark") ||
            id.includes("/node_modules/mdast-") ||
            id.includes("/node_modules/hast-") ||
            id.includes("/node_modules/unist-") ||
            id.includes("/node_modules/vfile")
          ) {
            return "vendor-markdown";
          }
          if (
            id.includes("/node_modules/katex/") ||
            id.includes("/node_modules/rehype-katex/")
          ) {
            return "vendor-katex";
          }
          if (
            id.includes("/node_modules/@codemirror/") ||
            id.includes("/node_modules/@lezer/")
          ) {
            return "vendor-codemirror";
          }
          if (id.includes("/node_modules/@xterm/")) {
            return "vendor-xterm";
          }
          return undefined;
        }
      }
    }
  }
});
