# How the engine ranks sounds

The engine decides, for every partial transcript and every finished sentence, whether a sound effect should play. It
works in two layers. A local layer runs in milliseconds and handles words, near-synonyms and meaning by embedding. A
Claude layer reads the sentence in the context of the whole story and arrives about 3 s after the sentence ends. One
transparent scorer (`lib/ranker.ts`) combines the two.

## Fire paths

| path | when | what decides |
|---|---|---|
| `instant` | every partial transcript **and the final one** (so the last word of a sentence can fire) | rule: an armed `listen_for` phrase or an instant phrase that names the sound. A single word still needs Claude's `fits_now` (or own-word backing, or the cold-start seed). Any hit (phrase or single word) needs p ≥ τ once `fits_now` lists other sounds but not this one, unless the current reply armed it. A sound in the latest reply's `negated` has its instant hits held for 2 sentences, except an explicit event phrase ("alarm goes off") or a phrase armed by the latest reply. **Local negation veto**: a negator in the 3 words before the cue blocks it; so does a hypothetical frame ("as if", "could break"). |
| `early` | partials, ≥ 3 words, once Claude's state exists | ranker: exactly one non-weak, non-vetoed candidate with p ≥ τ and strong word evidence |
| `decide` / `arbiter` | the final sentence | ranker: one clear candidate fires. When 2+ non-weak candidates are close, the arbiter (Claude, 3 s) picks. |
| `implied` | as soon as each `implied_now` item has **streamed in** (the reply is streamed and `implied_now` comes first), and once more for the rest when the whole reply lands | ranker with Claude's `implied_now` confidence: fires with **no keyword needed** (see below) |

**Weak** candidates have only an object word (`dog`, `door`) or a paraphrase match, and nothing Claude expected (prior
< 0.4). After Claude's first reply, a candidate is also weak when its only evidence is a **single event word** and
Claude's `fits_now` doesn't list the sound (left out, or no list given). That is the instant path's rule for single
words, which keeps mentions such as "knocked it over" and "thunderous applause" quiet. Weak candidates are not fired or
arbitrated at sentence end. They are logged as `[DEFER]` and left to Claude's reading of the sentence (the implied
path), which costs no extra call because `update_story` runs for every sentence anyway. Earlier versions sent a single
weak or below-bar match to the arbiter instead.

Claude's own lists can disagree. When a phrase is armed in `listen_for` for a sound its `fits_now` leaves out, the big
picture wins and the phrase isn't armed. A single armed word must itself name a noise (`armable`), on the ranker path
as on the instant path. The cold-start seed (single label words that may fire instantly) is used until Claude's first
reply, and again whenever the latest applied reply left `fits_now` out (it is required in the schema, but a reply can
still lack it; each miss is logged as `reply left out fits_now (n of m replies)`). In that case the single-word rule
works as before Claude: the seed or own-word backing, not the previous (stale) list. A single word is backed by the
sound's own id or description words only when those are content words (not "in", "a", "the").

