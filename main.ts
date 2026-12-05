// Undervisited Radar v2: rank the games most likely to pass 100,000 visits
// within 30 days after the snapshot.
//
// What changed vs v1 ("Incisive Locus", 84/100 dev points, 11 of 13 cases
// at or above the 0.4 bar) — fitted on the same 12 public practice
// snapshots, this version scores 92/100, 12 of 13:
//
//  1. Step-jump spikes are the trap v1 missed. A spike in this simulation
//     is not one tall day next to a short one: it is a sudden jump off a
//     flat baseline (e.g. ~140/day, then 4180, 2391) that decays over the
//     following days. The jump day is more than 3x the day before, off a
//     real baseline, so the log-linear fit reads it as steep growth and
//     projects it to the moon. In all 12 practice snapshots, NOT ONE of
//     the 66 breakouts ever jumps 3x day-over-day (max 2.33x), while 11-23
//     non-breakouts per snapshot do. So a >=3x jump off a baseline of
//     >=3 non-zero days resets the game to its pre-jump baseline level
//     with a slightly decaying rate. Genuine growers accelerate smoothly
//     (largest single jump ~2.3x) and are untouched.
//  2. Fading tails. When the last 3 days average under 70% of the 4 days
//     before them, the game is already decaying: level becomes the last-3
//     mean and growth is capped at zero. Flat games sit near a ratio of
//     ~0.9, so they are not caught by this.
//  3. Launches are priced, not trusted. A game with a single day of data
//     breaks out 11.5% of the time overall — but 36% when that day is
//     >=700 visits, and 3% when it is under 500. v1 gave every 1-day game
//     an assumed 10%/day growth and a spike penalty; v2 assumes 5%/day,
//     which keeps high-level day-1 launches in range without letting them
//     top quiet-week lists. A 2-day launch is only trusted when it is
//     still accelerating (last day >= 1.4x the day before): 2 of 10 such
//     games broke out, vs 1 of 69 below that ratio.
//  4. Noisier fits are punished harder: the slope shrink uses R^2 squared
//     instead of R^2, so a kinked or noisy series earns far less of its
//     fitted rate than a smooth exponential.
//  5. The rate cap rises to 0.22/day: in viral weeks the real growers run
//     hot, and the cap was clipping them.
//  6. Week typing uses the platform pulse: the median established-game
//     slope gates the empty list (below -0.015) and the viral cap
//     (above +0.015). The last-7/first-7 drift was tested as a second
//     signal to separate normal from quiet weeks, but longer normal-week
//     lists dilute the score, so both kinds share the 4-pick cap and the
//     drift is not used.
//
// What v2 keeps from v1: log-linear fit of log(daily visits) vs day,
// slope shrunk by fit quality and non-zero-day count, 30-day projection
// against the 100k line, gentle favorites-share and session-length
// multipliers, empty list for no-breakout weeks, adaptive list length.
//
// Deterministic: no randomness, ties broken by game id. Offline,
// Node 22 standard library only. Reads /input/<id>.in (or
// MAKEFUN_INPUT_DIR / argv[1]), writes /output/<id>.out.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

