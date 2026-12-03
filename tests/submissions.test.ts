import { describe, expect, it } from "vitest";
import { billLine, buildPaymentMessage, buildPlayerMessage, buildScoreMessage, forfeitBill, isFriendly, rosterName, validateBill, validateFriendly, validatePayment, validatePlayer, validateScore } from "@/lib/submissions";

const roster = ["Phil Knott", "Seb Burgess", "Isaac Mond"];
const today = "2026-09-04";

describe("ringers on the score form", () => {
  const fixture = { id: "s8-gw6", seasonId: "S8", gw: 6, opponent: "Corsicans FC", date: "2026-10-06", played: false, matchCost: 79.95 };
  it("takes a count of ringers with their goals and assists, and no names", () => {
    const r = validateScore({ ours: 3, theirs: 1, scorers: { "Phil Knott": 1 }, assists: { "Seb Burgess": 1 }, played: ["Phil Knott", "Seb Burgess"], ringers: 2, ringerGoals: 2, ringerAssists: 1, submittedBy: "Phil" }, (n) => roster.includes(n));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.ringers).toBe(2); expect(r.value.played.sort()).toEqual(["Phil Knott", "Seb Burgess"]);
    const m = buildScoreMessage(r.value, fixture, "Tue 6 Oct", "£13.33 split between the 10 regulars who did not play, £1.33 each (…)");
    expect(m.text).toContain("Played: Phil Knott, Seb Burgess");
    expect(m.text).toContain("Ringers: 2 ringers (2 goals, 1 assist)\nRingers' share: £13.33 split");
    expect(m.change).toMatchObject({ ringers: 2, ringerGoals: 2, ringerAssists: 1 });
  });
  it("counts ringers' goals and assists towards the score", () => {
    const r = validateScore({ ours: 1, theirs: 1, scorers: { "Phil Knott": 1 }, played: ["Phil Knott"], ringers: 1, ringerGoals: 1, submittedBy: "Phil" }, (n) => roster.includes(n));
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(/Scorers add up to 2/);
  });
  it("refuses an unknown name: a ringer is a count, not a name", () => {
    const r = validateScore({ ours: 1, theirs: 1, scorers: { Alex: 1 }, played: [], submittedBy: "Phil" }, (n) => roster.includes(n));
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(/Not on the roster: Alex/);
  });
  it.each([
    [{ ringers: 5 }, /No more than \d+ ringers/],
    [{ ringers: 1.5 }, /whole numbers/],
    [{ ringers: ["Alex"] }, /whole numbers/],
    [{ ringers: 0, ringerGoals: 1 }, /no ringers played/],
  ])("rejects %j", (extra, msg) => {
    const r = validateScore({ ours: 1, theirs: 1, played: ["Phil Knott"], submittedBy: "Phil", ...extra }, (n) => roster.includes(n));
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(msg);
  });
  it("a forfeit has no ringers", () => {
    const r = validateScore({ ours: 0, theirs: 8, forfeit: true, played: ["Phil Knott"], ringers: 2, ringerGoals: 1, submittedBy: "Phil" }, (n) => roster.includes(n));
    expect(r.ok && r.value.ringers).toBe(0); expect(r.ok && r.value.played).toEqual(["Phil Knott"]);
    expect(r.ok && "ringers" in buildScoreMessage(r.value, fixture, "Tue").change).toBe(false);
  });
});

