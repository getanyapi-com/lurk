"use server";

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { walletConnections } from "@/db/schema";
import { scanProjectsNow } from "@/jobs/enqueue";
import { kickScheduler } from "@/jobs/scheduler";
import type { ActionResult } from "@/lib/actionResult";
import { walletConnection, walletHasMoneyAgain } from "@/lib/anyapi";
import { requireLocalUser } from "@/lib/auth";
import { config } from "@/lib/config";
import { decryptSecret } from "@/lib/crypto";
import { revokeToken } from "@/lib/oauth";
import { WalletRefusedError } from "@/lib/walletTrouble";

/** Deletes the stored connection, telling AnyAPI to revoke it best effort. */
export async function disconnectWalletAction() {
  const user = await requireLocalUser();
  const row = await walletConnection(user.id);
  if (row) {
    await revokeToken(decryptSecret(row.refreshToken, config().APP_ENCRYPTION_KEY));
    await db().delete(walletConnections).where(eq(walletConnections.userId, user.id));
  }
  revalidatePath("/app/settings");
}

/** After adding funds: asks AnyAPI for the balance, which is free, and scans at once when there is one. */
export async function checkWalletAction(): Promise<ActionResult> {
  const user = await requireLocalUser();
  try {
    if (!(await walletHasMoneyAgain(user.id))) {
      return { error: "Your AnyAPI wallet is still empty." };
    }
  } catch (error) {
    return { error: error instanceof WalletRefusedError ? error.message : "AnyAPI did not answer. Try again." };
  }
  await scanProjectsNow(user.id);
  kickScheduler();
  revalidatePath("/app", "layout");
  return { error: null };
}
