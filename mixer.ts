// mixer.ts — drop-in replacement for player.ts that sends the audio commands to a browser mixer
// (mixer.html, Web Audio) instead of spawning afplay. The browser can crossfade, duck, ramp levels
// smoothly and loop gaplessly, which afplay cannot. Same exports as player.ts, so predict.ts only
// swaps the import. If no browser is connected, every call falls back to player.ts (afplay).
//
//   no dependencies; one HTTP server: GET / (page) · GET /events (SSE commands) · GET /files/… (audio) · POST /ready
//   Commands are plain JSON, so the real output phone can consume the same stream later.

import { createServer, type Server, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as player from "./player";
import { openUrl } from "./platform";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = process.cwd();
const TYPES: Record<string, string> = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg" };

const clients = new Set<ServerResponse>();
let ready = false;
const readyWaiters: (() => void)[] = [];
// Last command per bed, replayed to a browser that connects (or refreshes) mid-talk
const state: Record<string, any> = {};
let started = false;
export let mixerUrl = "";
let httpServer: Server | null = null;
/** The mixer's HTTP server once started: stt.ts puts the browser-mic WebSocket (/api/mic) on it */
export const mixerServer = () => httpServer;
// Set by stt.ts while the talk listens to the browser's microphone; the page's mic button reads it at GET /mic/token.
// No CORS header and a Host check, so other websites can't read it
let micToken: string | null = null;
export const setMicToken = (token: string | null) => { micToken = token; };
// One-shot effects fired while no browser is connected yet: kept briefly and played when one connects, so the first
// cues aren't lost while the page loads. Older than SFX_QUEUE_MS on connect → too late for the words, dropped
const SFX_QUEUE_MAX = 5, SFX_QUEUE_MS = 3000;
const sfxQueue: { m: any; file: string; at: number }[] = [];

const toUrl = (file: string) => "/files/" + relative(ROOT, resolve(file)).split(sep).map(encodeURIComponent).join("/");
const send = (m: any) => { const line = `data: ${JSON.stringify(m)}\n\n`; clients.forEach(c => c.write(line)); };
/** True while a browser is connected and has clicked Start */
export const mixerActive = () => started && ready && clients.size > 0;
// No local player (no ffmpeg/sox, typical on Windows/Linux): the browser mixer is the only way to hear the talk,
// so it starts by itself and every sound goes to it, also before the browser has connected (beds replay on connect)
const AUTO = !player.playerReady();
const toBrowser = () => mixerActive() || (AUTO && started);

let starting: Promise<string> | null = null;
export function startMixer(port = Number(process.env.MIXER_PORT || 5175)): Promise<string> {
  if (started) return Promise.resolve(mixerUrl);
  if (starting) return starting;
  return (starting = new Promise((ok, fail) => {
    const server = createServer((req, res) => {
      const url = decodeURIComponent((req.url || "/").split("?")[0]);
      if (req.method === "GET" && (url === "/" || url === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(readFileSync(join(here, "mixer.html")));
      }
      if (req.method === "GET" && url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": hi\n\n");
        clients.add(res);
        for (const m of Object.values(state)) res.write(`data: ${JSON.stringify(m)}\n\n`);
        for (const q of sfxQueue.splice(0)) {
          const age = Date.now() - q.at;
          if (age > SFX_QUEUE_MS) console.log(`[mixer] sfx NOT played: ${basename(q.file)} (fired ${(age / 1000).toFixed(1)} s before a browser connected)`);
          else { res.write(`data: ${JSON.stringify(q.m)}\n\n`); console.log(`[mixer] sfx played late: ${basename(q.file)} (queued ${(age / 1000).toFixed(1)} s until a browser connected)`); }
        }
        const beat = setInterval(() => res.write(": ·\n\n"), 15000);
        req.on("close", () => { clearInterval(beat); clients.delete(res); });
        return;
      }
      if (req.method === "GET" && url === "/mic/token") {
        if (!micToken || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify({ token: micToken }));
      }
      if (req.method === "POST" && url === "/ready") {
        ready = true; readyWaiters.splice(0).forEach(w => w());
        res.writeHead(204); return res.end();
      }
      if (req.method === "GET" && url.startsWith("/files/")) {
        const file = resolve(ROOT, url.slice("/files/".length));
        // only audio files inside the project folder
        if (!file.startsWith(ROOT + sep) || !TYPES[extname(file).toLowerCase()] || !existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()], "content-length": statSync(file).size });
        return createReadStream(file).pipe(res);
      }
      res.writeHead(404); res.end();
    });
    httpServer = server;
    server.on("error", e => { starting = null; fail(e); });
    server.listen(port, "127.0.0.1", () => { started = true; mixerUrl = `http://localhost:${port}`; ok(mixerUrl); });
    server.unref();
  }));
}

