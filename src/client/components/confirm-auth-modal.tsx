/**
 * Password (and two-factor code, when enabled) confirmation modal for sensitive account, team,
 * email, payment, and SSO actions.
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { ApiError, errorMessage } from "../lib/api";
import { Modal } from "./form-bits";

export function ConfirmAuthModal({
  title,
  description,
  confirmLabel = "Confirm",
  busyLabel = "Confirming…",
  confirmClass = "btn primary",
  typeName,
  needsPassword = true,
  needsCode: initialNeedsCode = false,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  confirmLabel?: string;
  busyLabel?: string;
  confirmClass?: string;
  /** Something named here must also be typed exactly, e.g. a business about to be deleted. */
  typeName?: string;
  needsPassword?: boolean;
  needsCode?: boolean;
  onClose: () => void;
  onConfirm: (auth: { password: string; code?: string }) => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(initialNeedsCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onConfirm({
        password,
        ...(needsCode && code.trim() ? { code: code.trim() } : {}),
      });
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const disabled =
    busy ||
    (typeName !== undefined && typed.trim() !== typeName.trim()) ||
    (needsPassword && !password) ||
    (needsCode && !code.trim());

  return (
    <Modal
      title={title}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="fresh-auth-confirm"
            className={confirmClass}
            disabled={disabled}
          >
            {busy ? busyLabel : confirmLabel}
          </button>
        </>
      }
    >
      <form
        id="fresh-auth-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0 }}>{description}</p>
        {typeName !== undefined ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>
              Type <strong>{typeName}</strong> to confirm
            </span>
            <input
              className="input"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              disabled={busy}
              autoFocus
            />
          </label>
        ) : null}
        {needsPassword ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Your password</span>
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              autoFocus={typeName === undefined}
            />
          </label>
        ) : null}
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
              autoFocus={!needsPassword}
            />
          </label>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
