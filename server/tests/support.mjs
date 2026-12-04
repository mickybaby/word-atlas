import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const binary = process.env.ATLAS_TEST_RUST_BIN || join(root, "server/target/debug/word-atlas-server");

export async function launch(t, vars) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ATLAS_|SUB2_|ELEVENLABS_)/.test(key)));
  const child = spawn(binary, [], {
    cwd: root,
    env: { ...env, ATLAS_SERVER_MODE: "development", ATLAS_BASE: "/words/", PORT: "0", RUST_LOG: "info", ...vars },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await exited; } finally { clearTimeout(timeout); }
    }
  });

  const origin = await new Promise((resolve, reject) => {
    let logs = "";
    const timeout = setTimeout(() => reject(new Error(`Rust service startup timed out. ${logs} ${stderr}`)), 15000);
    timeout.unref();
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      logs += chunk;
      const match = logs.match(/Word Atlas listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    exited.then(([code]) => {
      clearTimeout(timeout);
      reject(new Error(`Rust service exited with code ${code}. ${logs} ${stderr}`));
    }, reject);
  });
  const request = async (path, options = {}) => {
    try {
      return await fetch(origin + path, options);
    } catch (error) {
      throw new Error(`Request to ${path} failed: ${error.cause || error}. ${stderr}`, { cause: error });
    }
  };
  return Object.assign(request, { origin });
}
