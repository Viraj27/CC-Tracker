// Run a command so that it, and everything it starts, can always be stopped (used by scripts/preview.mjs).
import { spawn } from "node:child_process";

// Reads a process group id, waits for stdin to close, then stops the group: SIGTERM, and SIGKILL after
// 5 s for whatever is left. No `--` before the negative id: dash (Ubuntu's /bin/sh) rejects it.
const WATCHER = `
trap '' TERM INT HUP
read -r group || exit 0
read -r _
kill -TERM "-$group" 2>/dev/null || exit 0
i=0
while [ $i -lt 50 ]; do
  sleep 0.1
  kill -0 "-$group" 2>/dev/null || exit 0
  i=$((i + 1))
done
kill -KILL "-$group" 2>/dev/null
exit 0
`;

// Becomes the command once told to on fd 3; ends instead if that pipe closes first.
const GATE = `read -r _ <&3 || exit 1; exec 3<&-; exec "$@"`;

/**
 * Start `command` in its own process group. Members stay in the group even when the process that started
 * them dies, so nothing has to be tracked by pid. A separate watcher does the stopping: the pipe to it
 * closes when `stop()` is called and also when this process dies in any way, `kill -9` included.
 * The command only runs once the watcher has its group id, so at no point does it run unwatched.
 */
export async function startGroup(command, args, { shell = "/bin/sh" } = {}) {
  const watcher = spawn(shell, ["-c", WATCHER], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  const watcherExit = new Promise((resolve) => watcher.on("exit", resolve));
  await new Promise((resolve, reject) => {
    watcher.on("spawn", resolve);
    watcher.on("error", reject);
  });
  watcher.stdin.on("error", () => {}); // reported by the write below, or by watcherExit

  // No stdin: outside the terminal's foreground group it isn't usable. Ctrl-C reaches our own process instead.
  const child = spawn(shell, ["-c", GATE, "sh", command, ...args], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
    detached: true,
  });
  const exited = new Promise((resolve) => {
    child.on("error", (e) => {
      console.error(`${command}: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  const gate = child.stdio[3];
  gate?.on("error", () => {}); // the command is gone; `exited` resolves
  if (child.pid) {
    const failed = await new Promise((resolve) => watcher.stdin.write(`${child.pid}\n`, resolve));
    if (!failed) gate.write("go\n");
    gate.end();
  }

  let stopping = false;
  const stopped = watcherExit.then((code) => {
    // Only the watcher may be missing here: if it was killed, stop the group without it.
    if ((stopping && code === 0) || !child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // nothing left
    }
  });
  return {
    pid: child.pid,
    exited,
    /** Stop whatever is left of the group; resolves once it is gone. */
    stop: async () => {
      stopping = true;
      watcher.stdin.end();
      await stopped;
    },
  };
}
