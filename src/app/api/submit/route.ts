import { NextResponse } from "next/server";
import { getData } from "@/lib/data";
import { dbConfigured } from "@/lib/db";
import { fmtDate, fmtMoney } from "@/lib/stats";
import { londonToday } from "@/lib/time";
import { emailSubmission } from "@/lib/notify";
import { log } from "@/lib/log";
import { currentMember } from "@/lib/auth";
import { FRIENDLY_OPPONENT, queueSubmission, type NewFriendly } from "@/lib/writes";
import { applyChange } from "@/lib/apply";
import { afterScoreRecorded, markBallotsSent, sendHeldBallots, type HeldBallot, type OpenResult } from "@/lib/motm-polls";
import { buildPaymentMessage, buildPlayerMessage, buildScoreMessage, clean, isFriendly, NEW_FRIENDLY, originAllowed, validateBill, validateFriendly, validatePayment, validatePlayer, validateScore, type Bill, type Built, type Kind, type Rejected } from "@/lib/submissions";
import { SITE_URL } from "@/lib/config";
import { levyShare, regularsFor, ringerLevy } from "@/lib/ringers";
import type { ClubData } from "@/lib/types";

/**
 * Submissions: match results, payments and new players. Each request is validated against the real fixture list, roster
 * and money table and turned into a typed change plus a human summary. A signed-in member's change is written to the
 * records immediately; anyone else's goes into the approval queue on the admin's account page. The admin is emailed
 * either way, and the reply carries the summary so the submitter can drop it in the group chat.
 */
type Body = Record<string, unknown>;

const hits = new Map<string, number[]>();
function rateLimited(ip: string) {
  const now = Date.now();
  for (const [k, ts] of hits) if (now - ts[ts.length - 1] >= 60_000) hits.delete(k); // forget quiet addresses, so the map only ever holds the last minute
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now); hits.set(ip, arr); return arr.length > 6;
}
/** Outbound notifications are the scarce resource (Resend's quota): at most NOTIFY_BUDGET an hour per instance, whatever the IPs say. */
const NOTIFY_BUDGET = 20, NOTIFY_WINDOW_MS = 3_600_000;
let notified: number[] = [];
function notifyBudgetOk() {
  const now = Date.now(); notified = notified.filter((t) => now - t < NOTIFY_WINDOW_MS);
  if (notified.length >= NOTIFY_BUDGET) return false;
  notified.push(now); return true;
}
const currentSeason = (data: ClubData) => data.seasons.find((s) => s.isCurrent) ?? data.seasons.at(-1) ?? null;
const fullRoster = (data: ClubData) => [...new Set([...data.players.map((p) => p.name), ...(currentSeason(data)?.players ?? [])])];

