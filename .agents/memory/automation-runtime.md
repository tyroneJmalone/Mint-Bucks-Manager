---
name: Automation runtime availability
description: Production evidence that traffic-dependent server uptime delays Mint Bucks automation
---
Time-sensitive automation must have an always-running worker or an independent scheduled execution source; an in-process timer in an Autoscale web service is not a reliable scheduler.

**Why:** On 2026-09-24, production investigation found a graceful server termination on September 15 UTC, no intervening polling logs, and a restart on September 23. The first resumed poll still carried the September 15 watermark and processed a backlog alongside overdue scheduled reminders. Deployment metadata confirmed Autoscale. Logs prove the processing gap, though the termination log does not explicitly identify idle scaling as its reason.

**How to apply:** When reminders arrive late or in batches, compare deployment lifecycle logs and saved polling progress before changing business-event triggers. Verify the current deployment type; distinguish a runtime availability problem from quote approval or email-delivery behavior.