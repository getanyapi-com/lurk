import { and, asc, eq, gte, inArray, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs, projects, walletConnections } from "@/db/schema";
import { walletInUse } from "@/lib/anyapi";
import { config } from "@/lib/config";
import { utcDayStart } from "@/lib/time";
import { troubleSentence, WalletRefusedError } from "@/lib/walletTrouble";
import { enqueueOnce } from "./enqueue";
import { HEARTBEAT_MS, LEASE_MS } from "./lease";
import { handlerFor, nextRunAt, type Job } from "./registry";

/**
 * No other unfinished job of this project, in the same family, may hold a live
 * lease. X leads' jobs (kinds starting `x_`) are one family and every other
 * kind the other, so an X scan runs beside a Reddit setup or scan of the same
 * project instead of waiting minutes behind it, while two X jobs, or two
 * Reddit jobs, of one project still never overlap. With no `x_` job anywhere
 * the family test is true for every pair, which is exactly the old rule.
 * It compares with `left()` rather than LIKE, where `_` is a wildcard.
 */
function noSiblingRunning(leaseCutoff: Date) {
  return sql`not exists (
    select 1 from ${jobs} sibling
    where sibling.project_id = ${jobs.projectId}
      and sibling.finished_at is null
      and sibling.started_at is not null
      and sibling.started_at >= ${leaseCutoff.toISOString()}::timestamptz
      and (left(sibling.kind, 2) = 'x_') = (left(${jobs.kind}, 2) = 'x_')
  )`;
}

/**
 * The jobs somebody is watching: the setup of a project made a moment ago and
 * the sweep it books. Whoever signed up is looking at a board that says
 * "Starting", so these are claimed before anything routine and are not made to
 * wait for one of the routine workers to come free.
 */
export const WATCHED_KINDS = ["discovery_initial", "backfill"];

/**
 * The routine kinds that only run for a project somebody is paying attention
 * to. Each one keeps booking its successor as before; a project nobody attends
 * simply leaves that successor due and unclaimed, so the next visit runs it at
 * once and nothing is spent in between. A new project's setup and sweep, the
 * one-off profile reading, and the instance-wide jobs are not held.
 */
export const ATTENDED_KINDS = [
  "scan",
  "competitor_scan",
  "seo_refresh",
  "discovery_refresh",
  "insights",
  "rescore",
  "x_scan",
];

/** How long one visit, or one API call, keeps a project's routine jobs running. */
export const ATTENDED_FOR_MS = 24 * 60 * 60 * 1000;

/**
 * How long a free-tier project with an alert channel keeps running routine jobs
 * without a visit or API call. Connected-wallet projects (which pay their own
 * AnyAPI calls) and self-hosted instances run unattended alerts indefinitely;
 * abandoned free signups stop burning the house key after two weeks. A wallet
 * that refuses to pay counts as none, apart from its one try a day. One job
 * makes that try while its owner's others wait: claimed beside it, they would
 * find the wallet refused by the time they pay, and run on the house's.
 */
export const ALERT_ATTENDED_FOR_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * A project is attended when its owner opened the app or called the API inside
 * the 24h window, or when it has an alert channel and is either self-hosted,
 * wallet-funded, or visited within ALERT_ATTENDED_FOR_MS.
 */
function attendedOrUnheld(now: Date, leaseCutoff: Date) {
  const since = new Date(now.getTime() - ATTENDED_FOR_MS).toISOString();
  const alertSince = new Date(now.getTime() - ALERT_ATTENDED_FOR_MS).toISOString();
  const selfHosted = config().SELF_HOSTED;
  return sql`(
    ${notInArray(jobs.kind, ATTENDED_KINDS)}
    or ${jobs.projectId} is null
    or exists (
      select 1 from projects p join users u on u.id = p.user_id
      where p.id = ${jobs.projectId}
        and (
          u.last_seen_at >= ${since}::timestamptz
          or exists (
            select 1 from api_keys k
            where k.user_id = u.id and k.last_used_at >= ${since}::timestamptz
          )
          or (
            exists (select 1 from alerts a where a.project_id = p.id)
            and (
              ${selfHosted}
              or exists (
                select 1 from wallet_connections
                where wallet_connections.user_id = u.id and ${walletInUse(now)}
                  and (wallet_connections.trouble_at is null or not exists (
                    select 1 from jobs trying join projects theirs on theirs.id = trying.project_id
                    where theirs.user_id = u.id and trying.finished_at is null
                      and trying.started_at >= ${leaseCutoff.toISOString()}::timestamptz
                  ))
              )
              or u.last_seen_at >= ${alertSince}::timestamptz
              or exists (
                select 1 from api_keys k
                where k.user_id = u.id and k.last_used_at >= ${alertSince}::timestamptz
              )
            )
          )
        )
    )
  )`;
}

