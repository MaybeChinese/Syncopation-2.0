# Changes on `fixes/all`

`fixes/all` merges three branches: `fixes/core` (reliability, semantics and ranking), `fixes/library` (persistent master sound library) and `fixes/cross-platform` (Windows/Linux, browser mic). Details live in `docs/RANKING.md`, `docs/LIBRARY.md` and `docs/CROSS_PLATFORM.md`.

## Reliability (`fixes/core`)
- One shared Claude client, `lib/claude.ts`, covers every call: timeouts, retries with back-off, typed errors, rate-limited logs, streaming tool calls, offline mocks (`CLAUDE_MOCK`, `CLAUDE_MOCK_PARTIAL`) and recording (`CLAUDE_RECORD`).
- A startup preflight checks the Claude key and ElevenLabs credits and prints a loud "DEGRADED START" banner instead of failing silently.
- A cold-start seed lets a sound's own label words fire before Claude's first reply, so the first relevant sentence can latch.
- Weights stay stable: `weights.json` is read-only, and learned weights are written only with `LEARN_PERSIST=1`.
- `scripts/replay.ts` (`npm run replay`) replays a timestamped transcript through the real engine with audio off.

## Semantics and ranking (`fixes/core`)
- `lib/ranker.ts` is a transparent ranker that logs a feature breakdown. Every fire and every near miss can be explained from it.
- `lib/semantic.ts` adds a MiniLM rolling-window embedding plus a near-synonym (paraphrase) layer.
- Claude reads for meaning:
  - `implied_now` lists sounds the narrative implies without naming them.
  - `negated` lists sounds that are mentioned but not happening.
  - `fits_now` (required) is the big-picture gate.
- `predictNext3` streams its reply, and each `implied_now` item is scored as soon as it arrives, about 1 s in instead of 3-4 s. The full-reply pass then re-checks anything that didn't fire.
- Local negation and near-miss ("almost", "nearly", promises) vetoes run on the instant and decide paths.
- `scripts/eval.ts` (`npm run eval`) is an eval harness over `tests/fixtures/semantic/` (literal, paraphrase and trap cues, plus latency). Its results go to `tests/results/`.

## Library (`fixes/library`)
- `lib/masterLibrary.ts` is a persistent master store in `library-master/`. It holds audio plus `index.json`, with atomic writes and a lockfile. It is gitignored and about 119 MB.
- Matching happens before searching. `resolveSlot` (`convex/lib/pipeline.ts`) reuses a stored sound when its score is at least `SYNC_MASTER_THRESHOLD`, and keeps every newly fetched sound.
- During a talk, `topUp` and the monitor (`monitor.ts`) scan the newest words for master trigger and learned phrases. A hit is copied into the session with no network call (milliseconds).
- Each run learns. At `/end`, on Ctrl+C or at the end of a replay, each master entry gets back its planned and fired counts, Claude's hindsight (good/bad), and the phrases that fired it. Sounds Claude kept asking for but nothing covers go to `wanted.json`.
- Learned phrases join a sound's instant phrases the next time it loads.
- `npm run seed` grows the master from `library-seed/concepts.json`. `npm run import-sessions` brings old `sessions/*` into the master.
- The eval sets `SYNC_MASTER=off` so its scores stay comparable.

## Cross-platform (`fixes/cross-platform`)
- `platform.ts` adds platform detection, `openUrl`, `hasCmd` and the sox mic arguments.
- `server.ts`, `cli.ts`, `audio.ts`, `player.ts` and `mixer.ts` spawn processes that work on Windows and Linux.
- With no ffmpeg or sox, sound goes to the browser mixer (`http://localhost:5175`). Sfx fired before a browser connects are queued briefly.
- Browser mic: when sox is missing (or `--remote-mic` is passed), `listen()` in `stt.ts` uses the mixer page's "Start mic" button. Audio streams over `/api/mic` (`micServer.ts`) to Deepgram. This needs `DEEPGRAM_API_KEY`.
- `npm run mics` lists input devices: ffmpeg/dshow on Windows, arecord on Linux, system_profiler on macOS.
- The README has a Windows section. This branch added the `ws` dependency.

