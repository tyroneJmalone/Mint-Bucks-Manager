import { Router, type IRouter, type Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db, heldEmailsTable, customersTable, notificationLogTable, reminderSendsTable, type HeldEmail } from "@workspace/db";
import { sendStoredEmail } from "../lib/email";
import { logger } from "../lib/logger";

const router: IRouter = Router();

async function serialize(row: HeldEmail) {
  const [customer] = row.customerId
    ? await db.select({ name: customersTable.name }).from(customersTable).where(eq(customersTable.id, row.customerId))
    : [];
  return {
    id: row.id,
    emailType: row.emailType,
    reason: row.reason,
    reasonDetail: row.reasonDetail,
    status: row.status,
    customerId: row.customerId,
    creditId: row.creditId,
    customerName: customer?.name ?? null,
    recipient: row.recipient,
    subject: row.subject,
    lastError: row.lastError,
    triggeredAt: row.triggeredAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
  };
}

router.get("/held-emails", async (req, res): Promise<void> => {
  const status = String(req.query.status ?? "held");
  if (!["held", "sent", "dismissed", "all"].includes(status)) {
    res.status(400).json({ error: "Invalid status" });
    return;
  }
  const rows = await db.select().from(heldEmailsTable)
    .where(status === "all" ? undefined : eq(heldEmailsTable.status, status))
    .orderBy(desc(heldEmailsTable.triggeredAt), desc(heldEmailsTable.id))
    .limit(500);
  res.json(await Promise.all(rows.map(serialize)));
});

async function notFoundOrConflict(id: number, res: Response): Promise<void> {
  const [row] = await db.select().from(heldEmailsTable).where(eq(heldEmailsTable.id, id));
  if (!row) res.status(404).json({ error: "Held email not found" });
  else res.status(409).json({ error: `This email is already ${row.status}.` });
}

/** Marks the original claim row as delivered so automation never re-sends it. */
async function finalizeSource(row: HeldEmail, status: "sent" | "dismissed"): Promise<void> {
  if (row.sourceType === "notification_log" && row.sourceId) {
    await db.update(notificationLogTable).set({ deliveryStatus: status, sentAt: new Date() })
      .where(eq(notificationLogTable.id, row.sourceId));
  } else if (row.sourceType === "reminder_sends" && row.sourceId) {
    await db.update(reminderSendsTable).set({ deliveryStatus: status, sentAt: new Date() })
      .where(eq(reminderSendsTable.id, row.sourceId));
  }
}

router.post("/held-emails/:id/send", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  // Atomic claim: a double click or second staff member gets 409, not a second email.
  const [row] = await db.update(heldEmailsTable).set({ status: "sending" })
    .where(and(eq(heldEmailsTable.id, id), eq(heldEmailsTable.status, "held")))
    .returning();
  if (!row) return notFoundOrConflict(id, res);

  const staff = req.staffEmail ?? null;
  let result: { ok: boolean; error: string | null };
  try {
    result = await sendStoredEmail(row.payload, `held-email:${row.id}`, {
      emailType: row.emailType, customerId: row.customerId, creditId: row.creditId, triggeredBy: staff,
    });
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const [updated] = await db.update(heldEmailsTable).set(result.ok
    ? { status: "sent", resolvedAt: new Date(), resolvedBy: staff, lastError: null }
    : { status: "held", lastError: result.error })
    .where(eq(heldEmailsTable.id, id)).returning();
  if (result.ok) {
    await finalizeSource(row, "sent").catch(err => logger.error({ err, id }, "Failed to finalize held email source"));
  }
  res.json(await serialize(updated));
});

router.post("/held-emails/:id/dismiss", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const [row] = await db.update(heldEmailsTable)
    .set({ status: "dismissed", resolvedAt: new Date(), resolvedBy: req.staffEmail ?? null })
    .where(and(eq(heldEmailsTable.id, id), eq(heldEmailsTable.status, "held")))
    .returning();
  if (!row) return notFoundOrConflict(id, res);
  await finalizeSource(row, "dismissed").catch(err => logger.error({ err, id }, "Failed to finalize dismissed email source"));
  res.json(await serialize(row));
});

export default router;
