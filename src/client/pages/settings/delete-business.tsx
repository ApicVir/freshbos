/** Settings → Basic Information: an owner deletes the business (restored from My Account). */
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { ConfirmAuthModal } from "../../components/confirm-auth-modal";
import { apiGet } from "../../lib/api";
import { useBusinessActions, useMyBusinesses } from "../../lib/businesses";
import { useSession } from "../../lib/session";

export function DeleteBusiness() {
  const session = useSession();
  const businesses = useMyBusinesses();
  const actions = useBusinessActions();
  const [confirming, setConfirming] = useState(false);
  const isOwner = session.state?.permissions.role === "owner";
  // Someone who only signs in with SSO has no password to type.
  const signIn = useQuery({
    queryKey: ["oidc-link"],
    queryFn: () => apiGet<{ hasPassword: boolean }>("/api/auth/oidc/link"),
    enabled: confirming,
  });
  const active = (businesses.data?.data ?? []).filter((b) => b.status === "active");
  const business = active.find((b) => b.current);
  if (!isOwner || !business) return null;
  const refused = business.primary
    ? "This is the first business on this install. Sign-in and setup run in it, so it can't be deleted."
    : active.length < 2
      ? "This is your only active business. Create another one before you delete it."
      : null;
  return (
    <div style={{ borderTop: "1px solid var(--border)", paddingTop: 20 }}>
      <h3 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 2px" }}>Delete this business</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 12px" }}>
        {refused ??
          "Deleting hides this business from everyone and stops everything it does. Its records stay on this install, and any owner can restore it from My Account."}
      </p>
      {refused ? null : (
        <button
          type="button"
          className="btn danger"
          style={{ borderColor: "currentColor", padding: "8px 16px" }}
          onClick={() => setConfirming(true)}
        >
          <Trash2 size={15} aria-hidden="true" /> Delete business
        </button>
      )}
      {confirming && !signIn.isPending ? (
        <ConfirmAuthModal
          title={`Delete ${business.name}`}
          description="Nobody can open it, and its client links, reminders, recurring invoices, automatic charges and connected apps stop. Its records stay, and any owner can restore it from My Account."
          confirmLabel="Delete business"
          busyLabel="Deleting…"
          confirmClass="btn danger"
          typeName={business.name}
          needsPassword={signIn.data?.hasPassword ?? true}
          onClose={() => setConfirming(false)}
          onConfirm={(auth) =>
            actions.remove(business.businessId, { name: business.name, ...auth })
          }
        />
      ) : null}
    </div>
  );
}
