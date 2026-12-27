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

/**
 * Start `command` in its own process group. Members stay in the group even when the process that started
 * them dies, so nothing has to be tracked by pid. A separate watcher does the stopping: the pipe to it
 * closes when `stop()` is called and also when this process dies in any way, `kill -9` included.
 */
export async function startGroup(command, args, { shell = "/bin/sh" } = {}) {
  // The watcher comes first: without one, the command must not start.
  const watcher = spawn(shell, ["-c", WATCHER], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  const stopped = new Promise((resolve) => watcher.on("exit", resolve));
  await new Promise((resolve, reject) => {
    watcher.on("spawn", resolve);
    watcher.on("error", reject);
  });
  watcher.stdin.on("error", () => {}); // the watcher is gone; `stopped` resolves

  // No stdin: outside the terminal's foreground group it isn't usable. Ctrl-C reaches our own process instead.
  const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], detached: true });
  if (child.pid) watcher.stdin.write(`${child.pid}\n`);
  const exited = new Promise((resolve) => {
    child.on("error", (e) => {
      console.error(`${command}: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  return {
    pid: child.pid,
    exited,
    /** Stop whatever is left of the group; resolves once it is gone. */
    stop: async () => {
      watcher.stdin.end();
      await stopped;
    },
  };
}
