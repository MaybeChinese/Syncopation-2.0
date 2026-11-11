// platform.ts — the few things that differ between macOS, Windows and Linux (process spawning, audio
// devices, opening a URL). macOS keeps exactly the commands the project always used.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";

export const isMac = process.platform === "darwin";
export const isWin = process.platform === "win32";

/** True if a program is on the PATH (`where` on Windows, `which` elsewhere) */
export const hasCmd = (cmd: string) => spawnSync(isWin ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;

/** Runs tsx as `node <tsx cli>`: node_modules/.bin/tsx is a shell script (tsx.cmd on Windows), which spawn() can't start there */
export function spawnTsx(args: string[], opts: Parameters<typeof spawn>[2] = {}): ChildProcess {
  const cli = createRequire(import.meta.url).resolve("tsx/cli");
  return spawn(process.execPath, [cli, ...args], opts);
}

/** npm is npm.cmd on Windows, which needs a shell; one command string there (an args array + shell is deprecated, DEP0190) */
export const npmCmd = (args: string[]): [string, string[], { shell?: boolean }] =>
  isWin ? [["npm", ...args].join(" "), [], { shell: true }] : ["npm", args, {}];

/** Stops a child and everything it started. Windows has no signals: taskkill /T ends the whole tree */
export function killTree(child: ChildProcess | null | undefined, signal: NodeJS.Signals = "SIGTERM") {
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  if (isWin) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
  else child.kill(signal);
}

/** Opens a URL in the default browser */
export function openUrl(url: string) {
  const [cmd, args] = isWin ? ["cmd", ["/c", "start", "", url]] : isMac ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { stdio: "ignore" }).on("error", () => { });
}

/** sox input arguments for the microphone (device = a name from `npm run mics`, else the default mic) */
export function soxMicArgs(device = process.env.MIC_DEVICE): string[] {
  if (isWin) return ["-t", "waveaudio", device || "default"];
  if (device) return ["-t", isMac ? "coreaudio" : "alsa", device];
  return ["-d"];
}

/** One line telling Windows/Linux users how to get sound in and out without the macOS tools */
export const installHint = isWin
  ? "winget install Gyan.FFmpeg  (and optionally sox: winget install ChrisBagwell.SoX)"
  : "sudo apt install ffmpeg sox  (or your distro's equivalent)";
