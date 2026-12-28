import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWalletNotice } from "@/lib/alerts/walletNotice";
import type { WalletTrouble } from "@/lib/walletTrouble";
import { describeDb, makeProject, makeUser } from "./fixtures/db";

const sent = vi.fn();
vi.mock("@/lib/alerts/email", () => ({ sendEmail: (mail: unknown) => sent(mail) }));

const FREE =
  "you're on our free plan: one scan a day, and we pay for it. Your projects, leads and settings stay as they are.";
const FOOTER = "You signed up for lurk with this address. This is the only mail you'll get about this.";

/** The approved words, whole: this mail goes to customers, and it promises them things. */
describe("the mail about a wallet that refuses", () => {
  beforeEach(() => vi.stubEnv("APP_URL", "https://lurk.example"));
  afterEach(() => vi.unstubAllEnvs());

  it.each<[WalletTrouble, string, string[]]>([
    [
      "balance",
      "Your AnyAPI wallet is empty, so lurk moved you to the free plan",
      [
        "Hi,",
        "lurk can't scan for Formcraft with your AnyAPI wallet any more, because it's empty.",
        `Until you add funds ${FREE}`,
        "Add funds: https://getanyapi.com/dashboard/billing?utm_source=lurk&utm_medium=email",
        'Then press "I added funds" in lurk and it switches back at once. If you forget, lurk finds out by itself in a day or two.',
        FOOTER,
      ],
    ],
    [
      "limit",
      "lurk used up the spending limit you set, so you're on the free plan",
      [
        "Hi,",
        "When you connected your AnyAPI wallet you gave lurk a spending limit. It's used up, so lurk can't scan for Formcraft with your wallet.",
        `Until that changes ${FREE}`,
        "Connect again with a higher limit: https://lurk.example/connect",
        "If you set a monthly limit, lurk goes back to your wallet by itself when the new month starts.",
        FOOTER,
      ],
    ],
    [
      "reconnect",
      "lurk lost the connection to your AnyAPI wallet",
      [
        "Hi,",
        "AnyAPI no longer accepts lurk's connection to your wallet, so lurk can't scan for Formcraft with it.",
        `Until you connect it again ${FREE}`,
        "Connect again: https://lurk.example/connect",
        FOOTER,
      ],
    ],
  ])("says for %s what happened and what to do", (trouble, subject, paragraphs) => {
    const mail = renderWalletNotice(trouble, { to: "a@example.com", projectNames: ["Formcraft"], onHold: false });
    expect(mail).toMatchObject({ to: "a@example.com", subject, text: paragraphs.join("\n\n") });
    // The same words in the HTML, the project's name escaped like anything a person typed.
    const spoken = mail.html.replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    for (const words of paragraphs.map((line) => line.split(": https://")[0])) {
      expect(spoken).toContain(words);
    }
  });

  it("names several projects as one, and asks a person whose scans are on hold to open lurk", () => {
    const facts = { to: "a@example.com", projectNames: ["<b>One</b>", "Two"], onHold: true };
    const mail = renderWalletNotice("balance", facts);
    expect(mail.text).toContain("lurk can't scan for your projects with");
    expect(mail.text).toContain(
      "Free scans pause when you haven't opened lurk for a while. Open lurk once and they start again: https://lurk.example/app",
    );
    expect(renderWalletNotice("balance", { ...facts, projectNames: ["<b>One</b>"] }).html).toContain("&lt;b&gt;One");
  });
});

