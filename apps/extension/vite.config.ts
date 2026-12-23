import { defineConfig, loadEnv } from "vite";
import pkg from "./package.json" with { type: "json" };
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const dev = mode === "development";
  const server = new URL(
    env.OPENTAB_SERVER_URL ||
      env.PLASMO_PUBLIC_SERVER_URL ||
      (dev ? "http://localhost:3000" : "https://opentab.sh"),
  );
  if (server.protocol !== "https:" && !(dev && server.hostname === "localhost"))
    throw new Error("Set OPENTAB_SERVER_URL to an HTTPS origin.");
  // Browser delivery connects directly to the Worker. OAuth uses the website origin.
  const api =
    server.origin === "https://opentab.sh"
      ? new URL("https://opentab-api.augusdogus.workers.dev")
      : server;
  return {
    publicDir: "assets",
    define: {
      OPENTAB_SERVER: JSON.stringify(server.origin),
      OPENTAB_API: JSON.stringify(api.origin),
    },
    build: {
      outDir: dev ? "build/chrome-mv3-dev" : "build/chrome-mv3-prod",
      rolldownOptions: {
        input: { popup: "popup.html", settings: "settings.html", background: "src/background.ts" },
        output: { entryFileNames: "[name].js" },
      },
    },
    plugins: [
      {
        name: "manifest",
        generateBundle() {
          this.emitFile({
            type: "asset",
            fileName: "manifest.json",
            source: JSON.stringify(
              {
                manifest_version: 3,
                minimum_chrome_version: "116",
                name: "OpenTab",
                version: pkg.version,
                description: "Share tabs with your devices.",
                icons: { 128: "icon.png" },
                action: { default_popup: "popup.html", default_icon: "icon.png" },
                background: { service_worker: "background.js", type: "module" },
                options_page: "settings.html",
                optional_host_permissions: ["https://*/*"],
                permissions: ["tabs", "contextMenus", "storage", "alarms"],
                host_permissions: Array.from(
                  new Set([server, api].map((url) => url.protocol + "//" + url.hostname + "/*")),
                ),
              },
              null,
              2,
            ),
          });
        },
      },
    ],
  };
});