describe("payments", () => {
  it("accepts a sensible payment and normalises the amount", () => {
    const r = validatePayment({ player: "phil knott", amount: "11.42", date: "2026-09-03", submittedBy: "Phil", note: "Monzo ref 123" }, roster, today);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.value.player).toBe("Phil Knott"); expect(r.value.amount).toBe(11.42); expect(r.value.note).toBe("Monzo ref 123"); expect(r.value.to).toBeNull(); }
  });
  it("records who was paid, matched against the roster", () => {
    const r = validatePayment({ player: "Phil Knott", to: "isaac mond", amount: 5, date: today, submittedBy: "Phil" }, roster, today);
    expect(r.ok && r.value.to).toBe("Isaac Mond");
  });
  it("rounds to pennies and strips pound signs", () => {
    const r = validatePayment({ player: "Phil Knott", amount: "£ 12.345", date: today, submittedBy: "Phil" }, roster, today);
    expect(r.ok && r.value.amount).toBe(12.35);
  });
  it.each([
    [{ player: "Nobody", amount: 5, date: today, submittedBy: "Me" }, /Pick a player/],
    [{ player: "Phil Knott", amount: 0, date: today, submittedBy: "Me" }, /penny/],
    [{ player: "Phil Knott", amount: 501, date: today, submittedBy: "Me" }, /more than anyone owes/],
    [{ player: "Phil Knott", amount: "lots", date: today, submittedBy: "Me" }, /amount in pounds/],
    [{ player: "Phil Knott", amount: 5, date: "2026-09-05", submittedBy: "Me" }, /future/],
    [{ player: "Phil Knott", amount: 5, date: "2025-01-01", submittedBy: "Me" }, /more than a year/],
    [{ player: "Phil Knott", amount: 5, date: "2026-02-30", submittedBy: "Me" }, /date you paid/],
    [{ player: "Phil Knott", amount: 5, date: today, submittedBy: "X" }, /who you are/],
    [{ player: "Phil Knott", to: "Nobody", amount: 5, date: today, submittedBy: "Me" }, /who was paid/],
    [{ player: "Phil Knott", to: "Phil Knott", amount: 5, date: today, submittedBy: "Me" }, /yourself/],
  ])("rejects %j", (body, msg) => {
    const r = validatePayment(body as Record<string, unknown>, roster, today);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
  it("builds a message that says what was owed and what is left, and a change that names the recipient", () => {
    const v = { player: "Phil Knott", to: null, amount: 10, date: "2026-09-03", note: "", submittedBy: "Phil" };
    const m = buildPaymentMessage(v, { payer: "Isaac Mond", balance: 11.42 });
    expect(m.summary).toBe("Phil Knott paid £10.00 to Isaac Mond · Thu 3 Sep 2026");
    expect(m.text).toContain("Owed before this: £11.42 → £1.42 still to pay");
    expect(m.text).toContain("From Phil Knott to Isaac Mond");
    expect(m.subject).toMatch(/^Payment: /);
    expect(m.change).toEqual({ player: "Phil Knott", to: "Isaac Mond", amount: 10, date: "2026-09-03", note: "" });
  });
  it("flags a recipient who is not the season's pitch payer", () => {
    const base = { player: "Phil Knott", amount: 10, date: today, note: "", submittedBy: "Phil" };
    const ctx = { payer: "Isaac Mond", balance: null };
    expect(buildPaymentMessage({ ...base, to: "Isaac Mond" }, ctx).text).not.toContain("pitch payer");
    const other = buildPaymentMessage({ ...base, to: "Seb Burgess" }, ctx);
    expect(other.summary).toContain("paid £10.00 to Seb Burgess");
    expect(other.text).toContain("From Phil Knott to Seb Burgess (not Isaac Mond, who is down as this season's pitch payer; check who should be credited)");
  });
  it("flags a payment from someone who owed nothing", () => {
    const m = buildPaymentMessage({ player: "Seb Burgess", to: null, amount: 5, date: today, note: "", submittedBy: "Seb" }, { payer: null, balance: -3 });
    expect(m.text).toContain("Nothing was outstanding for Seb Burgess (already £3.00 in credit). Check this one.");
    expect(m.change.to).toBeNull();
  });
});

