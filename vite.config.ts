import { defineConfig } from "vite";

// Two pages: index.html = the overlay (what Tauri loads), viewer.html = the M0 animation viewer (dev tool).
export default defineConfig({
  build: { rolldownOptions: { input: { overlay: "index.html", viewer: "viewer.html" } } },
});
