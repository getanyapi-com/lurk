import { inArray } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SEARCHES_UNANSWERED } from "@/lib/x/constants";
import { describeDb, makeProject, makeUser } from "./fixtures/db";

const sent = vi.fn();
vi.mock("@/lib/alerts/email", () => ({ sendEmail: (mail: unknown) => sent(mail) }));
vi.mock("@/lib/anyapi", () => ({
  houseClient: () => ({ client: { me: async () => ({ email: "owner@example.com" }) } }),
}));

/** A day no other file writes in: they all share one database, and the check counts every scan in it. */
const NOW = new Date("2101-01-02T00:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);

describeDb("the daily check on whether scans work at all", () => {
  let db: typeof import("@/db").db;
  let schema: typeof import("@/db/schema");
  let runDailyCheck: typeof import("@/jobs/dailyCheck").runDailyCheck;
  const owners: string[] = [];

  beforeEach(async () => {
    ({ db } = await import("@/db"));
    schema = await import("@/db/schema");
    ({ runDailyCheck } = await import("@/jobs/dailyCheck"));
    sent.mockReset();
    vi.stubEnv("ANYAPI_HOUSE_API_KEY", "house-key");
    vi.stubEnv("ALERTS_FROM_EMAIL", "lurk@example.com");
    vi.stubEnv("SMTP_URL", "smtp://localhost");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db().delete(schema.users).where(inArray(schema.users.id, owners.splice(0)));
  });

  async function project() {
    const owner = await makeUser();
    owners.push(owner.id);
    return makeProject(owner.id);
  }

  /** Reddit scans that ended in the last day, one for each error given, null for one that worked. */
  async function scans(errors: (string | null)[], finishedAt = hoursAgo(3)) {
    const { id: projectId } = await project();
    await db().insert(schema.jobs).values(errors.map((error) => ({ kind: "scan", projectId, finishedAt, error })));
  }

  it("mails the house account when most scans failed, with the usual reason", async () => {
    await scans(["No balance.", "No balance.", "No balance.", "Timed out.", null, null]);
    await scans(["Timed out.", "Timed out.", "Timed out."], hoursAgo(30));

    await runDailyCheck(NOW);

    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toMatchObject({
      to: "owner@example.com",
      text: "4 of 6 Reddit scans in the last day failed. The usual reason: No balance.",
    });
  });

  it("says nothing when half of them worked, or when only a few ran", async () => {
    await scans(["No balance.", "No balance.", "No balance.", null, null, null]);
    await runDailyCheck(NOW);
    await db().delete(schema.users).where(inArray(schema.users.id, owners.splice(0)));
    await scans(["No balance.", "No balance.", "No balance.", "No balance."]);
    await runDailyCheck(NOW);

    expect(sent).not.toHaveBeenCalled();
  });

  it("counts an X scan only when none of its searches got an answer", async () => {
    const { id: projectId } = await project();
    const run = (lanesRun: number, partialReason: string | null) => ({ projectId, finishedAt: hoursAgo(2), lanesRun, partialReason });
    const lostAll = run(0, SEARCHES_UNANSWERED);
    const lostSome = run(4, SEARCHES_UNANSWERED);
    await db().insert(schema.xRuns).values([lostAll, lostAll, lostSome, lostSome, run(5, null)]);
    await runDailyCheck(NOW);
    expect(sent).not.toHaveBeenCalled();

    await db().insert(schema.xRuns).values([lostAll, lostAll]);
    await runDailyCheck(NOW);
    expect(sent.mock.calls[0][0].text).toContain("4 of 7 X scans in the last day failed.");
  });
});
