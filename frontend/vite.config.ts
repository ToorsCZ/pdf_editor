import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// Single self-contained dist/index.html for hosts that embed a static page (WebView, iframe)
export default defineConfig({
    plugins: [react(), viteSingleFile()],
});
