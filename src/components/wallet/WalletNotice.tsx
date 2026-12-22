import Link from "next/link";
import { Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { walletTroubleFor } from "@/lib/anyapi";
import { ANYAPI_BILLING_URL } from "@/lib/brand";
import { config } from "@/lib/config";
import { relativeAge } from "@/lib/format";
import { WALLET_TROUBLE } from "@/lib/walletTrouble";
import { CheckWallet } from "./CheckWallet";

/**
 * Why a connected wallet stopped paying, what happens to the scans meanwhile,
 * and the one thing that lifts it. Drawn as the first row of the pages scans
 * fill, and nothing at all while the wallet pays.
 */
export async function WalletNotice({ userId }: { userId: string }) {
  const held = await walletTroubleFor(userId);
  if (!held) {
    return null;
  }
  const { title, fix } = WALLET_TROUBLE[held.trouble];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-score-warm bg-surface px-4 py-3" role="status">
      <Wallet className="size-5 shrink-0 text-score-warm" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 basis-80 flex-col">
        <span style={{ fontWeight: 500 }}>{title}.</span>
        <span className="text-small text-fg-muted">
          It last refused a scan {relativeAge(held.since)}.{" "}
          {config().SELF_HOSTED ? "" : "Until it works again, your scans run on the free plan, once a day. "}
          {fix}
        </span>
      </div>
      {held.trouble === "balance" ? (
        <div className="flex flex-wrap items-center gap-2">
          <CheckWallet />
          <Button
            size="lg"
            nativeButton={false}
            render={
              <a href={ANYAPI_BILLING_URL} target="_blank" rel="noopener">
                Add funds
              </a>
            }
          />
        </div>
      ) : (
        <Button size="lg" nativeButton={false} render={<Link href="/connect">Connect again</Link>} />
      )}
    </div>
  );
}
