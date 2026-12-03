import type { Match } from "./types";
import { fixtureLabel, fmtMoney } from "./stats";
import { MAX_RINGERS } from "./ringers";
import type { NewFriendly, PaymentChange, PlayerChange, ScoreChange } from "./writes";

/**
 * Validation and message building for /submit requests (scores, payments, new players).
 * Pure functions: no fetch, no database, so they are unit-tested against fixtures. The output is a Built: a typed change
 * for lib/writes.ts to apply, plus the human summary and message the submitter can drop in the group chat.
 */
export type Kind = "score" | "payment" | "player";
export type Built<C = ScoreChange | PaymentChange | PlayerChange> = { kind: Kind; subject: string; summary: string; text: string; submittedBy: string; change: C };
export type Rejected = { error: string };

export const POSITIONS = ["GK", "DEF", "MID", "FWD"] as const;
export type Position = (typeof POSITIONS)[number];

export const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
export const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 30;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Match a submitted name to the roster case-insensitively; returns the roster's spelling. */
export function rosterName(name: unknown, roster: Iterable<string>): string | null {
  const n = norm(clean(name, 60)); if (!n) return null;
  for (const r of roster) if (norm(r) === n) return r;
  return null;
}
const isoDate = (s: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; const d = new Date(s + "T00:00:00Z"); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);
export const fmtDay = (iso: string) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).replace(/\bSept\b/, "Sep").replace(/^(\w+),/, "$1");

/**
 * Same-origin gate for the POST routes. Browsers label where a request came from (Sec-Fetch-Site, then Origin), so anything
 * cross-site is refused; a request carrying neither header (curl, the admin's scripts) is let through and left to the rate limits.
 */
export function originAllowed(h: { get(name: string): string | null }): boolean {
  const site = h.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = h.get("origin");
  if (!origin) return true;
  let from: string;
  try { from = new URL(origin).host.toLowerCase(); } catch { return false; } // "null" (sandboxed iframe, opaque origin) lands here too
  const ours = [h.get("x-forwarded-host"), h.get("host")].flatMap((v) => (v ?? "").split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean);
  return ours.includes(from);
}