**Local near miss / promise.** Besides the negation veto, a near-miss or promise word (`nearly`, `almost`, `promise(d/s)`)
in the 5 words before a cue, within its clause, vetoes it on the instant / early / decide paths ("I nearly knocked it
over", "promised a round of thunderous applause"). It comes from the tuning traps `b_commute` [1] and [5] and is kept to
those word families: `could` / `would` / `if` are left out because "I could feel my pulse pounding" is a real event.

**Local hypothetical / comparative frame** (`hypotheticalBefore` in `lib/ranker.ts`). A cue inside a hypothetical or
comparative frame vetoes the **instant** path, and the cue is left to Claude's reading (the implied path). Searched back
from the cue within its clause, up to 8 words:
- "as if" / "as though" before the cue ("as if a crowd were cheering")
- "like a / an / the …" followed by "were" before the cue ("like a wolf were howling")
- could / would / might **directly before** the cue word, so the modal's verb is the cue itself ("a shot that could
  break glass"). "I could feel my pulse pounding" is not vetoed: the cue "pounding" is not the verb after "could".

On the early / decide paths the same framed words are dropped from the word evidence, with no veto. Otherwise the
decide path would fire the phrase at sentence end (it did on `c_cupfinal` [7]: lex 1.0 from "break glass"). What is
left (e.g. the object word "glass") is weak and deferred, so Claude's `implied_now` / `negated` decides.

**Fits_now exclusion for every instant hit** (`fitsExcludes` in `lib/ranker.ts`). Once Claude's latest reply has a
`fits_now` that lists other sounds and leaves this one out, an instant hit must clear the bar: the instant breakdown
(lexical 1 for a phrase or 0.85 for a single word, big picture -1, prior, tension, off-topic) needs p ≥ τ. Otherwise it
is logged as `[NEAR] … instant word|phrase "…" held (fits_now excludes)` and left to the decide / implied paths. This
covers multi-word phrases and single words, including a single word backed by the sound's own word ("his dog … who
barks": `dog_bark` on "bark", backed by "dog") and cold-seed words. Three cases still bypass it:
- a phrase armed in the **current** reply's `listen_for` (a list carried over from an earlier reply doesn't count). An
  armed phrase also needs `fits_now` not to leave the sound out, so this exception rarely matters.
- a missing or empty `fits_now`, which keeps the fallback (cold seed or own-word backing), as does a list that names
  the sound.
- an explicit event phrase: the hit itself is a multi-word instant or armed phrase that passes the negated hold's
  check below (an event verb heard from its first matched word to 3 words after its last). Heist [14], "that's when the
  alarm goes off", now fires `alarm_blare` instant although reply [13]'s `fits_now` lists only `running_footsteps` and
  `police_siren_far`. Only the hit phrase counts: a single-word hit stays excluded even when another phrase of the
  sound is heard (f[3] "the phone … which rings": the hit is "ring", and "phone rings" also matches, so it must stay
  held; e[5] "dog … who barks" the same). A phrase with no event verb heard stays excluded too. The local negation /
  irrealis veto and the hypothetical frame veto run before this, so they still apply.

The cold-seed words count as approved only before Claude's first reply or when the latest reply left `fits_now` out.
In both cases there is no list to exclude anything, so in practice the rule never holds a seed hit.

**Negated hold.** When Claude's latest applied reply (about sentence [i]) puts a sound in `negated`, that sound's
instant hits are held (a single word like "alarm", or a phrase with no event verb heard) for sentences [i+1] and [i+2] and logged as `[RANK] <id> instant HELD`.
The early / decide / implied paths still run. Two kinds of hit are not held:
- an explicit event phrase: one of the sound's multi-word instant or armed phrases matches, and an event verb
  (`eventVerbIn` in `lib/ranker.ts`: goes / went / rang / blared / barked / slammed ...) is **heard** from the phrase's
  first matched word to 3 words after its last ("the alarm goes off", "the dog barks"). Every matching phrase counts,
  not just the first one the scan picks (that can be the single word "bark"). The verb has to be in the words, not just
  in the phrase: the matcher drops "went" / "off", so the prepared phrase "the alarm went off" also matches "my heart
  was going like an alarm clock" (heist [9]), which must stay held. A negated mention ("the alarm that doesn't work")
  must not delay the real event a sentence later.
- a phrase armed in the latest applied reply's own `listen_for`.

The hold is lifted as soon as a newer reply lists the sound: a streamed `implied_now` item for a later sentence lifts it
before that reply lands, and each applied reply replaces the hold list with its own `negated`, so a newer reply that
lists the sound in `fits_now` / `implied_now` and doesn't negate it again leaves no hold. A reply that both negates a
sound and lists it keeps its own hold (it is about its own sentence).