describe("scores", () => {
  const known = (n: string) => roster.includes(n);
  const fixture = { id: "s8-gw2", seasonId: "S8", gw: 2, opponent: "Inter Islington", date: "2026-09-08", played: false };
  it("accepts a result with scorers, assists and a line-up", () => {
    const r = validateScore({ ours: 3, theirs: 1, scorers: { "Seb Burgess": 2, "Phil Knott": 1 }, assists: { "Isaac Mond": 1 }, played: ["Isaac Mond"], motm: "Seb Burgess", submittedBy: "Phil", note: "Late winner" }, known);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.played.sort()).toEqual(["Isaac Mond", "Phil Knott", "Seb Burgess"]);
    const m = buildScoreMessage(r.value, fixture, "Tue 8 Sept");
    expect(m.summary).toBe("Hajduci 3–1 Inter Islington · Season 8 · GW2 · Tue 8 Sept");
    expect(m.text).toContain("Scorers: Seb Burgess ×2, Phil Knott");
    expect(m.text).toContain("Man of the match: Seb Burgess");
    expect(m.change).toMatchObject({ matchId: "s8-gw2", ours: 3, theirs: 1, motm: "Seb Burgess", comment: "Late winner", scorers: { "Seb Burgess": 2, "Phil Knott": 1 } });
  });
  it.each([
    [{ ours: 3.5, theirs: 1, submittedBy: "Me" }, /whole numbers/],
    [{ ours: 1, theirs: 1, scorers: { "Seb Burgess": 2 }, submittedBy: "Me" }, /add up to 2/],
    [{ ours: 1, theirs: 1, assists: { "Seb Burgess": 2 }, submittedBy: "Me" }, /More assists/],
    [{ ours: 1, theirs: 1, scorers: { Stranger: 1 }, submittedBy: "Me" }, /Not on the roster: Stranger/],
    [{ ours: 1, theirs: 1, submittedBy: "" }, /who you are/],
  ])("rejects %j", (body, msg) => {
    const r = validateScore(body as Record<string, unknown>, known);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
  it("marks a correction when the fixture already has a score", () => {
    const r = validateScore({ ours: 0, theirs: 2, submittedBy: "Phil" }, known);
    expect(r.ok && buildScoreMessage(r.value, { ...fixture, played: true }, "Tue").text.startsWith("SCORE (correction)")).toBe(true);
  });
  it("a forfeit drops scorers, assists and MOTM, keeps the payers, and bills them in the message", () => {
    const r = validateScore({ ours: 0, theirs: 8, forfeit: true, scorers: { "Seb Burgess": 9 }, assists: { "Phil Knott": 3 }, played: ["Isaac Mond", "Phil Knott"], motm: "Seb Burgess", submittedBy: "Isaac", note: "Turned up at 8.10" }, known);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ forfeit: true, scorers: {}, assists: {}, motm: null, played: ["Isaac Mond", "Phil Knott"] });
    const m = buildScoreMessage(r.value, { ...fixture, matchCost: 79.95 }, "Tue 15 Sept");
    expect(m.summary).toBe("Forfeit v Inter Islington · Season 8 · GW2 · Tue 15 Sept");
    expect(m.subject).toBe("Forfeit: Forfeit v Inter Islington · Season 8 · GW2 · Tue 15 Sept");
    expect(m.text.split("\n")).toEqual(["FORFEIT", m.summary, "Awarded 0–8. Does not count for records.", "Paying for it: Isaac Mond, Phil Knott · £39.98 each of £79.95", "Note: Turned up at 8.10", "Submitted by Isaac"]);
    expect(m.change).toEqual({ matchId: "s8-gw2", ours: 0, theirs: 8, scorers: {}, assists: {}, played: ["Isaac Mond", "Phil Knott"], motm: null, comment: "Turned up at 8.10", forfeit: true });
  });
  it("a forfeit with nobody ticked says so", () => {
    const r = validateScore({ ours: 0, theirs: 8, forfeit: true, submittedBy: "Isaac" }, known);
    expect(r.ok && buildScoreMessage(r.value, { ...fixture, matchCost: 79.95 }, "Tue").text).toContain("Nobody is charged for the pitch.");
    expect(forfeitBill(["Isaac Mond"], undefined)).toBe("Paying for it: Isaac Mond");
  });
  it("without the flag a score is a score, and the change carries no forfeit", () => {
    const r = validateScore({ ours: 1, theirs: 1, forfeit: "yes", submittedBy: "Phil" }, known);
    expect(r.ok && r.value.forfeit).toBe(false);
    expect(r.ok && "forfeit" in buildScoreMessage(r.value, fixture, "Tue").change).toBe(false);
  });
});

