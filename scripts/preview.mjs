// `npm run preview`: build the Worker, migrate the local D1, then serve it in workerd.
//
// Why not call `opennextjs-cloudflare preview` directly: it blocks in spawnSync, so SIGTERM doesn't
// stop it, and killing whatever listens on the port only stops workerd listening. Either way wrangler
// and its helpers (over 1 GB) keep running unseen. This script stops everything it started when:
//   - it gets Ctrl-C, SIGTERM or SIGHUP, is killed outright, or the npm process that started it is gone
//   - a step ends or dies
//   - the port stops listening (someone ran `lsof -ti:8787 | xargs kill`), or never starts to
//   - it has run for PREVIEW_MAX_HOURS (default 4), in case it was forgotten
//
//   npm run preview -- --port 8799 --persist-to <dir>     (extra arguments go to `wrangler dev`)
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { startGroup } from "./process-group.mjs";

const args = process.argv.slice(2);
const { values } = parseArgs({
  args,
  strict: false,
  options: { port: { type: "string" }, ip: { type: "string" }, "persist-to": { type: "string" } },
});
const port = Number(values.port ?? 8787);
// Where to look for the server: loopback, unless --ip names one particular address.
const hosts = [undefined, "*", "0.0.0.0", "::", "localhost"].includes(values.ip) ? ["127.0.0.1", "::1"] : [String(values.ip)];
const maxHours = Number(process.env.PREVIEW_MAX_HOURS ?? 4);
const startSeconds = Number(process.env.PREVIEW_START_SECONDS ?? 120); // for the server alone, after the build
if (!Number.isInteger(port) || port < 1 || port > 65535 || !(maxHours > 0) || !(startSeconds > 0)) {
  console.error("preview: --port must be from 1 to 65535; PREVIEW_MAX_HOURS and PREVIEW_START_SECONDS must be above 0.");
  process.exit(1);
}

const parent = process.ppid;
const deadline = Date.now() + maxHours * 3_600_000;
let group;
let stopping = false;

async function stop(reason, code) {
  if (stopping) return;
  stopping = true;
  console.log(`preview: ${reason}; stopping everything it started.`);
  await group?.stop();
  process.exit(code);
}

for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(name, () => void stop(`got ${name}`, code));
}

/** False only when every address refuses the connection: a busy server still counts as listening. */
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
  return (await Promise.all(hosts.map(open))).includes(true);
}

let servingSince = 0;
let seenUp = false;
let misses = 0;
async function watch() {
  if (process.ppid !== parent) return stop("the process that started it is gone", 1);
  if (Date.now() > deadline) return stop(`ran for ${maxHours} h (PREVIEW_MAX_HOURS)`, 0);
  if (servingSince) {
    if (await listening()) {
      seenUp = true;
      misses = 0;
    } else if (seenUp && ++misses >= 3) {
      return stop(`port ${port} stopped listening`, 0);
    } else if (!seenUp && Date.now() > servingSince + startSeconds * 1000) {
      return stop(`port ${port} wasn't listening after ${startSeconds} s (PREVIEW_START_SECONDS)`, 1);
    }
  }
  setTimeout(watch, 1000);
}

if (await listening()) {
  console.error(`preview: port ${port} is already in use. Stop that server first, or pass -- --port <other>.`);
  process.exit(1);
}
void watch();

const persist = values["persist-to"] ? ["--persist-to", String(values["persist-to"])] : [];
for (const [command, commandArgs] of [
  ["npm", ["run", "cf:build"]],
  ["npm", ["run", "cf:migrate:local", "--", ...persist]],
]) {
  if (stopping) break;
  group = await startGroup(command, commandArgs);
  if (stopping) await group.stop(); // the signal came while it was starting
  const code = await group.exited;
  if (code !== 0) await stop(`${command} ${commandArgs.slice(0, 2).join(" ")} failed`, code);
  await group.stop(); // helpers that outlived the step
}
if (!stopping) {
  servingSince = Date.now();
  group = await startGroup(path.join(process.cwd(), "node_modules", ".bin", "opennextjs-cloudflare"), ["preview", ...args]);
  if (stopping) await group.stop();
  await stop("the server exited", await group.exited);
}
