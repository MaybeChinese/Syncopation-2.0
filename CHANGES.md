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
  - `SYNC_PLAN_LIMITS=off` (no per-part budget, no min gap, no "stingers saved for later")
  - `SYNC_PREP_CACHE=<file>`
  - `LEARN_PERSIST=1`
- Master library:
  - `SYNC_MASTER=off`
  - `SYNC_LIBRARY_DIR` (default `<repo>/library-master`)
  - `SYNC_MASTER_THRESHOLD` (default 0.77)
  - `SYNC_MASTER_WRITE=1` (do the end-of-run write-back even in a `CLAUDE_MOCK` / `CLAUDE_MOCK_PARTIAL` run)
  - `SYNC_MASTER_EMBED=off`
  - `SYNC_WANTED_LIMIT` (default 3)
- Audio and mic:
  - `MIXER_PORT` (default 5175), `MIXER_OUT`, `PORT`
  - `MIC_DEVICE`, `OUT_DEVICE`, `SOX_BUFFER`
  - mix levels: `MIX_LEAD`, `MIX_FX_DB`, `MIX_FX_DUCK_DB`, `MIX_BED_DB`, `MIX_AMB_RATIO`

## Known limitations
- Trap false fires. `c_cupfinal` [7] ("could break glass") and `d_lakeday` [9] ("as if a crowd were cheering") are fixed by two general instant-path rules (hypothetical frame, `fits_now` exclusion, now for every instant hit; docs/RANKING.md). Replaying both rev2 live recordings, trap FF over b+c+d went from 0.20 to 0.00. c and d are no longer clean held-out stories.
- `e_nightshift`, one live run: precision 0.88, literal recall 1.00, paraphrase recall 1.00, trap FF 0.25. The miss was e[5], "his dog at home, who barks at the postman": `dog_bark` fired instant on the single word "bark" (own-word backing, "dog") with `fits_now` leaving it out. The `fits_now` exclusion now covers single words too (docs/RANKING.md), and e is no longer a clean held-out story. **e[5] still fires**, though. Replaying the recording, the instant hit is held (p 0.22 < τ 0.46), but at sentence end the decide path matches the phrase "dog barks" ("dog … barks", 4 words apart) with lex 1.0 and semantic 0.87, giving p 0.76, and fires. Phrase-tier evidence is never weak, so it isn't deferred to Claude. Not fixed.
- The negated hold applies to the instant path only. In a mocked check (reply for [0] negates `dog_bark`, [1] "the dog barked twice"), the instant hit was held and the early path fired it at p 0.98 in the same sentence.
- The negated hold no longer holds an explicit event phrase: a multi-word instant / armed phrase with an event verb heard next to it (`eventVerbIn` in `lib/ranker.ts`). It also doesn't hold a phrase armed in the latest reply's `listen_for`. A streamed `implied_now` item from a newer reply lifts the hold. The event verb must be heard, because the matcher drops "went" / "off": accepting the prepared phrase "the alarm went off" alone let heist [9] ("going like an alarm clock", negated by Claude) fire `alarm_blare` in an intermediate build. The verb list is hand-written. In the a–f replays the hold never engaged, so they don't test this. A mocked check (reply [0] negates `dog_bark`, [1] "the dog barks") is no longer held, but it fired early on the same partial as before (8631 vs 8632 ms), so no latency changed. A single "bark" is still held, and the early path still fires it (see the line above). Heist [14] ("that's when the alarm goes off") still fired by implied at about 4 s after that change: `alarm_blare` was not on hold there. Its instant hit "the alarm went off" was held by the `fits_now` exclusion (reply [13]'s `fits_now` lists `running_footsteps`, `police_siren_far`), with the repeat penalty from the false early fire on "sirens" in [12].
- The `fits_now` exclusion now also passes an explicit event phrase: the hit itself must be a multi-word instant / armed phrase with an event verb heard next to it (the negated hold's check, docs/RANKING.md). Replaying the heist recording, [14] fires `alarm_blare` instant (latency 3846 ms by implied → -264 ms, i.e. before the cue's last word "off" arrived) and the false `police_siren_far` decide fire at [14] is gone: precision 0.67 → 0.71, median latency 2536 → 1185 ms. Heist [9] and [12] fire as before, including their old false fires (`alarm_beep_keypad` at [9]; `alarm_blare` early and `police_siren_far` instant at [12]). The a–f replays (rev2-live1, rev2-live2, fx3-e-live, fx4-f-live) have no row whose fires changed. The check uses only the hit phrase. Checking every phrase of the sound, as the negated hold does, gave two new false instant fires in an intermediate build: f[3] `phone_ring` on "rings" ("phone rings" also matched) and e[5] `dog_bark` on "bark", 1.7 s earlier than its old decide fire. The verb list is still hand-written, so an event verb used in a non-event sense next to a multi-word phrase now bypasses the big picture as well. Only the negation and hypothetical vetoes stop it.
- "Stingers saved for later" applies only to dramatic stingers. The library has no stinger flag: `toSounds` makes every speculative non-loop effect a `stinger`, which covers ordinary sounds like `rain_on_roof`, `wind_gust` and `crowd_murmur_bar`. The rule now needs role `stinger` and an id or label word from a fixed list (riser, swell, stinger, sting, braam, whoosh, swoosh, hit). A speculative stinger named otherwise ("tension_build") is treated as ordinary. Those sounds still carry role `stinger` elsewhere, so the player still places them on the beat and `emphasisOf` gives them 0.85 when the library sets no emphasis. `SYNC_PLAN_LIMITS=off` lifts the rule. Heist [2] rain now fires by implied.
- Held-out `f_farmmorning`, one live run (14 live calls): precision 1.00, literal recall 1.00, paraphrase recall 1.00, trap FF 0.00, literal median latency 2.37 s (target 1.5 s). Every hit fired by implied. Replaying its recording through the previous code: trap FF 0.25 (f[3] `phone_ring` instant on "rings", backed by "phone") and literal median 1.74 s.
- The `fits_now` exclusion costs literal speed when Claude's forward-looking list leaves out a sound that is then named. `b_commute` [11] "the clock … was ticking" fired by implied at 2.5 s instead of instant at 1 ms in the rev2-live2 replay (early, 23 ms, in rev2-live1). Extended to single words, it moved `f_farmmorning` [8] "the wood stove crackled" (backed by "wood") from instant at 265 ms to implied at 2365 ms. A single word with no backing ("the ducks splashed") still needs `fits_now` to list it, and goes by implied (1.6 s in f).
- "would + cue" also vetoes habitual real events ("the door would slam every night"). This was seen in a unit check, not in a story.
- Held-out literal latency is about 1.9 s when the cue is only an object word.
- Claude's `negated` veto applies only in the full-reply pass, not to streamed implied items.
- The master match threshold of 0.77 was tuned on a thin 0.01 margin. One known bad match is car_door_slam → house door.
- Learned phrases fire as instant phrases without Claude arbitration.
- The live master scan's dedupe (`sessionCovers`) works on cue stems and the build-time match score. A session sound with the same meaning but none of the cue's stems, scoring below 0.77, still lets a master hit in. It was checked on "creaked" (door_creak present → `rope_creak` skipped) and "wolf howling" (no wolf → taken), not on a wider set.
- A single-word master trigger must be the entry's head noise word. That also blocks some good triggers: 19 of 60 single-word triggers in the current master, e.g. "honked" (Car horn), "thunderclap" (thunder clap), "it exploded" (explosion). Their multi-word triggers still work.
- Live additions for a library outside `sessions/` go to `sessions/_runtime/<runId>/`, one folder per run, and nothing cleans them up. Batch 2 (`pending.json`) still writes next to the library, but only `cli.ts` sessions have a `pending.json`.
- Mock runs skip the master write-back, and `SYNC_MASTER_WRITE=1` overrides that. A mocked run with scraping on still keeps sounds it fetches from the network in the master (`Providers.keep`). That path wasn't exercised.
- `/end` exits by SIGKILLing itself after the fade (exit code 1 on Windows). In `npm run type`, closing stdin printed the timeline but the process did not exit, so use `/end`. This was seen with a mixer client connected; it wasn't checked without one.
- ElevenLabs was never verified live: 0 credits, tested against a stub only.
- The browser mic was not tested with a physical mic or a permission prompt. Only a scripted WebSocket client was used, with a SAPI WAV through live Deepgram.
- macOS paths were read but not run.
- CC-BY attribution is required (`library-master/ATTRIBUTION.md`).
- `library-master` is about 119 MB.
