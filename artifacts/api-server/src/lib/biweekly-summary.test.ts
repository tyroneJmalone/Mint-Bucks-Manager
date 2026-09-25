import { afterEach, describe, expect, it } from "vitest";
import { db, biweeklyReportSendsTable, creditsTable, customersTable, redemptionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { latestDueSummary, loadSummary, newYorkInstant, renderSummary, runBiweeklySummaryPass } from "./biweekly-summary";

const due = new Date("2026-11-09T13:00:00Z");
const period = latestDueSummary(due)!;
const createdCredits: number[] = [];
const createdCustomers: number[] = [];

afterEach(async () => {
  for (const id of createdCredits.splice(0)) {
    await db.delete(redemptionsTable).where(eq(redemptionsTable.creditId, id));
    await db.delete(creditsTable).where(eq(creditsTable.id, id));
  }
  for (const id of createdCustomers.splice(0)) {
    await db.delete(customersTable).where(eq(customersTable.id, id));
  }
  await db.delete(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
});

async function customer(name: string, companyName: string | null = null) {
  const [row] = await db.insert(customersTable).values({
    name, companyName, email: `summary-${crypto.randomUUID()}@example.com`,
  }).returning();
  createdCustomers.push(row.id);
  return row;
}

async function credit(customerId: number, amount: string, remaining: string, status: string, expiresAt: Date | null = null) {
  const [row] = await db.insert(creditsTable).values({
    customerId, amount, amountRemaining: remaining, status, expiresAt,
    code: `MB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    issuedAt: newYorkInstant("2026-10-30", 12),
  }).returning();
  createdCredits.push(row.id);
  return row;
}

describe("biweekly Mint Bucks summary", () => {
  it("uses alternate Mondays at 8 AM New York, including DST and late catchup only for latest period", () => {
    expect(latestDueSummary(new Date("2026-09-28T11:59:59Z"))).toBeNull();
    expect(latestDueSummary(new Date("2026-09-28T12:00:00Z"))?.startDay).toBe("2026-09-14");
    expect(latestDueSummary(new Date("2026-10-05T12:00:00Z"))?.endDay).toBe("2026-09-28");
    expect(period).toMatchObject({ startDay: "2026-10-26", endDay: "2026-11-09" });
    expect(period.start.toISOString()).toBe("2026-10-26T04:00:00.000Z");
    expect(period.end.toISOString()).toBe("2026-11-09T05:00:00.000Z");
    expect(latestDueSummary(new Date("2026-11-09T12:59:59Z"))?.endDay).toBe("2026-10-26");
    expect(period.due.toISOString()).toBe("2026-11-09T13:00:00.000Z");
    expect(newYorkInstant("2027-03-15", 8).toISOString()).toBe("2027-03-15T12:00:00.000Z");
  });

  it("aggregates calendar-window activity and only unexpired usable outstanding credit by client", async () => {
    const a = await customer("<Alice>", "Mint & Co");
    const b = await customer("Bob");
    const active = await credit(a.id, "35.20", "20.10", "partially_redeemed");
    await credit(a.id, "12.00", "12.00", "active", new Date("2026-11-09T12:59:59Z"));
    await credit(b.id, "9.00", "0.00", "redeemed");
    await credit(b.id, "8.00", "8.00", "cancelled");
    await db.insert(redemptionsTable).values({
      creditId: active.id, customerId: a.id, amountApplied: "15.10", redeemedAt: period.start,
    });
    await db.insert(redemptionsTable).values({
      creditId: active.id, customerId: a.id, amountApplied: "1.00", redeemedAt: period.end,
    });
    const result = await loadSummary(period, due);
    expect(result).toMatchObject({
      issuedCount: 4, issuedCents: 6420, redeemedCount: 1, redeemedCents: 1510,
      outstandingCount: 1, outstandingCents: 2010,
      clients: [{ name: "<Alice>", company: "Mint & Co", count: 1, cents: 2010 }],
    });
    expect(renderSummary(period, result, due)).toContain("&lt;Alice&gt;");
    expect(renderSummary(period, result, due)).not.toContain("<Alice>");
  });

  it("shows each client's earliest future expiration in Eastern time, ignoring expired/voided and null dates", async () => {
    const expiring = await customer("Expiring client");
    const never = await customer("No-expiration client");
    await credit(expiring.id, "1.00", "1.00", "active", new Date("2026-12-01T04:00:00Z")); // Nov 30 ET
    await credit(expiring.id, "2.00", "2.00", "partially_redeemed", new Date("2026-11-20T05:00:00Z"));
    await credit(expiring.id, "3.00", "3.00", "active", null);
    await credit(expiring.id, "4.00", "4.00", "active", new Date("2026-11-09T12:59:59Z"));
    await credit(expiring.id, "5.00", "5.00", "cancelled", new Date("2026-11-10T05:00:00Z"));
    await credit(never.id, "6.00", "6.00", "active", null);
    const summary = await loadSummary(period, due);
    expect(summary.outstandingCount).toBe(4);
    expect(summary.clients.find(c => c.name === "Expiring client")).toMatchObject({
      count: 3, cents: 600, nearestExpiration: new Date("2026-11-20T05:00:00Z"),
    });
    expect(summary.clients.find(c => c.name === "No-expiration client")?.nearestExpiration).toBeNull();
    const html = renderSummary(period, summary, due);
    expect(html).toContain("Nearest credit expiration (Eastern)");
    expect(html).toContain("Nov 20, 2026");
    expect(html).toContain("No expiration");
    expect(html).not.toContain("Nov 10, 2026");
  });

  it("claims atomically across concurrent passes and retries a failed send with the same provider key", async () => {
    const messages: string[] = [];
    const sender = async (_subject: string, _html: string, key: string) => {
      messages.push(key);
      return true;
    };
    await Promise.all([runBiweeklySummaryPass(due, sender), runBiweeklySummaryPass(due, sender)]);
    await runBiweeklySummaryPass(new Date(due.getTime() + 5 * 60_000), sender);
    expect(messages).toEqual(["biweekly-summary:2026-10-26"]);
    const [claim] = await db.select().from(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(claim.deliveryStatus).toBe("sent");
  });

  it("keeps ambiguous failures and retries exactly the frozen payload, then stops after 23 hours", async () => {
    const a = await customer("Snapshot client", "Original company");
    await credit(a.id, "45.00", "45.00", "active");
    const requests: { subject: string; html: string; key: string }[] = [];
    await runBiweeklySummaryPass(due, async (subject, html, key) => {
      requests.push({ subject, html, key });
      return false; // Could be a lost response after Resend accepted it.
    });
    let rows = await db.select().from(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      deliveryStatus: "pending", subject: requests[0].subject, html: requests[0].html,
      asOf: due, claimedAt: due,
    });
    await db.update(customersTable).set({ companyName: "Changed company" }).where(eq(customersTable.id, a.id));
    await runBiweeklySummaryPass(new Date(due.getTime() + 31 * 60_000), async (subject, html, key) => {
      requests.push({ subject, html, key });
      return true;
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[1].html).toContain("Original company");
    expect(requests[1].html).not.toContain("Changed company");
    rows = await db.select().from(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(rows[0].claimedAt).toEqual(due);
    await db.update(biweeklyReportSendsTable).set({
      deliveryStatus: "pending", claimedAt: new Date(due.getTime() - 24 * 60 * 60_000),
      attemptAt: new Date(due.getTime() - 60 * 60_000),
    }).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    await runBiweeklySummaryPass(due, async () => { throw new Error("must not send"); });
    rows = await db.select().from(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(rows[0].deliveryStatus).toBe("pending");
  });

  it("recovers an orphaned pending claim within the provider window without resetting its first-claim time", async () => {
    const firstClaimedAt = new Date(due.getTime() - 60 * 60_000);
    await db.insert(biweeklyReportSendsTable).values({
      periodStart: period.startDay, claimedAt: firstClaimedAt,
      attemptAt: firstClaimedAt, deliveryStatus: "pending",
    });
    let attempts = 0;
    await Promise.all([
      runBiweeklySummaryPass(due, async () => { attempts++; return true; }),
      runBiweeklySummaryPass(due, async () => { attempts++; return true; }),
    ]);
    expect(attempts).toBe(1);
    const [claim] = await db.select().from(biweeklyReportSendsTable).where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(claim.deliveryStatus).toBe("sent");
    expect(claim.claimedAt).toEqual(firstClaimedAt);
  });

  it("keeps a frozen pending claim when the provider throws after a send attempt", async () => {
    let firstHtml = "";
    await runBiweeklySummaryPass(due, async (_subject, html) => {
      firstHtml = html;
      throw new Error("connection closed before response");
    });
    const [pending] = await db.select().from(biweeklyReportSendsTable)
      .where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(pending.deliveryStatus).toBe("pending");
    expect(pending.html).toBe(firstHtml);
    expect(pending.claimedAt).toEqual(due);
    await runBiweeklySummaryPass(new Date(due.getTime() + 31 * 60_000), async (_subject, html) => {
      expect(html).toBe(firstHtml);
      return true;
    });
    const [sent] = await db.select().from(biweeklyReportSendsTable)
      .where(eq(biweeklyReportSendsTable.periodStart, period.startDay));
    expect(sent.deliveryStatus).toBe("sent");
  });
});