// ---- tuning constants (fitted on the 12 practice snapshots, see header) ----
const JUMP_MULT = 3; // a day >= this x the previous day, off a baseline, is a spike
const JUMP_MIN_DAY = 400; // ...and the jump day must be at least this big
const JUMP_MIN_PREV = 40; // ...and the day before it at least this big
const JUMP_MIN_BASE = 3; // ...with at least this many non-zero days before it
const FADE_RATIO = 0.7; // last-3 mean below this x the previous-4 mean: fading
const FADE_MIN_LEVEL = 100; // ...only when the previous-4 mean is at least this
const NZ1_RATE = 0.05; // assumed daily growth for a single-day launch
const NZ2_RATIO = 1.4; // a 2-day launch must still accelerate by this much
const NZ2_WEIGHT = 0.3; // how much of a two-point slope to trust
const NZ2_SLOW_PENALTY = 0.3; // multiplier when a 2-day launch is not accelerating
const SHRINK_PLUS = 2; // slope weight = R^2^2 * nz / (nz + SHRINK_PLUS)
const RATE_CAP = 0.22; // fastest daily growth rate trusted in projection
const LEVEL_CAP = 30000; // projected daily visits are capped here
const FAV_WEIGHT = 0.5; // exponent on the favorites-ratio multiplier
const SESSION_WEIGHT = 0.5; // exponent on the session-length multiplier
const EMPTY_TOP = 1.0; // below this top score, answer nothing at all
const LIST_MIN = 0.8; // a pick must score at least this
const REL_MIN = 0.25; // ...and at least this share of the top score
const WEEK_EMPTY = -0.015; // median established-game slope below this: no breakouts
const WEEK_VIRAL = 0.015; // ...above this: a viral week, list up to 10
const LIST_CAP_QUIET = 4; // list cap in a quiet/normal week
const LIST_CAP_VIRAL = 10; // list cap in a viral week

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Series {
  nz: number; // days with visits above zero
  level: number; // daily visits at the snapshot to project from
  rate: number; // effective daily growth rate for the projection
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

// Log-linear fit of log(daily visits) against day, over the non-zero days.
function logFit(d: number[]): { rate: number; r2: number; level: number } | null {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < d.length; i++) {
    if (d[i]! > 0) pts.push([i, Math.log(d[i]!)]);
  }
  if (pts.length === 0) return null;
  if (pts.length === 1) return { rate: 0, r2: 0, level: pts[0]![1] };
  let sx = 0;
  let sy = 0;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
  }
  const mx = sx / pts.length;
  const my = sy / pts.length;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - mx) * (x - mx);
    sxy += (x - mx) * (y - my);
  }
  const rate = sxx > 0 ? sxy / sxx : 0;
  const intercept = my - rate * mx;
  let ssTot = 0;
  let ssRes = 0;
  for (const [x, y] of pts) {
    ssTot += (y - my) * (y - my);
    const r = y - (intercept + rate * x);
    ssRes += r * r;
  }
  const r2 = ssTot > 0 ? Math.max(0, Math.min(1, 1 - ssRes / ssTot)) : 0;
  return { rate, r2, level: Math.exp(intercept + rate * (d.length - 1)) };
}

// Index of the first day that jumps off a flat baseline, or -1.
// A launch (zeros before) is not a jump: the baseline must already exist.
function jumpIndex(d: number[]): number {
  let before = 0;
  for (let i = 1; i < d.length; i++) {
    if (d[i - 1]! > 0) before++;
    if (
      d[i]! >= JUMP_MIN_DAY &&
      d[i - 1]! >= JUMP_MIN_PREV &&
      d[i]! >= JUMP_MULT * d[i - 1]! &&
      before >= JUMP_MIN_BASE
    ) {
      return i;
    }
  }
  return -1;
}

// Reduce one game's 14 daily counts to the level and rate its next 30 days
// are projected from.
function analyze(g: Game): Series | null {
  const d = g.daily_visits;
  const nz = d.filter((v) => v > 0).length;
  if (nz === 0) return null;

  const jump = jumpIndex(d);
  if (jump >= 0) {
    // A spike that fades within days: fall back to the pre-jump baseline
    // and let it decay gently instead of projecting the surge.
    const base = d.slice(0, jump).filter((v) => v > 0);
    return { nz, level: base.length > 0 ? median(base) : 1, rate: -0.02 };
  }

  const fit = logFit(d);
  if (fit === null) return null;

  // Fading tail: the last 3 days have already fallen well below the 4
  // days before them. Project from the recent level at zero growth.
  if (d.length >= 7) {
    const last3 = mean(d.slice(-3));
    const prev4 = mean(d.slice(-7, -3));
    if (prev4 >= FADE_MIN_LEVEL && last3 < FADE_RATIO * prev4) {
      return { nz, level: Math.max(last3, 1), rate: 0 };
    }
  }

  if (nz === 1) {
    // A single-day launch is only alive if that day is the last one.
    if (d[d.length - 1] === 0) return null;
    return { nz, level: d[d.length - 1]!, rate: NZ1_RATE };
  }
  if (nz === 2) {
    // A two-point slope is trusted a little, and only when the launch is
    // still accelerating; a flat 2-day launch almost never breaks out.
    let eff = Math.min(Math.max(fit.rate, 0), RATE_CAP) * NZ2_WEIGHT;
    if (d[d.length - 1]! < NZ2_RATIO * Math.max(1, d[d.length - 2]!)) {
      eff *= NZ2_SLOW_PENALTY;
    }
    return { nz, level: fit.level, rate: eff };
  }

  // Smooth growers: shrink the fitted rate by fit quality (squared, so a
  // noisy fit earns far less of its rate) and by non-zero-day count.
  // Negative rates are trusted even less.
  let w = (fit.r2 * fit.r2 * nz) / (nz + SHRINK_PLUS);
  if (fit.rate < 0) w *= 0.5;
  return { nz, level: fit.level, rate: fit.rate * w };
}

