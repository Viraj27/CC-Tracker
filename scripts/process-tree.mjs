// Stop a process together with everything it started (used by scripts/preview.mjs).
import { execFileSync } from "node:child_process";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every running process below `rootPid`, not including `rootPid` itself. */
export function descendants(rootPid) {
  const children = new Map();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found = [];
  const queue = [rootPid];
  while (queue.length) {
    for (const pid of children.get(queue.shift()) ?? []) {
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false; // already gone
  }
}

/**
 * SIGTERM the whole tree, then SIGKILL whatever is still there after `graceMs`.
 * `known`: pids seen in the tree earlier, for when `rootPid` has died and its children can't be found through it.
 */
export async function stopTree(rootPid, { graceMs = 5000, known = [] } = {}) {
  const pids = new Set([rootPid, ...known].flatMap((pid) => [pid, ...descendants(pid)]));
  for (const pid of pids) signal(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  let alive = [...pids];
  while (alive.length && Date.now() < deadline) {
    await wait(100);
    alive = alive.filter((pid) => signal(pid, 0));
  }
  // Include anything the survivors started in the meantime.
  for (const pid of new Set(alive.flatMap((p) => [p, ...descendants(p)]))) signal(pid, "SIGKILL");
}
