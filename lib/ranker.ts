// lib/ranker.ts — the sound ranker: one transparent logistic score per sound, p(play) = sigmoid(w · x).
//
// Every feature is 0..1 (big picture is -1 / 0 / +1) and every weight is hand-set and documented in docs/RANKING.md;
// weights.json holds the same numbers (read-only defaults). A sound fires when p ≥ τ (the density's threshold, moved
// by predict.ts's currentTau for off-topic / low-need moments). breakdown() prints what each feature contributed, so a
// fire or a near miss can be read off one log line.
//
// Pure functions only (no engine state), so the scoring can be checked in isolation.

export const FEATS = ["bias", "semantic", "lexical", "implied", "claude prior", "tension fit", "big picture", "veto", "repeat", "off-topic"] as const;
export type Feature = typeof FEATS[number];

// Hand-set defaults (see docs/RANKING.md for the reasoning behind each number). τ = 0.5 means z = w · x ≥ 0.
export const DEFAULT_W: number[] = [-4.0, 2.0, 4.5, 7.0, 2.5, 0.5, 1.5, -8.0, -4.0, -2.0];
export const DEFAULT_TAU = { subtle: 0.65, normal: 0.5, expressive: 0.4 };
// Local thresholds of the semantic layers (tuned on the a_cabin + b_commute stories, checked on held-out c_cupfinal)
export const DEFAULT_PARAMS = {
  semLo: 0.26,       // window cosine at or below this = no semantic evidence (feature 0)
  semHi: 0.41,       // window cosine at or above this = full semantic evidence (feature 1)
  wordNN: 0.65,      // paraphrase layer: a spoken word counts as a near-synonym of a sound word at cosine ≥ this
  impliedMin: 0.6,   // Claude implied_now confidence needed before an implied sound may fire
  impliedMaxLateMs: 6000, // an implied sound fires only if Claude's reply lands within this long after the sentence ended
};
export type Params = typeof DEFAULT_PARAMS;

export type Features = {
  semantic: number;  // rolling-window MiniLM similarity to the sound, normalised by semLo / semHi
  lexical: number;   // word evidence: 1 phrase / armed, 0.85 event word, 0.6 own word, 0.3..0.7 paraphrase (near-synonym)
  implied: number;   // Claude implied_now confidence for this sound in this sentence (0 until Claude's reply)
  prior: number;     // Claude's slot prior (it expected this sound in the coming moments)
  tensionFit: number;// 1 - |scene tension - sound intensity|
  bigPicture: number;// +1 in Claude's fits_now, -1 left out of it, 0 unknown (cold start) or not applicable
  veto: number;      // 1 = negated / metaphor (Claude's negated, or no/not/never/without within 3 words before the cue)
  repeat: number;    // 1 = played < 30 s ago, 0.5 = < 90 s ago
  offTopic: number;  // 1 - Claude's on_topic
};

export const toX = (f: Features): number[] =>
  [1, f.semantic, f.lexical, f.implied, f.prior, f.tensionFit, f.bigPicture, f.veto, f.repeat, f.offTopic];

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
export function score(x: number[], W: number[]): { z: number; p: number } {
  const z = x.reduce((a, v, i) => a + v * (W[i] ?? 0), 0);
  return { z, p: sigmoid(z) };
}

const SHORT: Record<Feature, string> = {
  bias: "bias", semantic: "sem", lexical: "lex", implied: "implied", "claude prior": "prior", "tension fit": "tension",
  "big picture": "fits", veto: "VETO", repeat: "repeat", "off-topic": "offtopic",
};
const sgn = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
/** `p 0.62 (z +0.49, τ 0.50) = bias -4.00 lex 0.85→+3.83 sem 0.40→+0.80 …` (zero terms left out) */
export function breakdown(x: number[], W: number[], tau: number, notes = ""): string {
  const { z, p } = score(x, W);
  const terms = FEATS.map((f, i) => ({ f, v: x[i], c: x[i] * (W[i] ?? 0) }))
    .filter(t => t.f === "bias" || Math.abs(t.c) >= 0.005)
    .map(t => (t.f === "bias" ? `bias ${sgn(t.c)}` : `${SHORT[t.f]} ${t.v.toFixed(2)}→${sgn(t.c)}`));
  return `p ${p.toFixed(2)} (z ${sgn(z)}, τ ${Number.isFinite(tau) ? tau.toFixed(2) : "∞"}) = ${terms.join(" ")}${notes ? ` | ${notes}` : ""}`;
}

