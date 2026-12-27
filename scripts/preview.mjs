// `npm run preview`: build the Worker, migrate the local D1, then serve it in workerd.
//
// Why not call `opennextjs-cloudflare preview` directly: it blocks in spawnSync, so SIGTERM doesn't
// stop it, and killing whatever listens on the port only stops workerd listening. Either way wrangler
// and its helpers (over 1 GB) keep running unseen. This script stops the whole tree when:
//   - it gets Ctrl-C, SIGTERM or SIGHUP, or the npm process that started it is gone
//   - the port stops listening (someone ran `lsof -ti:8787 | xargs kill`)
//   - it has run for PREVIEW_MAX_HOURS (default 4), in case it was forgotten
//
//   npm run preview -- --port 8799 --persist-to <dir>     (extra arguments go to `wrangler dev`)
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { descendants, stopTree } from "./process-tree.mjs";

const args = process.argv.slice(2);
const { values } = parseArgs({
  args,
  strict: false,
  options: { port: { type: "string" }, "persist-to": { type: "string" } },
});
const port = Number(values.port ?? 8787);
const maxHours = Number(process.env.PREVIEW_MAX_HOURS ?? 4);
if (!Number.isInteger(port) || !(maxHours > 0)) {
  console.error("preview: --port must be a whole number and PREVIEW_MAX_HOURS must be above 0.");
  process.exit(1);
}

const bin = (name) => path.join(process.cwd(), "node_modules", ".bin", name);
const parent = process.ppid;
const deadline = Date.now() + maxHours * 3_600_000;
let child;
let known = []; // the server's processes at the last check
let stopping = false;

async function stop(reason, code) {
  if (stopping) return;
  stopping = true;
  console.log(`preview: ${reason}; stopping the server and everything it started.`);
  if (child) await stopTree(child.pid, { known });
  process.exit(code);
}

for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(name, () => void stop(`got ${name}`, code));
}

function run(command, commandArgs) {
  return new Promise((resolve) => {
    child = spawn(command, commandArgs, { stdio: "inherit" });
    child.on("error", (e) => {
      console.error(`preview: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** False only when the connection is refused on both loopback addresses: a busy server still counts as listening. */
async function listening() {
  const open = (host) =>
    new Promise((resolve) => {
      const socket = net.connect({ port, host });
      const done = (result) => {
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(2000, () => done(true));
      socket.on("connect", () => done(true));
      socket.on("error", () => done(false));
    });
  return (await Promise.all(["127.0.0.1", "::1"].map(open))).includes(true);
}

let serving = false;
let seenUp = false;
let misses = 0;
async function watch() {
  if (process.ppid !== parent) return stop("the process that started it is gone", 1);
  if (Date.now() > deadline) return stop(`ran for ${maxHours} h (PREVIEW_MAX_HOURS)`, 0);
  if (serving) {
    if (child.exitCode === null && child.signalCode === null) known = descendants(child.pid);
    if (await listening()) {
      seenUp = true;
      misses = 0;
    } else if (seenUp && ++misses >= 3) {
      return stop(`port ${port} stopped listening`, 0);
    }
  }
  setTimeout(watch, 2000);
}

if (await listening()) {
  console.error(`preview: port ${port} is already in use. Stop that server first, or pass -- --port <other>.`);
  process.exit(1);
}
void watch();

const persist = values["persist-to"] ? ["--persist-to", String(values["persist-to"])] : [];
const steps = [
  ["npm", ["run", "cf:build"]],
  ["npm", ["run", "cf:migrate:local", "--", ...persist]],
];
for (const [command, commandArgs] of steps) {
  const code = await run(command, commandArgs);
  if (stopping) await new Promise(() => {}); // stop() exits the process
  if (code !== 0) process.exit(code);
}
serving = true;
const code = await run(bin("opennextjs-cloudflare"), ["preview", ...args]);
// If only the wrapper died (kill -9), wrangler is still running: stop that too.
await stop("the server exited", code);
