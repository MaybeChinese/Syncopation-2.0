# The master sound library

Every sound any session fetches, generates or reuses is kept in one persistent store, the **master library**. Later builds
match each planned sound against it before they search, and each engine run writes back what happened, so the library
grows and gets better with use.

Code: `lib/masterLibrary.ts` (store, matching, learning), `lib/masterSeed.ts` (fetch one Freesound file for a described
concept), `scripts/importSessions.ts`, `scripts/seedLibrary.ts`. Hooks: `convex/lib/pipeline.ts` (`Providers.master` /
`Providers.keep`), `scripts/buildLibrary.ts` (`withQuotaAndClaude` injects them), `predict.ts` (load, live top-ups,
end-of-run write-back), `monitor.ts` (master first for sounds named live).

## The store

```
library-master/            (SYNC_LIBRARY_DIR; gitignored, never committed)
  index.json               { version, updatedAt, entries: [...] }
  sounds/<label>-<sha1>.mp3
  wanted.json              sounds Claude named in talks that no run could resolve
  vectors.json             MiniLM vectors of the entry texts (a cache; safe to delete)
  ATTRIBUTION.md           credit lines for every CC-BY entry (regenerated on every ingest)
  index.lock / wanted.lock held only while a process rewrites the file
```

An entry:

```
{ id, label, tags[], description, triggerPhrases[], learnedPhrases[], layer: sfx|ambience|music, durationMs,
  source, sourceId, url, license, attribution, file, sha1, themes[], addedAt,
  stats: { timesPlanned, timesFired, goodHindsight, badHindsight, lastUsed }, meta?: { intensity, softness, ... } }
```

- **Atomic writes.** Every file is written to a temp file and renamed over the target, so a reader never sees half a file
  (on Windows the rename is retried if another process has the target open).
- **Two processes.** The read-modify-write of `index.json` happens under `index.lock` (an exclusive-create lockfile). A lock
  older than 30 s is treated as a crashed run and taken over. An `index.json` that can't be parsed is never overwritten.
- **Dedupe.** First by `source + sourceId` (the same Freesound id), then by the sha1 of the audio. A duplicate is merged
  into the existing entry: tags, phrases and themes are unioned. Generated and local sounds dedupe by sha1 only, because
  ids like `gen:door_creak` say nothing about the audio.

## The flow

