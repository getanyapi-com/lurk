import { AsyncLocalStorage } from "node:async_hooks";
import { AnyAPI } from "@getanyapi/sdk";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { walletConnections } from "@/db/schema";
import { config } from "./config";
import { decryptSecret, encryptSecret } from "./crypto";
import { refreshTokens } from "./oauth";
import type { TierName } from "./tiers";
import { troubleSentence, WalletRefusedError, walletTroubleOf, type WalletTrouble } from "./walletTrouble";

/** Who pays for a call: the operator's house key, or one user's AnyAPI wallet. */
export type Funding = "house" | `wallet:${string}`;

/** One SDK call and the request id the gateway put on that call's response. */
export type FundedCall<T> = { result: T; requestId: string | null };

/**
 * The gateway returns its request id on the `x-anyapi-request-id` response
 * header only; the SDK's run envelope carries no such field. Wrapping fetch is
 * the one seam that sees the header, so the ledger can name the request. Every
 * call has to be wrapped in `call`, which is what gives it its own id: a
 * response without the header reports null rather than the previous call's id.
 */
export type FundedClient = {
  client: AnyAPI;
  funding: Funding;
  call: <T>(fn: () => Promise<T>) => Promise<FundedCall<T>>;
};

const REQUEST_ID_HEADER = "x-anyapi-request-id";

/** The box belonging to the `call` this response is being fetched inside. */
type RequestIdBox = { requestId: string | null };

const requestIdScope = new AsyncLocalStorage<RequestIdBox>();

/** Runs one call in its own scope, so it can only report its own request id. */
export async function withRequestId<T>(fn: () => Promise<T>): Promise<FundedCall<T>> {
  const box: RequestIdBox = { requestId: null };
  const result = await requestIdScope.run(box, fn);
  return { result, requestId: box.requestId };
}

/** Files what this response said, including saying nothing, into its call. */
export function captureRequestId(response: Response): void {
  const box = requestIdScope.getStore();
  if (box) {
    box.requestId = response.headers.get(REQUEST_ID_HEADER);
  }
}

