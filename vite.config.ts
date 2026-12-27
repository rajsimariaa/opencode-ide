import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

// Frontend source lives in ui/, built output goes to ui/dist (referenced by
// tauri.conf.json as frontendDist).
export default defineConfig({
  root: fileURLToPath(new URL("./ui", import.meta.url)),
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: fileURLToPath(new URL("./ui/dist", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    // No source maps in release builds: they roughly double the frontend
    // bundle size on disk (and inside the installers) for no user benefit.
    sourcemap: false,
  },
});