/**
 * Takes one due job, a watched one first. The scheduler asks for only one sort
 * when the other has no room left to run. The UPDATE ... RETURNING is the claim: a second worker
 * running the same statement sees a live lease and gets no row. A job whose
 * lease has expired is claimable again, which is how a crash recovers. The
 * sibling check is the per-project exclusion: two jobs of one project never run
 * at once, so an unlimited user cannot occupy every worker with one project.
 * Claims are issued one at a time by the scheduler, so the check cannot be read
 * by two workers before either of them has written its own lease.
 */
export async function claimNextJob(
  now = new Date(),
  only?: "watched" | "routine",
): Promise<Job | null> {
  const leaseCutoff = new Date(now.getTime() - LEASE_MS);
  const candidate = db()
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        isNull(jobs.finishedAt),
        lte(jobs.runAt, now),
        or(isNull(jobs.startedAt), lt(jobs.startedAt, leaseCutoff)),
        noSiblingRunning(leaseCutoff),
        attendedOrUnheld(now, leaseCutoff),
        only === "watched" ? inArray(jobs.kind, WATCHED_KINDS) : undefined,
        only === "routine" ? notInArray(jobs.kind, WATCHED_KINDS) : undefined,
      ),
    )
    .orderBy(sql`${inArray(jobs.kind, WATCHED_KINDS)} desc`, asc(jobs.runAt))
    .limit(1)
    .for("update", { skipLocked: true });
  const claimed = await db()
    .update(jobs)
    .set({ startedAt: now, finishedAt: null, error: null })
    .where(inArray(jobs.id, candidate))
    .returning();
  return claimed[0] ?? null;
}

/** What a driver puts under its own error: the database's own complaint. */
type Cause = { message?: unknown; code?: unknown; detail?: unknown; cause?: unknown };

/**
 * A NUL character reaches here inside a driver's own complaint, because the
 * model output that failed the write is quoted back in it. Postgres refuses a
 * NUL in text too, so leaving one in would fail the write of the failure and
 * leave the job with no reason at all.
 */
function withoutNul(text: string): string {
  return text.replaceAll("\u0000", "");
}

/** One piece of an error, on one line, or nothing when there is no text. */
function line(value: unknown, label = ""): string | null {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text === "" ? null : `${label}${text}`;
}

/**
 * What a person reading the job should see: the message, never a stack. A
 * failed statement arrives wrapped, and the wrapper's message is the SQL it
 * tried, so every cause under it is kept too. Postgres names the rule that
 * rejected the write in the cause's own message, code and detail, and without
 * them a failed insert says only which table it was writing to.
 */
export function reasonFor(error: unknown): string {
  if (!(error instanceof Error)) {
    return withoutNul(String(error));
  }
  const parts = [line(error.message)];
  const seen = new Set<unknown>([error]);
  let cause: unknown = (error as Cause).cause;
  while (typeof cause === "object" && cause !== null && !seen.has(cause)) {
    seen.add(cause);
    const { message, code, detail } = cause as Cause;
    parts.push(line(message), line(code, "code "), line(detail, "detail "));
    cause = (cause as Cause).cause;
  }
  const said = new Set<string>();
  for (const part of parts) {
    if (part !== null) {
      said.add(part);
    }
  }
  return withoutNul([...said].join("; "));
}

/**
 * Codes that say the database could not be reached or had no room, not that
 * the work was wrong: Postgres's connection classes and the driver's own. The
 * same job run a minute later would likely succeed.
 */
const TRANSIENT_CODES = new Set([
  "53300", // too many connections
  "57P01", // admin shutdown, as a failover or restart does
  "57P02",
  "57P03", // cannot connect now
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
]);

/** Whether anything in the error's chain is a connection failure rather than a real one. */
export function isTransient(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const { code } = current as Cause;
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) {
      return true;
    }
    current = (current as Cause).cause;
  }
  return false;
}

/** How long a job that hit a connection failure waits before it is claimable again. */
export const TRANSIENT_RETRY_MS = 60_000;

/**
 * The lease this worker holds, which is the started_at stamp it last wrote.
 * Every write conditions on that stamp, so a worker whose lease was taken back
 * writes nothing: the reclaiming worker's own stamp no longer matches.
 */
type Lease = { stamp: Date | null };

function heldBy(job: Job, lease: Lease) {
  return and(
    eq(jobs.id, job.id),
    lease.stamp ? eq(jobs.startedAt, lease.stamp) : isNull(jobs.startedAt),
  );
}