// Project a game's visits 30 days out and score it against the 100k line.
function scoreGame(g: Game): number {
  const s = analyze(g);
  if (s === null) return 0;
  const eff = Math.min(Math.max(s.rate, -0.05), RATE_CAP);
  let projected = g.visits;
  let daily = s.level;
  for (let t = 0; t < 30; t++) {
    daily *= Math.exp(eff);
    if (daily > LEVEL_CAP) daily = LEVEL_CAP;
    projected += daily;
  }
  const favRatio = g.favorites / Math.max(1, g.visits);
  const favMul = Math.pow(
    Math.min(Math.max(favRatio / 0.05, 0.6), 1.5),
    FAV_WEIGHT,
  );
  const sessMul = Math.pow(
    Math.min(Math.max(g.avg_session_min / 14, 0.7), 1.4),
    SESSION_WEIGHT,
  );
  return (projected / 100000) * favMul * sessMul;
}

// The week's pulse from the established (ineligible) games: their median
// fitted slope.
function weekSignal(games: Game[]): number {
  const rates: number[] = [];
  for (const g of games) {
    if (g.visits < 25000) continue;
    const fit = logFit(g.daily_visits);
    if (fit !== null) rates.push(fit.rate);
  }
  return rates.length > 0 ? median(rates) : 0;
}

function rankGames(games: Game[]): string[] {
  const signal = weekSignal(games);
  if (signal < WEEK_EMPTY) return [];
  const scored = games
    .filter((g) => g.visits < 25000)
    .map((g) => ({ id: g.id, score: scoreGame(g) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  if (scored.length === 0 || scored[0]!.score < EMPTY_TOP) return [];
  // One cap for quiet and normal weeks: longer normal-week lists were
  // tested (6-8 picks) and dilute the score, because the extra picks are
  // usually wrong. Viral weeks keep all 10 slots: their denominator is
  // already capped at 10, so a further pick can only help.
  const cap = signal > WEEK_VIRAL ? LIST_CAP_VIRAL : LIST_CAP_QUIET;
  const top = scored[0]!.score;
  const out: string[] = [];
  for (const s of scored) {
    if (out.length >= cap) break;
    if (s.score < LIST_MIN) break;
    if (s.score < top * REL_MIN) break;
    out.push(s.id);
  }
  return out;
}

function findInput(): { path: string; id: string } {
  const arg = process.argv[2];
  if (arg !== undefined) {
    const base = basename(arg);
    return { path: arg, id: base.replace(/\.in$/, "") };
  }
  const files = readdirSync(INPUT_DIR)
    .filter((f) => f.endsWith(".in"))
    .sort();
  if (files.length === 0) throw new Error(`no .in file in ${INPUT_DIR}`);
  return { path: join(INPUT_DIR, files[0]!), id: files[0]!.replace(/\.in$/, "") };
}

const { path, id } = findInput();
const snap = JSON.parse(readFileSync(path, "utf8")) as {
  games: Game[];
};
const ranked = rankGames(snap.games ?? []);
mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, `${id}.out`), `${JSON.stringify({ ranked })}\n`);
