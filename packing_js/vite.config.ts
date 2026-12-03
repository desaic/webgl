import { defineConfig } from "vite";
import fs from "node:fs";
import path from "node:path";

// Minimal local file middleware so the standalone app can read F:/meshes/... directly in dev
function localFilePlugin() {
  return {
    name: "local-files",
    configureServer(server: any) {
      server.middlewares.use("/api/file", (req: any, res: any, next: any) => {
        const u = new URL(req.url, "http://localhost");
        const p = u.searchParams.get("path");
        if (!p || !fs.existsSync(p)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        res.end(fs.readFileSync(p));
      });
      server.middlewares.use("/api/list", (req: any, res: any, next: any) => {
        const u = new URL(req.url, "http://localhost");
        const dir = u.searchParams.get("path") || ".";
        if (!fs.existsSync(dir)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const entries = fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
          name: d.name,
          dir: d.isDirectory(),
        }));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ path: dir.replace(/\\/g, "/"), parent: path.dirname(dir).replace(/\\/g, "/"), entries }));
      });
    },
  };
}

export default defineConfig({
  plugins: [localFilePlugin()],
  server: { port: 9008 },
});
