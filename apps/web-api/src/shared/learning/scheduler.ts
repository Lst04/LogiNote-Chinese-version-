/**
 * Phase 8 shared DSR/review scheduling pure functions (server + Web client).
 * Ported from `src/services/reviewScheduler.ts` (desktop semantics unchanged):
 * retrievability / stability / difficulty updates, review outcome application,
 * weighted picking, and timezone-aware calendar-date scheduling. No DOM, Electron
 * or Node imports.
 */

export type ReviewRating = 'again' | 'hard' | 'good' | 'easy';

export interface DsrStateLike {
  difficulty: number;
  stability: number;
  lastReviewedAt: string | null;
  reviewCount: number;
  consecutiveCorrect: number;
  consecutiveWrong: number;
  conceptMastery?: number;
  conceptMasterySamples?: number;
  [key: string]: unknown;
}

/** Exponential forgetting curve: R = exp(-t / S). */
export function calculateRetrievability(stability: number, lastReviewedAt: string | null, now = Date.now()): number {
  if (!lastReviewedAt) return 0.1;
  const last = new Date(lastReviewedAt).getTime();
  const tDays = Math.max(0, (now - last) / (1000 * 60 * 60 * 24));
  return Math.exp(-tDays / Math.max(stability, 0.1));
}

export function calculateForgetScore(r: number): number {
  return Math.max(0, Math.min(1, 1 - r));
}

export function ratingToNumber(rating: ReviewRating): number {
  switch (rating) {
    case 'again': return 1;
    case 'hard': return 2;
    case 'good': return 3;
    case 'easy': return 4;
  }
}

export function updateStability(currentS: number, G: number, R: number, avgScore?: number): number {
  if (avgScore !== undefined && avgScore < 40) return Math.max(0.5, currentS * 0.9);
  if (avgScore !== undefined && avgScore < 60) return currentS;
  const factor = 1 + 0.3 * (G - 3) * (1 - R) * Math.pow(currentS / 10, 0.5);
  return Math.max(0.5, currentS * factor);
}

export function updateDifficulty(currentD: number, G: number, reviewCount: number): number {
  if (reviewCount === 0) return Math.min(10, Math.max(1, 5.0 + (4 - G) * 0.5));
  const delta = 0.1 * (4 - G - (currentD - 5) / 5);
  return Math.min(10, Math.max(1, currentD + delta));
}

/** Applies one rated review to a DSR state (server transaction and client share this). */
export function applyReviewOutcome(state: DsrStateLike | undefined, input: {
  rating: ReviewRating; reviewedAt: string; avgScore?: number; overallScore?: number;
}): DsrStateLike {
  const current: DsrStateLike = state ?? { difficulty: 5, stability: 2, lastReviewedAt: null, reviewCount: 0, consecutiveCorrect: 0, consecutiveWrong: 0 };
  const G = ratingToNumber(input.rating);
  const R = calculateRetrievability(current.stability, current.lastReviewedAt, new Date(input.reviewedAt).getTime());
  const stability = updateStability(current.stability, G, R, input.avgScore);
  const difficulty = updateDifficulty(current.difficulty, G, current.reviewCount);
  const successful = G >= 3;
  return {
    ...current,
    difficulty,
    stability,
    lastReviewedAt: input.reviewedAt,
    reviewCount: current.reviewCount + 1,
    consecutiveCorrect: successful ? current.consecutiveCorrect + 1 : 0,
    consecutiveWrong: successful ? 0 : current.consecutiveWrong + 1,
    ...(Number.isFinite(input.overallScore) ? { conceptMastery: Math.max(0, Math.min(100, Math.round(input.overallScore!))) } : {}),
    ...(Number.isFinite(input.overallScore) ? { conceptMasterySamples: (current.conceptMasterySamples ?? 0) + 1 } : {}),
  };
}

/** Project review touching a knowledge point: refresh recency/counters, keep difficulty/stability. */
export function applyProjectReviewOutcome(dsr: DsrStateLike, reviewedAt: string, successful: boolean): DsrStateLike {
  return {
    ...dsr,
    lastReviewedAt: reviewedAt,
    reviewCount: dsr.reviewCount + 1,
    consecutiveCorrect: successful ? dsr.consecutiveCorrect + 1 : 0,
    consecutiveWrong: successful ? 0 : dsr.consecutiveWrong + 1,
  };
}

export function computeReviewWeight(forgetScore: number, conceptMastery?: number): number {
  const mastery = conceptMastery === undefined ? 50 : Math.max(0, Math.min(100, conceptMastery));
  return 0.2 + 0.5 * forgetScore + 0.3 * (1 - mastery / 100);
}

export function weightedPick<T>(items: T[], weights: number[]): T {
  if (items.length === 0) throw new Error('weightedPick: empty items');
  if (items.length !== weights.length) throw new Error('weightedPick: length mismatch');
  const total = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
  if (total <= 0) return items[Math.floor(Math.random() * items.length)];
  let cursor = Math.random() * total;
  for (let index = 0; index < items.length; index += 1) {
    cursor -= Math.max(0, weights[index]);
    if (cursor <= 0) return items[index];
  }
  return items[items.length - 1];
}