The near-miss and negation rules came from false fires on the **tuning** stories (`a_cabin`, `b_commute`). The last two
rules came from false fires on `c_cupfinal` [7] ("could break glass": `glass_break` on the phrase "breaking glass") and
`d_lakeday` [9] ("as if a crowd were cheering": `crowd_cheer` on own-word backing), so c and d are no longer clean
held-out stories. `e_nightshift` was written and committed on its own before these rules. The single-word extension
and the negated hold came from its false fire e[5] (`dog_bark` on own-word backing), so e is no longer clean held-out
either. `f_farmmorning` was committed on its own (`test: add held-out story f`) before those two rules were written,
and is the held-out story now.

## The score

`p(play) = sigmoid(w · x)`. A sound fires when `p ≥ τ`. `τ` is the density threshold (`weights.json` `tau`: subtle 0.65,
normal 0.5, expressive 0.4), moved by `currentTau()`: raised when off-topic or when the scene needs little sound,
lowered slowly in a long dry spell, and set to infinity when the speech is clearly unrelated (on_topic < 0.3, the
**on-topic gate**). With τ = 0.5, a sound fires when `z = w · x ≥ 0`.

| # | feature | x range | weight | why this weight |
|---|---|---|---|---|
| 0 | bias | 1 | **-4.0** | Nothing fires without real evidence. Full semantic similarity plus tension fit reaches only z = -1.5 (p 0.18), or 0 if the sound is also in `fits_now`. Similarity alone is never counted as evidence, so it can't fire anything by itself. |
| 1 | semantic | 0..1 | **+2.0** | Cosine between the rolling MiniLM window and the sound's text, mapped linearly from `semLo` to `semHi`. It supports evidence but is never enough on its own (and it is never counted as evidence). |
| 2 | lexical | 0..1 | **+4.5** | Word evidence: 1.0 for a phrase or armed `listen_for`, 0.85 for a word that names the noise, 0.6 for the sound's own object word, 0.3-0.7 for a near-synonym. An event word plus some context fires (e.g. 0.85×4.5 = 3.8; with sem 0.5 and tension fit, z ≈ +0.8). |
| 3 | implied | 0..1 | **+7.0** | Claude's `implied_now` confidence for this sentence. Sized so that `impliedMin` (0.6) on its own (4.2), plus typical tension fit and off-topic terms, clears the bar: Claude reading the story is the strongest evidence. |
| 4 | claude prior | 0..1 | **+2.5** | Claude expected this sound in the next slots (newest predictions and nearer slots count more). Turns an object-word or paraphrase match into a fire. |
| 5 | tension fit | 0..1 | **+0.5** | `1 - |tension - intensity|`: a small push toward sounds that suit the scene. |
| 6 | big picture | -1/0/+1 | **+1.5** | Claude's `fits_now` list: +1 when listed, -1 when left out, 0 at cold start, or when Claude implied this very sentence (its direct reading wins over the forward-looking list). This is what keeps a bare mention ("knocked it over", "horror movies with screaming") quiet in a story where that sound doesn't belong. |
| 7 | veto | 0/1 | **-8.0** | Negation and metaphor: Claude's `negated`, or a local no/not/never/without/n't in the 3 words before the strongest cue. Large enough to override anything. |
| 8 | repeat | 0/0.5/1 | **-4.0** | 1 if the same sound played < 30 s ago, 0.5 if < 90 s. A repeat needs strong fresh evidence. |
| 9 | off-topic | 0..1 | **-2.0** | `1 - on_topic`, the soft side of the on-topic gate. |

The weights were set by hand from the worked cases in the table. No feature weight was fitted to the eval stories.

### Local layer thresholds (`weights.json` `params`)

| param | value | how it was set |
|---|---|---|
| `semLo` | 0.26 | 90th percentile of the window cosine for (sentence, sound) pairs that expect no such sound, on the **tuning** stories (`a_cabin`, `b_commute`). About 90% of unrelated pairs get 0 semantic evidence. |
| `semHi` | 0.41 | Median cosine of the expected pairs on the tuning stories (0.32), raised to `semLo + 0.15` so the feature stays graded rather than on/off. |
| `wordNN` | 0.65 | Paraphrase layer: the threshold with the best F1 for "a spoken word is a near-synonym of the expected sound's words" vs every non-expected pair, on the tuning stories. |
| `impliedMin` | 0.6 | Set a priori (not tuned). Claude's own scale: "0.8+ only when the event clearly happens". |
| `impliedMaxLateMs` | 6000 | Set a priori from the measured `update_story` latency (median 3.2 s, max 4.1 s on the baseline run). A later reply fires nothing, because late is worse than silent. The implied fire is also dropped once the speaker is 2+ sentences on. |