function buildScore(body: Body, data: ClubData): Built | Rejected {
  const when = (date: string | null) => fmtDate(date, { weekday: "short", day: "numeric", month: "short" });
  const everyone = fullRoster(data);
  // A friendly that is not on the fixture list yet: it is added with its line-up. The same date sent again is a correction to the one already there.
  if (body.match === NEW_FRIENDLY) {
    const f = validateFriendly(body, londonToday());
    if (!f.ok) return { error: f.error };
    const friendlies = data.friendlies?.matches ?? [];
    const existing = friendlies.find((x) => x.date === f.value.date);
    const v = validateScore(body, (n) => everyone.includes(n), { friendly: true });
    if (!v.ok) return { error: v.error };
    const bill = validateBill(body, everyone);
    if (!bill.ok) return { error: bill.error };
    const friendly: NewFriendly | null = existing ? null : f.value;
    const fixture = existing ?? { id: "", seasonId: "FR", gw: Math.max(0, ...friendlies.map((x) => x.gw)) + 1, opponent: FRIENDLY_OPPONENT, date: f.value.date, played: false };
    return buildScoreMessage(v.value, fixture, when(f.value.date), null, { bill: bill.value, friendly });
  }
  const m = data.matches.find((x) => x.id === body.match);
  if (!m) return { error: "Pick a fixture from the list." };
  const roster = new Set(data.players.map((p) => p.name));
  const seasonRoster = new Set((m.seasonId === "FR" ? data.friendlies : data.seasons.find((s) => s.id === m.seasonId))?.players ?? []);
  const v = validateScore(body, (n) => roster.has(n) || seasonRoster.has(n), { friendly: isFriendly(m) });
  if (!v.ok) return { error: v.error };
  // A friendly's bill is set by hand: the pitch cost, who shares it and who paid. A request without one leaves the fixture's bill as it is.
  let bill: Bill | null = null;
  if (isFriendly(m) && !v.value.forfeit && (body.matchCost !== undefined || body.billed !== undefined || body.paidBy !== undefined)) {
    const b = validateBill(body, [...new Set([...everyone, ...seasonRoster])]);
    if (!b.ok) return { error: b.error };
    bill = b.value;
  }
  if (bill || isFriendly(m)) return buildScoreMessage(v.value, m, when(m.date), null, { bill });
  // Ringers: say up front whose pitch money this lands on, worked out the way the records will once the score is in.
  let levy: string | null = null;
  if (v.value.ringers && m.matchCost > 0) {
    const heads = v.value.played.length + v.value.ringers;
    const after = { ...m, played: true, playersInGame: heads, costPerPlayer: m.matchCost / heads, ringers: v.value.ringers, lineup: v.value.played.map((player) => ({ player, played: true, goals: 0, assists: 0, cost: 0 })) };
    const counted = data.matches.filter((x) => x.countsForRecords && x.played && x.id !== m.id);
    const l = ringerLevy(after, regularsFor(after, counted));
    if (l) levy = levyShare(l, fmtMoney);
  }
  return buildScoreMessage(v.value, m, when(m.date), levy);
}
function buildPayment(body: Body, data: ClubData): Built | Rejected {
  const current = currentSeason(data);
  const v = validatePayment(body, fullRoster(data), londonToday());
  if (!v.ok) return { error: v.error };
  const payer = (current && data.money.paidBy[current.id]) || null;
  const row = data.money.rows.find((r) => r.player === v.value.player);
  return buildPaymentMessage(v.value, { payer, balance: row ? row.balance : null });
}
function buildPlayer(body: Body, data: ClubData): Built | Rejected {
  const current = currentSeason(data);
  const shirts = new Map<number, string>();
  for (const p of data.players) if (p.extra.shirt) shirts.set(p.extra.shirt, p.name);
  const v = validatePlayer(body, fullRoster(data), shirts);
  if (!v.ok) return { error: v.error };
  return buildPlayerMessage(v.value, { seasonId: current?.id ?? null });
}

