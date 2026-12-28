/**
 * Passkeys in the browser (#1495): the WebAuthn ceremonies for Better Auth's passkey endpoints
 * (/api/auth/passkey/*). The server sends options as JSON with base64url strings; the browser's
 * credential API wants ArrayBuffers, and its answer goes back as JSON again.
 */
import { ApiError, apiGet, apiSend } from "./api";

export type Passkey = {
  id: string;
  name?: string | null;
  createdAt?: string | null;
  deviceType?: string | null;
  backedUp?: boolean | null;
};

/** Whether this browser can use passkeys at all. */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";
}

/** Whether the browser offers passkeys in the email field's autofill (conditional UI). */
export async function passkeyAutofillAvailable(): Promise<boolean> {
  if (!passkeysSupported()) return false;
  const pkc = window.PublicKeyCredential as unknown as {
    isConditionalMediationAvailable?: () => Promise<boolean>;
  };
  return Boolean(await pkc.isConditionalMediationAvailable?.().catch(() => false));
}

function fromBase64url(value: string): ArrayBuffer {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function toBase64url(buffer: ArrayBuffer | null | undefined): string | undefined {
  if (!buffer) return undefined;
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

type Descriptor = { id: string; type?: string; transports?: string[] };
const toDescriptor = (d: Descriptor): PublicKeyCredentialDescriptor => ({
  id: fromBase64url(d.id),
  type: "public-key",
  transports: d.transports as AuthenticatorTransport[] | undefined,
});

/** A cancelled or timed-out prompt: not an error worth showing. */
export function isPasskeyCancel(err: unknown): boolean {
  return (
    err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "AbortError")
  );
}

/** Readable text for a failed ceremony. */
export function passkeyErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof DOMException) {
    if (err.name === "InvalidStateError") return "This passkey is already on your account.";
    if (err.name === "NotAllowedError") return "The passkey prompt was closed or timed out.";
    if (err.name === "SecurityError") return "Passkeys don't work on this address.";
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * Adds a passkey to the signed-in member's account. `password` (and `code`, with two-factor on)
 * confirm it's them; the server checks them before the passkey is stored.
 */
export async function addPasskey(input: {
  name: string;
  password?: string;
  code?: string;
}): Promise<Passkey> {
  const options = await apiGet<{
    challenge: string;
    rp: { id: string; name: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: PublicKeyCredentialParameters[];
    timeout?: number;
    excludeCredentials?: Descriptor[];
    authenticatorSelection?: AuthenticatorSelectionCriteria;
    attestation?: AttestationConveyancePreference;
  }>(`/api/auth/passkey/generate-register-options?name=${encodeURIComponent(input.name)}`);
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: fromBase64url(options.challenge),
      rp: options.rp,
      user: {
        id: fromBase64url(options.user.id),
        name: options.user.name,
        displayName: options.user.displayName,
      },
      pubKeyCredParams: options.pubKeyCredParams,
      timeout: options.timeout,
      excludeCredentials: (options.excludeCredentials ?? []).map(toDescriptor),
      authenticatorSelection: options.authenticatorSelection,
      attestation: options.attestation ?? "none",
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was created.");
  const response = credential.response as AuthenticatorAttestationResponse;
  return apiSend<Passkey>("/api/auth/passkey/verify-registration", "POST", {
    name: input.name,
    ...(input.password ? { password: input.password } : {}),
    ...(input.code ? { code: input.code } : {}),
    response: {
      id: credential.id,
      rawId: toBase64url(credential.rawId),
      type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        clientDataJSON: toBase64url(response.clientDataJSON),
        attestationObject: toBase64url(response.attestationObject),
        transports: response.getTransports?.() ?? [],
      },
    },
  });
}

/**
 * Signs in with a passkey. `autofill`: wait for the person to pick one from the email field's
 * suggestions (conditional UI) instead of opening the browser's prompt; `signal` stops waiting.
 * Answers `switchBusiness` when the business they belong to isn't the one this page is for.
 */
export async function signInWithPasskey(
  opts: { autofill?: boolean; signal?: AbortSignal } = {},
): Promise<{ switchBusiness?: string }> {
  const options = await apiGet<{
    challenge: string;
    rpId?: string;
    timeout?: number;
    userVerification?: UserVerificationRequirement;
    allowCredentials?: Descriptor[];
  }>("/api/auth/passkey/generate-authenticate-options");
  const credential = (await navigator.credentials.get({
    ...(opts.autofill ? { mediation: "conditional" as CredentialMediationRequirement } : {}),
    signal: opts.signal,
    publicKey: {
      challenge: fromBase64url(options.challenge),
      rpId: options.rpId,
      timeout: options.timeout,
      userVerification: options.userVerification,
      allowCredentials: (options.allowCredentials ?? []).map(toDescriptor),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No passkey was chosen.", "NotAllowedError");
  const response = credential.response as AuthenticatorAssertionResponse;
  try {
    return await apiSend<{ switchBusiness?: string }>(
      "/api/auth/passkey/verify-authentication",
      "POST",
      {
        response: {
          id: credential.id,
          rawId: toBase64url(credential.rawId),
          type: credential.type,
          authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
          clientExtensionResults: credential.getClientExtensionResults(),
          response: {
            clientDataJSON: toBase64url(response.clientDataJSON),
            authenticatorData: toBase64url(response.authenticatorData),
            signature: toBase64url(response.signature),
            userHandle: toBase64url(response.userHandle),
          },
        },
      },
    );
  } catch (err) {
    // A passkey this site no longer knows (removed from the account): say so plainly.
    if (err instanceof ApiError && err.status === 401)
      throw new Error("That passkey isn't on any account here. Sign in with your password.");
    throw err;
  }
}
