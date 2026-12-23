import { AuthenticationError, InsufficientBalanceError, UpstreamError } from "@getanyapi/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenRequestError, walletTroubleOf, type WalletTrouble } from "@/lib/walletTrouble";
import { describeDb, makeProject, makeUser } from "./fixtures/db";

/**
 * A connected wallet that will not pay. Such a scan used to ask every search,
 * be refused every time and end "Finished", with nothing said to the person
 * whose wallet it was. It has to say why, stop asking, and leave its owner on
 * the free plan until it pays.
 */

describe("what a failed call says about the wallet", () => {
  it.each<[string, unknown, WalletTrouble | null]>([
    ["no money left", new InsufficientBalanceError("x", 402, undefined, "insufficient_balance"), "balance"],
    ["the owner's own limit", new InsufficientBalanceError("x", 402, undefined, "grant_cap_exceeded"), "limit"],
    ["a sign-in that was ended", new AuthenticationError("x", 401, undefined, "token_revoked"), "reconnect"],
    ["a refresh that is refused", new TokenRequestError(400), "reconnect"],
    ["a token that ran out during a long job", new AuthenticationError("x", 401, undefined, "token_expired"), null],
    ["AnyAPI failing to look the token up", new AuthenticationError("x", 401, undefined, "unauthorized"), null],
    ["AnyAPI's sign-in being down", new TokenRequestError(503), null],
    ["Reddit being down", new UpstreamError("x", 502, undefined, "all_providers_failed"), null],
  ])("%s", (_name, error, trouble) => {
    expect(walletTroubleOf(error)).toBe(trouble);
  });
});

