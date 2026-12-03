import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseWorkbook, lastParsedAliases, ALIASES, OPPONENTS } from "@/lib/sheet";
import { importClubData } from "@/lib/db-import";
import { loadClubData } from "@/lib/db-data";
import { addMember, addPlayer, applySubmission, deleteFixture, listMembers, pendingSubmissions, queueSubmission, recordPayment, recordScore, rejectSubmission, removeMember, renamePlayer, saveSquad, squadsNeedingReminder, updateProfile, upsertFixture, upsertSeason } from "@/lib/writes";
import { schema, type Db } from "@/lib/db";
import { testDb } from "./db";

/** The write path against the real schema, seeded from the corrected workbook. */
let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await testDb());
  const buf = readFileSync("sheet-fixes/thameslink-hajduci-corrected.xlsx");
  const parsed = parseWorkbook(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const a = lastParsedAliases();
  await importClubData(db, parsed, { aliases: { ...ALIASES, ...a.players }, opponents: { ...OPPONENTS, ...a.opponents } });
});
afterAll(async () => { await close(); });

describe("recording results", () => {
  it("writes the score, line-up, scorers, assists and MOTM, and the stats follow", async () => {
    const before = await loadClubData(db);
    const fixture = before.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played)!;
    const phil = before.players.find((p) => p.name === "Phil Knott")!;
    await recordScore({ matchId: fixture.id, ours: 4, theirs: 2, scorers: { "Phil Knott": 2, "Seb Burgess": 2 }, assists: { "Isaac Mond": 1 }, played: ["Phil Knott", "Seb Burgess", "Isaac Mond", "Max Cobain", "Ben Merrett"], motm: "Phil Knott", comment: "Comfortable" }, "test", db);
    const after = await loadClubData(db);
    const m = after.matches.find((x) => x.id === fixture.id)!;
    expect(m.played).toBe(true); expect(m.result).toBe("W"); expect(m.motm).toBe("Phil Knott"); expect(m.comment).toBe("Comfortable");
    expect(m.lineup.filter((l) => l.played).length).toBe(5);
    expect(m.lineup.find((l) => l.player === "Isaac Mond")!.assists).toBe(1);
    const philAfter = after.players.find((p) => p.name === "Phil Knott")!;
    expect(philAfter.apps).toBe(phil.apps + 1); expect(philAfter.goals).toBe(phil.goals + 2); expect(philAfter.motm).toBe(phil.motm + 1);
    // costs: the 79.95 pitch is now split five ways and Isaac, who paid, is owed more
    expect(m.costPerPlayer).toBeCloseTo(m.matchCost / 5, 6);
  });
  it("a correction replaces the earlier line-up rather than adding to it", async () => {
    const data = await loadClubData(db);
    const m = data.seasons.find((s) => s.id === "S8")!.matches.find((x) => x.comment === "Comfortable")!;
    await recordScore({ matchId: m.id, ours: 1, theirs: 2, scorers: { "Seb Burgess": 1 }, assists: {}, played: ["Seb Burgess", "Isaac Mond"], motm: null, comment: null }, "test", db);
    const after = (await loadClubData(db)).matches.find((x) => x.id === m.id)!;
    expect(after.result).toBe("L"); expect(after.lineup.length).toBe(2); expect(after.motm).toBeNull();
  });
  it("ringers are a count on the match: heads for the split who pay nothing, never players, and their share lands on the regulars", async () => {
    const before = await loadClubData(db);
    const fixture = before.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played && m.matchCost > 0)!;
    const owed = (d: typeof before, n: string) => d.money.rows.find((r) => r.player === n)?.charges.S8 ?? 0;
    await recordScore({ matchId: fixture.id, ours: 3, theirs: 1, scorers: { "Phil Knott": 2 }, assists: { "Seb Burgess": 1 }, played: ["Phil Knott", "Isaac Mond", "Seb Burgess", "Max Cobain", "Ben Merrett"], ringers: 1, ringerGoals: 1, ringerAssists: 1, motm: null, comment: null }, "test", db);
    const after = await loadClubData(db);
    const m = after.matches.find((x) => x.id === fixture.id)!;
    expect(m.ringers).toBe(1); expect(m.ringerGoals).toBe(1); expect(m.ringerAssists).toBe(1);
    expect(m.lineup.length).toBe(5); expect(m.scorersRecorded).toBe(true);
    expect(m.playersInGame).toBe(6); expect(m.costPerPlayer).toBeCloseTo(fixture.matchCost / 6, 6);
    expect(m.lineup.every((l) => Math.abs(l.cost - m.costPerPlayer) < 1e-6)).toBe(true);
    expect(after.players.length).toBe(before.players.length);
    // the levy: one head's worth, split equally between the regulars, all of whom are charged for it in S8
    expect(m.levy).not.toBeNull();
    expect(m.levy!.ringers).toBe(1);
    expect(m.levy!.total).toBeCloseTo(m.costPerPlayer, 6); expect(m.levy!.each).toBeCloseTo(m.costPerPlayer / m.levy!.payers.length, 6);
    expect(m.levy!.payers.length).toBeGreaterThanOrEqual(1); expect(m.levy!.payers.length).toBeLessThanOrEqual(12);
    expect(m.levy!.payers.some((name) => m.lineup.some((l) => l.player === name && l.played))).toBe(false);
    for (const name of m.levy!.payers) expect(owed(after, name) - owed(before, name)).toBeCloseTo(m.levy!.each, 6);
    for (const l of m.lineup) expect(owed(after, l.player) - owed(before, l.player)).toBeCloseTo(m.costPerPlayer, 6);
    // the whole pitch is still accounted for: heads' shares plus the levy add up to the match cost
    const charged = after.money.rows.reduce((t, r) => t + (r.charges.S8 ?? 0), 0) - before.money.rows.reduce((t, r) => t + (r.charges.S8 ?? 0), 0);
    expect(charged).toBeCloseTo(fixture.matchCost, 6);
    // a correction without ringers takes them back out, levy and all
    await recordScore({ matchId: fixture.id, ours: 3, theirs: 1, scorers: { "Phil Knott": 3 }, assists: {}, played: ["Phil Knott", "Isaac Mond", "Seb Burgess", "Max Cobain", "Ben Merrett"], motm: null, comment: null }, "test", db);
    const fixed = (await loadClubData(db)).matches.find((x) => x.id === fixture.id)!;
    expect(fixed.levy).toBeNull(); expect(fixed.ringers).toBe(0); expect(fixed.ringerGoals).toBe(0); expect(fixed.playersInGame).toBe(5);
  });
  it("a forfeit types the fixture, bills only the players named, counts for nobody, and a real score later lifts it", async () => {
    const before = await loadClubData(db);
    const fixture = before.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played && m.matchCost > 0)!;
    const apps = (d: typeof before, n: string) => d.players.find((p) => p.name === n)?.apps ?? 0;
    const owed = (d: typeof before, n: string) => d.money.rows.find((r) => r.player === n)?.charges.S8 ?? 0;
    const payer = before.money.paidBy.S8;
    const covered = before.money.rows.find((r) => r.player === payer)!.pitchCovered;
    await recordScore({ matchId: fixture.id, ours: 0, theirs: 8, scorers: { "Phil Knott": 1 }, assists: {}, played: ["Phil Knott", "Isaac Mond"], motm: "Phil Knott", comment: "Late", forfeit: true }, "test", db);
    const after = await loadClubData(db);
    const m = after.matches.find((x) => x.id === fixture.id)!;
    expect(m.type).toBe("Forfeit"); expect(m.countsForRecords).toBe(false); expect(m.played).toBe(true); expect(m.motm).toBeNull();
    expect(m.lineup.map((l) => l.player).sort()).toEqual(["Isaac Mond", "Phil Knott"]);
    expect(m.lineup.every((l) => l.goals === 0 && l.played)).toBe(true);
    expect(m.playersInGame).toBe(2); expect(m.costPerPlayer).toBeCloseTo(fixture.matchCost / 2, 6);
    // the bill lands on the two named and nobody else; apps do not move; the pitch payer is credited the game
    expect(owed(after, "Phil Knott") - owed(before, "Phil Knott")).toBeCloseTo(fixture.matchCost / 2, 6);
    expect(owed(after, "Isaac Mond") - owed(before, "Isaac Mond")).toBeCloseTo(fixture.matchCost / 2, 6);
    expect(owed(after, "Seb Burgess")).toBeCloseTo(owed(before, "Seb Burgess"), 6);
    expect(apps(after, "Phil Knott")).toBe(apps(before, "Phil Knott"));
    expect(after.seasons.find((s) => s.id === "S8")!.summary.played).toBe(before.seasons.find((s) => s.id === "S8")!.summary.played);
    expect(after.money.rows.find((r) => r.player === payer)!.pitchCovered - covered).toBeCloseTo(fixture.matchCost, 6);
    // it turns out the game was played after all: a normal score clears the forfeit
    await recordScore({ matchId: fixture.id, ours: 2, theirs: 2, scorers: {}, assists: {}, played: ["Seb Burgess", "Isaac Mond"], motm: null, comment: null }, "test", db);
    const lifted = (await loadClubData(db)).matches.find((x) => x.id === fixture.id)!;
    expect(lifted.type).toBeNull(); expect(lifted.countsForRecords).toBe(true); expect(lifted.result).toBe("D");
  });
});