/** A review is due when first-review pending, repeated failures, low retrievability, or weak trusted mastery. */
export function isReviewDue(state: Partial<DsrStateLike> | null | undefined, now = Date.now()): boolean {
  const dsr = state ?? {};
  const lastReviewedAt = dsr.lastReviewedAt ?? null;
  const needsFirstReview = !lastReviewedAt || !Number.isFinite(Date.parse(lastReviewedAt));
  const retrievability = calculateRetrievability(dsr.stability ?? 2, lastReviewedAt, now);
  const trustedMastery = (dsr.conceptMasterySamples ?? 0) >= 2 ? dsr.conceptMastery : undefined;
  return needsFirstReview
    || (dsr.consecutiveWrong ?? 0) >= 2
    || retrievability < 0.6
    || (trustedMastery !== undefined && trustedMastery < 55 && retrievability < 0.8);
}

/** Next review date from stability using the again/hard/good/easy multipliers (desktop review hub semantics). */
export function nextReviewDate(stability: number, now: Date): string {
  const days = Math.max(1, Math.round(Math.max(0.5, stability) * 1.5));
  return calendarDate(new Date(now.getTime() + days * 86_400_000), 'UTC');
}

/** Calendar date `YYYY-MM-DD` in the given IANA timezone (invalid zones fall back to UTC). */
export function calendarDate(at: Date, timeZone: string | null | undefined): string {
  const zone = validTimeZone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
    const pick = (type: string) => parts.find(part => part.type === type)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

export function validTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone || typeof timeZone !== 'string' || timeZone.length > 100) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date()); return timeZone; } catch { return 'UTC'; }
}

/** Milliseconds offset (minutes east of UTC) of the zone at the given instant, including DST. */
export function timeZoneOffsetMinutes(at: Date, timeZone: string | null | undefined): number {
  const zone = validTimeZone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at);
    const name = parts.find(part => part.type === 'timeZoneName')?.value ?? 'GMT';
    const match = name.match(/GMT[+-](\d{1,2})(?::(\d{2}))?/u);
    if (!match) return 0;
    const minutes = Number(match[1]) * 60 + Number(match[2] ?? 0);
    return name.startsWith('GMT-') ? -minutes : minutes;
  } catch { return 0; }
}

/** Start/end of the local calendar day for a zone (used for "today" windows server-side). */
export function localDayWindow(at: Date, timeZone: string | null | undefined): { date: string; start: Date; end: Date } {
  const zone = validTimeZone(timeZone);
  const date = calendarDate(at, zone);
  const [year, month, day] = date.split('-').map(Number);
  const offset = timeZoneOffsetMinutes(at, zone);
  const start = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offset * 60_000);
  const end = new Date(start.getTime() + 86_400_000);
  return { date, start, end };
}

/**
 * Build a bounded review queue from knowledge states: due first, ordered by risk
 * (forget score weighted by mastery), capped (default 12) like the desktop bubble queue.
 */
export interface ReviewQueueEntry { noteId: string; noteTitle: string; retrievability: number; forgetScore: number; riskScore: number; needsFirstReview: boolean; due: boolean }
export function buildReviewSchedule(entries: Array<{ noteId: string; noteTitle: string; dsrState?: Partial<DsrStateLike> | null }>, options: { now?: number; limit?: number } = {}): { queue: ReviewQueueEntry[]; dueCount: number } {
  const now = options.now ?? Date.now();
  const limit = Math.max(0, Math.min(100, options.limit ?? 12));
  const rows = entries.map(entry => {
    const dsr = entry.dsrState ?? {};
    const lastReviewedAt = dsr.lastReviewedAt ?? null;
    const needsFirstReview = !lastReviewedAt || !Number.isFinite(Date.parse(lastReviewedAt));
    const retrievability = calculateRetrievability(dsr.stability ?? 2, lastReviewedAt, now);
    const forgetScore = calculateForgetScore(retrievability);
    const trustedMastery = (dsr.conceptMasterySamples ?? 0) >= 2 ? dsr.conceptMastery : undefined;
    const masteryRisk = trustedMastery === undefined ? 0.5 : 1 - trustedMastery / 100;
    const riskScore = 0.6 * forgetScore + 0.25 * masteryRisk + 0.15 * Math.min(1, (dsr.consecutiveWrong ?? 0) / 2);
    const due = isReviewDue(dsr, now);
    return { noteId: entry.noteId, noteTitle: entry.noteTitle, retrievability, forgetScore, riskScore, needsFirstReview, due };
  });
  const due = rows.filter(row => row.due).sort((a, b) => b.riskScore - a.riskScore || a.noteTitle.localeCompare(b.noteTitle));
  return { queue: due.slice(0, limit), dueCount: due.length };
}