/** Opens the page (open / start / xdg-open) and resolves when the browser has clicked Start and its stream is open */
let opened = false;
export function waitForBrowser(open = true): Promise<void> {
  if (open && !opened) { opened = true; openUrl(mixerUrl); }
  return ready && clients.size ? Promise.resolve() : new Promise(r => readyWaiters.push(r));
}

// ---- same API as player.ts ----
export const playerReady = () => started || player.playerReady();
export const playerName = () => (started ? "browser mixer " + mixerUrl : player.playerName());

if (AUTO) startMixer().then(url => {
  console.log(`\n[mixer] No local audio player (ffmpeg/sox) found → sound goes to the BROWSER MIXER.\n[mixer] Open ${url} in Chrome or Edge and click "Start".\n`);
  void waitForBrowser();
}).catch(e => console.log(`[mixer] browser mixer could not start (${(e as Error).message}); no sound will play`));

export function playOnce(file: string | undefined, volume: number, opts: { role?: string; liftDb?: number; attackMs?: number; releaseMs?: number; maxS?: number; lowpassHz?: number; wet?: number } = {}): boolean {
  if (!toBrowser()) return player.playOnce(file, volume, opts);
  if (!file || !existsSync(file)) return false;
  const v = opts.liftDb !== undefined ? player.fxGainFor(opts.liftDb, state.music?.level ?? state.ambience?.level) : volume;
  const m = { type: "sfx", url: toUrl(file), volume: Math.max(0, Math.min(1, v)) };
  if (clients.size) { send(m); return true; }
  // no browser yet: queue it (see SFX_QUEUE_MS). Not played yet, so this returns false
  sfxQueue.push({ m, file, at: Date.now() });
  if (sfxQueue.length > SFX_QUEUE_MAX) console.log(`[mixer] sfx NOT played: ${basename(sfxQueue.shift()!.file)} (queue full, no browser connected)`);
  return false;
}

export function setLoop(layer: "music" | "ambience", file: string | undefined, volume: number) {
  if (!toBrowser()) return player.setLoop(layer, file, volume);
  if (!file || !existsSync(file)) return;
  const prev = state[layer];
  if (prev?.url === toUrl(file)) return setLevel(layer, volume);
  state[layer] = { type: "bed", layer, url: toUrl(file), level: volume };
  send(state[layer]);
}

export function setLevel(layer: "music" | "ambience", volume: number) {
  if (!toBrowser()) return player.setLevel(layer, volume);
  const cur = state[layer];
  if (!cur || Math.abs(cur.level - volume) < 0.03) return;    // the browser ramps smoothly, so small steps are fine
  cur.level = volume;
  send({ type: "level", layer, level: volume });
}

/** Speech is happening: dip the beds a little so the voice stays clear */
export function duck(ms = 2500) { player.speaking(); if (toBrowser()) send({ type: "duck", ms }); }
export { preload, pickCompatible, setMixLogger, soundProfile, setSpace } from "./player";

export function stopAll() {
  if (toBrowser()) { send({ type: "stop" }); for (const k of Object.keys(state)) delete state[k]; }
  player.stopAll();
}
