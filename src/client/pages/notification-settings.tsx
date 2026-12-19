/**
 * Settings → Notifications (`/settings/notifications`): which notification emails are sent, as in
 * FreshBooks (Settings → Business Profile → Notifications). Each switch saves on its own.
 * Server: src/server/notifications/notification-emails.ts, settings section `notifications`.
 */
import { useEstimateWording } from "../lib/estimate-wording";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { Loading } from "../components/ui";
import { Toggle } from "../components/inputs";
import { useToast } from "../components/toast";

type NotificationSettingsData = {
  enabled?: boolean;
  invoicePaid?: boolean;
  paymentFailed?: boolean;
  estimateAccepted?: boolean;
  agreementActivity?: boolean;
  recurringInvoiceSent?: boolean;
  invoiceDeliveryFailed?: boolean;
  invoiceViewed?: boolean;
  clientComment?: boolean;
  estimateComment?: boolean;
  projectComment?: boolean;
  bankConnectionBroken?: boolean;
  clientPaymentReceipt?: boolean;
  clientPaymentFailed?: boolean;
  clientRefund?: boolean;
};
type Key = keyof NotificationSettingsData;

const DEFAULTS: Required<NotificationSettingsData> = {
  enabled: true,
  invoicePaid: true,
  paymentFailed: true,
  estimateAccepted: true,
  agreementActivity: true,
  recurringInvoiceSent: true,
  invoiceDeliveryFailed: true,
  invoiceViewed: false,
  clientComment: true,
  estimateComment: true,
  projectComment: true,
  bankConnectionBroken: true,
  clientPaymentReceipt: true,
  clientPaymentFailed: true,
  clientRefund: true,
};

/** Emails to you (every owner of this business), grouped as FreshBooks groups them. */
const OWNER_GROUPS: Array<{ title: string; items: Array<{ key: Key; label: string }> }> = [
  {
    title: "Invoices",
    items: [
      { key: "recurringInvoiceSent", label: "A recurring invoice is sent" },
      { key: "invoiceDeliveryFailed", label: "An invoice couldn't be delivered" },
      { key: "invoiceViewed", label: "A client views an invoice for the first time" },
    ],
  },
  {
    title: "Payments",
    items: [
      { key: "invoicePaid", label: "An online payment is received for an invoice" },
      {
        key: "paymentFailed",
        label: "A payment with a saved card or bank account is declined",
      },
    ],
  },
  {
    title: "Estimates",
    items: [{ key: "estimateAccepted", label: "An estimate is accepted" }],
  },
  {
    title: "Agreements",
    items: [
      {
        key: "agreementActivity",
        label: "An agreement is signed, declined or needs your countersignature",
      },
    ],
  },
  {
    title: "Comments",
    items: [
      { key: "clientComment", label: "A client comments on an invoice" },
      { key: "estimateComment", label: "A client comments on an estimate" },
      { key: "projectComment", label: "A client posts in a project or shares a project file" },
    ],
  },
  {
    title: "Banking",
    items: [
      {
        key: "bankConnectionBroken",
        label: "A bank connection stops working and needs to be reconnected",
      },
    ],
  },
];

const QUERY_KEY = ["settings", "section", "notifications"];

export function NotificationSettings({ emailConfigured }: { emailConfigured: boolean }) {
  const w = useEstimateWording();
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiGet<NotificationSettingsData>("/api/settings/notifications"),
  });
  if (query.isLoading) return <Loading />;
  // The estimate and project comment switches were one "client comments" switch before #353: until
  // they're set, they show (and follow) it, as the server reads them.
  const stored = query.data ?? {};
  const values = {
    ...DEFAULTS,
    ...stored,
    estimateComment: stored.estimateComment ?? stored.clientComment ?? true,
    projectComment: stored.projectComment ?? stored.clientComment ?? true,
  };

  const update = async (key: Key, on: boolean) => {
    qc.setQueryData(QUERY_KEY, { ...values, [key]: on });
    try {
      await apiSend("/api/settings/notifications", "PUT", { [key]: on });
      toast("Notifications saved", "success");
    } catch (err) {
      toast(`Couldn't save: ${errorMessage(err)}`, "error");
    }
    await qc.invalidateQueries({ queryKey: QUERY_KEY });
  };

  const row = (key: Key, label: string) => (
    <div
      key={key}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        padding: "10px 0",
        borderBottom: "1px solid var(--border)",
      }}
    >
      <span style={{ fontSize: 13.5, color: "#213343" }}>{label}</span>
      <Toggle checked={values[key]} onChange={(v) => update(key, v)} />
    </div>
  );

  const heading = (title: string, desc?: string) => (
    <>
      <h3 style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: "0 0 4px" }}>
        {title}
      </h3>
      {desc ? <p style={{ fontSize: 13, color: "#556b82", margin: "0 0 12px" }}>{desc}</p> : null}
    </>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
      {!emailConfigured && (
        <div
          role="status"
          style={{
            padding: "10px 14px",
            background: "#fff7e6",
            border: "1px solid #f5c26b",
            borderRadius: 6,
            fontSize: 13.5,
            color: "#7a4b00",
          }}
        >
          Email isn't set up, so no notification emails are sent.{" "}
          <Link
            to="/settings/$section"
            params={{ section: "emails" }}
            style={{ color: "var(--accent)", fontWeight: 600 }}
          >
            Set up email
          </Link>
        </div>
      )}

      <section>
        {heading(
          "Email notifications",
          w(
            "Emails to the account owner when something happens with your invoices, payments and estimates. The switches below also choose your push notifications (on a phone or browser where you turned them on in Your account), so they stay on to change even with all emails off.",
          ),
        )}
        {row("enabled", "Turn on/off all email notifications")}
        {!values.enabled ? (
          <p role="status" style={{ fontSize: 13, color: "#556b82", margin: "8px 0 0" }}>
            Notification emails are off. The switches below still choose your push notifications.
          </p>
        ) : null}
        {OWNER_GROUPS.map((group) => (
          <div key={group.title} style={{ marginTop: 18 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.4,
                color: "#556b82",
              }}
            >
              {w(group.title)}
            </div>
            {group.items.map((item) => row(item.key, w(item.label)))}
          </div>
        ))}
      </section>

      <section>
        {heading(
          "Emails to clients",
          "When you record a payment yourself, tick “Send client a payment notification email” to send a receipt. When you add or refund a credit, tick “Email the client”. Edit what these emails say in Settings → Email → Email templates.",
        )}
        {row(
          "clientPaymentReceipt",
          "Email clients a receipt when they pay an invoice online, with the amount and the balance left",
        )}
        {row(
          "clientPaymentFailed",
          "Email clients when an automatic payment fails, and when it will be tried again",
        )}
        {row(
          "clientRefund",
          "Email clients when an online payment is refunded (from Freshbos or in Stripe)",
        )}
      </section>
    </div>
  );
}