describe("payments, players, profiles", () => {
  it("a payment reduces what the payer owes", async () => {
    const before = (await loadClubData(db)).money.rows.find((r) => r.player === "Ben Merrett")!;
    await recordPayment({ player: "Ben Merrett", to: "Isaac Mond", amount: 5, date: "2026-09-04", note: "half" }, "test", db);
    const after = (await loadClubData(db)).money.rows.find((r) => r.player === "Ben Merrett")!;
    expect(after.balance).toBeCloseTo(before.balance - 5, 6);
    expect((await loadClubData(db)).money.payments.at(-1)).toMatchObject({ player: "Ben Merrett", to: "Isaac Mond", amount: 5, note: "half" });
  });
  it("a new player joins the current season's team sheet", async () => {
    await addPlayer({ name: "Tom Smith", nickname: "Smudger", positions: ["DEF"], shirt: 77, photo: "", seasonId: "S8" }, "test", db);
    const data = await loadClubData(db);
    expect(data.seasons.find((s) => s.id === "S8")!.players).toContain("Tom Smith");
    await recordScore({ matchId: data.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played)!.id, ours: 1, theirs: 0, scorers: { "Tom Smith": 1 }, assists: {}, played: ["Tom Smith"], motm: null, comment: null }, "test", db);
    const tom = (await loadClubData(db)).players.find((p) => p.name === "Tom Smith")!;
    expect(tom.goals).toBe(1); expect(tom.extra.shirt).toBe(77); expect(tom.extra.nickname).toBe("Smudger");
  });
  it("a profile edit changes only what was given", async () => {
    await updateProfile("Phil Knott", { bio: "Never misses a Tuesday.", shirt: 4 }, "phil@test", db);
    const phil = (await loadClubData(db)).players.find((p) => p.name === "Phil Knott")!;
    expect(phil.extra.bio).toBe("Never misses a Tuesday."); expect(phil.extra.shirt).toBe(4); expect(phil.extra.positions?.length).toBeGreaterThan(0);
  });
});