describeDb("who is mailed about a wallet that refuses", () => {
  let db: typeof import("@/db").db;
  let schema: typeof import("@/db/schema");
  let anyapi: typeof import("@/lib/anyapi");
  let sendWalletNotices: typeof import("@/lib/alerts/walletNotice").sendWalletNotices;
  /** What AnyAPI answers, whichever of its addresses is asked. */
  let answer: () => Response;
  /** A refresh that is accepted and a balance, in one answer that serves both. */
  const holds = (usd: number) => () =>
    Response.json({ usd, access_token: "a", refresh_token: "r", expires_in: 3600, scope: "run balance:read", token_type: "Bearer" });
  const EMPTY = "Your AnyAPI wallet is empty, so lurk moved you to the free plan";
  const LIMIT = "lurk used up the spending limit you set, so you're on the free plan";
  const LOST = "lurk lost the connection to your AnyAPI wallet";
  const people: string[] = [];

  beforeEach(async () => {
    ({ db } = await import("@/db"));
    schema = await import("@/db/schema");
    anyapi = await import("@/lib/anyapi");
    ({ sendWalletNotices } = await import("@/lib/alerts/walletNotice"));
    vi.stubEnv("SELF_HOSTED", "false");
    vi.stubEnv("ALERTS_FROM_EMAIL", "lurk@example.com");
    vi.stubEnv("SMTP_URL", "smtp://localhost");
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    answer = holds(0);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await db().delete(schema.users).where(inArray(schema.users.id, people.splice(0)));
  });

  /** Somebody with one project whose wallet refused, its access token run out so that the next call refreshes it. */
  async function person(trouble: WalletTrouble) {
    const user = await makeUser({ email: `wallet-${randomUUID()}@example.com` });
    people.push(user.id);
    const project = await makeProject(user.id);
    const connect = () =>
      anyapi.saveWalletTokens(user.id, { access_token: "a", refresh_token: "r", expires_in: -60, scope: "run balance:read" });
    const refuse = (why: WalletTrouble, troubleAt = new Date()) =>
      db().update(schema.walletConnections).set({ trouble: why, troubleAt }).where(eq(schema.walletConnections.userId, user.id));
    await connect();
    await refuse(trouble);
    /** One day's pass over this person: the subjects of what they were sent. */
    const pass = async (now = new Date()) => {
      sent.mockReset();
      await sendWalletNotices(now, [user.id]);
      const mails = sent.mock.calls.map(([mail]) => mail as { to: string; subject: string; text: string });
      expect(mails.every((mail) => mail.to === user.email)).toBe(true);
      return mails;
    };
    const subjects = async (now?: Date) => (await pass(now)).map((mail) => mail.subject);
    return { user, project, connect, refuse, pass, subjects };
  }

  it("mails once about each problem, however often it comes back", async () => {
    const { connect, refuse, subjects } = await person("balance");
    expect(await subjects()).toEqual([EMPTY]);
    expect(await subjects()).toEqual([]);
    await connect();
    await refuse("balance");
    expect(await subjects()).toEqual([]);
    await refuse("limit");
    expect(await subjects()).toEqual([LIMIT]);
  });

  it("asks AnyAPI again right before, and leaves out whoever's wallet works again", async () => {
    answer = holds(5);
    for (const trouble of ["balance", "reconnect"] as const) {
      const { user, subjects } = await person(trouble);
      expect(await subjects()).toEqual([]);
      expect(await anyapi.walletTroubleFor(user.id)).toBeNull();
    }
    // A monthly limit started over since this one refused.
    const limited = await person("limit");
    await limited.refuse("limit", new Date("2026-11-30T23:00:00Z"));
    expect(await limited.subjects(new Date("2026-12-01T01:30:00Z"))).toEqual([]);
    await limited.refuse("limit", new Date("2026-12-01T01:00:00Z"));
    expect(await limited.subjects(new Date("2026-12-01T01:30:00Z"))).toEqual([LIMIT]);
  });

  it("says the connection is lost only while AnyAPI refuses it", async () => {
    const lost = await person("reconnect");
    answer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect(await lost.subjects()).toEqual([LOST]);

    // Accepted again, but the wallet behind it is empty: that is what the next pass says.
    const back = await person("reconnect");
    answer = holds(0);
    expect(await back.subjects()).toEqual([]);
    expect(await back.subjects()).toEqual([EMPTY]);
  });

  it("asks a person to open lurk only when their scans wait for that", async () => {
    const HOUR = 60 * 60 * 1000;
    for (const [dueIn, asked] of [[-HOUR, true], [HOUR, false]] as const) {
      const { project, pass } = await person("balance");
      await db().insert(schema.jobs).values({ kind: "scan", projectId: project.id, runAt: new Date(Date.now() + dueIn) });
      const [mail] = await pass();
      expect(mail.text.includes("Open lurk once and they start again")).toBe(asked);
    }
  });

  it("waits for the next pass when AnyAPI does not answer, and says nothing on a self-hosted instance", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { subjects } = await person("balance");
    answer = () => new Response(null, { status: 503 });
    expect(await subjects()).toEqual([]);
    answer = holds(0);
    vi.stubEnv("SELF_HOSTED", "true");
    expect(await subjects()).toEqual([]);
    vi.stubEnv("SELF_HOSTED", "false");
    expect(await subjects()).toEqual([EMPTY]);
  });
});
