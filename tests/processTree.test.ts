import { spawn } from "node:child_process";
import { expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without types
import { descendants, stopTree } from "../scripts/process-tree.mjs";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Like `opennextjs-cloudflare preview`: a parent stuck in spawnSync, and a child that ignores SIGTERM. */
async function startTree() {
  const grandchild = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("ready")`;
  const parent = `require("child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" })`;
  const root = spawn(process.execPath, ["-e", parent], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => root.stdout.once("data", resolve));
  const [child] = descendants(root.pid) as number[];
  return { root, child };
}

it("stopTree stops a child that ignores SIGTERM", async () => {
  const { root, child } = await startTree();
  expect(alive(child)).toBe(true);
  await stopTree(root.pid, { graceMs: 300 });
  await expect.poll(() => alive(child)).toBe(false);
  await expect.poll(() => alive(root.pid!)).toBe(false);
});

it("stopTree stops known children after their parent was killed", async () => {
  const { root, child } = await startTree();
  root.kill("SIGKILL");
  await new Promise((resolve) => root.once("exit", resolve));
  expect(alive(child)).toBe(true);
  await stopTree(root.pid, { graceMs: 300, known: [child] });
  await expect.poll(() => alive(child)).toBe(false);
});