describe("members, seasons, fixtures, the queue", () => {
  it("adds and removes a member address", async () => {
    await addMember("MaxCobain@live.com", "Max Cobain", false, "isaac", db);
    expect((await listMembers(db)).find((m) => m.email === "maxcobain@live.com")?.player).toBe("Max Cobain");
    await removeMember("maxcobain@live.com", db);
    expect((await listMembers(db)).some((m) => m.email === "maxcobain@live.com")).toBe(false);
  });
  it("creates a season and fixtures, with the season's pitch cost as the default", async () => {
    await upsertSeason({ id: "S9", number: 9, title: "Season 9 · Old Street · Jan–Apr 2027", venue: "Old Street", venueUrl: "https://www.playfootball.net/venues/old-street", period: "Jan–Apr 2027", pitchCost: 81.5, paidBy: "Isaac Mond" }, db);
    const id = await upsertFixture({ seasonId: "S9", gw: 1, date: "2027-01-05", kickOff: "20:15", opponent: "Old Ivy", type: null, matchCost: null }, "isaac", db);
    expect(id).toBe("s9-gw1");
    const data = await loadClubData(db);
    expect(data.matches.find((m) => m.id === "s9-gw1")).toMatchObject({ opponent: "Old Ivy", matchCost: 81.5, played: false });
    expect(data.seasons.find((s) => s.id === "S9")!.summary.seasonCost).toBeCloseTo(81.5, 6); // price per game × games
    expect(data.seasons.find((s) => s.id === "S9")!.venueUrl).toBe("https://www.playfootball.net/venues/old-street");
    await deleteFixture("s9-gw1", db);
    expect((await loadClubData(db)).matches.some((m) => m.id === "s9-gw1")).toBe(false);
  });
  it("queues an anonymous payment, then applying it records it once", async () => {
    const id = await queueSubmission("payment", { player: "Finn Cawley", to: "Isaac Mond", amount: 11.42, date: "2026-09-04", note: "" }, "Finn Cawley paid £11.42", "Finn", db);
    expect((await pendingSubmissions(db)).map((s) => s.id)).toContain(id);
    const done = await applySubmission(id, "Isaac Mond", db);
    expect(done?.kind).toBe("payment");
    expect(await applySubmission(id, "Isaac Mond", db)).toBeNull();
    const finn = (await loadClubData(db)).money.rows.find((r) => r.player === "Finn Cawley")!;
    expect(finn.paid).toBeCloseTo(11.42, 6);
    const other = await queueSubmission("player", { name: "Nope Nobody", nickname: "", positions: [], shirt: null, photo: "", seasonId: "S8" }, "New player: Nope Nobody", "Anon", db);
    await rejectSubmission(other, "Isaac Mond", db);
    expect((await pendingSubmissions(db)).length).toBe(0);
    expect((await loadClubData(db)).players.some((p) => p.name === "Nope Nobody")).toBe(false);
  });
});