Reproduce with `npx tsx scripts/tuneSemantic.ts` (no Claude calls). It prints the threshold tables for the tuning
stories and the held-out `c_cupfinal`.

## The local layers

- **Semantic (primary, MiniLM `all-MiniLM-L6-v2`).** Each sound is embedded once from label + tags (which include
  Claude-prep trigger phrases) + description + instant phrases. The vectors are cached in `.cache/embeddings/<hash>.json`,
  where the hash covers the model and every text, so a changed library is re-embedded. Speech is embedded as a rolling
  window: the current partial or sentence plus the previous one or two sentences, weighted 0.6 / 0.25 / 0.15.
- **Lexical / paraphrase.** Stems against the sound's phrases, event words and own words. Every other content word is
  then matched to its MiniLM nearest neighbour among the sound's words (cosine ≥ `wordNN`). This works for any library
  and doesn't depend on the `EVENT_WORD` regex alone, which only separates noise words from object words.
- **Fallback.** If MiniLM can't load, one `[SEMANTIC] FALLBACK` line says so. The semantic feature then becomes word
  overlap with the sound text and the paraphrase layer is off (exact words only). The breakdown shows `(word overlap)`.

## Claude's reading (`update_story`)

The cached system prompt tells Claude to judge the finished sentence from the story so far, the scene state and the
arc, not from its surface words. It returns, alongside the state and the 5 slots:

- `implied_now`: up to 3 `{sound_id, cue_span, confidence, reason}` for sounds the narrative says are happening in that
  sentence, with or without the sound's name.
- `negated`: sounds the sentence mentions or evokes that are not happening (negated, metaphor, talked about,
  remembered, hypothetical). They veto the implied path. If one of them already fired, the log line calls it a false fire.
  Because `implied_now` streams first, a streamed implied item is scored before `negated` has arrived (the prompt keeps a
  sound out of both lists); the full-reply pass then has both.
- `fits_now` (in the state) is required, and listed first in the state's `required` list.

The call is streamed (`callToolStream` in `lib/claude.ts`: same deadline, retries before the stream starts, mock and
record). Each reply logs `[CLAUDE] update_story [i] streamed: first delta … ms, implied_now complete … ms, done … ms |
… cache read …`, so the prompt cache and the time to the implied items can be read off the log.

## Logging

Every fire logs `[RANK] <sound> FIRED <path>: p … (z …, τ …) = bias … lex 0.85→+3.82 sem …` followed by notes (which
word, which neighbour, Claude's cue and reason, the raw cosine). Every unfired sound within 0.1 of the bar logs the
same breakdown as `[NEAR]`. Instant-path fires are rules, so their line is marked `RULE instant` and leaves out the
semantic term. `[DEFER]` lists weak candidates left for Claude, and `[IMPLIED]` shows Claude's reading.

## Online learning

Online learning is off by default. With `LEARN_PERSIST=1`, Claude's hindsight (`last_sound`), the arbiter's choices and
`/good` / `/skip` update the weights during the run (small logistic steps, bias kept within -1/+2 of its default). They
are saved to `weights.learned.json` (gitignored), loaded on the next run, and clamped to ±2× each default. `weights.json`
is never written.

## Evaluation

`npm run eval` (see `scripts/eval.ts` and `tests/fixtures/semantic/README.md`) replays the annotated stories through
`scripts/replay.ts` and scores per-sentence precision, literal and paraphrase recall, the trap false-fire rate and the
median cue-to-fire latency. `--local` swaps Claude for a content-free mock, so only the local layers act. `--record`
saves Claude's live replies, and `--replay-claude <label>` re-runs a recording offline.