export async function POST(req: Request) {
  // Same-origin JSON only: the forms post from our own pages; a cross-site form post or a stray script gets nothing, before it costs a rate-limit slot.
  if (!originAllowed(req.headers) || !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
  if (rateLimited(ip)) return NextResponse.json({ ok: false, error: "Too many requests. Try again in a minute." }, { status: 429 });
  let body: Body;
  try { body = (await req.json()) as Body; } catch { return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 }); }
  if (body.website) return NextResponse.json({ ok: true, sent: false, summary: "", text: "" }); // honeypot: pretend success, do nothing
  const kind: Kind = body.kind === "payment" || body.kind === "player" ? body.kind : "score";
  // Signed-in members need not say who they are; the session does.
  const member = await currentMember();
  if (member && clean(body.submittedBy, 40).length < 2) body.submittedBy = member.member.player;

  const data = await getData();
  const built = kind === "score" ? buildScore(body, data) : kind === "payment" ? buildPayment(body, data) : buildPlayer(body, data);
  if ("error" in built) return NextResponse.json({ ok: false, error: built.error }, { status: 400 });

  // A friendly sends no emails at all: no note to the admin, no man-of-the-match ballots. (A chat webhook, when one is set, still gets the message.)
  const friendly = kind === "score" && (body.match === NEW_FRIENDLY || isFriendly(data.matches.find((x) => x.id === body.match)));
  const hook = process.env.SCORE_WEBHOOK_URL;
  const wantsNotify = !friendly || Boolean(hook);
  // Decide up front whether the admin's email is going out: a ballot for the admin's own address can then ride inside it instead of being a second message.
  const canNotify = wantsNotify && notifyBudgetOk();
  if (wantsNotify && !canNotify) log("submit.notify.budget", { kind, ip });
  const adminTo = (process.env.SCORE_TO_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const willEmail = !friendly && canNotify && Boolean(process.env.RESEND_API_KEY) && adminTo.length > 0;

  let applied = false, queued = false, queueId: number | null = null, applyError: string | null = null, motm: string | null = null;
  let held: HeldBallot[] = [], pollResult: OpenResult | null = null, matchId: string | null = null;
  if (dbConfigured()) {
    try {
      if (member) {
        matchId = await applyChange(built, `${member.member.player} <${member.email}>`); applied = true; log("submit.applied", { kind, player: member.member.player });
        // A league result opens the man-of-the-match vote: everyone who played gets a ballot by email. Best effort: the score is in whatever happens here.
        if (kind === "score" && matchId && !friendly) {
          try {
            const r = await afterScoreRecorded(matchId, member.member.player, undefined, willEmail ? adminTo : []);
            motm = r.message; held = r.sent.held; pollResult = r.result;
          } catch (err) { console.error("motm poll:", err); motm = "Man-of-the-match ballots could not be sent; the admin can open the vote from the admin page."; }
        }
      }
      else { queueId = await queueSubmission(kind, built.change as unknown as Record<string, unknown>, built.summary, built.submittedBy); queued = true; log("submit.queued", { kind, id: queueId }); }
    } catch (err) {
      console.error("submit write:", err);
      applyError = "Could not write to the records.";
      log("submit.write.failed", { kind, member: member?.member.player ?? null });
    }
  }
  const submittedBy = !member ? built.submittedBy : built.submittedBy === member.member.player ? `${built.submittedBy}, signed in` : `${built.submittedBy} (${member.member.player}, signed in)`;
  const status = applied ? `Recorded in the records by ${member!.member.player}, signed in as ${member!.email}.` : queued ? `Waiting for the admin to approve it: ${SITE_URL}/admin` : applyError ? `${applyError} Please apply it by hand.` : "Awaiting the admin.";
  const text = `${built.text}\n\n${status}${motm ? `\n${motm}` : ""}`;
  const subject = (applied ? built.subject.replace(/^([^:]+):/, "$1 recorded:") : queued ? built.subject.replace(/^([^:]+):/, "$1 to approve:") : built.subject) + (held.length ? " · your man of the match ballot inside" : "");
  const extra = held.length ? { title: held.length === 1 ? `Your man-of-the-match ballot, ${held[0].player.split(" ")[0]}` : "Man-of-the-match ballots", html: held.map((h) => h.body.html).join('<hr style="margin:22px 0;border:0;border-top:1px solid rgba(23,34,27,.12)">'), text: held.map((h) => h.body.text).join("\n\n") } : undefined;

  const [emailed, hooked] = canNotify
    ? await Promise.all([
        friendly ? Promise.resolve(false) : emailSubmission({ subject, text, summary: built.summary, submittedBy, kind, applied, queued, extra }),
        hook ? fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text.slice(0, 1900) }) }).then((r) => r.ok).catch(() => false) : Promise.resolve(false),
      ])
    : [false, false]; // over budget: the submitter still gets the text to copy or share, the admin just is not pinged
  // The ballot that rode in the admin's email counts as sent; if that email did not go, the ballot goes on its own after all.
  if (held.length && pollResult) {
    if (emailed) await markBallotsSent(held.map((h) => h.token)).catch((err) => console.error("motm mark:", err));
    else { const r = await sendHeldBallots(pollResult, held).catch(() => null); log("motm.held.fallback", { sent: r?.sent.length ?? 0, failed: r?.failed.length ?? held.length }); }
  }
  return NextResponse.json({ ok: true, kind, sent: emailed || hooked, emailed, applied, appliedBy: applied ? member!.member.player : null, queued, applyError, throttled: wantsNotify && !canNotify, motm, matchId, summary: built.summary, text });
}
