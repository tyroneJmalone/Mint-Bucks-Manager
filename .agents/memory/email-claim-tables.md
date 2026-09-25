---
name: Email send claim tables
description: Pattern for exactly-once automated emails (notification_log, reminder_sends)
---
Rule: automated emails must claim atomically and mark sent on success. Preserve ambiguous failed-send claims and the original claim time; retry only within the provider's idempotency retention window using an unchanged, persisted request payload. Release a claim only when sending was never attempted.

**Why:** a network failure can occur after the provider accepts an email. Deleting its claim or resetting its age can produce duplicates after provider deduplication expires; regenerating a balance snapshot can also invalidate same-key retries.

**How to apply:** do not blindly copy older reminder or notification retry patterns. Bound recovery by the original attempt window and require manual review afterward. Automatic internal digests must run only in production because development and production have independent claim databases. Also, balances include active and partially redeemed credits; schedule steps require unique constraints.

Custom email verbiage: plain-text templates with {{placeholders}} stored per rule (issued) / per reminder step / in settings (manual issues); rendered by renderTemplate/renderBodyHtml in email.ts, which HTML-escape both template and values — keep any new template path going through those helpers.
