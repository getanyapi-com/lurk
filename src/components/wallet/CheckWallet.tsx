"use client";

import { useState, useTransition } from "react";
import { checkWalletAction } from "@/app/app/settings/actions";
import { Button } from "@/components/ui/button";
import { errorFrom } from "@/lib/actionError";

/** For a person back from adding funds: checks the balance now and scans at once, not tomorrow. */
export function CheckWallet() {
  const [error, setError] = useState<string | null>(null);
  const [checking, start] = useTransition();
  return (
    <>
      {error ? <span className="text-small text-destructive">{error}</span> : null}
      <Button
        variant="outline"
        size="lg"
        disabled={checking}
        onClick={() => start(async () => setError(await errorFrom(checkWalletAction)))}
      >
        {checking ? "Checking" : "I added funds"}
      </Button>
    </>
  );
}
