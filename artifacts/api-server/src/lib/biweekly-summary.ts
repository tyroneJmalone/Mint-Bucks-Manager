import { db, biweeklyReportSendsTable, creditsTable, customersTable, redemptionsTable } from "@workspace/db";
import { and, eq, gte, inArray, gt, lt, or, sql } from "drizzle-orm";
import { sendBiweeklySummaryEmail } from "./email";
import { logger } from "./logger";
import { reportFailure, reportRecovery } from "./adminAlerts";

const ZONE = "America/New_York";
const ANCHOR = "2026-09-28";
const DAY = 86_400_000;
const MIN_PENDING_AGE = 30 * 60_000;
// Resend idempotency keys last 24h. Never auto-retry an ambiguous older send.
const MAX_PENDING_AGE = 23 * 60 * 60_000;
const localParts = new Intl.DateTimeFormat("en-US", {
  timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", hourCycle: "h23",
});

function dateMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function dayAt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function nyParts(instant: Date): { day: string; hour: number } {
  const parts = Object.fromEntries(localParts.formatToParts(instant).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** Converts a calendar date/time in New York to UTC without assuming a fixed DST offset. */
export function newYorkInstant(day: string, hour: number): Date {
  const utcDay = dateMs(day);
  for (let h = 0; h < 24; h++) {
    const candidate = new Date(utcDay + h * 3_600_000);
    const local = nyParts(candidate);
    if (local.day === day && local.hour === hour) return candidate;
  }
  throw new Error(`No New York local time ${day} ${hour}:00`);
}

export interface SummaryPeriod {
  startDay: string;
  endDay: string;
  start: Date;
  end: Date;
  due: Date;
}

/** Most recent due period only; skipped periods never trigger a backlog flood. */
export function latestDueSummary(now: Date): SummaryPeriod | null {
  const localDay = nyParts(now).day;
  const elapsedDays = Math.floor((dateMs(localDay) - dateMs(ANCHOR)) / DAY);
  if (elapsedDays < 0) return null;
  let endDay = dayAt(dateMs(ANCHOR) + Math.floor(elapsedDays / 14) * 14 * DAY);
  let due = newYorkInstant(endDay, 8);
  if (now < due) {
    if (endDay === ANCHOR) return null;
    endDay = dayAt(dateMs(endDay) - 14 * DAY);
    due = newYorkInstant(endDay, 8);
  }
  const startDay = dayAt(dateMs(endDay) - 14 * DAY);
  return { startDay, endDay, start: newYorkInstant(startDay, 0), end: newYorkInstant(endDay, 0), due };
}

export interface SummaryData {
  issuedCount: number;
  issuedCents: number;
  redeemedCount: number;
  redeemedCents: number;
  outstandingCount: number;
  outstandingCents: number;
  clients: { name: string; company: string | null; count: number; cents: number; nearestExpiration: Date | null }[];
}

function cents(amount: string | number): number {
  return Math.round(Number(amount) * 100);
}

/** All four totals and the client list are read from a consistent DB snapshot. */
export async function loadSummary(period: SummaryPeriod, asOf: Date): Promise<SummaryData> {
  return db.transaction(async tx => {
    const [issued] = await tx.select({
      count: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${creditsTable.amount}), 0)`,
    }).from(creditsTable).where(and(
      gte(creditsTable.issuedAt, period.start), lt(creditsTable.issuedAt, period.end),
      // Issuance is historical; include credits that were later spent, expired or voided.
    ));
    const [redeemed] = await tx.select({
      count: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${redemptionsTable.amountApplied}), 0)`,
    }).from(redemptionsTable).where(and(
      gte(redemptionsTable.redeemedAt, period.start), lt(redemptionsTable.redeemedAt, period.end),
    ));
    const clients = await tx.select({
      name: customersTable.name,
      company: customersTable.companyName,
      count: sql<number>`count(${creditsTable.id})::int`,
      amount: sql<string>`sum(${creditsTable.amountRemaining})`,
      nearestExpiration: sql<string | null>`min(${creditsTable.expiresAt})`,
    }).from(creditsTable)
      .innerJoin(customersTable, eq(customersTable.id, creditsTable.customerId))
      .where(and(
        inArray(creditsTable.status, ["active", "partially_redeemed"]),
        gt(creditsTable.amountRemaining, "0"),
        or(sql`${creditsTable.expiresAt} IS NULL`, gt(creditsTable.expiresAt, asOf)),
      ))
      .groupBy(customersTable.id, customersTable.name, customersTable.companyName)
      .orderBy(customersTable.name, customersTable.id);
    const rows = clients.map(c => ({
      name: c.name, company: c.company, count: c.count, cents: cents(c.amount),
      nearestExpiration: c.nearestExpiration ? new Date(c.nearestExpiration) : null,
    }));
    return {
      issuedCount: issued.count, issuedCents: cents(issued.amount),
      redeemedCount: redeemed.count, redeemedCents: cents(redeemed.amount),
      outstandingCount: rows.reduce((n, c) => n + c.count, 0),
      outstandingCents: rows.reduce((n, c) => n + c.cents, 0),
      clients: rows,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

const usd = (amount: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD",
}).format(amount / 100);

export function renderSummary(period: SummaryPeriod, data: SummaryData, asOf: Date): string {
  const clients = data.clients.map(c => `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.company ?? "—")}</td><td>${c.count}</td><td>${usd(c.cents)}</td><td>${c.nearestExpiration ? c.nearestExpiration.toLocaleDateString("en-US", { timeZone: ZONE, year: "numeric", month: "short", day: "numeric" }) : "No expiration"}</td></tr>`).join("");
  return `<div style="font-family:Arial,sans-serif;color:#173326;max-width:720px">
    <h1>Mint Bucks biweekly summary</h1>
    <p>Previous 14 New York calendar days: <strong>${period.startDay} through ${dayAt(dateMs(period.endDay) - DAY)}</strong> (start inclusive, end exclusive).</p>
    <p>Issued: <strong>${data.issuedCount}</strong> credits, <strong>${usd(data.issuedCents)}</strong><br>
    Redeemed: <strong>${data.redeemedCount}</strong> transactions, <strong>${usd(data.redeemedCents)}</strong></p>
    <h2>Usable outstanding credit</h2>
    <p>As of ${escapeHtml(asOf.toLocaleString("en-US", { timeZone: ZONE, timeZoneName: "short" }))}: <strong>${data.outstandingCount}</strong> credits, <strong>${usd(data.outstandingCents)}</strong> remaining. Expired, voided/cancelled and fully redeemed credits are excluded.</p>
    <table cellpadding="8" border="1" style="border-collapse:collapse"><thead><tr><th>Client</th><th>Company</th><th>Credits</th><th>Remaining</th><th>Nearest credit expiration (Eastern)</th></tr></thead>
    <tbody>${clients || '<tr><td colspan="5">No usable outstanding credits</td></tr>'}</tbody></table>
  </div>`;
}

export type SummarySender = typeof sendBiweeklySummaryEmail;

/** Atomic period claim + bounded retry; a restart cannot duplicate an accepted email. */
export async function runBiweeklySummaryPass(
  now: Date = new Date(), sender: SummarySender = sendBiweeklySummaryEmail,
): Promise<void> {
  const period = latestDueSummary(now);
  if (!period) return;
  const younger = new Date(now.getTime() - MAX_PENDING_AGE);
  const older = new Date(now.getTime() - MIN_PENDING_AGE);
  // A pending claim within Resend's 24h idempotency window can be reclaimed
  // atomically. Older ambiguous claims require manual review, never auto-resend.
  const [released] = await db.update(biweeklyReportSendsTable)
    .set({ attemptAt: now })
    .where(and(
      eq(biweeklyReportSendsTable.periodStart, period.startDay),
      eq(biweeklyReportSendsTable.deliveryStatus, "pending"),
      lt(biweeklyReportSendsTable.attemptAt, older),
      gt(biweeklyReportSendsTable.claimedAt, younger),
    )).returning();
  const claim = released ?? (await db.insert(biweeklyReportSendsTable)
    .values({ periodStart: period.startDay, claimedAt: now, attemptAt: now, deliveryStatus: "pending" })
    .onConflictDoNothing().returning())[0];
  if (!claim) {
    const [pending] = await db.select({ claimedAt: biweeklyReportSendsTable.claimedAt })
      .from(biweeklyReportSendsTable).where(and(
        eq(biweeklyReportSendsTable.periodStart, period.startDay),
        eq(biweeklyReportSendsTable.deliveryStatus, "pending"),
        lt(biweeklyReportSendsTable.claimedAt, younger),
      ));
    if (pending) logger.warn({ period: period.startDay, claimedAt: pending.claimedAt }, "Biweekly summary claim older than Resend idempotency window; manual review required");
    return;
  }
  let sendAttempted = false;
  try {
    let payload = { subject: claim.subject, html: claim.html, asOf: claim.asOf };
    if (!payload.subject || !payload.html || !payload.asOf) {
      // The first sender freezes the complete message before touching Resend.
      // A crash after this update reuses the same bytes on the next attempt.
      const data = await loadSummary(period, now);
      const subject = `Mint Bucks biweekly summary: ${period.startDay} – ${dayAt(dateMs(period.endDay) - DAY)}`;
      const html = renderSummary(period, data, now);
      const [saved] = await db.update(biweeklyReportSendsTable)
        .set({ subject, html, asOf: now })
        .where(and(
          eq(biweeklyReportSendsTable.periodStart, period.startDay),
          eq(biweeklyReportSendsTable.attemptAt, now),
          eq(biweeklyReportSendsTable.deliveryStatus, "pending"),
        )).returning({
          subject: biweeklyReportSendsTable.subject,
          html: biweeklyReportSendsTable.html,
          asOf: biweeklyReportSendsTable.asOf,
        });
      if (!saved) throw new Error("Biweekly summary claim lost before saving payload");
      payload = saved;
    }
    if (!payload.subject || !payload.html || !payload.asOf) throw new Error("Biweekly summary payload is incomplete");
    sendAttempted = true;
    const delivered = await sender(payload.subject, payload.html, `biweekly-summary:${period.startDay}`);
    if (!delivered) throw new Error("Biweekly summary delivery failed or outcome is unknown");
    await db.update(biweeklyReportSendsTable).set({ deliveryStatus: "sent", sentAt: new Date() })
      .where(and(eq(biweeklyReportSendsTable.periodStart, period.startDay), eq(biweeklyReportSendsTable.attemptAt, now)));
    logger.info({ period: period.startDay }, "Biweekly summary delivered");
    await reportRecovery("biweekly_summary");
  } catch (err) {
    // A false/throw from the provider may mean the request was accepted before
    // a network failure. Keep the original claim and payload for bounded retry.
    // Only release if no send was attempted (e.g. the snapshot query failed).
    if (!sendAttempted) {
      await db.delete(biweeklyReportSendsTable).where(and(
        eq(biweeklyReportSendsTable.periodStart, period.startDay),
        eq(biweeklyReportSendsTable.attemptAt, now),
        eq(biweeklyReportSendsTable.deliveryStatus, "pending"),
      ));
    }
    logger.error({ err, period: period.startDay, sendAttempted }, "Biweekly summary delivery failed");
    await reportFailure("biweekly_summary", err instanceof Error ? err.message : String(err));
  }
}