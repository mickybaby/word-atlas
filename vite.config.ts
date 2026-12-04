import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import type { ViteDevServer } from "vite";

export default defineConfig(({ mode }) => {
  const env = {
    ...loadEnv(mode, process.cwd(), ["ATLAS_", "SUB2_", "ELEVENLABS_"]),
    ...process.env,
  };
  const base = "/" + (env.ATLAS_BASE || "").replace(/^\/+|\/+$/g, "");
  const normalizedBase = base === "/" ? base : base + "/";
  const managed = !!env.ATLAS_DATABASE_URL && env.ATLAS_PERSONAL_ONLY !== "true";
  const proxy = env.ATLAS_RUST_DEV_URL
    ? {
        [normalizedBase + "api/library/"]: { target: env.ATLAS_RUST_DEV_URL },
        "/local/": { target: env.ATLAS_RUST_DEV_URL },
        ...(managed ? {
          [normalizedBase + "sw.js"]: { target: env.ATLAS_RUST_DEV_URL },
        } : {}),
      }
    : undefined;
  const configureMedia = (
    server: Pick<ViteDevServer, "middlewares">,
  ) => {
    if (!managed) return;
    server.middlewares.use((req, res, next) => {
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (pathname.startsWith(normalizedBase) &&
          /^(?:(?:public|dist)\/)?(?:atlas|local)(?:\/|$)/i.test(pathname.slice(normalizedBase.length))) {
        res.writeHead(404, { "Cache-Control": "no-store" }).end();
        return;
      }
      next();
    });
  };
  return {
    // Deploy under a sub-path with ATLAS_BASE=/words/ npm run build
    base: normalizedBase,
    plugins: [
      react(),
      {
        name: "private-local-library",
        configureServer: configureMedia,
        configurePreviewServer: configureMedia,
      },
    ],
    server: {
      port: 5188,
      strictPort: true,
      proxy,
      fs: {
        deny: [
          "**/.local/**",
          ".env",
          ".env.*",
          "*.{crt,pem}",
          "**/.git/**",
          ...(managed ? ["**/public/atlas/**", "**/dist/atlas/**"] : []),
        ],
      },
    },
    preview: {
      port: 5188,
      strictPort: true,
      proxy,
    },
    build: { chunkSizeWarningLimit: 600 },
  };
});
