import { AnyAPIError } from "@getanyapi/sdk";

/** Why a connected AnyAPI wallet will not pay, which only its owner can put right. */
export type WalletTrouble = "balance" | "limit" | "reconnect";

/** The token endpoint said no. A 400 or 401 on a refresh means AnyAPI no longer knows the connection. */
export class TokenRequestError extends Error {
  constructor(readonly status: number) {
    super(`AnyAPI token request failed with status ${status}`);
    this.name = "TokenRequestError";
  }
}

/** What each trouble is and what lifts it, in the words every screen uses. */
export const WALLET_TROUBLE: Record<WalletTrouble, { title: string; fix: string }> = {
  balance: {
    title: "Your AnyAPI wallet is empty",
    fix: "Add funds and lurk scans on it again.",
  },
  limit: {
    title: "lurk has used up the spending limit you set in AnyAPI",
    fix: "Connect again with a higher limit, or wait until the limit resets.",
  },
  reconnect: {
    title: "AnyAPI no longer accepts lurk's connection to your wallet",
    fix: "Connect it again and lurk scans on it as before.",
  },
};

/** The trouble and its fix as one line, for a job's own record. */
export function troubleSentence(trouble: WalletTrouble): string {
  return `${WALLET_TROUBLE[trouble].title}. ${WALLET_TROUBLE[trouble].fix}`;
}

/**
 * A wallet that refused to pay. It stops the whole job, because every later
 * call would be refused the same way: a job that carried on read nothing and
 * called itself finished.
 */
export class WalletRefusedError extends Error {
  constructor(readonly trouble: WalletTrouble) {
    super(troubleSentence(trouble));
    this.name = "WalletRefusedError";
  }
}

/**
 * What a failed call says about the wallet, or null when it says nothing: an
 * outage, a bad query, or an access token that ran out while a long job held
 * it, which the next job refreshes. Of the 401s only a revoked token counts:
 * AnyAPI also answers 401 when it could not look a token up, and a connection
 * that is really gone fails its next refresh within the hour.
 */
export function walletTroubleOf(error: unknown): WalletTrouble | null {
  if (error instanceof TokenRequestError) {
    return error.status === 400 || error.status === 401 ? "reconnect" : null;
  }
  if (!(error instanceof AnyAPIError)) {
    return null;
  }
  if (error.status === 402) {
    return error.code === "grant_cap_exceeded" ? "limit" : "balance";
  }
  return error.code === "token_revoked" ? "reconnect" : null;
}

/** For a catch that carries on without one call: a wallet that refuses is not one lost call. */
export function rethrowRefusal(error: unknown): void {
  if (error instanceof WalletRefusedError) {
    throw error;
  }
}
