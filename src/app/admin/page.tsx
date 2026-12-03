import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { withAuth } from "@workos-inc/authkit-nextjs";
import { ShieldOff } from "lucide-react";
import { authEnabled, knownMembers, resolveMember } from "@/lib/auth";
import { dbConfigured } from "@/lib/db";
import { getData } from "@/lib/data";
import { listSquads, pendingSubmissions } from "@/lib/writes";
import { isFriendly, billLine, forfeitBill } from "@/lib/submissions";
import { fixtureLabel, fmtDate, fmtMoney } from "@/lib/stats";
import { londonToday } from "@/lib/time";
import { PageHeader, SectionTitle } from "@/components/ui";
import { PendingAdmin, type PendingItem } from "@/components/pending-admin";
import { PlayersAdmin } from "@/components/players-admin";
import { MembersAdmin } from "@/components/members-admin";
import { FixturesAdmin } from "@/components/fixtures-admin";
import { SquadAdmin } from "@/components/squad-admin";
import { MotmAdmin, type PollItem } from "@/components/motm-admin";
import { listMotmPolls } from "@/lib/motm-polls";
import { PageTransition } from "@/components/page-transition";
import { btn } from "@/components/button";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Admin", robots: { index: false, follow: false } };

const detailLines = (kind: string, p: Record<string, unknown>): string[] => {
  const list = (o: unknown) => Object.entries((o ?? {}) as Record<string, number>).map(([n, c]) => `${n}${c > 1 ? ` ×${c}` : ""}`).join(", ");
  if (kind === "score" && p.forfeit === true) return [`Forfeit, awarded ${p.ours}–${p.theirs}. ${forfeitBill(Array.isArray(p.played) ? (p.played as string[]) : [], undefined)}`, p.comment ? `Note: ${p.comment}` : ""].filter(Boolean);
  if (kind === "score") return [p.scorers && Object.keys(p.scorers as object).length ? `Scorers: ${list(p.scorers)}` : "", p.assists && Object.keys(p.assists as object).length ? `Assists: ${list(p.assists)}` : "", p.motm ? `Man of the match: ${p.motm}` : "", Array.isArray(p.played) ? `Played: ${(p.played as string[]).join(", ")}` : "", typeof p.matchCost === "number" && p.matchCost > 0 ? `Pitch: ${fmtMoney(p.matchCost)}${p.paidBy ? `, paid by ${p.paidBy}` : ""}` : "", typeof p.matchCost === "number" ? billLine(Array.isArray(p.billed) ? (p.billed as string[]) : [], p.matchCost) : "", p.friendly ? "A new friendly: it is added to the fixture list when you approve this." : "", p.comment ? `Note: ${p.comment}` : ""].filter(Boolean);
  if (kind === "payment") return [p.note ? `Reference: ${p.note}` : ""].filter(Boolean);
  return [p.nickname ? `Nickname: ${p.nickname}` : "", Array.isArray(p.positions) && (p.positions as string[]).length ? `Position: ${(p.positions as string[]).join("/")}` : "", p.photo ? `Photo: ${p.photo}` : ""].filter(Boolean);
};

