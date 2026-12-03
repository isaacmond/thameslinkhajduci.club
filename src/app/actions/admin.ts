"use server";
import { revalidatePath } from "next/cache";
import { currentMember, forgetMembers } from "@/lib/auth";
import { purge } from "@/lib/apply";
import { getData } from "@/lib/data";
import { clean, rosterName, validEmailAddress } from "@/lib/admin-validation";
import { addMember, applySubmission, deleteFixture, listMembers, rejectSubmission, removeMember, renamePlayer, saveSquad, setAdmin, updateProfile, upsertFixture, upsertSeason } from "@/lib/writes";
import { uploadPlayerPhoto } from "@/lib/photo";
import { isFriendly, POSITIONS, type Position } from "@/lib/submissions";
import { sendReminderPreview, sendSquadReminders } from "@/lib/reminders";
import { afterScoreRecorded, ballotsForNewMember, closeMotmPoll } from "@/lib/motm-polls";
import { log } from "@/lib/log";

/** Everything here is admin-only. Each action re-checks the session; the UI merely hides what it must not offer. */
export type ActionState = { ok: boolean; message: string } | null;

async function admin() {
  const s = await currentMember();
  if (!s?.member.admin) throw new Error("Admins only");
  return s;
}
const fail = (message: string): ActionState => ({ ok: false, message });

export async function approveSubmissionAction(id: number): Promise<ActionState> {
  const s = await admin();
  const done = await applySubmission(id, s.member.player);
  if (!done) return fail("That one has already been dealt with.");
  purge();
  log("submission.approved", { id, kind: done.kind, by: s.member.player });
  // An approved league result opens the man-of-the-match vote, exactly as a signed-in member's would have. A friendly has no vote and sends no emails.
  let motm = "";
  const approvedFriendly = done.kind === "score" && (Boolean(done.payload.friendly) || isFriendly((await getData()).matches.find((x) => x.id === String(done.payload.matchId))));
  if (done.kind === "score" && !approvedFriendly) motm = await afterScoreRecorded(String(done.payload.matchId), s.member.player).then((r) => ` ${r.message}`).catch((err) => { console.error("motm poll:", err); return " Man-of-the-match ballots could not be sent; open the vote below."; });
  revalidatePath("/admin");
  return { ok: true, message: `Recorded: ${done.summary}.${motm}` };
}

/* ------------------------------------------------------- man of the match */
/** Open (or re-send for) the vote on a played league game: for results recorded before the vote existed, or when the emails failed. */
export async function openMotmPollAction(matchId: string): Promise<ActionState> {
  const s = await admin();
  const id = clean(matchId, 40);
  if (!id) return fail("Pick a fixture.");
  const r = await afterScoreRecorded(id, s.member.player);
  purge(); revalidatePath("/admin"); revalidatePath(`/matches/${id}`);
  log("motm.manual", { matchId: id, by: s.member.player, outcome: r.result.outcome });
  return { ok: r.result.outcome === "opened" || r.result.outcome === "updated", message: r.message };
}
/** Call it now, with the votes that are in. */
export async function closeMotmPollAction(matchId: string): Promise<ActionState> {
  const s = await admin();
  const r = await closeMotmPoll(clean(matchId, 40), s.member.player);
  if (!r) return fail("That vote is not open.");
  purge(); revalidatePath("/admin"); revalidatePath(`/matches/${r.matchId}`);
  return { ok: true, message: r.winner ? `Closed. ${r.winner} is man of the match with ${r.counts[0]?.votes ?? 0} of ${r.voted} votes${r.tieBreak ? ` (level on votes, ahead on ${r.tieBreak === "first" ? "getting there first" : r.tieBreak})` : ""}. Everyone who had a ballot has been emailed.` : "Closed with no votes at all. The recorded MOTM, if any, stands." };
}
export async function rejectSubmissionAction(id: number): Promise<ActionState> {
  const s = await admin();
  await rejectSubmission(id, s.member.player);
  log("submission.rejected", { id, by: s.member.player });
  revalidatePath("/admin");
  return { ok: true, message: "Rejected. Nothing changed." };
}

