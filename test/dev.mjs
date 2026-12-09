// Start the relay locally with `wrangler dev` (workerd), for tests.
//   const r = await startRelay({ port: 8811, vars: { RATE_PER_SEC: "50" } });  ...  await r.stop();
// Also usable as a script: node test/dev.mjs [port]  (runs until killed).
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function killTree(pid) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch (_) { /* already gone */ }
}

/**
 * `wrangler dev` is normally answering in 1-3 s. On a machine that is saturated (several sweeps and a Lean build at once) a start
 * was seen to hang before it printed anything (a 158-byte wrangler log, no listener) and the 90 s wait then ran out with an empty
 * log. So one start gets START_MS; one that has not answered by then is killed and started again
 * (up to TRIES), and the error says what each try saw.
 */
const START_MS = 45000, TRIES = 3;

export async function startRelay({ port = 8811, vars = {}, quiet = true } = {}) {
  const wrangler = path.join(RELAY, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!fs.existsSync(wrangler)) throw new Error("run `npm install` first");
  const all = { ALLOWED_ORIGINS: "*", ...vars };
  const base = `http://127.0.0.1:${port}`;
  const seen = [];
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const persist = fs.mkdtempSync(path.join(os.tmpdir(), "gleanash-relay-"));
    const args = [wrangler, "dev", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", String(port + 1000),
      "--persist-to", persist, "--log-level", "warn", "--show-interactive-dev-session=false"];
    for (const [k, v] of Object.entries(all)) args.push("--var", `${k}:${v}`);
    const log = [];
    const p = spawn(process.execPath, args, { cwd: RELAY, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
    p.stdout.on("data", (d) => { log.push(String(d)); if (!quiet) process.stdout.write(d); });
    p.stderr.on("data", (d) => { log.push(String(d)); if (!quiet) process.stderr.write(d); });
    const t0 = Date.now();
    let up = false, why = "";
    for (;;) {
      if (p.exitCode !== null) { why = `wrangler exited (${p.exitCode}): ${log.join("")}`; break; }
      try { const r = await fetch(base + "/health", { signal: AbortSignal.timeout(3000) }); if (r.ok) { up = true; break; } why = `/health answered ${r.status}`; } catch (e) { why = String(e && e.cause && e.cause.code || e && e.name || e); }
      if (Date.now() - t0 > START_MS) { why = `no answer in ${START_MS / 1000} s (last: ${why}; output: ${JSON.stringify(log.join("").slice(0, 500))})`; break; }
      await sleep(300);
    }
    if (up) {
      return {
        port, http: base, ws: `ws://127.0.0.1:${port}`, log, pid: p.pid,
        async stop() { killTree(p.pid); for (let i = 0; i < 50 && p.exitCode === null; i++) await sleep(100); try { fs.rmSync(persist, { recursive: true, force: true }); } catch (_) { /* in use */ } },
      };
    }
    killTree(p.pid);
    for (let i = 0; i < 50 && p.exitCode === null; i++) await sleep(100);
    try { fs.rmSync(persist, { recursive: true, force: true }); } catch (_) { /* in use */ }
    seen.push(`try ${attempt}: ${why}`);
    if (p.exitCode !== null && /exited/.test(why) && /already in use|EADDRINUSE/i.test(why)) break; // another process holds the port: starting again changes nothing
  }
  throw new Error("relay did not start: " + seen.join(" | "));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const r = await startRelay({ port: +(process.argv[2] || 8811), quiet: false });
  console.log(`relay on ${r.ws}`);
  const stop = async () => { await r.stop(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
