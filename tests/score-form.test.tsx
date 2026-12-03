import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ScoreForm, type SubmitFixture } from "@/components/score-form";

const fixture = (over: Partial<SubmitFixture>): SubmitFixture => ({ id: "s8-gw3", label: "Tue 15 Sept · GW3 vs TMHLR F.C.", seasonId: "S8", gw: 3, opponent: "TMHLR F.C.", date: "2026-09-15", played: false, ourGoals: null, theirGoals: null, lineup: [], expected: [], scorers: {}, assists: {}, motm: null, type: null, matchCost: 79.95, kickOff: "18:15", ringers: 0, ringerGoals: 0, ringerAssists: 0, priorApps: {}, counted: true, ...over });
const roster = ["Ben Merrett", "Finn Cawley", "Isaac Mond", "Phil Knott"];
const pressed = (html: string) => [...html.matchAll(/aria-pressed="true"[^>]*>.*?<span class="truncate">([^<]+)</g)].map((m) => m[1]);

describe("ScoreForm and the team sheet", () => {
  it("ticks the expected squad when the fixture has no recorded line-up", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ expected: ["Ben Merrett", "Phil Knott"] })]} roster={roster} webhook={false} />);
    expect(pressed(html)).toEqual(["Ben Merrett", "Phil Knott"]);
    expect(html).toContain("Ticked from the expected squad of 2");
  });
  it("prefers the recorded line-up over the team sheet for a played game", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ played: true, ourGoals: 2, theirGoals: 5, lineup: ["Finn Cawley"], expected: ["Ben Merrett", "Phil Knott"] })]} roster={roster} webhook={false} />);
    expect(pressed(html)).toEqual(["Finn Cawley"]);
    expect(html).not.toContain("team sheet");
  });
  it("starts empty with no team sheet and no line-up", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({})]} roster={roster} webhook={false} />);
    expect(pressed(html)).toEqual([]);
    expect(html).not.toContain("team sheet");
  });
  it("a fixture typed Forfeit opens on the bill: who pays, not who played, and the team sheet is not pre-ticked", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ type: "Forfeit", expected: ["Ben Merrett", "Phil Knott"] })]} roster={roster} webhook={false} />);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("Pitch fees");
    expect(pressed(html)).toEqual([]);
    expect(html).toContain("No one ticked");
    expect(html).toContain("Tick the whole team sheet");
    expect(html).not.toContain("Man of the match");
    expect(html).toContain("Prepare the forfeit");
  });
  it("a recorded ringer count comes back with the levy on the regulars, worked out from the window plus the night's ticks", () => {
    const priorApps = { "Ben Merrett": 4, "Finn Cawley": 3, "Isaac Mond": 3, "Phil Knott": 1 };
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ played: true, ourGoals: 11, theirGoals: 5, lineup: ["Ben Merrett", "Phil Knott", "Isaac Mond"], ringers: 1, ringerGoals: 1, priorApps })]} roster={roster} webhook={false} />);
    expect(html).toContain('aria-label="Fewer goals by ringers"');
    expect(html).toContain("1 of 11 goals assigned"); // the ringer's goal counts
    // 4 on the pitch at £19.99 a head; Ben, Phil and Isaac played so pay nothing extra; Finn (3) is the one absent regular and gets the whole £19.99
    expect(html).toContain("4 players, £19.99 each");
    expect(html).toContain("split between 1 regular who wasn");
    expect(html).toContain("£19.99 each");
    expect(html).toContain(": Finn Cawley.");
    expect(html).toContain("The ringer&#x27;s £19.99");
    expect(html).not.toContain("Alex");
  });
  it("a friendly that isn't listed asks for its date, and has no opponent, score, scorers or forfeit switch", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({})]} roster={roster} webhook={false} initialMatch="new-friendly" today="2026-12-01" payer="Isaac Mond" signedIn={{ player: "Isaac Mond", direct: true }} />);
    expect(html).toContain('type="date"');
    expect(html).toContain('value="2026-12-01"');
    expect(html).not.toContain("Opponent");
    expect(html).not.toContain("Hajduci goals");
    expect(html).not.toContain("goals for ");
    expect(html).not.toContain("Man of the match");
    expect(html).toContain("Pitch fees");
    expect(html).toContain("Pitch cost");
    expect(html).toMatch(/<option value="Isaac Mond" selected="">/); // paid by defaults to the season's pitch payer
    expect(html).not.toContain("Forfeit, no match played");
    expect(html).toContain("Tick who played."); // nothing can be sent until someone is ticked
  });
  it("a league fixture has no bill to set, only a way to add a friendly", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({})]} roster={roster} webhook={false} today="2026-12-01" />);
    expect(html).not.toContain("Pitch cost");
    expect(html).toContain("Add a friendly");
    expect(html).toContain("A friendly that isn&#x27;t listed…");
  });
  const billedNames = (html: string) => [...html.matchAll(/aria-pressed="true" aria-label="Bill ([^"]+)"/g)].map((m) => m[1]);
  it("a recorded friendly comes back with its cost and its own bill, ticked apart from the line-up", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ id: "fr-gw1", seasonId: "FR", type: "Friendly", played: true, ourGoals: 6, theirGoals: 4, matchCost: 60, lineup: ["Finn Cawley", "Phil Knott"], billed: ["Ben Merrett", "Isaac Mond", "Phil Knott"], paidBy: "Phil Knott" })]} roster={roster} webhook={false} />);
    expect(html).toContain('value="60.00"');
    expect(billedNames(html)).toEqual(["Ben Merrett", "Isaac Mond", "Phil Knott"]);
    expect(html).toContain("3 players billed");
    expect(html).toContain("This friendly already has a line-up recorded");
    expect(html).not.toContain("6–4");
    expect(html).not.toContain("goals for Finn Cawley");
    expect(html).toContain("£20.00 each");
    expect(html).toContain("Bill the line-up");
    expect(html).toMatch(/<option value="Phil Knott" selected="">/);
  });
  it("a friendly with no bill of its own bills the line-up", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ id: "fr-gw1", seasonId: "FR", type: "Friendly", played: true, ourGoals: 6, theirGoals: 4, matchCost: 50, lineup: ["Finn Cawley", "Phil Knott"] })]} roster={roster} webhook={false} />);
    expect(billedNames(html)).toEqual(["Finn Cawley", "Phil Knott"]);
    expect(html).toContain("2 players billed");
    expect(html).toContain("£25.00 each");
    expect(html).not.toContain("Bill the line-up");
  });
  it("a recorded forfeit keeps its payers and shows each one's share", () => {
    const html = renderToStaticMarkup(<ScoreForm fixtures={[fixture({ type: "Forfeit", played: true, ourGoals: 0, theirGoals: 8, lineup: ["Isaac Mond", "Phil Knott", "Finn Cawley"] })]} roster={roster} webhook={false} />);
    expect(pressed(html)).toEqual(["Finn Cawley", "Isaac Mond", "Phil Knott"]);
    expect(html).toContain("3 players");
    expect(html).toContain("£26.65 each");
    expect(html).toContain("a forfeit recorded");
  });
});
