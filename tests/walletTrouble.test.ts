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

  it("whose connection AnyAPI ended asks its owner to connect again", async () => {
    const user = await owner(-60);
    answer = () => Response.json({ error: "invalid_grant" }, { status: 400 });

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

  it("is checked at once, for free, when its owner says they added funds", async () => {
    const user = await owner();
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
    // Long before any other file's jobs, so this queue's next claim is this one.
    const [job] = await db()
      .insert(schema.jobs)
      .values({ kind: "insights", projectId: project.id, runAt: new Date(0), startedAt: new Date() })
      .returning();
    answer = refusal("insufficient_balance");
    const original = JOB_HANDLERS.insights;
    JOB_HANDLERS.insights = async () => {
      await search(user.id);
    };
    try {
      await runClaimedJob(job);
    } finally {
      JOB_HANDLERS.insights = original;
    }

    const stored = async () => (await db().select().from(schema.jobs).where(eq(schema.jobs.id, job.id)))[0];
    expect(await stored()).toMatchObject({ startedAt: null, finishedAt: null });
    expect((await stored()).error).toContain("Your AnyAPI wallet is empty");

    // Nobody has opened lurk for two weeks: held, as it is for anyone on the free plan.
    await db().update(schema.jobs).set({ runAt: new Date(0) }).where(eq(schema.jobs.id, job.id));
    expect((await claimNextJob())?.id).not.toBe(job.id);
    await db().update(schema.users).set({ lastSeenAt: new Date() }).where(eq(schema.users.id, user.id));
    expect((await claimNextJob())?.id).toBe(job.id);
  });
});
