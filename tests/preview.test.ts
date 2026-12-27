/**
 * scripts/preview.mjs leaves nothing running, however it or its steps end. Runs the real script in a
 * temporary project whose build and server are stand-ins that start a helper ignoring SIGTERM.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without types
import { startGroup } from "../scripts/process-group.mjs";

const script = path.resolve(__dirname, "../scripts/preview.mjs");
let dir: string;
let supervisor: ChildProcess | undefined;
let groups: number[] = [];

const pidFile = (name: string) => path.join(dir, `${name}.pid`);
const pid = (name: string) => Number(fs.readFileSync(pidFile(name), "utf8") || Number.NaN);
const alive = (id: number) => {
  try {
    process.kill(id, 0);
    return true;
  } catch {
    return false;
  }
};
const started = (name: string) =>
  expect.poll(() => fs.existsSync(pidFile(name)) && pid(name) > 0, { timeout: 15_000 }).toBe(true);
const gone = (name: string) => expect.poll(() => alive(pid(name)), { timeout: 25_000 }).toBe(false);

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** `listen`: the stand-in server closes its port at once, or only after the script has connected to it. */
async function preview({ buildHangs = false, listen = "" as "" | "closes at once" | "until seen", env = {} as Record<string, string> } = {}) {
  const port = await freePort();
  const record = (name: string) => `require("fs").writeFileSync(${JSON.stringify(pidFile(name))}, String(process.pid));`;
  fs.writeFileSync(path.join(dir, "helper.js"), `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); ${record("helper")}`);
  const hang = `require("child_process").spawnSync(process.execPath, ["helper.js"], { stdio: "inherit" });`;
  fs.writeFileSync(path.join(dir, "build.js"), buildHangs ? record("build") + hang : "");
  fs.writeFileSync(
    path.join(dir, "listener.js"),
    `const server = require("net").createServer().listen(${port}, "127.0.0.1");
     server.on(${JSON.stringify(listen === "until seen" ? "connection" : "listening")}, () => setTimeout(() => process.exit(), 200));`,
  );
  const startListener = listen ? `require("child_process").spawn(process.execPath, ["listener.js"]);` : "";
  fs.mkdirSync(path.join(dir, "node_modules/.bin"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "node_modules/.bin/opennextjs-cloudflare"),
    `#!/usr/bin/env node\n${record("server")} ${startListener} ${hang}`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ scripts: { "cf:build": "node build.js", "cf:migrate:local": "node -e 0" } }),
  );
  supervisor = spawn(process.execPath, [script, "--port", String(port)], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-"));
});
afterEach(() => {
  supervisor?.kill("SIGKILL");
  for (const id of groups.filter(alive)) process.kill(-id, "SIGKILL");
  groups = [];
  for (const name of ["build", "server", "helper"]) {
    if (fs.existsSync(pidFile(name)) && alive(pid(name))) process.kill(pid(name), "SIGKILL");
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const kill = (name: string) => process.kill(pid(name), "SIGKILL");

it("the build step is killed", { timeout: 40_000 }, async () => {
  await preview({ buildHangs: true });
  await started("helper");
  kill("build");
  await gone("helper");
});

it("the server process is killed as soon as it has started its helper", { timeout: 40_000 }, async () => {
  await preview();
  await started("helper");
  kill("server");
  await gone("helper");
});

it("the port closes again before it was ever seen open", { timeout: 40_000 }, async () => {
  await preview({ listen: "closes at once", env: { PREVIEW_START_SECONDS: "3" } });
  await started("helper");
  await gone("helper");
  await gone("server");
});

it("the port stops listening", { timeout: 40_000 }, async () => {
  await preview({ listen: "until seen" });
  await started("helper");
  await gone("helper");
  await gone("server");
});

it.each(["SIGTERM", "SIGKILL"] as const)("the script itself gets %s", { timeout: 40_000 }, async (signal) => {
  await preview();
  await started("helper");
  supervisor!.kill(signal);
  await gone("helper");
  await gone("server");
});

// Ubuntu's /bin/sh is dash, macOS's is bash; where both exist, check both.
it.each(["/bin/sh", "/bin/dash"].filter((shell) => fs.existsSync(shell)))(
  "the watcher works in %s, for a process that ignores SIGTERM too",
  { timeout: 40_000 },
  async (shell) => {
    const polite = await startGroup(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { shell });
    groups.push(polite.pid);
    const start = Date.now();
    await polite.stop();
    expect(alive(polite.pid)).toBe(false);
    expect(Date.now() - start).toBeLessThan(4500); // SIGTERM was enough

    const file = JSON.stringify(pidFile("helper"));
    const stubborn = await startGroup(
      process.execPath,
      ["-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); require("fs").writeFileSync(${file}, String(process.pid))`],
      { shell },
    );
    groups.push(stubborn.pid);
    await started("helper");
    await stubborn.stop();
    await gone("helper");
  },
);

// Write 1 gives the watcher the group id, write 2 lets the command run.
it.each([1, 2])("killed while starting a command, before write %i: the command never runs", { timeout: 20_000 }, async (n) => {
  const file = path.join(dir, "ran");
  const code = `
    const { Socket } = await import("node:net");
    const { startGroup } = await import(${JSON.stringify(pathToFileURL(path.resolve(__dirname, "../scripts/process-group.mjs")).href)});
    const write = Socket.prototype.write;
    let writes = 0;
    Socket.prototype.write = function (...args) {
      if (++writes === ${n}) process.kill(process.pid, "SIGKILL");
      return write.apply(this, args);
    };
    await startGroup("/usr/bin/touch", [${JSON.stringify(file)}]);
    setInterval(() => {}, 1000);`;
  supervisor = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  const signal = await new Promise((resolve) => supervisor!.once("exit", (_code, s) => resolve(s)));
  expect(signal).toBe("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(fs.existsSync(file)).toBe(false);
});

it("a killed watcher takes the command with it", { timeout: 20_000 }, async () => {
  // A stand-in shell: runs the command's gate normally, but as the watcher it takes the id and dies.
  const shell = path.join(dir, "shell");
  fs.writeFileSync(shell, `#!/bin/sh\ncase "$2" in *trap*) read -r _; sleep 1; kill -9 $$ ;; esac\nexec /bin/sh "$@"\n`, { mode: 0o755 });
  const group = await startGroup(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { shell });
  groups.push(group.pid);
  expect(alive(group.pid)).toBe(true);
  await group.exited;
  await group.stop();
  expect(alive(group.pid)).toBe(false);
});