/* -------------------------------------------------------------------- scores */
/** "2 ringers (1 goal, 1 assist)": what the message and the fixture page say about the night's ringers. */
export function ringersLine(n: number, goals: number, assists: number): string {
  const extra = [goals ? `${goals} goal${goals === 1 ? "" : "s"}` : null, assists ? `${assists} assist${assists === 1 ? "" : "s"}` : null].filter(Boolean);
  return `${n} ringer${n === 1 ? "" : "s"}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}
/**
 * `forfeit`: we did not play. `played` is then the players charged for the pitch, and scorers, assists and MOTM are ignored.
 * `ringers`: how many outside players were borrowed for the night (a count, never names), with what they scored and set up.
 * `friendly`: a friendly has no score and no opponent, so no scorers, assists or man of the match either: it is a date, who played and the pitch bill. `ours` and `theirs` are then null.
 */
export type ScoreValue = { ours: number | null; theirs: number | null; scorers: Record<string, number>; assists: Record<string, number>; played: string[]; ringers: number; ringerGoals: number; ringerAssists: number; motm: string | null; note: string; submittedBy: string; forfeit: boolean };
export function validateScore(body: Record<string, unknown>, known: (name: string) => boolean, opts: { friendly?: boolean } = {}): { ok: true; value: ScoreValue } | { ok: false; error: string } {
  if (opts.friendly) return validateFriendlyGame(body, known);
  const ours = body.ours, theirs = body.theirs;
  if (!isCount(ours) || !isCount(theirs)) return { ok: false, error: "Scores must be whole numbers between 0 and 30." };
  const forfeit = body.forfeit === true;
  const asCounts = (v: unknown) => Object.fromEntries(Object.entries((v ?? {}) as Record<string, unknown>).filter((e): e is [string, number] => isCount(e[1]) && e[1] > 0).map(([n, v]) => [clean(n, 40), v]));
  const scorers = forfeit ? {} : asCounts(body.scorers), assists = forfeit ? {} : asCounts(body.assists);
  const count = (v: unknown) => (v === undefined || v === null ? 0 : v);
  const ringers = forfeit ? 0 : count(body.ringers), ringerGoals = forfeit ? 0 : count(body.ringerGoals), ringerAssists = forfeit ? 0 : count(body.ringerAssists);
  if (!isCount(ringers) || !isCount(ringerGoals) || !isCount(ringerAssists)) return { ok: false, error: "Ringers, their goals and their assists are whole numbers." };
  if (ringers > MAX_RINGERS) return { ok: false, error: `No more than ${MAX_RINGERS} ringers.` };
  if (!ringers && (ringerGoals || ringerAssists)) return { ok: false, error: "Goals or assists for ringers, but no ringers played." };
  const played = [...new Set([...(Array.isArray(body.played) ? body.played : []).map((s) => clean(s, 40)), ...Object.keys(scorers), ...Object.keys(assists)])].filter(Boolean);
  const motm = body.motm && !forfeit ? clean(body.motm, 40) : null;
  const unknown = [...Object.keys(scorers), ...Object.keys(assists), ...played, ...(motm ? [motm] : [])].filter((n) => !known(n));
  if (unknown.length) return { ok: false, error: `Not on the roster: ${[...new Set(unknown)].join(", ")}. Add them under "New player" first, or count them as a ringer.` };
  const goalsLogged = Object.values(scorers).reduce((t, v) => t + v, ringerGoals), assistsLogged = Object.values(assists).reduce((t, v) => t + v, ringerAssists);
  if (goalsLogged > ours) return { ok: false, error: `Scorers add up to ${goalsLogged} but we scored ${ours}.` };
  if (assistsLogged > ours) return { ok: false, error: "More assists than goals." };
  if (played.length + ringers > 12) return { ok: false, error: "Too many players for one match." };
  const submittedBy = clean(body.submittedBy, 40);
  if (submittedBy.length < 2) return { ok: false, error: "Tell us who you are." };
  return { ok: true, value: { ours, theirs, scorers, assists, played, ringers, ringerGoals, ringerAssists, motm, note: clean(body.note, 200), submittedBy, forfeit } };
}
/** A friendly: who played and how many ringers. Anything about a score in the request is ignored. */
function validateFriendlyGame(body: Record<string, unknown>, known: (name: string) => boolean): { ok: true; value: ScoreValue } | { ok: false; error: string } {
  const ringers = body.ringers === undefined || body.ringers === null ? 0 : body.ringers;
  if (!isCount(ringers)) return { ok: false, error: "Ringers are a whole number." };
  if (ringers > MAX_RINGERS) return { ok: false, error: `No more than ${MAX_RINGERS} ringers.` };
  const played = [...new Set((Array.isArray(body.played) ? body.played : []).map((s) => clean(s, 40)))].filter(Boolean);
  const unknown = played.filter((n) => !known(n));
  if (unknown.length) return { ok: false, error: `Not on the roster: ${unknown.join(", ")}. Add them under "New player" first, or count them as a ringer.` };
  if (!played.length) return { ok: false, error: "Tick who played." };
  if (played.length + ringers > 30) return { ok: false, error: "Too many players for one match." };
  const submittedBy = clean(body.submittedBy, 40);
  if (submittedBy.length < 2) return { ok: false, error: "Tell us who you are." };
  return { ok: true, value: { ours: null, theirs: null, scorers: {}, assists: {}, played, ringers, ringerGoals: 0, ringerAssists: 0, motm: null, note: clean(body.note, 200), submittedBy, forfeit: false } };
}
/** What the fixture select sends for a friendly that is not on the list yet. */
export const NEW_FRIENDLY = "new-friendly";
export const isFriendly = (m: { seasonId: string; type?: string | null } | null | undefined) => Boolean(m && (m.seasonId === "FR" || /friendly/i.test(m.type ?? "")));
const pounds = (v: unknown) => (typeof v === "string" ? (v.trim() ? Number(v.replace(/[£,\s]/g, "")) : 0) : v === undefined || v === null ? 0 : v);

/** The details of a friendly being added: when it was. It has been played, so the date is not in the future. A friendly has no opponent. */
export function validateFriendly(body: Record<string, unknown>, today: string): { ok: true; value: NewFriendly } | { ok: false; error: string } {
  const f = (body.friendly && typeof body.friendly === "object" ? body.friendly : {}) as Record<string, unknown>;
  const date = clean(f.date, 10);
  if (!isoDate(date)) return { ok: false, error: "Pick the date of the friendly." };
  if (date > today) return { ok: false, error: "That date is in the future." };
  if (daysBetween(date, today) > 400) return { ok: false, error: "That friendly is more than a year old. Ask the admin directly." };
  const kickOff = clean(f.kickOff, 5) || null;
  if (kickOff && !/^([01]\d|2[0-3]):[0-5]\d$/.test(kickOff)) return { ok: false, error: "Kick-off should look like 20:15." };
  return { ok: true, value: { date, kickOff } };
}

/** A friendly's bill: what the pitch cost, who shares it (equally, and only them), and who paid for it up front. */
export type Bill = { cost: number; billed: string[]; paidBy: string | null };
export function validateBill(body: Record<string, unknown>, roster: Iterable<string>): { ok: true; value: Bill } | { ok: false; error: string } {
  const names = [...roster];
  const raw = pounds(body.matchCost);
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return { ok: false, error: "Pitch cost is a number of pounds." };
  const cost = Math.round(raw * 100) / 100;
  if (cost > 500) return { ok: false, error: "That is a lot for one pitch. Check the cost." };
  const wanted = Array.isArray(body.billed) ? body.billed.map((n) => clean(n, 60)).filter(Boolean) : [];
  const unknown = wanted.filter((n) => !rosterName(n, names));
  if (unknown.length) return { ok: false, error: `Not on the roster: ${[...new Set(unknown)].join(", ")}. Add them under "New player" first.` };
  const billed = [...new Set(wanted.map((n) => rosterName(n, names)!))];
  if (billed.length > 30) return { ok: false, error: "Too many players on one bill." };
  const paidBy = body.paidBy === undefined || body.paidBy === null || body.paidBy === "" ? null : rosterName(body.paidBy, names);
  if (paidBy === null && body.paidBy) return { ok: false, error: "Pick who paid for the pitch from the list." };
  return { ok: true, value: { cost, billed, paidBy } };
}
/** "Billed: A, B · £30.00 each": who shares a friendly's pitch. The message, the queue and the fixture page all say it this way. */
export function billLine(billed: string[], cost: number): string {
  if (cost <= 0) return "No pitch fee.";
  if (!billed.length) return "Nobody is billed for the pitch.";
  return `Billed: ${billed.join(", ")} · ${billed.length === 1 ? fmtMoney(cost) : `${fmtMoney(cost / billed.length)} each`}`;
}

/** Who pays for a forfeited pitch, and how much each: the line the message, the queue and the fixture page all use. */
export function forfeitBill(payers: string[], matchCost: number | undefined): string {
  if (!payers.length) return "Nobody is charged for the pitch.";
  const cost = matchCost ?? 0;
  return `Paying for it: ${payers.join(", ")}${cost > 0 ? ` · ${fmtMoney(cost / payers.length)} each of ${fmtMoney(cost)}` : ""}`;
}
/** `levy`: how the ringers' share of the pitch will be spread, worked out by the caller from the records; it only decorates the message. */
/** `extra.bill`: a friendly's pitch cost and who shares it, which replaces the head-count split. `extra.friendly`: the fixture does not exist yet and is added with the line-up. */
export function buildScoreMessage(v: ScoreValue, m: Pick<Match, "id" | "seasonId" | "gw" | "opponent" | "date" | "played"> & Partial<Pick<Match, "matchCost">>, when: string, levy: string | null = null, extra: { bill?: Bill | null; friendly?: NewFriendly | null } = {}): Built<ScoreChange> {
  const bill = v.forfeit ? null : extra.bill ?? null, friendly = extra.friendly ?? null;
  const billChange = { ...(friendly ? { friendly } : {}), ...(bill ? { matchCost: bill.cost, billed: bill.billed, paidBy: bill.paidBy } : {}) };
  const list = (o: Record<string, number>) => Object.entries(o).map(([n, c]) => `${n}${c > 1 ? ` ×${c}` : ""}`).join(", ");
  const fixture = `${fixtureLabel(m)} · ${when}`;
  if (isFriendly(m)) {
    const summary = `Friendly · ${when}`;
    const lines = [
      `FRIENDLY${m.played ? " (correction)" : ""}`,
      summary,
      v.played.length ? `Played: ${v.played.join(", ")}` : null,
      v.ringers ? `Ringers: ${v.ringers}` : null,
      bill && bill.cost > 0 ? `Pitch: ${fmtMoney(bill.cost)}${bill.paidBy ? `, paid by ${bill.paidBy}` : ""}` : null,
      bill ? billLine(bill.billed, bill.cost) : null,
      v.note ? `Note: ${v.note}` : null,
      `Submitted by ${v.submittedBy}`,
    ].filter((l): l is string => l !== null);
    return { kind: "score", subject: `Friendly: ${summary}`, summary, text: lines.join("\n"), submittedBy: v.submittedBy, change: { matchId: m.id, ours: null, theirs: null, scorers: {}, assists: {}, played: v.played, motm: null, comment: v.note || null, ...(v.ringers ? { ringers: v.ringers } : {}), ...billChange } };
  }
  if (v.forfeit) {
    const summary = `Forfeit v ${m.opponent} · ${fixture}`;
    const lines = [
      `FORFEIT${m.played ? " (correction)" : ""}`,
      summary,
      `Awarded ${v.ours}–${v.theirs}. Does not count for records.`,
      forfeitBill(v.played, m.matchCost),
      v.note ? `Note: ${v.note}` : null,
      `Submitted by ${v.submittedBy}`,
    ].filter((l): l is string => l !== null);
    return { kind: "score", subject: `Forfeit: ${summary}`, summary, text: lines.join("\n"), submittedBy: v.submittedBy, change: { matchId: m.id, ours: v.ours, theirs: v.theirs, scorers: {}, assists: {}, played: v.played, motm: null, comment: v.note || null, forfeit: true, ...(friendly ? { friendly } : {}) } };
  }
  const summary = `Hajduci ${v.ours}–${v.theirs} ${m.opponent} · ${fixture}`;
  const lines = [
    `SCORE${m.played ? " (correction)" : ""}`,
    summary,
    Object.keys(v.scorers).length ? `Scorers: ${list(v.scorers)}` : v.ringerGoals ? null : "Scorers: none logged",
    Object.keys(v.assists).length ? `Assists: ${list(v.assists)}` : null,
    v.motm ? `Man of the match: ${v.motm}` : null,
    v.played.length ? `Played: ${v.played.join(", ")}` : null,
    v.ringers ? `Ringers: ${ringersLine(v.ringers, v.ringerGoals, v.ringerAssists)}` : null,
    v.ringers && !bill ? `Ringers' share: ${levy ?? "nobody picks it up, as no absent regular has played three of the last ten matches"}` : null,
    bill && bill.cost > 0 ? `Pitch: ${fmtMoney(bill.cost)}${bill.paidBy ? `, paid by ${bill.paidBy}` : ""}` : null,
    bill ? billLine(bill.billed, bill.cost) : null,
    v.note ? `Note: ${v.note}` : null,
    `Submitted by ${v.submittedBy}`,
  ].filter((l): l is string => l !== null);
  return { kind: "score", subject: `Score: ${summary}`, summary, text: lines.join("\n"), submittedBy: v.submittedBy, change: { matchId: m.id, ours: v.ours, theirs: v.theirs, scorers: v.scorers, assists: v.assists, played: v.played, motm: v.motm, comment: v.note || null, ...(v.ringers ? { ringers: v.ringers, ringerGoals: v.ringerGoals, ringerAssists: v.ringerAssists } : {}), ...billChange } };
}

