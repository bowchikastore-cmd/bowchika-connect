import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const registry = await mkdtemp(join(tmpdir(), "bowchika-worker-registry-"));
const port = 18765;
const base = `http://127.0.0.1:${port}`;
const worker = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js", "preview", "--config", "vite.worker.config.ts",
  "--port", String(port), "--strictPort", "--host", "127.0.0.1",
], {
  env: { ...process.env, CLOUDFLARE_DEV_REGISTRY_PATH: registry },
  stdio: ["ignore", "pipe", "pipe"],
});
const workerExited = once(worker, "exit");
let diagnostics = "";
for (const output of [worker.stdout, worker.stderr]) {
  output.on("data", (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-12000); });
}

function fetchLocal(path) {
  return fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(5000) });
}

try {
  const deadline = Date.now() + 35_000;
  let root;
  while (!root && Date.now() < deadline && worker.exitCode === null && worker.signalCode === null) {
    try { root = await fetchLocal("/"); } catch { await delay(250); }
  }
  assert.ok(root, "Worker preview did not start");
  assert.equal(root.status, 200);
  assert.match(root.headers.get("content-type") ?? "", /text\/html/);
  const html = await root.text();
  assert.match(html, /<html/);
  const clientScript = html.match(/"(\/assets\/entry\.client-[^"/]+\.js)"/);
  assert.ok(clientScript, "SSR did not emit a React Router client entry");
  assert.equal((await fetchLocal(clientScript[1])).status, 200);
  const mark = await fetchLocal("/bowchika-mark.svg");
  assert.equal(mark.status, 200);
  assert.match(mark.headers.get("content-type") ?? "", /image\/svg/);
  assert.equal((await fetchLocal("/app")).status, 410);
  assert.equal((await fetchLocal("/api/campaign-worker")).status, 404);
  assert.equal((await fetchLocal("/webhooks/whatsapp")).status, 403);
  console.log("Workers runtime passed SSR, client assets, and unauthorized route checks.");
} catch (error) {
  console.error(diagnostics);
  throw error;
} finally {
  if (worker.exitCode === null && worker.signalCode === null) worker.kill();
  await workerExited;
  await rm(registry, { recursive: true, force: true });
}