1. **Build** (`npm run build -- --prompt "..."`, `cli.ts`, live rounds, batch 2, the monitor's fetches). The pipeline's
   `resolveSlot` asks the master first:
   - Only entries of the right shape are eligible: same layer (one-shot `sfx`, looping `ambience`, `music`), and a length
     that can work (an `sfx` up to max(10 s, 4 × the slot's max length), since playback trims a one-shot to its planned
     length; `ambience` ≥ 4 s; `music` ≥ 8 s).
   - `score = 0.8 × cos(MiniLM(slot label + first query + tags + event), MiniLM(entry label + tags + description + phrases))
     + 0.2 × word overlap + hindsight prior`. Word overlap is the better of two fractions: the slot's core words (label + id)
     found in the entry, or the entry's label words found in the slot's words.
   - When `score ≥ SYNC_MASTER_THRESHOLD` (default **0.77**), up to `variants` entries are copied into the session and no
     request is made. The log line looks like `[library] slot thunder_crack ← master:thunder_clap-cbf262f5 (sim 0.84, score 0.87)`.
     A miss logs the best candidate and its score, and the slot goes on to Freesound → Apify → Claude reuse → ElevenLabs as before.
   - Every sound obtained from the network, from generation or from reuse is **kept**: copied into the master and indexed
     with the slot's label, tags, event description, instant phrases and mixing metadata, plus the provider's tags, license
     and attribution. The session record gets its `masterId`.
   - Each build writes `<session>/master-matches.json` (every slot's query, its best entry and the score) and prints
     `[library] slots by source: master N, freesound M`.
   - Full builds first fetch up to `SYNC_WANTED_LIMIT` (default 3) items from `wanted.json`. Items the master now
     covers are dropped.
2. **Live** (`predict.ts`, `monitor.ts`). These paths use no network:
   - The monitor scans the newest words against every master entry's trigger and learned phrases. The match is on stemmed
     whole words, not negated, and needs several content words or a single word that is the entry's head noise word (a
     word of its label that is a noise: "creaked" for `rope_creak`, not "honked" for "Car horn"). A sound that is not in the
     session yet is copied in and handed to `onFound` within milliseconds, before the monitor's Claude call.
   - `topUp()` does the same scan on what was just heard before it asks the live director.
   - **Already covered.** Before a hit is taken, `sessionCovers()` checks the session's own sounds. A sound whose label,
     id, tags or instant phrases carry the cue's stems (every noise word of the cue, plus one of its other words if it
     has any), or whose build-time match score against the entry reaches `SYNC_MASTER_THRESHOLD`, already covers it.
     The hit is then skipped with `skip master:<id>, library already has <soundId>` ("creaked" with `door_creak` in the
     session no longer adds `rope_creak`).
   - **Where hits are written.** Into the session folder when the `--library` file is under `sessions/`. Otherwise into
     `sessions/_runtime/<runId>/` (gitignored, made on first use, with its own `library.json`), which the mixer's `/files`
     route serves. A library outside `sessions/` (e.g. `public/library.json`) is never rewritten. The monitor's
     network fetches and the live director rounds use the same folder.
3. **End of run** (`/end`, Ctrl+C, and `scripts/replay.ts`): `saveLibraryStats()` writes back to every master entry in the
   session (see below). It is skipped when `CLAUDE_MOCK` or `CLAUDE_MOCK_PARTIAL` is set (canned replies teach nothing),
   with one `[library] … master write-back skipped` line; `SYNC_MASTER_WRITE=1` writes anyway.

## The learning loop

For each sound with a `masterId`, at the end of a run:

| field | what is written |
| --- | --- |
| `timesPlanned` | +1 (the sound was in this run's library) |
| `timesFired` | + the number of times it fired; `lastUsed` = now |
| `goodHindsight` / `badHindsight` | per sentence it fired in: good if Claude's hindsight `last_sound` for that sentence is this sound, bad otherwise |
| `learnedPhrases` | the trigger text that fired it in that sentence, plus Claude's `implied_now` cue spans for it (confidence ≥ 0.5, not negated) |

Phrase rules: 1-6 words, lowercased, deduped against the entry's trigger and learned phrases, at most 20 kept (the newest).
A phrase is only added when the entry has ≥ 1 good hindsight or no bad one. A sound judged wrong and never judged right
learns nothing; those phrases are reported as "held back".

When the engine loads a session it reads each sound's `learnedPhrases` from the master and adds them to its instant phrases.
The same rule as the instant path applies: multi-word phrases, or single words that are themselves a noise. Startup prints
`[library] … learned phrases loaded: N on M sounds (…)`, and a fire on a learned phrase prints `[LIBRARY] <id> fired on the
learned phrase "…"`.

Sounds Claude predicted as `missing` (p ≥ 0.35) that no library sound covers by the end of the run go to `wanted.json`.
The next full build, or `npm run seed -- --wanted`, tries to fetch them first.

**Hindsight prior.** Master ranking adds `0.04 × (good − bad) / (good + bad + 2)`: at most ±0.04, about ±0.013 after a single
judgement. It only breaks ties between similar entries and cannot lift an unrelated entry over the threshold. `lib/ranker.ts`
(the live firing scorer) is unchanged; the prior applies only when choosing which stored sound fills a slot.

## Threshold

The threshold started at 0.70, as in the earlier team resolver, and was tuned on the slots of real builds
(`scripts/buildLibrary.ts` output and the `master-matches.json` logs):

- With overlap counted only one way (the slot's core words found in the entry), good matches whose slot ids carry extra words
  (`horn_blast_oncoming` → car horn, `phone_buzz_dashboard` → phone vibrate) scored 0.64-0.71 and missed. `lightning strike`
  scored 0.71 for a `thunder_crack` slot and would have been taken as its second variant at 0.70.
- With the symmetric overlap, the first clearly wrong top match (`door_slam_wind` → "car door") scored 0.76. The
  correct ones nearest the line (`wiper_swish` → windshield wipers, `tower_drone` → Drone, `gust_wind_howl` → wind gust)
  scored 0.77-0.78. 0.77 sits between them. A wrong sound under a live speaker costs more than one Freesound search, so
  the threshold errs high.

Set `SYNC_MASTER_THRESHOLD` to override it. Every build's `master-matches.json` shows what a different value would have done.

## Seeding

`library-seed/concepts.json` (committed) holds 185 curated concepts: weather, nature, animals, domestic, kitchen, urban,
vehicles, human, crowds, sports, office/tech, horror, sci-fi, comedy, stingers, ambience beds and music. Each has a query, an
alternative query, tags, a description, a layer and an accepted duration range.

```
npm run seed                      every concept not in the master yet (resumable: finished concepts are skipped)
npm run seed -- --from-manifest   rebuild exactly the same seed: no search, no Claude (downloads the recorded preview files)
npm run seed -- --wanted          only wanted.json
                --limit N  --only id,id  --no-claude
```

Per concept: one Freesound search (the alt query only if the first finds nothing), CC0 / CC-BY only. The search goes through
the same token bucket, 429 back-off, 24 h cache and daily counter as builds. Results that are imitations (8-bit, chiptune,
synth, voice) are dropped for effects, and the rest are ranked by the pipeline's tag ranking. Claude then sees ~20 concepts
per call, picks the file that IS each sound (or none), and writes 3-6 trigger phrases. The choice is recorded in
`library-seed/manifest.json` (committed: concept → Freesound id, page url, preview url, license, attribution, phrases).
No audio is ever committed.

Importing earlier sessions: `npm run import-sessions -- --from "<dir with session folders>"` (read-only on the source).

## Environment

| variable | default | effect |
| --- | --- | --- |
| `SYNC_LIBRARY_DIR` | `<repo>/library-master` | where the store lives |
| `SYNC_MASTER` | on | `off`: no matching, no keeping, no write-back, no learned phrases (the eval harness sets it) |
| `SYNC_MASTER_WRITE` | off | `1`: do the end-of-run write-back even when `CLAUDE_MOCK` / `CLAUDE_MOCK_PARTIAL` is set |
| `SYNC_MASTER_THRESHOLD` | `0.77` | score needed to reuse a stored sound |
| `SYNC_MASTER_EMBED` | on | `off`: tag overlap only (no MiniLM) for build-time matching |
| `SYNC_WANTED_LIMIT` | `3` | wanted.json items a full build fetches first (`0` skips it) |

## Reset

- Everything: delete `library-master/`. Then `npm run seed -- --from-manifest` brings back the curated seed, and
  `npm run import-sessions` brings back old sessions.
- Learning only: delete `stats` and `learnedPhrases` from the entries in `index.json` (they default back to zero / empty).
- Pending wishes: delete `library-master/wanted.json`.
- Matching cache: delete `library-master/vectors.json`.

## Licenses and size

Only CC0 and CC-BY files are searched. CC-BY credits are collected in `library-master/ATTRIBUTION.md` and must be shown
wherever the sounds are played or published. Imported and ElevenLabs-generated entries keep the license recorded in their
session ("ElevenLabs generated (check your plan's commercial terms)"). Previews are ~100-500 KB each; after the import, the
seed and three builds the store was about 90 MB for ~400 entries.
