import { pgTable, serial, integer, text, timestamp, jsonb, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Automated emails that were NOT delivered automatically: either they were
 * late (caught up after an outage) or the provider rejected them. The exact
 * provider request is frozen here so staff can review and "Send now" — the
 * app never sends these on its own.
 *
 * status: held | sending | sent | dismissed
 * sourceType/sourceId point back to the claim row (notification_log or
 * reminder_sends) which is finalized when the held email is sent.
 */
export const heldEmailsTable = pgTable("held_emails", {
  id: serial("id").primaryKey(),
  emailType: text("email_type").notNull(),
  reason: text("reason").notNull(), // backlog | delivery_failed
  reasonDetail: text("reason_detail"),
  status: text("status").notNull().default("held"),
  customerId: integer("customer_id"),
  creditId: integer("credit_id"),
  recipient: text("recipient").notNull(),
  subject: text("subject").notNull(),
  payload: jsonb("payload").$type<{
    from: string; to: string; subject: string; html: string; cc?: string | null; bcc?: string | null;
  }>().notNull(),
  sourceType: text("source_type"),
  sourceId: integer("source_id"),
  lastError: text("last_error"),
  triggeredAt: timestamp("triggered_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolvedBy: text("resolved_by"),
}, (t) => ({
  sourceUnique: uniqueIndex("held_emails_source_unique").on(t.sourceType, t.sourceId),
}));

export type HeldEmail = typeof heldEmailsTable.$inferSelect;

/** One row per alert kind; throttles admin failure emails and tracks recovery. */
export const adminAlertsTable = pgTable("admin_alerts", {
  kind: text("kind").primaryKey(),
  status: text("status").notNull().default("ok"), // ok | failing | sent (one-off alerts)
  lastError: text("last_error"),
  firstFailedAt: timestamp("first_failed_at", { withTimezone: true }),
  lastAlertedAt: timestamp("last_alerted_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