describeDb("a connected wallet that refuses to pay", () => {
  let db: typeof import("@/db").db;
  let schema: typeof import("@/db/schema");
  let anyapi: typeof import("@/lib/anyapi");
  let eq: typeof import("drizzle-orm").eq;
  /** What AnyAPI answers next. */
  let answer: () => Response;

  const refusal = (code: string) => () =>
    Response.json({ error: "refused", code }, { status: 402 });
  const found = () =>
    Response.json({ output: { found: true, data: { posts: [] } }, costUsd: 0.0003, provider: "x" });

  beforeEach(async () => {
    ({ db } = await import("@/db"));
    schema = await import("@/db/schema");
    anyapi = await import("@/lib/anyapi");
    ({ eq } = await import("drizzle-orm"));
    vi.stubEnv("ANYAPI_HOUSE_API_KEY", "house-key-for-tests");
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function owner(expiresIn = 3600) {
    const user = await makeUser();
    await anyapi.saveWalletTokens(user.id, {
      access_token: "access",
      refresh_token: "refresh",
      expires_in: expiresIn,
      scope: "run balance:read",
    });
    return user;
  }

  async function search(userId: string) {
    const funded = await anyapi.clientForUser(userId);
    return funded.call(() => funded.client.reddit.search({ query: "form builder" }));
  }

  const refusedDaysAgo = (userId: string, days: number) =>
    db()
      .update(schema.walletConnections)
      .set({ troubleAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) })
      .where(eq(schema.walletConnections.userId, userId));

  it.each([
    ["insufficient_balance", "balance"],
    ["grant_cap_exceeded", "limit"],
  ] as const)("on %s says why and moves its owner to the free plan", async (code, trouble) => {
    const user = await owner();
    expect(await anyapi.tierNameFor(user.id)).toBe("connected");
    answer = refusal(code);

    await expect(search(user.id)).rejects.toMatchObject({ name: "WalletRefusedError", trouble });

    expect(await anyapi.walletTroubleFor(user.id)).toMatchObject({ trouble });
    expect(await anyapi.tierNameFor(user.id)).toBe("free");
    expect((await anyapi.clientForUser(user.id)).funding).toBe("house");
  });

  it("whose connection AnyAPI ended asks its owner to connect again, and is asked twice before it says so", async () => {
    const user = await owner(-60);
    const refused = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const renewed = () =>
      Response.json({ access_token: "a", refresh_token: "r", expires_in: -60, scope: "run", token_type: "Bearer" });
    const answers = [refused, renewed];
    answer = () => (answers.shift() ?? refused)();
    expect((await anyapi.clientForUser(user.id)).funding).toBe(`wallet:${user.id}`);

    await expect(anyapi.clientForUser(user.id)).rejects.toMatchObject({ trouble: "reconnect" });

    expect((await anyapi.clientForUser(user.id)).funding).toBe("house");
    await anyapi.saveWalletTokens(user.id, {
      access_token: "new",
      refresh_token: "new",
      expires_in: 3600,
      scope: "run balance:read",
    });
    expect(await anyapi.walletTroubleFor(user.id)).toBeNull();
    expect(await anyapi.tierNameFor(user.id)).toBe("connected");
  });

  it("is tried again a day later, and its first paid answer ends the trouble", async () => {
    const user = await owner();
    answer = refusal("insufficient_balance");
    await expect(search(user.id)).rejects.toThrow();
    await refusedDaysAgo(user.id, 1);
    expect(await anyapi.tierNameFor(user.id)).toBe("connected");

    answer = found;
    await search(user.id);

    expect(await anyapi.walletTroubleFor(user.id)).toBeNull();
  });

  it("is not blamed for what a job hears on the connection it replaced", async () => {
    const user = await owner();
    const before = await anyapi.clientForUser(user.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await anyapi.saveWalletTokens(user.id, { access_token: "new", refresh_token: "new", expires_in: 3600, scope: "run" });
    answer = () => Response.json({ error: "this sign-in has ended", code: "token_revoked" }, { status: 401 });

    await expect(before.call(() => before.client.reddit.search({ query: "x" }))).rejects.toMatchObject({ trouble: "reconnect" });

    expect(await anyapi.walletTroubleFor(user.id)).toBeNull();
  });

  it("is checked at once, for free, when its owner says they added funds", async () => {
    const user = await owner();
    answer = refusal("grant_cap_exceeded");
    await expect(search(user.id)).rejects.toThrow();
    answer = () => Response.json({ usd: 5 });
    // Money is not what a used-up limit lacks.
    expect(await anyapi.walletHasMoneyAgain(user.id)).toBe(false);
    await refusedDaysAgo(user.id, 1);
    answer = refusal("insufficient_balance");
    await expect(search(user.id)).rejects.toThrow();

    answer = () => Response.json({ usd: 0.004 });
    expect(await anyapi.walletHasMoneyAgain(user.id)).toBe(false);
    answer = () => Response.json({ usd: 5 });
    expect(await anyapi.walletHasMoneyAgain(user.id)).toBe(true);

    expect(await anyapi.tierNameFor(user.id)).toBe("connected");
  });

  it("lets a read outside a job through on the free plan", async () => {
    const user = await owner();
    answer = refusal("insufficient_balance");
    const paidBy: string[] = [];

    await anyapi.withClientForUser(user.id, async (funded) => {
      paidBy.push(funded.funding);
      return funded.funding === "house" ? null : funded.call(() => funded.client.reddit.search({ query: "x" }));
    });

    expect(paidBy).toEqual([`wallet:${user.id}`, "house"]);
  });

  it("hands its job back to the queue, which runs it on the free plan only for an owner who still visits", async () => {
    const { JOB_HANDLERS } = await import("@/jobs/registry");
    const { claimNextJob, runClaimedJob } = await import("@/jobs/runner");
    vi.stubEnv("SELF_HOSTED", "false");
    const user = await owner();
    const project = await makeProject(user.id);
    await db()
      .insert(schema.alerts)
      .values({ projectId: project.id, channel: "email", target: "a@example.com", cadence: "daily" });
    const [job] = await db()
      .insert(schema.jobs)
      .values({ kind: "competitor_scan", projectId: project.id, startedAt: new Date() })
      .returning();
    answer = refusal("insufficient_balance");
    const original = JOB_HANDLERS.competitor_scan;
    JOB_HANDLERS.competitor_scan = async () => {
      await search(user.id);
    };
    const stored = async () => (await db().select().from(schema.jobs).where(eq(schema.jobs.id, job.id)))[0];
    try {
      await runClaimedJob(job);
      expect(await stored()).toMatchObject({ startedAt: null, finishedAt: null });
      expect((await stored()).error).toContain("Your AnyAPI wallet is empty");
      expect((await stored()).runAt.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      JOB_HANDLERS.competitor_scan = original;
    }

    // Claimed as of a time before every other file's jobs, so the only one due is this one.
    const then = new Date("1980-01-02T00:00:00Z");
    await db().update(schema.jobs).set({ runAt: new Date("1980-01-01T00:00:00Z") }).where(eq(schema.jobs.id, job.id));
    try {
      // Nobody has opened lurk for two weeks: held, as it is for anyone on the free plan.
      expect(await claimNextJob(then)).toBeNull();
      await db().update(schema.users).set({ lastSeenAt: then }).where(eq(schema.users.id, user.id));
      expect((await claimNextJob(then))?.id).toBe(job.id);
    } finally {
      await db().delete(schema.users).where(eq(schema.users.id, user.id));
    }
    // The job registry loads the whole app, which takes seconds on a busy machine.
  }, 30_000);

  it("costs each project one free scan a day, however often and whenever it is tried", async () => {
    const { JOB_HANDLERS } = await import("@/jobs/registry");
    const { runClaimedJob } = await import("@/jobs/runner");
    vi.stubEnv("SELF_HOSTED", "false");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-21T08:00:00Z");
    const month = 30 * 24 * 3600;
    const user = await owner(month);
    const theirs = [await makeProject(user.id, { name: "One" }), await makeProject(user.id, { name: "Two" })];
    const freeScans = new Map(theirs.map((project) => [project.id, [] as string[]]));
    answer = refusal("insufficient_balance");
    const original = JOB_HANDLERS.scan;
    JOB_HANDLERS.scan = async ({ projectId }) => {
      if ((await anyapi.clientForUser(user.id)).funding !== "house") {
        await search(user.id);
      }
      const at = new Date();
      await db()
        .insert(schema.usageLedger)
        .values({ projectId: String(projectId), sku: "reddit.search", costUsd: "0.0003", fundedBy: "house", at });
      freeScans.get(String(projectId))?.push(at.toISOString().slice(0, 10));
    };
    /** Both scans fall due at once and run as the queue runs them, again for as long as they are due. Says when each runs next. */
    const dueAt = async (time: string) => {
      vi.setSystemTime(time);
      const next: string[] = [];
      for (const { id: projectId } of theirs) {
        const now = new Date();
        let [job] = await db().insert(schema.jobs).values({ kind: "scan", projectId, runAt: now, startedAt: now }).returning();
        const mine = eq(schema.jobs.id, job.id);
        for (let turn = 0; turn < 3 && !job.finishedAt && job.runAt <= now; turn += 1) {
          [job] = await db().update(schema.jobs).set({ startedAt: now }).where(mine).returning();
          await runClaimedJob(job);
          [job] = await db().select().from(schema.jobs).where(mine);
        }
        next.push(job.finishedAt ? "ran" : job.runAt.toISOString());
      }
      return next;
    };
    const connectAgain = () =>
      anyapi.saveWalletTokens(user.id, {
        access_token: "again",
        refresh_token: "again",
        expires_in: month,
        scope: "run balance:read",
      });
    const tomorrow = "2026-12-23T09:00:00.000Z";
    try {
      expect(await dueAt("2026-12-21T09:00:02Z")).toEqual(["ran", "ran"]);
      // The wallet's one try a day falls on the daily scan, less than 24 hours after yesterday's.
      expect(await dueAt("2026-12-22T09:00:01Z")).toEqual(["ran", "ran"]);
      // Connected again twice in a row, still empty: today's scans have been.
      await connectAgain();
      expect(await dueAt("2026-12-22T15:00:00Z")).toEqual([tomorrow, tomorrow]);
      await connectAgain();
      expect(await dueAt("2026-12-22T15:00:01Z")).toEqual([tomorrow, tomorrow]);
      // Connected again before the daily hour: that scan is the day's.
      await connectAgain();
      expect(await dueAt("2026-12-23T02:00:00Z")).toEqual(["ran", "ran"]);
      await dueAt("2026-12-23T09:00:01Z");

      const days = ["2026-12-21", "2026-12-22", "2026-12-23"];
      expect([...freeScans.values()]).toEqual([days, days]);
    } finally {
      JOB_HANDLERS.scan = original;
      vi.useRealTimers();
      await db().delete(schema.users).where(eq(schema.users.id, user.id));
    }
  }, 30_000);

  it("is tried again by one job, while its owner's others wait for the answer", async () => {
    const { claimNextJob } = await import("@/jobs/runner");
    vi.stubEnv("SELF_HOSTED", "false");
    const user = await owner();
    const then = new Date("1980-01-02T00:00:00Z");
    const dayBefore = new Date("1980-01-01T00:00:00Z");
    const mark = (trouble: WalletTrouble | null) =>
      db()
        .update(schema.walletConnections)
        .set({ trouble, troubleAt: trouble && dayBefore })
        .where(eq(schema.walletConnections.userId, user.id));
    await mark("balance");
    for (const name of ["One", "Two"]) {
      const project = await makeProject(user.id, { name });
      await db()
        .insert(schema.alerts)
        .values({ projectId: project.id, channel: "email", target: "a@example.com", cadence: "daily" });
      await db().insert(schema.jobs).values({ kind: "scan", projectId: project.id, runAt: dayBefore });
    }
    try {
      expect(await claimNextJob(then)).not.toBeNull();
      expect(await claimNextJob(then)).toBeNull();
      // It paid, so nothing is wrong with it any more and the other runs on it too.
      await mark(null);
      expect(await claimNextJob(then)).not.toBeNull();
    } finally {
      await db().delete(schema.users).where(eq(schema.users.id, user.id));
    }
  }, 30_000);
});
