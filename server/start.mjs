import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sirv from "sirv";
import { createLibrary } from "./library.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = new URL("../dist/", import.meta.url);
if (!existsSync(new URL("index.html", dist))) {
  console.error("Run npm run build first.");
  process.exit(1);
}
const base = "/" + (process.env.ATLAS_BASE || "").replace(/^\/+|\/+$/g, "");
const mount = base === "/" ? base : base + "/";
if (
  process.env.ATLAS_REQUIRE_STORAGE === "true" &&
  ["ATLAS_DATABASE_URL", "ATLAS_S3_ENDPOINT", "ATLAS_S3_ACCESS_KEY", "ATLAS_S3_SECRET_KEY"].some(
    (key) => !process.env[key]?.trim(),
  )
) {
  console.error("The online image requires ATLAS_DATABASE_URL and the RustFS endpoint and credentials.");
  process.exit(1);
}
const library = createLibrary({ root, base: mount, production: true });
const staticFiles = sirv(fileURLToPath(dist), { dev: true, maxAge: 0 });
const port = Number(process.env.PORT || 5188);
const host = process.env.ATLAS_HOST || "127.0.0.1";
library.start();
const server = createServer((req, res) => {
  library.middleware(req, res, () => {
    if (req.url === base && base !== "/") {
      res.writeHead(308, { Location: mount }).end();
      return;
    }
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      req.url?.startsWith(mount)
    ) {
      req.url = "/" + req.url.slice(mount.length);
      let pathname;
      try {
        pathname = decodeURIComponent(req.url.split("?")[0]);
      } catch {
        res.writeHead(400).end("Bad request");
        return;
      }
      if (
        pathname.split(/[\\/]/).some((segment) => segment.startsWith(".")) ||
        pathname.includes("\0")
      ) {
        res.writeHead(404).end("Not found");
        return;
      }
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      if (!range || (range[2] && Number(range[2]) < Number(range[1])))
        delete req.headers.range;
      staticFiles(req, res, () => res.writeHead(404).end("Not found"));
      return;
    }
    res.writeHead(404).end("Not found");
  });
});
server.listen(port, host, () =>
  console.log(`Word Atlas listening on http://${host}:${port}${mount}`),
);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => void library.stop().catch((error) => {
      console.error("Word Atlas shutdown:", error.code || error.name);
    }));
  });
}