describe("team sheets and the admin flag", () => {
  it("saves a squad, finds it by date for reminders, and clears the reminded mark on change", async () => {
    const { getSquad, listSquads, markReminded, saveSquad, squadsNeedingReminder } = await import("@/lib/writes");
    const data = await loadClubData(db);
    const fixture = data.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played && m.date)!;
    await saveSquad(fixture.id, ["Phil Knott", "Seb Burgess", "Phil Knott"], "Dark bibs", "isaac", db);
    expect((await getSquad(fixture.id, db))!.players).toEqual(["Phil Knott", "Seb Burgess"]);
    expect((await squadsNeedingReminder(fixture.date!, db)).map((s) => s.matchId)).toEqual([fixture.id]);
    await markReminded(fixture.id, db);
    expect(await squadsNeedingReminder(fixture.date!, db)).toEqual([]);
    await saveSquad(fixture.id, ["Phil Knott"], null, "isaac", db);
    expect((await squadsNeedingReminder(fixture.date!, db)).length).toBe(1);
    expect((await listSquads(db)).length).toBe(1);
  });
  it("flips the admin flag for every address of a player", async () => {
    const { addMember, listMembers, setAdmin } = await import("@/lib/writes");
    await addMember("phil@a.test", "Phil Knott", false, "isaac", db);
    await addMember("phil@b.test", "Phil Knott", false, "isaac", db);
    await setAdmin("Phil Knott", true, db);
    expect((await listMembers(db)).filter((m) => m.player === "Phil Knott").every((m) => m.admin)).toBe(true);
    await setAdmin("Phil Knott", false, db);
    expect((await listMembers(db)).some((m) => m.player === "Phil Knott" && m.admin)).toBe(false);
  });
});