export async function addMemberAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await admin();
  const email = clean(form.get("email"), 120).toLowerCase();
  if (!validEmailAddress(email)) return fail("That does not look like an email address.");
  const data = await getData();
  const roster = [...new Set([...data.players.map((p) => p.name), ...data.seasons.flatMap((x) => x.players)])];
  const player = rosterName(form.get("player"), roster);
  if (!player) return fail("Pick a player from the list.");
  await addMember(email, player, form.get("admin") === "on", s.email);
  forgetMembers();
  // Found their address after a game they played in? Any open man-of-the-match vote owes them a ballot; send it now.
  const ballots = await ballotsForNewMember(player, s.member.player).catch((err) => { console.error("motm ballots:", err); return [] as string[]; });
  if (ballots.length) purge();
  revalidatePath("/admin");
  log("member.added", { player, by: s.member.player, ballots: ballots.length });
  return { ok: true, message: [`${email} can now sign in as ${player}.`, ...ballots].join(" ") };
}
export async function removeMemberAction(email: string): Promise<ActionState> {
  const s = await admin();
  if (email.toLowerCase() === s.email.toLowerCase()) return fail("You cannot remove your own address.");
  const rows = await listMembers();
  const target = rows.find((r) => r.email === email.toLowerCase());
  if (target?.admin && !rows.some((r) => r.admin && r.email !== target.email)) return fail("That is the only admin address. Make someone else an admin first.");
  await removeMember(email);
  forgetMembers();
  revalidatePath("/admin");
  return { ok: true, message: `${email} removed.` };
}

export async function saveSeasonAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  await admin();
  const id = clean(form.get("id"), 6).toUpperCase();
  if (!/^S\d{1,2}$/.test(id)) return fail("Season ids look like S9.");
  const pitchCost = clean(form.get("pitchCost"), 10);
  if (pitchCost && !(Number(pitchCost) >= 0)) return fail("Pitch cost should be a number of pounds.");
  const venueUrlRaw = clean(form.get("venueUrl"), 300);
  let venueUrl: string | null = null;
  if (venueUrlRaw) { try { const u = new URL(venueUrlRaw); if (u.protocol !== "https:") throw new Error(); venueUrl = u.toString(); } catch { return fail("The venue link should be an https address."); } }
  await upsertSeason({
    id, number: Number(id.slice(1)), title: clean(form.get("title"), 120), venue: clean(form.get("venue"), 120), period: clean(form.get("period"), 60),
    pitchCost: pitchCost ? Number(pitchCost) : null, paidBy: clean(form.get("paidBy"), 60) || null, venueUrl,
  });
  purge(); revalidatePath("/admin");
  return { ok: true, message: `${id} saved.` };
}
export async function saveFixtureAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await admin();
  const seasonId = clean(form.get("seasonId"), 6).toUpperCase();
  const gw = Number(clean(form.get("gw"), 3));
  if (!seasonId || !Number.isInteger(gw) || gw < 1 || gw > 60) return fail("Gameweek must be a number from 1 to 60.");
  const date = clean(form.get("date"), 10) || null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail("Date should be yyyy-mm-dd.");
  const kickOff = clean(form.get("kickOff"), 5) || null;
  if (kickOff && !/^\d{2}:\d{2}$/.test(kickOff)) return fail("Kick-off should be hh:mm.");
  const type = clean(form.get("type"), 20) || null;
  const cost = clean(form.get("matchCost"), 10);
  const id = clean(form.get("id"), 40) || undefined;
  try {
    await upsertFixture({ id, seasonId, gw, date, kickOff, opponent: clean(form.get("opponent"), 60) || "TBC", type, matchCost: cost ? Number(cost) : null }, s.email);
  } catch (err) { return fail(err instanceof Error ? err.message : "Could not save the fixture."); }
  purge(); revalidatePath("/admin");
  return { ok: true, message: `${seasonId} GW${gw} saved.` };
}
export async function deleteFixtureAction(id: string): Promise<ActionState> {
  await admin();
  await deleteFixture(id);
  purge(); revalidatePath("/admin");
  return { ok: true, message: "Fixture removed." };
}

export async function setAdminAction(player: string, makeAdmin: boolean): Promise<ActionState> {
  const s = await admin();
  const rows = await listMembers();
  const mine = rows.filter((r) => r.player === player);
  if (!mine.length) return fail(`${player} has no address on the list yet.`);
  if (!makeAdmin && !rows.some((r) => r.admin && r.player !== player)) return fail("That would leave the club with no admin. Make someone else an admin first.");
  await setAdmin(player, makeAdmin);
  forgetMembers();
  revalidatePath("/admin");
  log("member.admin", { player, admin: makeAdmin, by: s.member.player });
  return { ok: true, message: makeAdmin ? `${player} is now an admin.` : `${player} is no longer an admin.` };
}

