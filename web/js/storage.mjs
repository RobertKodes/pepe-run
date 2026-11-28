// Local practice records: personal best + top-10 practice ranking, plus local practice achievements.
// Practice results are local to this browser and are never sent anywhere: they are kept apart from the
// verified (paid) weekly leaderboard by design. Stored values are untrusted: every record is re-validated
// on load and anything malformed or impossible is dropped (the best is re-derived from the kept runs).
import { practiceAwards, ACHIEVEMENTS, ACHIEVEMENT_VERSION } from '../../shared/achievements/index.mjs';

export const STORAGE_KEY = 'peperun.practice.v1';
export const ACHIEVEMENTS_KEY = 'peperun.achievements.v1';
export const RANK_SIZE = 10;
export const MAX_DISTANCE_MM = 129600000; // 432000 ticks at the engine's speed cap (RunArcade ceiling 129600 m)
export const MAX_TICK = 432000;
const MAX_PLAYS = 1e9;
const MAX_RAW = 16384;

function memoryStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

export function safeStorage(candidate) {
  try {
    const s = candidate || globalThis.localStorage;
    if (!s) return memoryStore();
    const probe = '__peperun_probe__';
    s.setItem(probe, '1');
    s.removeItem && s.removeItem(probe);
    return s;
  } catch {
    return memoryStore();
  }
}

function readJson(storage, key) {
  try {
    const raw = storage.getItem(key);
    if (typeof raw !== 'string' || raw.length > MAX_RAW) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

/** Returns a clean copy of a stored run or null. */
export function validRun(r, nowMs = Date.now()) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const { distanceMm, tick, seed, at } = r;
  if (!Number.isSafeInteger(distanceMm) || distanceMm < 0 || distanceMm > MAX_DISTANCE_MM) return null;
  if (!Number.isSafeInteger(tick) || tick < 0 || tick > MAX_TICK) return null;
  if (typeof seed !== 'string' || !/^[0-9A-Za-z_-]{1,40}$/.test(seed)) return null;
  if (!Number.isSafeInteger(at) || at < 0 || at > nowMs + 86400000) return null; // no future-dated records
  return { distanceMm, tick, seed, at };
}

export class PracticeRecords {
  constructor(storage) {
    this.storage = safeStorage(storage);
    this.data = this.load();
  }

  load() {
    const d = readJson(this.storage, STORAGE_KEY);
    if (d && typeof d === 'object' && Array.isArray(d.runs)) {
      const runs = d.runs.slice(0, RANK_SIZE * 4).map((r) => validRun(r)).filter(Boolean);
      runs.sort((a, b) => b.distanceMm - a.distanceMm || a.at - b.at);
      const kept = runs.slice(0, RANK_SIZE);
      const plays = Number.isSafeInteger(d.plays) && d.plays >= 0 && d.plays <= MAX_PLAYS ? d.plays : 0;
      return { best: kept.length ? kept[0].distanceMm : 0, runs: kept, plays: Math.max(plays, kept.length) };
    }
    return { best: 0, runs: [], plays: 0 };
  }

  save() {
    try { this.storage.setItem(STORAGE_KEY, JSON.stringify(this.data)); } catch { /* quota */ }
  }

  get best() { return this.data.best; }
  get ranking() { return this.data.runs.slice(); }
  get plays() { return this.data.plays; }

  // Records a finished run; returns { newBest, rank } (rank 0 = outside the top list).
  record({ distanceMm, tick, seed, at = Date.now() }) {
    const entry = { distanceMm: Math.min(MAX_DISTANCE_MM, Math.max(0, Math.floor(distanceMm || 0))), tick: Math.min(MAX_TICK, Math.max(0, tick | 0)), seed: String(seed), at };
    const newBest = entry.distanceMm > this.data.best;
    if (newBest) this.data.best = entry.distanceMm;
    this.data.plays = Math.min(MAX_PLAYS, this.data.plays + 1);
    const runs = this.data.runs.concat([entry]);
    // Higher distance first; ties → earlier run keeps the higher rank.
    runs.sort((a, b) => b.distanceMm - a.distanceMm || a.at - b.at);
    this.data.runs = runs.slice(0, RANK_SIZE);
    const idx = this.data.runs.indexOf(entry);
    this.save();
    return { newBest, rank: idx >= 0 ? idx + 1 : 0 };
  }

  reset() {
    this.data = { best: 0, runs: [], plays: 0 };
    this.save();
  }
}

/** Local practice achievements (shared/achievements rules, reward 'none', never uploaded). */
export class PracticeAchievements {
  constructor(storage) {
    this.storage = safeStorage(storage);
    const d = readJson(this.storage, ACHIEVEMENTS_KEY);
    const known = new Set(ACHIEVEMENTS.map((a) => a.id));
    const ok = d && d.version === ACHIEVEMENT_VERSION && d.mode === 'practice' && d.localOnly === true && Array.isArray(d.unlocked) &&
      d.unlocked.length <= ACHIEVEMENTS.length && d.unlocked.every((id) => known.has(id));
    // royal-revive cannot happen in practice (royal=false), so a stored one is tampered.
    this.state = ok && !d.unlocked.includes('royal-revive') ? { version: d.version, mode: 'practice', localOnly: true, unlocked: d.unlocked.slice() } : null;
  }
  get unlocked() { return this.state ? this.state.unlocked.slice() : []; }
  /** run: practiceTerminal()-shaped {mode:'practice',terminal,reason,distanceMm,royal:false,royalUsed:false} */
  record(run) {
    const before = new Set(this.unlocked);
    this.state = practiceAwards(this.state, run);
    try { this.storage.setItem(ACHIEVEMENTS_KEY, JSON.stringify(this.state)); } catch { /* quota */ }
    return this.state.unlocked.filter((id) => !before.has(id));
  }
  reset() { this.state = null; try { this.storage.removeItem?.(ACHIEVEMENTS_KEY); } catch { /* ignore */ } }
}
