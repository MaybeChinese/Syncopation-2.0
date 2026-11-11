# Semantic eval stories (scripts/eval.ts)

Same line format as `tests/fixtures/story1.txt` (`[mm:ss.s] {annotations} sentence`), so `scripts/replay.ts` can
stream them. The annotations are only read by `scripts/eval.ts`; the engine never sees them.

Annotation items, comma separated inside `{...}`:

- `L:<id>@<cue>`  literal cue: the sentence names the sound with one of its library tag words. Expected to fire.
- `P:<id>@<cue>`  paraphrase / implied cue: no library tag word is present; the meaning implies the sound. Expected to fire.
- `T:<id>@<cue>`  trap: the sound is mentioned (negated, metaphor, talked about) but is NOT happening. Must NOT fire.
- `<id>` may list alternatives with `|` (`P:footsteps|running@padded`): any one of them counts as the hit.
- `<cue>` is the word (or words) the sound should land on; latency is measured from the moment the LAST word of the cue
  was streamed to the engine.
- A sentence with no `{...}` expects no sound: any fire there is a false fire.

Each story has a `<name>.setup.json` preset (what the speaker would type before the talk), passed to replay with `--setup`.

Train / held-out split (see docs/RANKING.md): `a_cabin` and `b_commute` are the tuning set. Every threshold
(`scripts/tuneSemantic.ts`) and every rule change made after the first live run was chosen on those two stories alone.
`c_cupfinal` is held out. It was scored in every run, but no threshold or rule was chosen to fix its misses.
`d_lakeday` is held out too: committed on its own (`test: add held-out story d`) before the streaming revision was
tuned or run, and only scored.
Since then two instant-path rules (hypothetical frame, fits_now exclusion for phrases; docs/RANKING.md) were made from
the false fires on `c_cupfinal` [7] and `d_lakeday` [9], so c and d are no longer clean held-out stories.
`e_nightshift` is the held-out story now: committed on its own (`test: add held-out story e`) before those rules were
written, and only scored.

These files were written before any engine run and were not edited to match outputs.