/** The endpoint a gateway request runs, such as `twitter.search`, or null when it runs none. */
function runSlug(url: string): string | null {
  const slug = /\/v1\/run\/([^/?#]+)/.exec(url)?.[1];
  return slug ? decodeURIComponent(slug) : null;
}

/** Raised before the request is sent, so nothing is bought. */
export class SeoEndpointRefusedError extends Error {
  constructor(slug: string) {
    super(`lurk never buys AnyAPI's seo endpoints, and something asked for ${slug}.`);
    this.name = "SeoEndpointRefusedError";
  }
}

/**
 * lurk does not buy AnyAPI's `seo.*` endpoints, under any circumstance. One
 * `seo.search_volume` call was $0.108, more than half of what a whole first
 * sweep costs. Nothing calls them today; this is what keeps it that way, at the
 * one seam every request to the gateway goes through.
 */
export function refuseSeoEndpoint(url: string): void {
  const slug = runSlug(url);
  if (slug?.toLowerCase().startsWith("seo.")) {
    throw new SeoEndpointRefusedError(slug);
  }
}

/**
 * The most one call to each capped AnyAPI endpoint may cost, in USD.
 * - twitter.*: twitter.search fails over from its cheap lane to one at up to
 *   $0.0154; `max_cost_usd` makes the gateway refuse dearer routes at $0.
 * - google.search: caps at $0.0006 so searches use the $0.00044-$0.00049
 *   lanes and never fail over to $0.0009 (Meerkat) or $0.002 (Badger).
 */
const PRICE_CAPS: Record<string, string> = {
  "twitter.search": "0.001",
  "twitter.tweet": "0.0005",
  "twitter.profile": "0.0005",
  "google.search": "0.0006",
};

/** The same request with a price cap when it targets a capped SKU; anything else is returned untouched. */
export function withXPriceCap(input: RequestInfo | URL): RequestInfo | URL {
  const url = input instanceof Request ? input.url : String(input);
  const slug = runSlug(url);
  const cap = slug ? PRICE_CAPS[slug] : undefined;
  if (!cap) {
    return input;
  }
  const capped = new URL(url);
  capped.searchParams.set("max_cost_usd", cap);
  return input instanceof Request ? new Request(capped, input) : capped.toString();
}

function clientCapturingRequestId(apiKey: string, baseUrl: string) {
  const client = new AnyAPI({
    apiKey,
    baseUrl,
    fetch: async (original, init) => {
      refuseSeoEndpoint(original instanceof Request ? original.url : String(original));
      const input = withXPriceCap(original);
      const response = await fetch(input, init);
      captureRequestId(response);
      return response;
    },
  });
  return { client, call: withRequestId };
}

const EXPIRY_SKEW_MS = 60_000;

export async function walletConnection(userId: string) {
  const rows = await db()
    .select()
    .from(walletConnections)
    .where(eq(walletConnections.userId, userId));
  return rows[0] ?? null;
}

/**
 * How long a wallet that refused is left alone. A free scan runs once a day at
 * a fixed hour, so an hour short of a day gives each day's scan one try, which
 * costs nothing while the wallet still refuses.
 */
export const WALLET_RETRY_MS = 23 * 60 * 60 * 1000;

/** A wallet that jobs spend from: one that pays, or one that refused long enough ago to be tried again. */
export function walletInUse(now = new Date()) {
  return or(
    isNull(walletConnections.troubleAt),
    lt(walletConnections.troubleAt, new Date(now.getTime() - WALLET_RETRY_MS)),
  );
}

/**
 * Which tier a user is on, which is only whether they have a wallet in use:
 * while it refuses to pay they are on the free plan, like anyone without one.
 * It asks for that and nothing else, so the tokens never leave the database for
 * a question that does not need them. It lives here rather than in tier.ts
 * because settings needs it too, and tier.ts already imports settings.
 */
export async function tierNameFor(userId: string): Promise<TierName> {
  const rows = await db()
    .select({ one: sql`1` })
    .from(walletConnections)
    .where(and(eq(walletConnections.userId, userId), walletInUse()))
    .limit(1);
  return rows.length > 0 ? "connected" : "free";
}

/** Why this user's wallet does not pay, for the screens that say so; null while it does. */
export async function walletTroubleFor(userId: string): Promise<{ trouble: WalletTrouble; since: Date } | null> {
  const [row] = await db()
    .select({ trouble: walletConnections.trouble, since: walletConnections.troubleAt })
    .from(walletConnections)
    .where(eq(walletConnections.userId, userId));
  return row?.trouble && row.since ? { trouble: row.trouble, since: row.since } : null;
}

type WalletRow = typeof walletConnections.$inferSelect;

/**
 * Writes down whether this connection pays. Only this one: a job that started
 * before its owner connected again holds a connection AnyAPI has since ended,
 * and what it is told says nothing about the new one.
 */
async function setTrouble(row: WalletRow, trouble: WalletTrouble | null): Promise<void> {
  await db()
    .update(walletConnections)
    .set({ trouble, troubleAt: trouble ? new Date() : null })
    .where(
      and(
        eq(walletConnections.userId, row.userId),
        lt(walletConnections.connectedAt, new Date(row.connectedAt.getTime() + 1)),
      ),
    );
}

/**
 * Runs one piece of work on a user's wallet. A refusal to pay is written down
 * and thrown as WalletRefusedError, whatever shape it came in; anything else
 * that fails is thrown as it was.
 */
async function onWallet<T>(row: WalletRow, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const trouble = walletTroubleOf(error);
    if (!trouble) {
      throw error;
    }
    await setTrouble(row, trouble);
    throw new WalletRefusedError(trouble);
  }
}

function freshAccessToken(row: WalletRow, key: string): string | null {
  const fresh =
    row.accessToken &&
    row.accessTokenExpiresAt &&
    row.accessTokenExpiresAt.getTime() - EXPIRY_SKEW_MS > Date.now();
  return fresh && row.accessToken ? decryptSecret(row.accessToken, key) : null;
}

const REFRESH_AGAIN_MS = 1000;

/** AnyAPI answers a refresh it could not look up just as it answers one it refuses, so a refusal is asked about twice. */
async function refreshAskingTwice(refreshToken: string) {
  try {
    return await refreshTokens(refreshToken);
  } catch (error) {
    if (!walletTroubleOf(error)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, REFRESH_AGAIN_MS));
    return refreshTokens(refreshToken);
  }
}

/**
 * AnyAPI rotates the refresh token on every use and treats a second use of an
 * old one as theft, revoking the connection. Two jobs for one user that both
 * find the access token expired must therefore not both refresh: the row is
 * locked for the exchange, and whoever waited reads what the first one stored.
 */
async function walletAccessToken(row: WalletRow): Promise<string | null> {
  const { userId } = row;
  const key = config().APP_ENCRYPTION_KEY;
  const held = freshAccessToken(row, key);
  if (held) {
    return held;
  }
  return db().transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(walletConnections)
      .where(eq(walletConnections.userId, userId))
      .for("update");
    if (!locked) {
      return null;
    }
    const stored = freshAccessToken(locked, key);
    if (stored) {
      return stored;
    }
    const tokens = await refreshAskingTwice(decryptSecret(locked.refreshToken, key));
    await tx
      .update(walletConnections)
      .set({
        refreshToken: encryptSecret(tokens.refresh_token, key),
        accessToken: encryptSecret(tokens.access_token, key),
        accessTokenExpiresAt: new Date(Date.now() + tokens.expires_in * 1000),
        scope: tokens.scope,
      })
      .where(eq(walletConnections.userId, userId));
    return tokens.access_token;
  });
}

