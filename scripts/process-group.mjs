// Run a command so that it, and everything it starts, can always be stopped (used by scripts/preview.mjs).
import { spawn } from "node:child_process";

// Waits for stdin to close, then stops process group $1: SIGTERM, and SIGKILL after 5 s for whatever is left.
const WATCHER = `
trap '' TERM INT HUP
read -r _
kill -TERM -- "-$1" 2>/dev/null || exit 0
i=0
while [ $i -lt 50 ]; do
  sleep 0.1
  kill -0 -- "-$1" 2>/dev/null || exit 0
  i=$((i + 1))
done
kill -KILL -- "-$1" 2>/dev/null
exit 0
`;

/**
 * Start `command` in its own process group. Members stay in the group even when the process that started
 * them dies, so nothing has to be tracked by pid. A separate watcher does the stopping: the pipe to it
 * closes when `stop()` is called and also when this process dies in any way, `kill -9` included.
 */
export function startGroup(command, args) {
  // No stdin: outside the terminal's foreground group it isn't usable. Ctrl-C reaches our own process instead.
  const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], detached: true });
  const exited = new Promise((resolve) => {
    child.on("error", (e) => {
      console.error(`${command}: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  if (!child.pid) return { exited, stop: async () => {} };

  const watcher = spawn("/bin/sh", ["-c", WATCHER, "sh", String(child.pid)], {
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  const stopped = new Promise((resolve) => watcher.on("exit", resolve));
  return {
    exited,
    /** Stop whatever is left of the group; resolves once it is gone. */
    stop: async () => {
      watcher.stdin.end();
      await stopped;
    },
  };
}
