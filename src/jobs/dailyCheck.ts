import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs, xRuns } from "@/db/schema";
import { emailSender } from "@/lib/alerts/config";
import { sendEmail } from "@/lib/alerts/email";
import { escapeHtml } from "@/lib/alerts/tokens";
import { houseClient } from "@/lib/anyapi";
import { PRODUCT_NAME } from "@/lib/brand";
import { config } from "@/lib/config";
import { SEARCHES_UNANSWERED } from "@/lib/x/constants";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Below this many scans a day, half of them failing is one project's bad day. */
const MIN_SCANS = 5;
const MAX_REASON_CHARS = 300;

/** One line for each kind of scan that mostly failed since then; none on a good day. */
export async function failingScans(since: Date): Promise<string[]> {
  const [reddit] = await db()
    .select({
      total: sql<number>`count(*)::int`,
      failed: sql<number>`count(${jobs.error})::int`,
      why: sql<string | null>`mode() within group (order by ${jobs.error})`,
    })
    .from(jobs)
    .where(and(inArray(jobs.kind, ["scan", "backfill"]), gte(jobs.finishedAt, since)));
  // An X scan that no search answered ends without an error, because it books its own next try.
  const [x] = await db()
    .select({
      total: sql<number>`count(*)::int`,
      failed: sql<number>`count(*) filter (where ${and(eq(xRuns.partialReason, SEARCHES_UNANSWERED), eq(xRuns.lanesRun, 0))})::int`,
    })
    .from(xRuns)
    .where(gte(xRuns.finishedAt, since));
  return [
    { name: "Reddit", ...reddit },
    { name: "X", ...x, why: "No X search got an answer." },
  ]
    .filter(({ total, failed }) => total >= MIN_SCANS && failed * 2 > total)
    .map(({ name, total, failed, why }) =>
      `${failed} of ${total} ${name} scans in the last day failed. The usual reason: ${(why ?? "").slice(0, MAX_REASON_CHARS)}`,
    );
}

/**
 * Once a day, tells whoever runs this instance when most scans fail. Each scan
 * says so to its own owner; nobody was told that it was all of them, and an
 * empty house wallet went unnoticed for nineteen days in November 2026. The
 * mail goes to the account the house key belongs to, so there is no address to
 * set.
 */
export async function runDailyCheck(now = new Date()): Promise<void> {
  if (!emailSender() || !config().ANYAPI_HOUSE_API_KEY) {
    return;
  }
  const found = await failingScans(new Date(now.getTime() - DAY_MS));
  if (found.length === 0) {
    return;
  }
  const { email } = await houseClient().client.me();
  if (!email) {
    throw new Error(`Most scans fail, and the house account has no email to say so: ${found.join(" ")}`);
  }
  await sendEmail({
    to: email,
    subject: `${PRODUCT_NAME}: most scans are failing`,
    text: found.join("\n\n"),
    html: found.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
  });
}
