import { createHash } from "node:crypto";
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";

// Below every common ephemeral range (Linux from 32768, macOS and Windows from
// 49152), so other processes' outgoing connections never hold the lock port.
const LOCK_PORT_BASE = 20_000;
const LOCK_PORT_COUNT = 8192;

export async function acquireLocalLock(path: string, appPort?: number) {
  // The kernel releases this checkout-specific lease after a crash. PID files
  // alone cannot safely arbitrate concurrent stale-lock recovery. The port is
  // keyed by the real path, so a symlinked spelling of the same checkout
  // contends for the same lease instead of taking a second one.
  const realPath = join(realpathSync.native(dirname(path)), basename(path));
  const port =
    LOCK_PORT_BASE +
    (createHash("sha256").update(realPath).digest().readUInt32BE(0) %
      LOCK_PORT_COUNT);
  if (port === appPort)
    throw new Error(
      `App port ${port} is reserved for this checkout's development lock. Choose another app port with --port.`,
    );
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
        reject(
          new Error(
            `Local development lock port ${port} is in use. Stop the other launcher or process before starting again.`,
          ),
        );
      else reject(error);
    });
    server.listen(port, "127.0.0.1", resolve);
  });
  try {
    writeFileSync(path, String(process.pid), { mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }
  return async () => {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn(
          "[local] Could not remove informational launcher PID file",
          error,
        );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };
}
