import { and, count, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs, projects, userActions, users, walletConnections } from "@/db/schema";
import { walletHasMoneyAgain, walletTroubleFor } from "@/lib/anyapi";
import { ANYAPI_BILLING_URL } from "@/lib/brand";
import { config } from "@/lib/config";
import { MINUTE_MS } from "@/lib/time";
import { WalletRefusedError, type WalletTrouble } from "@/lib/walletTrouble";
import { emailSender } from "./config";
import { brandRow, emailDocument } from "./digest";
import { sendEmail, type EmailMessage } from "./email";
import { EMAIL_COLORS as C, EMAIL_FONT, EMAIL_RADIUS, escapeHtml } from "./tokens";

/** Recorded once per person and problem, so nobody is mailed about the same one twice. */
const NOTICE_SENT = "wallet_notice_";

type Words = { subject: string; why: string; until: string; button: string; after?: string };

/** What each mail says, given what lurk scans for: the project's name, or "your projects". */
const WORDS: Record<WalletTrouble, (scanned: string) => Words> = {
  balance: (scanned) => ({
    subject: "Your AnyAPI wallet is empty, so lurk moved you to the free plan",
    why: `lurk can't scan for ${scanned} with your AnyAPI wallet any more, because it's empty.`,
    until: "Until you add funds",
    button: "Add funds",
    after:
      'Then press "I added funds" in lurk and it switches back at once. If you forget, lurk finds out by itself in a day or two.',
  }),
  limit: (scanned) => ({
    subject: "lurk used up the spending limit you set, so you're on the free plan",
    why: `When you connected your AnyAPI wallet you gave lurk a spending limit. It's used up, so lurk can't scan for ${scanned} with your wallet.`,
    until: "Until that changes",
    button: "Connect again with a higher limit",
    after: "If you set a monthly limit, lurk goes back to your wallet by itself when the new month starts.",
  }),
  reconnect: (scanned) => ({
    subject: "lurk lost the connection to your AnyAPI wallet",
    why: `AnyAPI no longer accepts lurk's connection to your wallet, so lurk can't scan for ${scanned} with it.`,
    until: "Until you connect it again",
    button: "Connect again",
  }),
};

const FOOTER = "You signed up for lurk with this address. This is the only mail you'll get about this.";

/** Whom the mail is about: their projects, and whether the free plan holds their scans until they visit. */
export type NoticeFacts = { to: string; projectNames: string[]; onHold: boolean };

/** The one mail about a wallet that refuses: why, what happens to the scans meanwhile, and the button that fixes it. */
export function renderWalletNotice(trouble: WalletTrouble, { to, projectNames, onHold }: NoticeFacts): EmailMessage {
  const appUrl = config().APP_URL;
  const { subject, why, until, button, after } = WORDS[trouble](
    projectNames.length === 1 ? projectNames[0] : "your projects",
  );
  const fixUrl = trouble === "balance" ? `${ANYAPI_BILLING_URL}&utm_medium=email` : `${appUrl}/connect`;
  const openUrl = `${appUrl}/app`;
  const opening = [
    "Hi,",
    why,
    `${until} you're on our free plan: one scan a day, and we pay for it. Your projects, leads and settings stay as they are.`,
  ];
  const hold = "Free scans pause when you haven't opened lurk for a while.";

  const style = (size: number, color: string) =>
    `font-family:${EMAIL_FONT};font-size:${size}px;line-height:1.55;color:${color}`;
  const paragraph = (html: string) => `<p style="margin:0 0 16px;${style(15, C.fg)}">${html}</p>`;
  const closing = [
    ...(after ? [escapeHtml(after)] : []),
    ...(onHold
      ? [`${escapeHtml(hold)} <a href="${escapeHtml(openUrl)}" style="color:${C.brand}">Open lurk</a> once and they start again.`]
      : []),
  ];
  const html = emailDocument(
    subject,
    `${brandRow(appUrl)}
<tr><td style="padding:28px 32px 4px">${opening.map((line) => paragraph(escapeHtml(line))).join("")}</td></tr>
<tr><td style="padding:4px 32px 24px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="border-radius:${EMAIL_RADIUS.control};background:${C.brand}">
<a href="${escapeHtml(fixUrl)}" style="display:inline-block;padding:13px 24px;${style(15, "#ffffff")};font-weight:500;text-decoration:none">${escapeHtml(button)}</a></td></tr></table></td></tr>
${closing.length > 0 ? `<tr><td style="padding:0 32px 12px">${closing.map(paragraph).join("")}</td></tr>` : ""}
<tr><td style="padding:16px 32px 24px;border-top:1px solid ${C.border};${style(12, C.fgMuted)}">${escapeHtml(FOOTER)}</td></tr>`,
  );
  const text = [
    ...opening,
    `${button}: ${fixUrl}`,
    ...(after ? [after] : []),
    ...(onHold ? [`${hold} Open lurk once and they start again: ${openUrl}`] : []),
    FOOTER,
  ].join("\n\n");
  return { to, subject, html, text };
}