describe("friendlies and their bill", () => {
  const score = { ours: 6, theirs: 4, scorers: { "Phil Knott": 3 }, assists: {}, played: ["Phil Knott", "Seb Burgess", "Isaac Mond"], motm: null, comment: null };
  const friendly = { date: "2026-12-01", kickOff: "19:00" };
  const charge = (d: Awaited<ReturnType<typeof loadClubData>>, n: string) => d.money.rows.find((r) => r.player === n)?.charges.FR ?? 0;

  it("adds a friendly with no score and no opponent, bills exactly the players named and credits whoever paid", async () => {
    const before = await loadClubData(db);
    const phil = before.players.find((p) => p.name === "Phil Knott")!;
    const covered = before.money.rows.find((r) => r.player === "Max Cobain")?.pitchCovered ?? 0;
    // Ben did not play but shares the bill; Seb played and is let off.
    const id = await recordScore({ matchId: "", ...score, friendly, matchCost: 60, billed: ["Phil Knott", "Isaac Mond", "Ben Merrett"], paidBy: "Max Cobain" }, "test", db);
    expect(id).toMatch(/^fr-gw\d+$/);
    const after = await loadClubData(db);
    const m = after.matches.find((x) => x.id === id)!;
    expect(m).toMatchObject({ seasonId: "FR", date: "2026-12-01", kickOff: "19:00", opponent: "Friendly", type: "Friendly", countsForRecords: false, played: true, ourGoals: null, theirGoals: null, result: null, motm: null, matchCost: 60, paidBy: "Max Cobain" });
    // the goals sent with it are dropped: a friendly is only who played
    expect(m.lineup.map((l) => [l.player, l.played, l.goals])).toEqual(expect.arrayContaining([["Phil Knott", true, 0]]));
    expect(m.lineup.every((l) => l.goals === 0 && l.assists === 0)).toBe(true);
    expect(after.friendlies!.matches.some((x) => x.id === id)).toBe(true);
    expect(m.billed).toEqual(["Phil Knott", "Isaac Mond", "Ben Merrett"]);
    expect(m.costPerPlayer).toBeCloseTo(20, 6);
    expect(m.lineup.find((l) => l.player === "Seb Burgess")!.cost).toBe(0);
    for (const n of ["Phil Knott", "Isaac Mond", "Ben Merrett"]) expect(charge(after, n) - charge(before, n)).toBeCloseTo(20, 6);
    expect(charge(after, "Seb Burgess") - charge(before, "Seb Burgess")).toBeCloseTo(0, 6);
    expect(after.money.rows.find((r) => r.player === "Max Cobain")!.pitchCovered - covered).toBeCloseTo(60, 6);
    // a friendly never counts
    const philAfter = after.players.find((p) => p.name === "Phil Knott")!;
    expect(philAfter.apps).toBe(phil.apps); expect(philAfter.goals).toBe(phil.goals);
  });
  it("the same friendly sent again corrects the one already there rather than adding another", async () => {
    const before = await loadClubData(db);
    const id = await recordScore({ matchId: "", ...score, ours: 7, friendly: { ...friendly, kickOff: null }, matchCost: 50, billed: ["Phil Knott"], paidBy: null }, "test", db);
    const after = await loadClubData(db);
    expect(after.friendlies!.matches.length).toBe(before.friendlies!.matches.length);
    const m = after.matches.find((x) => x.id === id)!;
    expect(m.ourGoals).toBeNull(); expect(m.matchCost).toBe(50); expect(m.billed).toEqual(["Phil Knott"]); expect(m.paidBy).toBeNull();
    expect(m.lineup.find((l) => l.player === "Phil Knott")!.cost).toBeCloseTo(50, 6);
  });
  it("ringers in a billed friendly are not levied on the regulars, and a bill with nobody on it charges and credits nobody", async () => {
    const id = (await loadClubData(db)).friendlies!.matches.find((x) => x.date === "2026-12-01")!.id;
    const before = await loadClubData(db);
    await recordScore({ matchId: id, ...score, ringers: 2, ringerGoals: 1, matchCost: 60, billed: [], paidBy: "Max Cobain" }, "test", db);
    const after = await loadClubData(db);
    const m = after.matches.find((x) => x.id === id)!;
    expect(m.ringers).toBe(2); expect(m.ringerGoals).toBe(0); expect(m.levy).toBeNull(); expect(m.costPerPlayer).toBe(0);
    expect(charge(after, "Phil Knott")).toBeCloseTo(charge(before, "Phil Knott") - 50, 6);
    expect(after.money.rows.find((r) => r.player === "Max Cobain")?.pitchCovered ?? 0).toBeCloseTo(before.money.rows.find((r) => r.player === "Max Cobain")?.pitchCovered ?? 0, 6);
  });
  it("a result without a bill leaves the fixture's cost and bill alone", async () => {
    const id = (await loadClubData(db)).friendlies!.matches.find((x) => x.date === "2026-12-01")!.id;
    await recordScore({ matchId: id, ...score, matchCost: 45, billed: ["Ben Merrett", "Isaac Mond"], paidBy: "Max Cobain" }, "test", db);
    await recordScore({ matchId: id, ...score, ours: 9 }, "test", db);
    const m = (await loadClubData(db)).matches.find((x) => x.id === id)!;
    expect(m.played).toBe(true); expect(m.ourGoals).toBeNull(); expect(m.matchCost).toBe(45); expect(m.billed).toEqual(["Ben Merrett", "Isaac Mond"]); expect(m.paidBy).toBe("Max Cobain");
  });
  it("a league result still needs its score", async () => {
    const league = (await loadClubData(db)).matches.find((x) => x.countsForRecords && x.played)!;
    await expect(recordScore({ matchId: league.id, ...score, ours: null, theirs: null }, "test", db)).rejects.toThrow(/No score/);
  });
  it("friendlies are left out of the day-before reminders", async () => {
    const id = (await loadClubData(db)).friendlies!.matches.find((x) => x.date === "2026-12-01")!.id;
    await saveSquad(id, ["Phil Knott", "Seb Burgess"], null, "test", db);
    expect((await squadsNeedingReminder("2026-12-01", db)).some((s) => s.matchId === id)).toBe(false);
  });
  it("a queued new friendly is added when the admin applies it", async () => {
    const qid = await queueSubmission("score", { matchId: "", ...score, friendly: { date: "2026-11-24", kickOff: null }, matchCost: 30, billed: ["Seb Burgess"], paidBy: "Isaac Mond" }, "Friendly · Tue 24 Nov", "Anon", db);
    expect((await loadClubData(db)).matches.some((x) => x.seasonId === "FR" && x.date === "2026-11-24")).toBe(false);
    await applySubmission(qid, "Isaac Mond", db);
    const m = (await loadClubData(db)).matches.find((x) => x.seasonId === "FR" && x.date === "2026-11-24")!;
    expect(m).toMatchObject({ seasonId: "FR", date: "2026-11-24", opponent: "Friendly", played: true, ourGoals: null, billed: ["Seb Burgess"], paidBy: "Isaac Mond", matchCost: 30 });
  });
});