describe("friendlies", () => {
  it("takes the date and kick-off of a friendly that has been played, and no opponent", () => {
    expect(validateFriendly({ friendly: { date: "2026-09-01", kickOff: "19:00", opponent: "  The  Dog & Duck " } }, today)).toEqual({ ok: true, value: { date: "2026-09-01", kickOff: "19:00" } });
    expect(validateFriendly({ friendly: { date: today, opponent: "Old Ivy" } }, today)).toMatchObject({ ok: true, value: { kickOff: null } });
  });
  it.each([
    [{}, /date of the friendly/],
    [{ friendly: { date: "2026-02-30", opponent: "Old Ivy" } }, /date of the friendly/],
    [{ friendly: { date: "2026-09-05", opponent: "Old Ivy" } }, /future/],
    [{ friendly: { date: "2025-01-01", opponent: "Old Ivy" } }, /more than a year/],
    [{ friendly: { date: "2026-09-01", kickOff: "7pm", opponent: "Old Ivy" } }, /20:15/],
  ])("rejects %j", (body, error) => {
    const r = validateFriendly(body, today);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(error);
  });
  it("takes a bill: the cost in pounds, who shares it in the roster's spelling, and who paid", () => {
    expect(validateBill({ matchCost: "£60.005", billed: ["phil knott", "Seb Burgess", "Phil Knott"], paidBy: "isaac mond" }, roster)).toEqual({ ok: true, value: { cost: 60.01, billed: ["Phil Knott", "Seb Burgess"], paidBy: "Isaac Mond" } });
    expect(validateBill({ matchCost: 45 }, roster)).toEqual({ ok: true, value: { cost: 45, billed: [], paidBy: null } });
    expect(validateBill({}, roster)).toEqual({ ok: true, value: { cost: 0, billed: [], paidBy: null } });
  });
  it.each([
    [{ matchCost: "sixty" }, /number of pounds/],
    [{ matchCost: -5 }, /number of pounds/],
    [{ matchCost: 900 }, /Check the cost/],
    [{ matchCost: 60, billed: ["Phil Knott", "Some Bloke"] }, /Not on the roster: Some Bloke/],
    [{ matchCost: 60, paidBy: "Some Bloke" }, /who paid/],
  ])("rejects the bill %j", (body, error) => {
    const r = validateBill(body, roster);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(error);
  });
  it("the message and the change carry the new fixture and its bill, and the ringers' share is not levied", () => {
    // whatever the request says about a score, scorers or a man of the match is dropped: a friendly has none
    const v = validateScore({ ours: 6, theirs: 4, scorers: { "Phil Knott": 3 }, motm: "Phil Knott", played: ["Phil Knott", "Seb Burgess"], ringers: 1, ringerGoals: 1, submittedBy: "Isaac" }, (n) => roster.includes(n), { friendly: true });
    if (!v.ok) throw new Error(v.error);
    expect(v.value).toMatchObject({ ours: null, theirs: null, scorers: {}, assists: {}, motm: null, ringers: 1, ringerGoals: 0, forfeit: false });
    const friendly = { date: "2026-09-01", kickOff: null };
    const m = buildScoreMessage(v.value, { id: "", seasonId: "FR", gw: 2, opponent: "Friendly", date: "2026-09-01", played: false }, "Tue 1 Sep", null, { bill: { cost: 60, billed: ["Phil Knott", "Isaac Mond"], paidBy: "Isaac Mond" }, friendly });
    expect(m.summary).toBe("Friendly · Tue 1 Sep");
    expect(m.subject).toBe("Friendly: Friendly · Tue 1 Sep");
    expect(m.text).toContain("Played: Phil Knott, Seb Burgess");
    expect(m.text).toContain("Ringers: 1");
    expect(m.text).not.toMatch(/Scorers|6–4|Man of the match/);
    expect(m.change).toMatchObject({ ours: null, theirs: null, scorers: {}, motm: null });
    expect(validateScore({ played: [], submittedBy: "Isaac" }, (n) => roster.includes(n), { friendly: true })).toEqual({ ok: false, error: "Tick who played." });
    expect(m.text).toContain("Pitch: £60.00, paid by Isaac Mond");
    expect(m.text).toContain("Billed: Phil Knott, Isaac Mond · £30.00 each");
    expect(m.text).not.toContain("Ringers' share");
    expect(m.change).toMatchObject({ matchId: "", friendly, matchCost: 60, billed: ["Phil Knott", "Isaac Mond"], paidBy: "Isaac Mond", ringers: 1 });
  });
  it("a league result carries no bill at all", () => {
    const v = validateScore({ ours: 1, theirs: 0, played: ["Phil Knott"], submittedBy: "Isaac" }, (n) => roster.includes(n));
    if (!v.ok) throw new Error(v.error);
    const c = buildScoreMessage(v.value, { id: "s8-gw1", seasonId: "S8", gw: 1, opponent: "Old Ivy", date: "2026-09-01", played: false }, "Tue 1 Sep").change;
    expect("matchCost" in c || "billed" in c || "paidBy" in c || "friendly" in c).toBe(false);
  });
  it("words the bill", () => {
    expect(billLine(["A", "B", "C"], 60)).toBe("Billed: A, B, C · £20.00 each");
    expect(billLine(["A"], 60)).toBe("Billed: A · £60.00");
    expect(billLine([], 60)).toBe("Nobody is billed for the pitch.");
    expect(billLine(["A"], 0)).toBe("No pitch fee.");
  });
  it("knows a friendly by its season or its type", () => {
    expect(isFriendly({ seasonId: "FR", type: null })).toBe(true);
    expect(isFriendly({ seasonId: "S8", type: "Friendly" })).toBe(true);
    expect(isFriendly({ seasonId: "S8", type: "Forfeit" })).toBe(false);
    expect(isFriendly(undefined)).toBe(false);
  });
});

