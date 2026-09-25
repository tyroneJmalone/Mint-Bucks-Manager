import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** A period can only be claimed once across all running server instances. */
export const biweeklyReportSendsTable = pgTable("biweekly_report_sends", {
  periodStart: text("period_start").primaryKey(),
  deliveryStatus: text("delivery_status").notNull().default("pending"),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  attemptAt: timestamp("attempt_at", { withTimezone: true }).notNull().defaultNow(),
  // Persist the exact provider request before sending: Resend idempotency
  // requires retries to use an identical body even when balances have changed.
  subject: text("subject"),
  html: text("html"),
  asOf: timestamp("as_of", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});