// LOCAL NEGATION: "there was no thunder", "it wasn't raining", "without a sound". Checked in the 3 words before the cue.
const NEGATORS = new Set(["no", "not", "never", "without", "nor", "none", "nobody", "nothing", "neither"]);
const isNegator = (w: string) => { const c = w.toLowerCase().replace(/[^a-z']/g, ""); return NEGATORS.has(c) || /n't$/.test(c) || c === "cannot"; };
/** the negating word, if one of the `span` words before position `pos` negates (positions are word indexes) */
export function negatedBefore(words: string[], pos: number, span = 3): string | null {
  for (let k = Math.max(0, pos - span); k < pos; k++) if (isNegator(words[k] ?? "")) return words[k];
  return null;
}

// LOCAL NOT-HAPPENING (irrealis): a near miss ("I nearly knocked it over") or a promise ("promised a round of
// thunderous applause") names a sound that doesn't happen. Taken from the tuning stories' traps (b_commute [1], [5]) and
// kept to those word families on purpose (not "could" / "would" / "if": "I could feel my pulse pounding" is real).
// Checked in up to 5 words before the cue, within its clause (a word ending in , . ; : ! ? ends the search).
const IRREALIS = new Set(["nearly", "almost", "promised", "promise", "promises", "promising"]);
/** the near-miss / promise word, if one of the `span` words before position `pos` (same clause) is one */
export function irrealisBefore(words: string[], pos: number, span = 5): string | null {
  for (let k = pos - 1; k >= Math.max(0, pos - span); k--) {
    const w = words[k] ?? "";
    if (/[,.;:!?]$/.test(w)) return null;
    if (IRREALIS.has(w.toLowerCase().replace(/[^a-z]/g, ""))) return w;
  }
  return null;
}

// LOCAL HYPOTHETICAL / COMPARATIVE FRAME: "as if a crowd were cheering", "as though the glass broke", "like a wolf were
// howling", "a shot that could break glass" name a sound that isn't happening. Vetoes the INSTANT path, and the framed
// words don't count as word evidence on the early / decide paths (no veto feature), so the cue is left to Claude's
// reading, the implied path. Searched back from the cue within its clause (a word ending in
// , . ; : ! ? ends the search), up to `span` words:
//   · "as if" / "as though" anywhere before the cue
//   · "like" + a / an / the, followed later (still before the cue) by "were"
//   · could / would / might RIGHT BEFORE the cue word, i.e. the modal's verb is the cue itself ("could break" yes;
//     "I could feel my pulse pounding" no: the cue "pounding" is not the verb after "could")
const MODALS = new Set(["could", "would", "might"]);
const bare = (w: string) => (w ?? "").toLowerCase().replace(/[^a-z']/g, "");
/** the frame ("as if", "like … were", "could"), if the cue word at position `pos` sits in a hypothetical / comparative one */
export function hypotheticalBefore(words: string[], pos: number, span = 8): string | null {
  if (pos > 0 && !/[,.;:!?]$/.test(words[pos - 1] ?? "") && MODALS.has(bare(words[pos - 1]))) return bare(words[pos - 1]);
  let were = false;
  for (let k = pos - 1; k >= Math.max(0, pos - span); k--) {
    const w = words[k] ?? "";
    if (/[,.;:!?]$/.test(w)) return null;
    const b = bare(w), next = bare(words[k + 1]);
    if (b === "were") were = true;
    if (b === "as" && (next === "if" || next === "though") && k + 1 < pos) return `as ${next}`;
    if (b === "like" && were && ["a", "an", "the"].includes(next)) return "like … were";
  }
  return null;
}

// FITS_NOW EXCLUSION: once Claude's latest reply has a fits_now that lists OTHER sounds and not this one, an instant
// hit for this sound (a multi-word phrase, or a single word backed by the sound's own word or the cold seed) no longer
// bypasses the ranker: it fires only with p ≥ τ ("breaking glass" in "a shot that could break glass" in a story whose big
// picture is a football final; "bark" in "his dog at home, who barks at the postman"). A missing fits_now, an empty list,
// or a list that includes the sound changes nothing; the caller also exempts a phrase armed in the current reply's
// listen_for. Returns the sounds the list named (for the log), or null.
export function fitsExcludes(fits: ReadonlySet<string> | null, missing: boolean, id: string): string[] | null {
  if (!fits || missing || !fits.size || fits.has(id)) return null;
  return [...fits];
}

// NEGATED HOLD EXEMPTION: an explicit EVENT phrase ("the alarm goes off", "dog barked") says the sound is happening, so a
// negated hold from an earlier reply ("the alarm that doesn't work") must not delay it. A single word ("alarm") is not
// one. The event verb must be HEARD: the instant matcher is loose (it drops "went" / "off", so the prepared phrase "the
// alarm went off" matches any "alarm", e.g. "going like an alarm clock"), so the phrase's own wording proves nothing.
// Returns the event verb among words[from..to] (whole lowercase words), or null.
const EVENT_VERB = /^(go|goes|going|went|gone|ring|rings|ringing|rang|rung|sound|sounds|sounded|sounding|blare[sd]?|blaring|start|starts|started|starting|kick|kicks|kicked|trip|trips|tripped|tripping|fire[sd]?|firing|erupt\w*|burst\w*|explod\w*|slam\w*|crash\w*|shatter\w*|smash\w*|bang\w*|bark\w*|howl\w*|roar\w*|scream\w*|crack\w*|snap\w*|boom\w*|creak\w*|beep\w*|buzz\w*|honk\w*|knock\w*|whistl\w*|wail\w*|clang\w*|thud\w*|pop|pops|popped|popping|rumbl\w*|screech\w*|squeal\w*|shriek\w*)$/;
export function eventVerbIn(words: string[], from: number, to: number): string | null {
  for (let k = Math.max(0, from); k <= Math.min(words.length - 1, to); k++) { const b = bare(words[k]); if (EVENT_VERB.test(b)) return b; }
  return null;
}

// Weights file: { W, feats, tau, params }. Anything that doesn't match the feature list falls back to the defaults.
export function parseWeights(raw: any): { W: number[]; tau: typeof DEFAULT_TAU; params: Params; ok: boolean } {
  const okW = Array.isArray(raw?.W) && raw.W.length === FEATS.length && raw.W.every((v: any) => typeof v === "number" && Number.isFinite(v))
    && Array.isArray(raw?.feats) && raw.feats.join("|") === FEATS.join("|");
  const tau = { ...DEFAULT_TAU, ...(raw?.tau && typeof raw.tau === "object" ? raw.tau : {}) };
  const params = { ...DEFAULT_PARAMS, ...(raw?.params && typeof raw.params === "object" ? raw.params : {}) };
  return { W: okW ? [...raw.W] : [...DEFAULT_W], tau, params, ok: okW };
}