/** The club admin's desk: approvals, members, seasons and fixtures. Admin-only; everyone else is shown the door politely. */
export default async function AdminPage() {
  if (!authEnabled() || !dbConfigured()) redirect("/account");
  const { user } = await withAuth();
  if (!user) redirect("/sign-in");
  const member = await resolveMember(user.email);
  if (!member?.admin) {
    return (
      <PageTransition><div className="space-y-6">
        <PageHeader eyebrow="Admin" title="Admins only" sub="This page is for the club admin. Your own profile and submissions are on your account page." />
        <div className="card card-pad flex flex-wrap items-center gap-4"><ShieldOff size={20} className="text-muted" aria-hidden /><Link href="/account" className="link">Back to your account</Link></div>
      </div></PageTransition>
    );
  }
  const [data, pending, members, squadRows, pollRows] = await Promise.all([getData(), pendingSubmissions(), knownMembers(), listSquads(), listMotmPolls(12).catch(() => [])]);
  const roster = [...new Set([...data.players.map((x) => x.name), ...data.seasons.flatMap((s) => s.players)])].sort((a, b) => a.localeCompare(b));
  const items: PendingItem[] = pending.map((s) => ({ id: s.id, kind: s.kind, summary: s.summary, submittedBy: s.submittedBy, createdAt: s.createdAt.toISOString(), details: detailLines(s.kind, s.payload) }));
  const seasons = [...data.seasons, ...(data.friendlies ? [data.friendlies] : [])].map((s) => ({ id: s.id, number: s.number, title: s.title, venue: s.venue, venueUrl: s.venueUrl, period: s.period, pitchCost: (() => { const c = s.matches.map((m) => m.matchCost).filter((x) => x > 0); return c.length ? c.sort((a, b) => a - b)[Math.floor(c.length / 2)] : null; })(), paidBy: data.money.paidBy[s.id] ?? s.summary.paidBy ?? null, seasonCost: s.summary.seasonCost, fixtures: s.matches.length, isCurrent: s.isCurrent }));
  const today = londonToday();
  const upcoming = data.matches.filter((m) => !m.played && (!m.date || m.date >= today) && !/forfeit|cancel/i.test(m.type ?? "")).sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999")).slice(0, 8)
    .map((m) => ({ id: m.id, date: m.date, label: `${fmtDate(m.date, { weekday: "short", day: "numeric", month: "short" })}${m.kickOff ? ` ${m.kickOff}` : ""} · ${fixtureLabel(m)}${isFriendly(m) ? "" : ` v ${m.opponent}`}`, friendly: isFriendly(m) }));
  const emailed = new Set(members.filter((m) => m.emails.length).map((m) => m.player.toLowerCase()));
  const squadRoster = roster.map((name) => ({ name, shirt: data.players.find((p) => p.name === name)?.extra.shirt ?? null, hasEmail: emailed.has(name.toLowerCase()) }));
  const squads = Object.fromEntries(squadRows.map((s) => [s.matchId, { players: s.players, note: s.note, remindedAt: s.remindedAt ? s.remindedAt.toISOString() : null }]));
  const fixtures = data.matches.map((m) => ({ id: m.id, seasonId: m.seasonId, gw: m.gw, date: m.date, kickOff: m.kickOff, opponent: m.opponent, type: m.seasonId === "FR" && m.type === "Friendly" ? null : m.type, matchCost: m.matchCost, played: m.played }));
  // Man-of-the-match votes: what is running or decided, and the league results (most recent first) that never had one.
  const pollItems: PollItem[] = pollRows.map((p) => ({ matchId: p.matchId, status: p.status, label: `${fixtureLabel(p)} · ${fmtDate(p.date, { weekday: "short", day: "numeric", month: "short" })}`, score: `Hajduci ${p.ourGoals}–${p.theirGoals} ${p.opponent}`, ballots: p.ballots, voted: p.voted, closesAt: p.closesAt.toISOString(), closedAt: p.closedAt ? p.closedAt.toISOString() : null, closedBy: p.closedBy, winner: p.winner, noVote: Math.max(0, p.candidates.length - p.ballots) }));
  const polled = new Set(pollRows.filter((p) => p.status !== "cancelled").map((p) => p.matchId));
  const pollable = data.matches.filter((m) => m.played && m.countsForRecords && m.lineup.filter((l) => l.played).length >= 2 && !polled.has(m.id)).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, 6)
    .map((m) => ({ id: m.id, label: `${fmtDate(m.date, { weekday: "short", day: "numeric", month: "short" })} · ${fixtureLabel(m)} · Hajduci ${m.ourGoals}–${m.theirGoals} ${m.opponent}${m.motm ? ` · Man of the match ${m.motm}` : ""}` }));

  return (
    <PageTransition>
    <div className="space-y-8">
      <PageHeader eyebrow="Club admin" title="Admin" sub="Approvals, the team sheet, the man of the match vote, members and fixtures. Changes appear on the site within a minute." right={<Link href="/account" className={btn("secondary")}>Your account</Link>} />
      <nav aria-label="Admin sections" className="flex flex-wrap gap-2 text-sm">
        {[["#pending", `Approvals${pending.length ? ` (${pending.length})` : ""}`], ["#squad", "Team sheet"], ["#players", "Players"], ["#motm", `Man of the match${pollItems.filter((p) => p.status === "open").length ? ` (${pollItems.filter((p) => p.status === "open").length} open)` : ""}`], ["#members", "Members"], ["#fixtures", "Seasons & fixtures"]].map(([href, label]) => <a key={href} href={href} className="chip chip-tap focus-ring hover:border-ink/30">{label}</a>)}
      </nav>
      <section id="pending" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Results, payments and new players sent in by people who were not signed in. Recording one writes it into the records.">Waiting for approval{pending.length ? ` · ${pending.length}` : ""}</SectionTitle>
        <PendingAdmin items={items} />
      </section>
      <section id="squad" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Who is expected for the next game. Everyone picked gets an email the day before with the details, the squad and your note; you can also send it straight away. The fixture page shows the squad too.">Team sheet</SectionTitle>
        <SquadAdmin fixtures={upcoming} roster={squadRoster} squads={squads} />
      </section>
      <section id="players" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Edit anyone's name, nickname, positions, shirt number, bio or photo. A new name is carried through every match, payment and vote.">Players</SectionTitle>
        <PlayersAdmin players={[...data.players].sort((a, b) => a.name.localeCompare(b.name)).map((p) => ({ name: p.name, nickname: p.extra.nickname ?? "", positions: p.extra.positions ?? [], shirt: p.extra.shirt ?? null, bio: p.extra.bio ?? "", photo: p.extra.photo ?? null }))} />
      </section>
      <section id="motm" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Every league result opens a vote by itself: everyone who played gets a ballot by email, the poll closes after 48 hours or when the last ballot is in, and the winner goes into the records. Here you can call one early, chase missing ballots, or open one on an older result.">Man of the match</SectionTitle>
        <MotmAdmin polls={pollItems} pollable={pollable} />
      </section>
      <section id="members" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Anyone listed here can sign in with that address, edit their own profile, have their submissions recorded straight away, and get team-sheet reminders. Pick a name, type the email, done. Admins see this page.">Members</SectionTitle>
        <MembersAdmin members={members.flatMap((m) => m.emails.map((e) => ({ email: e, player: m.player, admin: Boolean(m.admin) })))} roster={roster} me={user.email} />
      </section>
      <section id="fixtures" className="card card-pad scroll-mt-24">
        <SectionTitle sub="Add next week's game, fix a date or opponent, mark a forfeit, or start a new season.">Seasons &amp; fixtures</SectionTitle>
        <FixturesAdmin seasons={seasons} fixtures={fixtures} roster={roster} />
      </section>
    </div>
    </PageTransition>
  );
}