## How to run
| command | what it does |
|---|---|
| `npm install` | dependencies (`@huggingface/transformers`, `ws`, `tsx`, `typescript`) |
| `npm run app` | web app: backend on :8787, Vite frontend on :5173 |
| `npm run mic` / `npm run type` | engine with the mic (sox, or the browser mic) / with typed lines; add `--library <session>/library.json --setup <setup.json>` |
| `npm run seed` | grow the master library (`-- --from-manifest` to rebuild the curated seed with no search or Claude, `-- --wanted` for wanted.json) |
| `npm run import-sessions` | copy `sessions/*` into the master (`-- --from <dir>`, `-- --dry`) |
| `npm run eval -- --local` | offline eval (mocked Claude); without `--local` it is live |
| `npm run replay` | replay `tests/fixtures/story1.txt` (`CLAUDE_MOCK=tests/fixtures/claude-mock.json` for offline; `--story`, `--library`, `--setup`, `--rate`) |
| `npm run mics` | list microphones |

## Environment variables
- Keys: `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY` (plus `ELEVENLABS_BASE_URL`, `ELEVENLABS_STT_MODEL`). They are read from `.env`.
- Claude: `CLAUDE_MODEL`, `CLAUDE_MOCK=<fixture.json>`, `CLAUDE_MOCK_PARTIAL=<fixture.json>#<tool,…>`, `CLAUDE_RECORD=<file.jsonl>`.
- Engine:
  - `SYNC_AUDIO=off` (decide but play nothing)
  - `SYNC_NO_SCRAPE=1` (no scraping or live-director rounds, and no monitor)
  - `SYNC_PREFLIGHT=off`
  - `SYNC_PLAN_LIMITS=off`
  - `SYNC_PREP_CACHE=<file>`
  - `LEARN_PERSIST=1`
- Master library:
  - `SYNC_MASTER=off`
  - `SYNC_LIBRARY_DIR` (default `<repo>/library-master`)
  - `SYNC_MASTER_THRESHOLD` (default 0.77)
  - `SYNC_MASTER_EMBED=off`
  - `SYNC_WANTED_LIMIT` (default 3)
- Audio and mic:
  - `MIXER_PORT` (default 5175), `MIXER_OUT`, `PORT`
  - `MIC_DEVICE`, `OUT_DEVICE`, `SOX_BUFFER`
  - mix levels: `MIX_LEAD`, `MIX_FX_DB`, `MIX_FX_DUCK_DB`, `MIX_BED_DB`, `MIX_AMB_RATIO`

## Known limitations
- Held-out trap false fires are 0.33. Instant multi-word phrases ignore Claude's `fits_now` exclusion, and own-word backing fires on "as if a crowd were cheering".
- Held-out literal latency is about 1.9 s when the cue is only an object word.
- Claude's `negated` veto applies only in the full-reply pass, not to streamed implied items.
- The master match threshold of 0.77 was tuned on a thin 0.01 margin. One known bad match is car_door_slam → house door.
- Learned phrases fire as instant phrases without Claude arbitration.
- The master's single-word trigger scan (monitor and `topUp`) skips only sounds that share a master id or label slug. A session sound with a different name but the same meaning doesn't stop it. Seen in integration: "the door creaked" in a library that already had `door_creak` pulled in master `rope_creak` and played it too.
- The master scan copies its hits into the session folder: `dirname(--library)`, plus that folder's `library.json`. Running against `public/library.json` with scraping on modifies a tracked file.
- Mock runs (`npm run replay` with `CLAUDE_MOCK`) still write to the master (`wanted.json`) unless `SYNC_MASTER=off`. With no `library-master/`, the folder gets created.
- `/end` exits by SIGKILLing itself after the fade (exit code 1 on Windows). In `npm run type`, closing stdin printed the timeline but the process did not exit, so use `/end`. This was seen with a mixer client connected; it wasn't checked without one.
- ElevenLabs was never verified live: 0 credits, tested against a stub only.
- The browser mic was not tested with a physical mic or a permission prompt. Only a scripted WebSocket client was used, with a SAPI WAV through live Deepgram.
- macOS paths were read but not run.
- CC-BY attribution is required (`library-master/ATTRIBUTION.md`).
- `library-master` is about 119 MB.
