import { db, adminAlertsTable, heldEmailsTable } from "@workspace/db";
import { and, eq, inArray, lt, ne, or, sql, isNull, count } from "drizzle-orm";
import { sendAdminEmail } from "./email";
import { getAppUrl } from "./appUrl";
import { getSetting } from "./settings";
import { logger } from "./logger";

export const ADMIN_ALERT_EMAIL = "it@mintprintworks.com";
/** While a problem persists, repeat the alert at most this often. */
const REPEAT_MS = 24 * 60 * 60 * 1000;
/** Default Printavo token expiry if none is saved in Settings. */
export const DEFAULT_PRINTAVO_TOKEN_EXPIRES = "2027-06-13";

export type AlertKind = "printavo_poll" | "rewards_scan" | "reminder_pass" | "biweekly_summary" | "email_delivery";

const LABELS: Record<AlertKind, string> = {
  printavo_poll: "Printavo order check",
  rewards_scan: "Rewards scan (Printavo paid invoices)",
  reminder_pass: "Mint Bucks reminder emails",
  biweekly_summary: "Biweekly summary email",
  email_delivery: "Automated email delivery",
};

export type AdminSender = (to: string, subject: string, html: string, key?: string) => Promise<boolean>;

/** Admin alerts are only emailed by the published app; dev shares the recipient but not the database. */
function alertsEnabled(): boolean {
  return process.env.NODE_ENV === "production";
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function wrap(title: string, body: string): string {
  const url = getAppUrl();
  return `<div style="font-family:Arial,sans-serif;color:#173326;max-width:640px">
    <h2>${esc(title)}</h2>${body}
    ${url ? `<p><a href="${url}/held-emails">Open Mint Bucks</a></p>` : ""}
    <p style="color:#777;font-size:12px">Automated admin alert from the Mint Bucks app.</p></div>`;
}

/**
 * Records a failure for `kind` and emails the admin when the problem first
 * starts, then at most once per 24 hours while it continues. The DB update is
 * the claim, so multiple instances never double-alert.
 */
export async function reportFailure(
  kind: AlertKind, error: string, sender: AdminSender = sendAdminEmail, now: Date = new Date(),
): Promise<void> {
  try {
    await db.insert(adminAlertsTable).values({ kind, status: "ok" }).onConflictDoNothing();
    const repeatBefore = new Date(now.getTime() - REPEAT_MS);
    const [claimed] = await db.update(adminAlertsTable)
      .set({
        status: "failing", lastError: error.slice(0, 2000), lastAlertedAt: now, updatedAt: now,
        firstFailedAt: sql`case when ${adminAlertsTable.status} = 'failing' then ${adminAlertsTable.firstFailedAt} else ${now} end`,
      })
      .where(and(eq(adminAlertsTable.kind, kind), or(
        ne(adminAlertsTable.status, "failing"),
        isNull(adminAlertsTable.lastAlertedAt),
        lt(adminAlertsTable.lastAlertedAt, repeatBefore),
      )))
      .returning();
    if (!claimed) {
      await db.update(adminAlertsTable).set({ lastError: error.slice(0, 2000), updatedAt: now })
        .where(eq(adminAlertsTable.kind, kind));
      return;
    }
    if (!alertsEnabled()) return;
    const since = claimed.firstFailedAt ?? now;
    const ongoing = since.getTime() < now.getTime() - 60_000;
    await sender(
      ADMIN_ALERT_EMAIL,
      `Mint Bucks alert: ${LABELS[kind]} ${ongoing ? "is still failing" : "failed"}`,
      wrap(`${LABELS[kind]} ${ongoing ? "is still failing" : "failed"}`,
        `<p>Failing since ${esc(since.toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" }))}.</p>
         <p><strong>Latest error:</strong><br>${esc(error)}</p>
         <p>Automated emails affected by this problem are held for review rather than sent late.</p>`),
    );
  } catch (err) {
    logger.error({ err, kind }, "Failed to record/send admin failure alert");
  }
}

/** Marks `kind` healthy; emails a recovery notice if it had been failing. */
export async function reportRecovery(kind: AlertKind, sender: AdminSender = sendAdminEmail, now: Date = new Date()): Promise<void> {
  try {
    const [recovered] = await db.update(adminAlertsTable)
      .set({ status: "ok", updatedAt: now })
      .where(and(eq(adminAlertsTable.kind, kind), eq(adminAlertsTable.status, "failing")))
      .returning();
    if (!recovered || !alertsEnabled()) return;
    const [{ held }] = await db.select({ held: count() }).from(heldEmailsTable)
      .where(inArray(heldEmailsTable.status, ["held"]));
    await sender(
      ADMIN_ALERT_EMAIL,
      `Mint Bucks resolved: ${LABELS[kind]} is working again`,
      wrap(`${LABELS[kind]} is working again`,
        `<p>${held} email${held === 1 ? " is" : "s are"} waiting in Held emails. Nothing held is sent unless staff choose “Send now”.</p>`),
    );
  } catch (err) {
    logger.error({ err, kind }, "Failed to record/send admin recovery alert");
  }
}

/** One email to the admin seven days before the saved Printavo token expiry date. */
export async function checkPrintavoTokenExpiry(sender: AdminSender = sendAdminEmail, now: Date = new Date()): Promise<void> {
  if (!alertsEnabled()) return;
  try {
    const saved = await getSetting("printavo_token_expires_at");
    const expires = /^\d{4}-\d{2}-\d{2}$/.test(saved ?? "") ? saved! : DEFAULT_PRINTAVO_TOKEN_EXPIRES;
    // 9 AM Eastern, seven days before expiry (13:00 or 14:00 UTC; 14:00 is safe for both).
    const notifyAt = new Date(Date.parse(`${expires}T14:00:00Z`) - 7 * 24 * 60 * 60 * 1000);
    if (now < notifyAt) return;
    const kind = `printavo_token_expiry:${expires}`;
    const [claimed] = await db.insert(adminAlertsTable)
      .values({ kind, status: "sent", lastAlertedAt: now, updatedAt: now })
      .onConflictDoNothing().returning();
    if (!claimed) return;
    const pretty = new Date(`${expires}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    const ok = await sender(
      ADMIN_ALERT_EMAIL,
      `Mint Bucks: Printavo API token expires ${pretty}`,
      wrap(`Printavo API token expires ${pretty}`,
        `<p>Create a new Printavo API token and save it in Mint Bucks Settings before ${esc(pretty)}, then update the expiration date there.</p>
         <p>If the token expires, order notifications and reward scans stop and affected emails are held.</p>`),
      `printavo-token-expiry:${expires}`,
    );
    if (!ok) await db.delete(adminAlertsTable).where(eq(adminAlertsTable.kind, kind));
  } catch (err) {
    logger.error({ err }, "Printavo token expiry check failed");
  }
}