/** Everyone whose wallet refuses and who has not been mailed about that problem. */
async function unheard(now: Date, only?: string[]) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return db()
    .select({ userId: users.id, email: users.email, trouble: walletConnections.trouble })
    .from(walletConnections)
    .innerJoin(users, eq(users.id, walletConnections.userId))
    .where(
      and(
        isNotNull(walletConnections.trouble),
        // A monthly limit starts over with the month (UTC), so one that refused
        // before it may pay again, and only a paid call would tell.
        or(ne(walletConnections.trouble, "limit"), gte(walletConnections.troubleAt, month)),
        sql`not exists (select 1 from ${userActions} ua where ua.user_id = ${users.id} and ua.action = ${NOTICE_SENT}::text || ${walletConnections.trouble})`,
        only ? inArray(users.id, only) : undefined,
      ),
    );
}

/** Whether the wallet still refuses for that reason, asked again right before the mail. */
async function stillRefuses(userId: string, trouble: WalletTrouble): Promise<boolean> {
  try {
    await walletHasMoneyAgain(userId);
  } catch (error) {
    if (!(error instanceof WalletRefusedError)) {
      throw error;
    }
  }
  return (await walletTroubleFor(userId))?.trouble === trouble;
}

/**
 * The queue takes a due scan within minutes. One that has waited longer is held
 * until its owner visits (jobs/runner.ts ATTENDED_KINDS).
 */
const HELD_AFTER_MS = 15 * MINUTE_MS;

async function factsOf(userId: string, to: string, now: Date): Promise<NoticeFacts> {
  const owned = await db()
    .select({ name: projects.name, waiting: count(jobs.id) })
    .from(projects)
    .leftJoin(
      jobs,
      and(
        eq(jobs.projectId, projects.id),
        eq(jobs.kind, "scan"),
        isNull(jobs.startedAt),
        isNull(jobs.finishedAt),
        lt(jobs.runAt, new Date(now.getTime() - HELD_AFTER_MS)),
      ),
    )
    .where(eq(projects.userId, userId))
    .groupBy(projects.id);
  return { to, projectNames: owned.map((project) => project.name), onHold: owned.some((project) => project.waiting > 0) };
}

/**
 * Tells each person whose wallet refuses why, once per problem. A wallet that
 * works again by then is put back in use instead. The mail is recorded before
 * it is sent, as an invite is (invite.ts): it says it is the only one about
 * this, so a lost one is the cheaper mistake. A self-hosted instance has no
 * free plan to tell anybody about.
 */
export async function sendWalletNotices(now = new Date(), only?: string[]): Promise<void> {
  if (config().SELF_HOSTED || !emailSender()) {
    return;
  }
  for (const { userId, email, trouble } of await unheard(now, only)) {
    try {
      if (!email || !trouble || !(await stillRefuses(userId, trouble))) {
        continue;
      }
      const mail = renderWalletNotice(trouble, await factsOf(userId, email, now));
      await db().insert(userActions).values({ userId, action: `${NOTICE_SENT}${trouble}`, at: now });
      await sendEmail(mail);
    } catch (error) {
      console.error(`Wallet notice to user ${userId} failed`, error);
    }
  }
}
