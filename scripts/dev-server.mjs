import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { loadEnv } from "vite";

const args = process.argv.slice(2);
const preview = args[0] === "preview";
if (preview) args.shift();
const modeOption = args.indexOf("--mode");
const mode = args.find(value => value.startsWith("--mode="))?.slice(7) ||
  (modeOption < 0 ? undefined : args[modeOption + 1]) ||
  (preview ? "production" : "development");
const env = {
  ...loadEnv(mode, process.cwd(), ["ATLAS_", "SUB2_", "ELEVENLABS_"]),
  ...process.env,
};

let backend;
let frontend;
let stopping = false;
function stop(signal) {
  stopping = true;
  for (const child of [frontend, backend]) {
    if (child?.exitCode === null && child?.signalCode === null) child.kill(signal);
  }
}
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

async function startBackend() {
  backend = spawn("cargo", ["run", "--locked", "--manifest-path", "server/Cargo.toml"], {
    env: {
      ...env,
      ATLAS_HOST: "127.0.0.1",
      ATLAS_SERVER_MODE: preview && env.ATLAS_PERSONAL_ONLY !== "true" ? "production" : "development",
      PORT: "0",
      RUST_LOG: "word_atlas_server=info",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stdout = createInterface({ input: backend.stdout });
  return new Promise((resolve, reject) => {
    backend.once("error", reject);
    backend.once("exit", (code) => reject(new Error(`Rust backend exited during startup (${code}).`)));
    stdout.on("line", (line) => {
      console.log(line);
      const address = /Word Atlas listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
      if (address) resolve(address);
    });
  });
}

try {
  if (!env.ATLAS_RUST_DEV_URL && existsSync("server/Cargo.toml") && env.ATLAS_DATABASE_URL?.trim()) {
    env.ATLAS_RUST_DEV_URL = await startBackend();
  }
  if (!stopping) {
    frontend = spawn(process.execPath, [
      "node_modules/vite/bin/vite.js", ...(preview ? ["preview"] : []),
      "--host", "0.0.0.0", ...args,
    ], { env, stdio: "inherit" });
    const frontendExit = once(frontend, "exit");
    const [code] = await (backend ? Promise.race([frontendExit, once(backend, "exit")]) : frontendExit);
    if (!stopping) process.exitCode = code ?? 1;
  }
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  stop("SIGTERM");
}
