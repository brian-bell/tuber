import { spawn } from "node:child_process";

export type Run = (command: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<string>;

const MAX_OUTPUT = 32 * 1024 * 1024;

// yt-dlp, Deno and ffmpeg read other people's pages and videos, so they get an
// environment with no token or key in it.
export function runner(toolsDir: string): Run {
  return (command, args, { cwd, timeoutMs }) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: { PATH: `${toolsDir}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: cwd, LANG: "C.UTF-8" },
        stdio: ["ignore", "pipe", "pipe"],
        // Its own group, so a timeout also ends what it started.
        detached: true,
      });
      let out = "";
      let err = "";
      let timedOut = false;
      const kill = () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
        if (out.length > MAX_OUTPUT) kill();
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        err = (err + chunk).slice(-4_000);
      });
      child.on("error", (cause: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        const name = command.split("/").pop()!;
        reject(new Error(cause.code === "ENOENT" ? `${name} is not installed; run the setup script again` : cause.message));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve(out);
        const last = err.trim().split("\n").filter((line) => !line.startsWith("WARNING")).pop() ?? "";
        reject(new Error(`${command.split("/").pop()} ${timedOut ? "took too long" : `failed: ${last || `exit ${code}`}`}`));
      });
    });
}
