import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import type { ViteDevServer } from "vite";

/** Register immediately after spawn so teardown also handles early Chromium exits. */
export function watchBrowserClose(child: ChildProcess) {
  return new Promise<void>((resolve) => child.once("close", () => resolve()));
}

export async function closeBrowserFixture(
  child: ChildProcess | undefined,
  closed: Promise<void> | undefined,
  socket: WebSocket | undefined,
  server: ViteDevServer | undefined,
  directory: string | undefined,
  commandId: number,
) {
  try {
    if (child && closed) {
      const forceStop = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      }, 1500);
      try {
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({ id: commandId, method: "Browser.close" }),
          );
        } else if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        await closed;
      } finally {
        clearTimeout(forceStop);
      }
    }
  } finally {
    socket?.close();
    await server?.close();
    if (directory)
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
  }
}