/* ------------------------------------------------------------------ payments */
/** `to` is who received the money; null when the form did not say (the message then falls back to the season's pitch payer). */
export type PaymentValue = { player: string; to: string | null; amount: number; date: string; note: string; submittedBy: string };
export function validatePayment(body: Record<string, unknown>, roster: Iterable<string>, today: string): { ok: true; value: PaymentValue } | { ok: false; error: string } {
  const player = rosterName(body.player, roster);
  if (!player) return { ok: false, error: "Pick a player from the list." };
  const to = body.to === undefined || body.to === null || body.to === "" ? null : rosterName(body.to, roster);
  if (to === null && body.to) return { ok: false, error: "Pick who was paid from the list." };
  if (to && to === player) return { ok: false, error: "You can't record a payment to yourself." };
  const raw = typeof body.amount === "string" ? Number(body.amount.replace(/[£,\s]/g, "")) : body.amount;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false, error: "Enter an amount in pounds." };
  const amount = Math.round(raw * 100) / 100;
  if (amount < 0.01) return { ok: false, error: "Amounts start at a penny." };
  if (amount > 500) return { ok: false, error: "That is more than anyone owes. Check the amount." };
  const date = clean(body.date, 10);
  if (!isoDate(date)) return { ok: false, error: "Pick the date you paid." };
  if (date > today) return { ok: false, error: "That date is in the future." };
  if (daysBetween(date, today) > 400) return { ok: false, error: "That payment is more than a year old. Ask the admin directly." };
  const submittedBy = clean(body.submittedBy, 40);
  if (submittedBy.length < 2) return { ok: false, error: "Tell us who you are." };
  return { ok: true, value: { player, to, amount, date, note: clean(body.note, 120), submittedBy } };
}
export type PaymentContext = { payer: string | null; balance: number | null };
export function buildPaymentMessage(v: PaymentValue, ctx: PaymentContext): Built<PaymentChange> {
  const to = v.to ?? ctx.payer;
  const summary = `${v.player} paid ${fmtMoney(v.amount)}${to ? ` to ${to}` : ""} · ${fmtDay(v.date)}`;
  const after = ctx.balance === null ? null : Math.round((ctx.balance - v.amount) * 100) / 100;
  const lines = [
    "PAYMENT",
    summary,
    to ? `From ${v.player} to ${to}${ctx.payer && to !== ctx.payer ? ` (not ${ctx.payer}, who is down as this season's pitch payer; check who should be credited)` : ""}` : `Recipient not given${ctx.payer ? "" : " and no pitch payer is named for this season"}.`,
    ctx.balance === null ? null : ctx.balance > 0.01 ? `Owed before this: ${fmtMoney(ctx.balance)}${after !== null ? ` → ${after > 0.01 ? `${fmtMoney(after)} still to pay` : after < -0.01 ? `${fmtMoney(-after)} overpaid` : "settled"}` : ""}` : `Nothing was outstanding for ${v.player}${ctx.balance < -0.01 ? ` (already ${fmtMoney(-ctx.balance)} in credit)` : ""}. Check this one.`,
    v.note ? `Reference: ${v.note}` : null,
    `Submitted by ${v.submittedBy}`,
  ].filter((l): l is string => l !== null);
  return { kind: "payment", subject: `Payment: ${summary}`, summary, text: lines.join("\n"), submittedBy: v.submittedBy, change: { player: v.player, to, amount: v.amount, date: v.date, note: v.note } };
}

/* ---------------------------------------------------------------- new players */
export type PlayerValue = { name: string; nickname: string; positions: Position[]; shirt: number | null; photo: string; note: string; submittedBy: string };
export function validatePlayer(body: Record<string, unknown>, roster: Iterable<string>, shirts: Map<number, string>): { ok: true; value: PlayerValue } | { ok: false; error: string } {
  const name = clean(body.name, 40).replace(/\s*-\s*/g, "-");
  if (name.length < 2) return { ok: false, error: "Add the player's name." };
  if (!/^\p{L}[\p{L}\p{M}' .-]*$/u.test(name) || !/\p{L}.*\p{L}/u.test(name)) return { ok: false, error: "Names are letters, spaces, apostrophes and hyphens." };
  const clash = rosterName(name, roster);
  if (clash) return { ok: false, error: `${clash} is already in the squad.` };
  const nickname = clean(body.nickname, 24);
  const wanted = Array.isArray(body.positions) ? body.positions.map((p) => clean(p, 4).toUpperCase()) : [];
  const positions = POSITIONS.filter((p) => wanted.includes(p));
  if (wanted.some((p) => !POSITIONS.includes(p as Position))) return { ok: false, error: "Positions are GK, DEF, MID or FWD." };
  let shirt: number | null = null;
  if (body.shirt !== null && body.shirt !== undefined && body.shirt !== "") {
    const n = typeof body.shirt === "string" ? Number(body.shirt) : body.shirt;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 99) return { ok: false, error: "Shirt numbers run 1 to 99." };
    const worn = shirts.get(n);
    if (worn) return { ok: false, error: `${n} is ${worn}'s shirt. Pick another.` };
    shirt = n;
  }
  const photo = clean(body.photo, 300);
  if (photo) { let u: URL | null = null; try { u = new URL(photo); } catch { u = null; } if (!u || u.protocol !== "https:") return { ok: false, error: "Photo needs to be an https link." }; }
  const submittedBy = clean(body.submittedBy, 40);
  if (submittedBy.length < 2) return { ok: false, error: "Tell us who you are." };
  return { ok: true, value: { name, nickname, positions, shirt, photo, note: clean(body.note, 200), submittedBy } };
}
export type PlayerContext = { seasonId: string | null };
export function buildPlayerMessage(v: PlayerValue, ctx: PlayerContext): Built<PlayerChange> {
  const summary = `New player: ${v.name}${v.shirt ? ` (#${v.shirt})` : ""}${ctx.seasonId ? ` · joins for ${ctx.seasonId}` : ""}`;
  const lines = [
    "NEW PLAYER",
    summary,
    v.nickname ? `Nickname: ${v.nickname}` : null,
    v.positions.length ? `Position: ${v.positions.join("/")}` : "Position: not given",
    v.photo ? `Photo: ${v.photo}` : null,
    v.note ? `Note: ${v.note}` : null,
    `Submitted by ${v.submittedBy}`,
  ].filter((l): l is string => l !== null);
  return { kind: "player", subject: summary, summary, text: lines.join("\n"), submittedBy: v.submittedBy, change: { name: v.name, nickname: v.nickname, positions: [...v.positions], shirt: v.shirt, photo: v.photo, seasonId: ctx.seasonId } };
}