describe("new players", () => {
  const shirts = new Map([[10, "Phil Knott"]]);
  it("accepts a new name with positions and a free shirt", () => {
    const r = validatePlayer({ name: "  Tom   O'Neill ", positions: ["fwd", "MID"], shirt: "7", photo: "https://example.com/tom.jpg", submittedBy: "Isaac" }, roster, shirts);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.value.name).toBe("Tom O'Neill"); expect(r.value.positions).toEqual(["MID", "FWD"]); expect(r.value.shirt).toBe(7); }
  });
  it("accepts a first name alone when the surname isn't known", () => {
    const r = validatePlayer({ name: " Tom ", submittedBy: "Me" }, roster, shirts);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.name).toBe("Tom");
  });
  it.each([
    [{ name: "T", submittedBy: "Me" }, /name/],
    [{ name: "phil KNOTT", submittedBy: "Me" }, /already in the squad/],
    [{ name: "Tom Smith", shirt: 10, submittedBy: "Me" }, /Phil Knott's shirt/],
    [{ name: "Tom Smith", shirt: 100, submittedBy: "Me" }, /1 to 99/],
    [{ name: "Tom Smith", positions: ["CB"], submittedBy: "Me" }, /GK, DEF, MID or FWD/],
    [{ name: "Tom Smith", photo: "http://insecure/x.jpg", submittedBy: "Me" }, /https/],
    [{ name: "=HYPERLINK(1)", submittedBy: "Me" }, /letters/],
    [{ name: "Tom Smith", submittedBy: "" }, /who you are/],
  ])("rejects %j", (body, msg) => {
    const r = validatePlayer(body as Record<string, unknown>, roster, shirts);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
  it("builds a message and a change that joins the current season", () => {
    const v = { name: "Tom Smith", nickname: "Smudger", positions: ["DEF" as const], shirt: 7, photo: "", note: "", submittedBy: "Isaac" };
    const m = buildPlayerMessage(v, { seasonId: "S8" });
    expect(m.summary).toBe("New player: Tom Smith (#7) · joins for S8");
    expect(m.text).toContain("Nickname: Smudger");
    expect(m.change).toEqual({ name: "Tom Smith", nickname: "Smudger", positions: ["DEF"], shirt: 7, photo: "", seasonId: "S8" });
  });
});

describe("helpers", () => {
  it("matches roster names loosely but returns the roster spelling", () => {
    expect(rosterName("  isaac   mond ", roster)).toBe("Isaac Mond");
    expect(rosterName("Isaac", roster)).toBeNull();
  });
});
