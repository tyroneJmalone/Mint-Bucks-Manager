import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Send, XCircle, MailWarning } from "lucide-react";
import {
  useListHeldEmails,
  useSendHeldEmail,
  useDismissHeldEmail,
  type HeldEmail,
  type ListHeldEmailsStatus,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

const TYPE_LABELS: Record<string, string> = {
  printavo_notification: "New-order notification",
  reminder: "Reminder",
  issued: "Mint Bucks issued",
};

const FILTERS: { value: ListHeldEmailsStatus; label: string }[] = [
  { value: "held", label: "Waiting" },
  { value: "sent", label: "Sent" },
  { value: "dismissed", label: "Dismissed" },
  { value: "all", label: "All" },
];

function formatDateTime(s: string) {
  return new Date(s).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function errorMessage(err: unknown): string {
  const data = (err as { data?: { error?: string } } | null)?.data;
  return data?.error ?? (err instanceof Error ? err.message : "Something went wrong");
}

export function HeldEmails() {
  const [status, setStatus] = useState<ListHeldEmailsStatus>("held");
  const [confirm, setConfirm] = useState<{ email: HeldEmail; action: "send" | "dismiss" } | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: emails, isLoading } = useListHeldEmails({ status });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/held-emails"] });

  const sendNow = useSendHeldEmail({
    mutation: {
      onSuccess: (row) => {
        if (row.status === "sent") toast({ title: `Sent to ${row.recipient}` });
        else toast({ title: "Send failed — still held", description: row.lastError ?? undefined, variant: "destructive" });
        refresh();
      },
      onError: (err) => { toast({ title: errorMessage(err), variant: "destructive" }); refresh(); },
    },
  });
  const dismiss = useDismissHeldEmail({
    mutation: {
      onSuccess: () => { toast({ title: "Dismissed — it will not be sent" }); refresh(); },
      onError: (err) => { toast({ title: errorMessage(err), variant: "destructive" }); refresh(); },
    },
  });

  const busyId = sendNow.isPending ? sendNow.variables?.id : dismiss.isPending ? dismiss.variables?.id : null;

  return (
    <div className="p-8 max-w-6xl mx-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-foreground">Held Emails</h1>
        <p className="text-muted-foreground text-sm mt-1 max-w-3xl">
          Automated customer emails that were not sent: either they came due while the app couldn't reach
          Printavo or wasn't running (so sending now would be late), or the email provider rejected them.
          Nothing here is sent unless you click <strong>Send now</strong>.
        </p>
      </div>

      <div className="flex gap-2 mb-5" role="tablist">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            role="tab"
            aria-selected={status === f.value}
            data-testid={`filter-${f.value}`}
            onClick={() => setStatus(f.value)}
            className={cn(
              "px-3 py-1.5 rounded-md text-sm border transition-colors",
              status === f.value
                ? "bg-primary text-primary-foreground border-primary"
                : "bg-card text-muted-foreground border-border hover:text-foreground",
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="bg-card border border-border rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px]">
            <thead>
              <tr className="border-b border-border bg-muted/50">
                {["Triggered", "Customer", "Email", "Why held", "Status", ""].map((h) => (
                  <th key={h} className="text-left px-5 py-3 text-xs font-medium text-muted-foreground uppercase tracking-wider">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading &&
                Array.from({ length: 4 }).map((_, i) => (
                  <tr key={i} className="border-b border-border"><td colSpan={6} className="px-5 py-4"><Skeleton className="h-5 w-full" /></td></tr>
                ))}
              {!isLoading && emails?.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-5 py-12 text-center text-sm text-muted-foreground">
                    <MailWarning className="w-6 h-6 mx-auto mb-2 opacity-50" />
                    {status === "held" ? "No emails are waiting. Everything has been sent on time." : "Nothing to show."}
                  </td>
                </tr>
              )}
              {emails?.map((e) => (
                <tr key={e.id} className="border-b border-border last:border-0 align-top" data-testid={`row-held-${e.id}`}>
                  <td className="px-5 py-3 text-sm text-muted-foreground whitespace-nowrap">{formatDateTime(e.triggeredAt)}</td>
                  <td className="px-5 py-3 text-sm">
                    {e.customerId ? (
                      <Link href={`/customers/${e.customerId}`} className="font-medium text-foreground hover:underline">
                        {e.customerName ?? `Customer #${e.customerId}`}
                      </Link>
                    ) : <span className="text-muted-foreground">—</span>}
                    <div className="text-xs text-muted-foreground break-all">{e.recipient}</div>
                  </td>
                  <td className="px-5 py-3 text-sm">
                    <div className="text-xs uppercase tracking-wide text-muted-foreground">{TYPE_LABELS[e.emailType] ?? e.emailType}</div>
                    <div className="text-foreground">{e.subject}</div>
                  </td>
                  <td className="px-5 py-3 text-sm max-w-xs">
                    <div className="font-medium text-foreground">{e.reason === "backlog" ? "Late (backlog)" : "Delivery failed"}</div>
                    {e.reasonDetail && <div className="text-xs text-muted-foreground mt-0.5">{e.reasonDetail}</div>}
                    {e.lastError && <div className="text-xs text-destructive mt-0.5 break-words">{e.lastError}</div>}
                  </td>
                  <td className="px-5 py-3 text-sm whitespace-nowrap">
                    <span className={cn(
                      "inline-block px-2 py-0.5 rounded text-xs font-medium",
                      e.status === "held" && "bg-amber-100 text-amber-800",
                      e.status === "sending" && "bg-blue-100 text-blue-800",
                      e.status === "sent" && "bg-emerald-100 text-emerald-800",
                      e.status === "dismissed" && "bg-muted text-muted-foreground",
                    )}>
                      {e.status === "held" ? "Waiting" : e.status[0].toUpperCase() + e.status.slice(1)}
                    </span>
                    {e.resolvedAt && (
                      <div className="text-xs text-muted-foreground mt-1">
                        {formatDateTime(e.resolvedAt)}{e.resolvedBy ? ` · ${e.resolvedBy}` : ""}
                      </div>
                    )}
                  </td>
                  <td className="px-5 py-3 text-right whitespace-nowrap">
                    {e.status === "held" && (
                      <div className="flex gap-2 justify-end">
                        <Button size="sm" disabled={busyId === e.id} data-testid={`button-send-${e.id}`}
                          onClick={() => setConfirm({ email: e, action: "send" })}>
                          <Send className="w-3.5 h-3.5 mr-1" /> Send now
                        </Button>
                        <Button size="sm" variant="outline" disabled={busyId === e.id} data-testid={`button-dismiss-${e.id}`}
                          onClick={() => setConfirm({ email: e, action: "dismiss" })}>
                          <XCircle className="w-3.5 h-3.5 mr-1" /> Dismiss
                        </Button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <AlertDialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.action === "send" ? "Send this email now?" : "Dismiss this email?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.action === "send"
                ? <>“{confirm.email.subject}” will be sent to {confirm.email.recipient} exactly as it was prepared on {formatDateTime(confirm.email.triggeredAt)}. Balances and dates in it may be out of date.</>
                : <>“{confirm?.email.subject}” to {confirm?.email.recipient} will never be sent. It stays in the log under Dismissed.</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-confirm"
              onClick={() => {
                if (!confirm) return;
                if (confirm.action === "send") sendNow.mutate({ id: confirm.email.id });
                else dismiss.mutate({ id: confirm.email.id });
                setConfirm(null);
              }}
            >
              {confirm?.action === "send" ? "Send now" : "Dismiss"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
