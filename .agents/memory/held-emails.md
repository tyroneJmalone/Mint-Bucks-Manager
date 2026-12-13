---
name: Held emails and admin alerts
description: Policy for late/failed automated emails and admin failure alerts
---
Late (catch-up) or provider-rejected automated customer emails are never sent automatically; they are frozen in held_emails and only go out when staff click "Send now".
**Why:** the user asked that no backlogged emails send after the Oct–Dec 2026 Printavo token outage, but wanted a log plus an optional send-now button.
**How to apply:** any new automated email path should pass a DeliveryControl (holdReason for catch-up, holdOnFailure) and mark its claim row "held"; never add auto-retry loops for customer emails.
- Admin alerts go to it@mintprintworks.com (user's choice), production only, max once per 24h per failure kind plus a recovery notice.
- Printavo token expiry date is a Settings value (user's token expires 2027-06-13); admin is emailed 7 days before.
- Reminder "lateness" is measured from max(scheduled time, credit issue, reminder-step creation) so newly added steps or short-dated credits are not treated as backlog.
