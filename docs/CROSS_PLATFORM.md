# Cross-platform: why Syncopation only ran on MacBooks

Line numbers are from the code before this fix (commit `73efa03`). The shared helpers live in `platform.ts`.
macOS keeps the same commands as before.

| Blocker | File:line (original) | Why it was Mac-only | Fix applied |
| --- | --- | --- | --- |
| tsx spawned through `node_modules/.bin/tsx` | `cli.ts:188`, `server.ts:76` | `.bin/tsx` is a shell script. On Windows it is `tsx.cmd`, which `spawn()` can't start without a shell → `spawn node_modules\.bin\tsx ENOENT` (`npm run dev`, and the talk in `npm run app`) | `spawnTsx()`: `process.execPath` + `require.resolve("tsx/cli")`, the same on every OS |
| `spawn("npm", …)` with no shell | `server.ts:144,145,150,151` | npm is `npm.cmd` on Windows; with no shell → `spawn npm ENOENT` right after "backend on :8787" | `npmCmd()`: on win32 one command string with `shell: true` (an args array with a shell gives Node warning DEP0190); the same `spawn("npm", args)` elsewhere |
| `child.kill("SIGINT")` to stop the web app / talk | `server.ts:88,157` | Windows has no signals: `kill()` ends only the direct child (the `cmd.exe` shell), so vite/predict could be left running | `killTree()`: `taskkill /T /F /PID` on win32, the same `kill(signal)` elsewhere |
| `/usr/bin/afplay` as the player | `audio.ts:9,13` | afplay only ships with macOS | darwin: afplay (unchanged). Elsewhere: ffplay, else sox (`-t waveaudio default` / `-t alsa default`), else the browser mixer |
| afplay for sound previews | `cli.ts:23-24` | same | darwin: afplay (unchanged). Elsewhere: ffplay, else sox, else a one-line install hint |
| `spawnSync("which", …)` to detect ffmpeg/sox/ffplay | `player.ts:24` | `which` isn't a Windows command (only in Git Bash), so installed tools weren't found | `hasCmd()`: `where` on win32, `which` elsewhere |
| `sh -c "cat \| sox … -d"` output | `player.ts:447` | no `sh`/`cat` on Windows | win32: sox spawned directly with stdin piped, `-t waveaudio <OUT_DEVICE or default>`. darwin/linux: the `cat \|` pipeline is **kept** (the code comment says sox read Node's socket stdin as EOF after one chunk) |
| `-t coreaudio $OUT_DEVICE` | `player.ts:445` | CoreAudio is the macOS audio driver | darwin: coreaudio (unchanged); win32: waveaudio; linux: alsa |
| No local player → silence | `player.ts:27-29`, `mixer.ts:77-81` | with no sox/ffmpeg every sound fell back to player.ts, which can't play anything | `mixer.ts`: if `player.playerReady()` is false, the browser mixer starts by itself, prints its URL, opens it, and every command goes to it (beds replay when the page connects) |
| `spawn("open", [url])` | `mixer.ts:72` | `open` is the macOS URL opener | `openUrl()`: `cmd /c start "" url` (win32), `open` (darwin), `xdg-open` (linux); opens once |
| `--mic` probe with `-t coreaudio` | `cli.ts:173` | ran on every OS, with the macOS driver | `soxMicArgs()`: coreaudio on darwin (unchanged), waveaudio on win32, alsa on linux |
| "MacBook Pro Microphone" probe | `cli.ts:176-178`, `server.ts:65-67` | MacBook-only device name (this part was already gated to darwin) | still darwin only (`isMac`) |
| Mic recording: sox `-d` / `-t coreaudio $MIC_DEVICE` | `stt.ts:49,66,123` | coreaudio is macOS-only; without sox the talk exited with `process.exit(1)` | win32: `-t waveaudio <MIC_DEVICE or default>`; linux: `-d` / `-t alsa`. No sox on win32/linux: one-line instruction, keeps running (typed commands work) |
| `system_profiler SPAudioDataType` | `scripts/listMics.ts:6-7` | macOS tool; elsewhere "this needs macOS" + exit 1 | darwin unchanged. win32: ffmpeg `-list_devices true -f dshow`; linux: `arecord -l`; otherwise a helpful message. Always exit 0 |
| Install steps only `brew install sox ffmpeg` | `README.md:100-105`, `player.ts:29`, `stt.ts:58,125` | Homebrew is macOS (or Linux with brew) | README "Windows / Linux" section; `player.ts` hint is brew on darwin, winget/apt elsewhere |

## Why did it only run on MacBooks?

It was built and tested only on MacBooks, and every place it touches the OS assumed macOS. Sound came out of `afplay` and `sox -t coreaudio`, both macOS-only. The mic was a sox CoreAudio device with a hard-coded "MacBook Pro Microphone" name. The browser was opened with `open`, devices were listed with `system_profiler`, and tools were found with `which`. Child processes were started the Unix way (`node_modules/.bin/tsx`, plain `npm`, `sh -c`, signals), and on Windows those are `.cmd` files with no `sh` and no signals. So on Windows `npm run app` and `npm run dev` crashed with `ENOENT` before any audio code ran. Even past that, nothing could make a sound, because the only working fallback (the browser mixer) had to be turned on by hand with `--web`.