/** Store a freshly issued token pair for a user, encrypting both secrets. */
export async function saveWalletTokens(
  userId: string,
  tokens: { access_token: string; refresh_token: string; expires_in: number; scope: string },
) {
  const key = config().APP_ENCRYPTION_KEY;
  const values = {
    userId,
    refreshToken: encryptSecret(tokens.refresh_token, key),
    accessToken: encryptSecret(tokens.access_token, key),
    accessTokenExpiresAt: new Date(Date.now() + tokens.expires_in * 1000),
    scope: tokens.scope,
    trouble: null,
    troubleAt: null,
    connectedAt: new Date(),
  };
  await db()
    .insert(walletConnections)
    .values(values)
    .onConflictDoUpdate({ target: walletConnections.userId, set: values });
}

/** A client on this wallet. Its first answer after a refusal says the wallet pays again. */
async function walletClient(row: WalletRow): Promise<FundedClient | null> {
  const token = await onWallet(row, () => walletAccessToken(row));
  if (!token) {
    return null;
  }
  const { client, call } = clientCapturingRequestId(token, config().ANYAPI_BASE_URL);
  let troubled = row.trouble !== null;
  return {
    client,
    funding: `wallet:${row.userId}`,
    call: (fn) =>
      onWallet(row, async () => {
        const answered = await call(fn);
        if (troubled) {
          troubled = false;
          await setTrouble(row, null);
        }
        return answered;
      }),
  };
}

/**
 * An SDK client for this user: their wallet when one is in use, the house key
 * otherwise. `funding` is what a scan writes into search_runs.funded_by.
 */
export async function clientForUser(userId: string): Promise<FundedClient> {
  const [inUse] = await db()
    .select()
    .from(walletConnections)
    .where(and(eq(walletConnections.userId, userId), walletInUse()));
  const wallet = inUse ? await walletClient(inUse) : null;
  if (wallet) {
    return wallet;
  }
  if (!config().ANYAPI_HOUSE_API_KEY) {
    // A self-hosted instance may have no free plan to fall back on.
    const held = await walletTroubleFor(userId);
    throw new Error(
      held ? troubleSentence(held.trouble) : "No wallet connected and ANYAPI_HOUSE_API_KEY is not set",
    );
  }
  return houseClient();
}

/**
 * One paid read outside a job: on the user's wallet, and on the free plan when
 * the wallet refuses. A job gets the same from the queue (see runClaimedJob).
 */
export async function withClientForUser<T>(
  userId: string,
  read: (funded: FundedClient) => Promise<T>,
): Promise<T> {
  try {
    return await read(await clientForUser(userId));
  } catch (error) {
    if (!(error instanceof WalletRefusedError)) {
      throw error;
    }
    return read(await clientForUser(userId));
  }
}

/** Less than this does not pay for one scan, so the wallet still counts as empty. */
const ONE_SCAN_USD = 0.01;

/**
 * Asks AnyAPI, for free, whether a wallet that refused takes lurk's calls and
 * has money, so a person who just put it right does not wait for tomorrow's
 * scan to find out, and is not mailed about trouble that is over.
 */
export async function walletHasMoneyAgain(userId: string): Promise<boolean> {
  const row = await walletConnection(userId);
  // A balance says nothing about a limit that is used up.
  const wallet = row?.trouble && row.trouble !== "limit" ? await walletClient(row) : null;
  if (!row || !wallet) {
    return false;
  }
  const { usd } = await onWallet(row, () => wallet.client.balance());
  if (usd < ONE_SCAN_USD) {
    if (row.trouble !== "balance") {
      // The connection works after all, and what it reaches is an empty wallet.
      await setTrouble(row, "balance");
    }
    return false;
  }
  await setTrouble(row, null);
  return true;
}

/** The house key's client, for work we owe a user rather than work they asked for. */
export function houseClient(): FundedClient {
  const { ANYAPI_BASE_URL, ANYAPI_HOUSE_API_KEY } = config();
  if (!ANYAPI_HOUSE_API_KEY) {
    throw new Error("ANYAPI_HOUSE_API_KEY is not set");
  }
  return {
    ...clientCapturingRequestId(ANYAPI_HOUSE_API_KEY, ANYAPI_BASE_URL),
    funding: "house",
  };
}