export async function saveSquadAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await admin();
  const matchId = clean(form.get("matchId"), 40);
  const data = await getData();
  const m = data.matches.find((x) => x.id === matchId);
  if (!m) return fail("Pick a fixture.");
  if (m.played) return fail("That game has been played; the line-up is recorded with the result.");
  const roster = new Set([...data.players.map((p) => p.name), ...data.seasons.flatMap((x) => x.players)]);
  const players = form.getAll("players").map(String).filter((p) => roster.has(p));
  if (players.length > 14) return fail("No more than 14 players on a team sheet.");
  await saveSquad(matchId, players, clean(form.get("note"), 400) || null, s.email);
  revalidatePath("/admin"); revalidatePath(`/matches/${matchId}`);
  log("squad.saved", { matchId, players: players.length, by: s.member.player });
  return { ok: true, message: players.length ? `Team sheet saved: ${players.length} for ${isFriendly(m) ? "the friendly. Friendlies send no reminder emails." : `${m.opponent}. Reminders go out the day before.`}` : `Team sheet cleared for ${isFriendly(m) ? "the friendly" : m.opponent}.` };
}

export async function sendRemindersAction(matchId: string): Promise<ActionState> {
  const s = await admin();
  const r = await sendSquadReminders(matchId);
  revalidatePath("/admin");
  log("reminders.manual", { matchId, by: s.member.player, ...r });
  if (r.skipped) return fail(r.skipped);
  const parts = [r.sent.length ? `Sent to ${r.sent.length}: ${r.sent.join(", ")}.` : "Nobody could be emailed.", r.noEmail.length ? `No email on the members list for ${r.noEmail.join(", ")}: chase them in the group chat.` : "", r.failed.length ? `Failed for ${r.failed.join(", ")}.` : ""].filter(Boolean);
  return { ok: r.sent.length > 0, message: parts.join(" ") };
}

export async function previewReminderAction(matchId: string): Promise<ActionState> {
  const s = await admin();
  const r = await sendReminderPreview(matchId, s.email, s.member.player);
  log("reminders.preview", { matchId, by: s.member.player, ok: r.ok });
  return r;
}

/* ------------------------------------------------------------------ players */
/** Any player's details, as the admin: name (renamed everywhere), nickname, positions, shirt number, bio and photo. */
export async function savePlayerAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await admin();
  const original = clean(form.get("original"), 60);
  const name = clean(form.get("name"), 60);
  if (!original) return fail("Pick a player.");
  if (name.length < 2) return fail("Give the player a name.");
  const data = await getData();
  if (!data.players.some((p) => p.name === original)) return fail(`No player called ${original}.`);
  const nickname = clean(form.get("nickname"), 40);
  const positions = form.getAll("positions").map(String).filter((p): p is Position => (POSITIONS as readonly string[]).includes(p));
  const bio = clean(form.get("bio"), 280);
  const shirtRaw = clean(form.get("shirt"), 3);
  let shirt: number | null = null;
  if (shirtRaw) {
    const n = Number(shirtRaw);
    if (!Number.isInteger(n) || n < 1 || n > 99) return fail("Shirt numbers run from 1 to 99.");
    const clash = data.players.find((p) => p.name !== original && p.extra.shirt === n);
    if (clash) return fail(`${clash.name} already wears ${n}.`);
    shirt = n;
  }
  let photo: string | undefined;
  const file = form.get("photo");
  if (form.get("removePhoto") === "on") photo = "";
  else if (file instanceof File && file.size > 0) {
    const up = await uploadPlayerPhoto(name, file);
    if ("error" in up) return fail(up.error);
    photo = up.url;
  }
  try {
    if (name !== original) {
      const r = await renamePlayer(original, name, s.member.player);
      if (!r.ok) return fail(r.error);
      forgetMembers();
    }
    await updateProfile(name, { nickname, positions, shirt, bio, ...(photo !== undefined ? { photo } : {}) }, s.member.player);
  } catch (err) {
    console.error("player save:", err);
    return fail("Could not save to the records. Try again in a moment.");
  }
  purge(); revalidatePath("/admin");
  log("player.saved", { player: name, renamedFrom: name !== original ? original : null, by: s.member.player });
  return { ok: true, message: name !== original ? `Saved. ${original} is now ${name} everywhere on the site.` : `Saved ${name}.` };
}
