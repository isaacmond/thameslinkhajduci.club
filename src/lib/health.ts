import type { ClubData, Match, Season } from "./types";
import { isFriendlyMatch, fixtureLabel, fmtDate, gwLabel, opponentKey, seasonHref } from "./stats";
import { londonToday } from "./time";
import { slugify } from "./slug";
import { rejectedPhotos } from "./sheet";

/**
 * Sanity checks over the parsed records, for the admin. Pure: nothing here talks to Google.
 * high = a number on the site is wrong; medium = something is missing or will be silently ignored; low = tidy-up.
 */
export type Severity = "high" | "medium" | "low";
export interface HealthIssue {
  severity: Severity;
  /** stable id such as "partial-scorers:s6-gw3", handy as a React key and for de-duping alerts */
  key: string;
  message: string;
  /** where to look on the site, when there is somewhere to look */
  href?: string;
}
export interface HealthReport {
  issues: HealthIssue[];
  counts: Record<Severity, number>;
  checkedAt: string;
}

const ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
export const SEVERITY_LABEL: Record<Severity, string> = { high: "Needs fixing", medium: "Worth a look", low: "Minor" };

const seasonName = (seasonId: string) => (seasonId === "FR" ? "Friendlies" : `Season ${seasonId.replace(/^S/, "")}`);
const where = (m: Match) => `${fixtureLabel(m)} v ${m.opponent}, ${fmtDate(m.date)}`;
/** A real game with a line-up: league fixtures and friendlies. A forfeit's line-up, when it has one, is who pays for the pitch, not who played. */
const isGame = (m: Match) => !m.type || /^friendly$/i.test(m.type);

export function sheetHealth(data: ClubData, today: string = londonToday()): HealthReport {
  const issues: HealthIssue[] = [];
  const push = (severity: Severity, key: string, message: string, href?: string) => issues.push({ severity, key, message, href });

  const allSeasons: Season[] = [...data.seasons, ...(data.friendlies ? [data.friendlies] : [])];
  const rosters = new Map<string, Set<string>>(allSeasons.map((s) => [s.id, new Set(s.players)]));
  const everyone = new Set<string>([...allSeasons.flatMap((s) => s.players), ...data.players.map((p) => p.name)]);

  for (const m of data.matches) {
    const href = `/matches/${m.id}`;
    const at = where(m);
    if (opponentKey(m.opponent) === "forfeit") push("low", `forfeit-name:${m.id}`, `${fixtureLabel(m)}: the opponent is set to "Forfeit"; set the real opponent and mark the fixture as a forfeit.`, href);
    if (!m.played) {
      if (isGame(m) && m.date && m.date < today) push("medium", `no-score:${m.id}`, isFriendlyMatch(m) ? `${at}: in the past but has no line-up yet.` : `${at}: kicked off but has no score yet.`, href);
      continue;
    }
    // A friendly has no score to check: it is a line-up and a bill.
    if (!isGame(m) || isFriendlyMatch(m)) continue;

    const og = m.ourGoals ?? 0, tg = m.theirGoals ?? 0;
    const computed = og > tg ? "W" : og < tg ? "L" : "D";
    if (m.result && m.result !== computed) push("high", `result-mismatch:${m.id}`, `${at}: the result is ${m.result} but the score ${og}–${tg} is a ${computed}.`, href);

    const played = m.lineup.filter((l) => l.played).length;
    if (played === 0) push("high", `no-apps:${m.id}`, `${at}: has a score but no appearances recorded.`, href);

    const scored = m.lineup.reduce((t, l) => t + l.goals, m.ringerGoals);
    const assisted = m.lineup.reduce((t, l) => t + l.assists, m.ringerAssists);
    if (scored > og) push("high", `too-many-scorers:${m.id}`, `${at}: scorers add up to ${scored} but the score says ${og}.`, href);
    else if (og > 0 && scored === 0) push("low", `no-scorers:${m.id}`, `${at}: ${og} goals with no scorer recorded.`, href);
    else if (og > 0 && scored < og) push("medium", `partial-scorers:${m.id}`, `${at}: ${scored} of ${og} goals have a scorer; ${og - scored} unclaimed.`, href);
    if (assisted > og) push("high", `assists-exceed:${m.id}`, `${at}: ${assisted} assists recorded for ${og} goals.`, href);

    if (m.motm) {
      const onRoster = rosters.get(m.seasonId)?.has(m.motm) ?? false;
      const inLineup = m.lineup.some((l) => l.player === m.motm && l.played);
      if (!onRoster) push("medium", `motm-unknown:${m.id}`, `${at}: man of the match "${m.motm}" is not on the ${seasonName(m.seasonId)} squad. Check the spelling or add an alias.`, href);
      else if (!inLineup) push("medium", `motm-absent:${m.id}`, `${at}: man of the match ${m.motm} has no appearance recorded for this match.`, href);
    }
  }

  // Two league fixtures on one night is a copy-paste slip. A forfeit followed by a friendly on the same night is just Thursday, so typed rows are left out.
  for (const s of data.seasons) {
    const byDate = new Map<string, Match[]>();
    for (const m of s.matches) if (m.date && !m.type) byDate.set(m.date, [...(byDate.get(m.date) ?? []), m]);
    for (const [date, ms] of byDate) if (ms.length > 1) push("medium", `dup-date:${s.id}:${date}`, `${seasonName(s.id)}: ${ms.map(gwLabel).join(" and ")} share the date ${fmtDate(date)}.`, seasonHref(s.id));
  }
  for (const s of allSeasons) {
    const payer = data.money.paidBy[s.id] ?? s.summary.paidBy;
    if (payer && !s.matches.some((m) => m.matchCost > 0)) push("low", `paidby-no-cost:${s.id}`, `${seasonName(s.id)}: "Pitch paid by" is ${payer} but no match has a pitch fee, so nothing is credited to them.`, seasonHref(s.id));
  }

  for (const r of data.money.rows) {
    if (!everyone.has(r.player)) push("medium", `money-unknown:${slugify(r.player)}`, `Payments: "${r.player}" is not on any season squad. Check the spelling.`, "/money");
  }
  // Photo cells the parser refused (see photoAllowed in sheet.ts): the OG image reads local photos from disk, so only /players/… files and https links get through.
  for (const [name, value] of rejectedPhotos) push("low", `photo-rejected:${slugify(name)}`, `Player photo for ${name} is "${value}", which is neither a bundled /players/ file nor an https link, so it is ignored.`, `/squad/${slugify(name)}`);

  issues.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  for (const i of issues) counts[i.severity]++;
  return { issues, counts, checkedAt: new Date().toISOString() };
}