describe("renaming a player", () => {
  it("carries the new name through matches, stats, money, members, team sheets and aliases", async () => {
    const before = await loadClubData(db);
    const old = before.players.find((p) => p.name === "Ben Merrett")!;
    const fixture = before.seasons.find((s) => s.id === "S8")!.matches.find((m) => !m.played)!;
    await recordPayment({ player: "Ben Merrett", to: "Isaac Mond", amount: 5, date: "2026-10-01", note: "" }, "test", db);
    await addMember("ben.rename@example.com", "Ben Merrett", false, "test", db);
    await saveSquad(fixture.id, ["Ben Merrett", "Phil Knott"], null, "test", db);
    const motmMatch = before.matches.find((m) => m.motm === "Ben Merrett");

    expect(await renamePlayer("Ben Merrett", "Phil Knott", "test", db)).toMatchObject({ ok: false });
    expect(await renamePlayer("Nobody Here", "Someone", "test", db)).toMatchObject({ ok: false });
    expect(await renamePlayer("Ben Merrett", "Benjamin Merrett", "test", db)).toEqual({ ok: true });

    const after = await loadClubData(db);
    expect(after.players.some((p) => p.name === "Ben Merrett")).toBe(false);
    const ben = after.players.find((p) => p.name === "Benjamin Merrett")!;
    expect(ben.slug).toBe("benjamin-merrett");
    expect(ben.apps).toBe(old.apps); expect(ben.goals).toBe(old.goals);
    if (motmMatch) expect(after.matches.find((m) => m.id === motmMatch.id)!.motm).toBe("Benjamin Merrett");
    // a friendly's bill names him too
    expect(after.matches.find((m) => m.seasonId === "FR" && m.date === "2026-12-01")!.billed).toEqual(["Benjamin Merrett", "Isaac Mond"]);
    expect(after.money.payments.some((x) => x.player === "Benjamin Merrett")).toBe(true);
    expect(after.money.payments.some((x) => x.player === "Ben Merrett")).toBe(false);
    expect((await listMembers(db)).find((m) => m.email === "ben.rename@example.com")!.player).toBe("Benjamin Merrett");
    const [sq] = await db.select().from(schema.squads).where((await import("drizzle-orm")).eq(schema.squads.matchId, fixture.id));
    expect(sq.players).toEqual(["Benjamin Merrett", "Phil Knott"]);
    const aliases = await db.select().from(schema.aliases);
    expect(aliases.find((a) => a.fromName === "Ben Merrett")!.toName).toBe("Benjamin Merrett");
    // renaming back works and leaves no alias pointing a name at itself
    expect(await renamePlayer("Benjamin Merrett", "Ben Merrett", "test", db)).toEqual({ ok: true });
    const back = await db.select().from(schema.aliases);
    expect(back.some((a) => a.fromName === a.toName)).toBe(false);
    expect(back.find((a) => a.fromName === "Benjamin Merrett")!.toName).toBe("Ben Merrett");
  });
});