/** Re-stamps the lease. False means another worker already took the job. */
async function renewLease(job: Job, lease: Lease, now = new Date()): Promise<boolean> {
  const renewed = await db()
    .update(jobs)
    .set({ startedAt: now })
    .where(heldBy(job, lease))
    .returning({ id: jobs.id });
  if (renewed.length === 0) {
    return false;
  }
  lease.stamp = now;
  return true;
}

/**
 * Keeps a running job's lease alive until it is stopped. A timer that stops
 * with the process is exactly the signal the queue wants: silence means the
 * worker is gone, and the job is claimable again after LEASE_MS.
 */
function startHeartbeat(job: Job): { lease: Lease; stop: () => void } {
  const lease: Lease = { stamp: job.startedAt };
  const timer = setInterval(() => {
    void renewLease(job, lease).then((held) => {
      if (!held) {
        clearInterval(timer);
      }
    });
  }, HEARTBEAT_MS);
  timer.unref?.();
  return { lease, stop: () => clearInterval(timer) };
}

/** Writes the end of the job, unless this worker no longer holds its lease. */
async function finish(job: Job, lease: Lease, error: string | null): Promise<boolean> {
  const written = await db()
    .update(jobs)
    .set({ finishedAt: new Date(), error })
    .where(heldBy(job, lease))
    .returning({ id: jobs.id });
  return written.length > 0;
}

/**
 * Hands a job back to the queue unfinished, to run again shortly. The reason
 * stays on the row for whoever reads it, and the claim clears it. If this
 * write fails too, the lease simply runs out and the job is claimed again.
 */
async function release(
  job: Job,
  lease: Lease,
  error: string,
  runAt = new Date(Date.now() + TRANSIENT_RETRY_MS),
): Promise<void> {
  await db()
    .update(jobs)
    .set({ startedAt: null, runAt, error })
    .where(heldBy(job, lease))
    .catch(() => undefined);
}

/**
 * Why a scan has to wait: the project has had today's, and its owner is on the
 * free plan only because their wallet refuses to pay. Connecting a wallet makes
 * every project's scan due at once, so without this an empty one would buy a
 * free scan of each project every time it is connected.
 */
async function scannedToday(job: Job): Promise<string | null> {
  if (job.kind !== "scan" || !job.projectId || config().SELF_HOSTED) {
    return null;
  }
  const now = new Date();
  const [held] = await db()
    .select({ trouble: walletConnections.trouble })
    .from(projects)
    .innerJoin(walletConnections, eq(walletConnections.userId, projects.userId))
    .innerJoin(
      jobs,
      and(eq(jobs.projectId, projects.id), eq(jobs.kind, "scan"), gte(jobs.finishedAt, utcDayStart(now))),
    )
    .where(and(eq(projects.id, job.projectId), sql`not ${walletInUse(now)}`))
    .limit(1);
  return held?.trouble ? troubleSentence(held.trouble) : null;
}

/**
 * Puts a recurring kind back on the queue after it failed, so one transient
 * error cannot end a project's schedule. It only queues when nothing of that
 * kind is already waiting, so a scan the user asked for keeps its own time.
 */
async function requeueRecurring(job: Job): Promise<void> {
  const runAt = await nextRunAt(job);
  if (runAt) {
    await enqueueOnce(job.kind, runAt, job.projectId);
  }
}

/**
 * Runs one already claimed job to its end, failure included, holding its lease
 * open for as long as the handler runs. A job that lost its lease while it ran
 * writes no result and queues no successor: the worker that took it over owns
 * both, so one long scan can never be finished twice.
 */
export async function runClaimedJob(job: Job): Promise<void> {
  const { lease, stop } = startHeartbeat(job);
  try {
    const handler = handlerFor(job.kind);
    if (!handler) {
      throw new Error(`No handler registered for job kind ${job.kind}`);
    }
    const hadToday = await scannedToday(job);
    if (hadToday) {
      await release(job, lease, hadToday, (await nextRunAt(job)) ?? undefined);
      return;
    }
    await handler(job);
    await finish(job, lease, null);
  } catch (error) {
    // A setup that died because the database was full would otherwise stop for
    // good and show the person a query; it runs again once there is room.
    if (isTransient(error)) {
      await release(job, lease, reasonFor(error));
      return;
    }
    // The refusal is on record, so the owner is on the free plan from here: the
    // same job goes back to the queue, which runs it on that plan or holds it
    // until somebody visits.
    if (error instanceof WalletRefusedError) {
      await release(job, lease, reasonFor(error), new Date());
      return;
    }
    if (await finish(job, lease, reasonFor(error))) {
      await requeueRecurring(job);
    }
  } finally {
    stop();
  }
}
