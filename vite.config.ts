import { defineConfig } from "vite";

// Pages: index.html = the overlay (what Tauri loads), settings.html = the settings window,
// viewer.html = the M0 animation viewer (dev tool).
export default defineConfig({
  build: { rolldownOptions: { input: { overlay: "index.html", settings: "settings.html", viewer: "viewer.html" } } },
});
