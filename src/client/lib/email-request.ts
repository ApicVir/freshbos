/**
 * `?email=send` or `?email=thanks` on an invoice or estimate page: a notification's follow-up
 * ("Follow-up", "Send a thank you", #570) asks the page to open its email dialog. Read once, then
 * taken off the address so a reload doesn't open it again.
 */
import { useEffect, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";

export type EmailRequest = "send" | "thanks";

export function useEmailRequest(ready: boolean): [EmailRequest | null, () => void] {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  const [request, setRequest] = useState<EmailRequest | null>(null);
  const asked = search.email === "send" || search.email === "thanks" ? search.email : null;
  useEffect(() => {
    if (!ready || !asked) return;
    setRequest(asked);
    const { email: _drop, ...rest } = search;
    void navigate({ to: ".", search: rest as never, replace: true });
  }, [ready, asked]); // eslint-disable-line react-hooks/exhaustive-deps
  return [request, () => setRequest(null)];
}

/** The "Send a thank you" email (FreshBooks offers one from a payment notification). */
export function thankYouEmail(input: { recipientName: string; documentNumber: string }): {
  subject: string;
  message: string;
} {
  const name = input.recipientName.trim();
  return {
    subject: `Thank you for your payment`,
    message: [
      name ? `Hi ${name},` : "Hi,",
      "",
      `Thank you for your payment for invoice ${input.documentNumber}. We appreciate your business.`,
    ].join("\n"),
  };
}
