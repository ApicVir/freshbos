import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { IMPORT_GUIDE_URL, IMPORT_PAGE_PATH } from "../lib/docs-links";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { MIN_PASSWORD_LENGTH, browserTimezone, passwordProblem } from "../lib/session";
import {
  browserCountry,
  browserLocale,
  countryOptions,
  currencyOptions,
  defaultCurrencyForCountry,
  localeOptions,
  timezoneOptions,
} from "../lib/locale-options";
import { AuthLayout, FormError } from "./login";

type Step = "business" | "owner" | "import" | "done";
const STEPS: Array<{ key: Step; label: string }> = [
  { key: "business", label: "Business" },
  { key: "owner", label: "Your account" },
  { key: "import", label: "Import" },
  { key: "done", label: "Done" },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * First-run setup wizard, shown while GET /api/auth/session reports needsSetup.
 * business details → owner account (creates both via POST /api/setup) → optional FreshBooks import → done.
 */
export function OnboardingWizard({ onFinished }: { onFinished: () => Promise<void> }) {
  const [step, setStep] = useState<Step>("business");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const navigate = useNavigate();

  const initialCountry = useMemo(() => browserCountry(), []);
  const [business, setBusiness] = useState({
    name: "",
    country: initialCountry,
    currency: defaultCurrencyForCountry(initialCountry),
    timezone: browserTimezone(),
    locale: browserLocale(),
    address1: "",
    city: "",
    province: "",
    postalCode: "",
    phone: "",
    email: "",
    taxNumber: "",
  });
  const [owner, setOwner] = useState({ firstName: "", lastName: "", email: "", password: "", confirm: "" });
  // A deployed install asks for proof that you run it: the SETUP_TOKEN secret, or a one-time code printed in the server log.
  const setupStatus = useQuery({
    queryKey: ["setup-status"],
    queryFn: () =>
      apiGet<{ needsSetup: boolean; setupCodeRequired?: boolean; setupCodeKind?: "token" | "code" | null }>("/api/setup/status"),
    staleTime: Infinity,
    meta: { silentError: true },
  });
  const setupCodeRequired = setupStatus.data?.setupCodeRequired === true;
  const setupCodeIsToken = setupStatus.data?.setupCodeKind === "token";
  const [setupCode, setSetupCode] = useState("");

  const countries = useMemo(() => countryOptions(), []);
  const currencies = useMemo(() => currencyOptions(), []);
  const timezones = useMemo(() => timezoneOptions(), []);
  const locales = useMemo(() => localeOptions(), []);

  const setBiz = (key: keyof typeof business, value: string) => setBusiness((b) => ({ ...b, [key]: value }));
  const setOwn = (key: keyof typeof owner, value: string) => setOwner((o) => ({ ...o, [key]: value }));

  const submitBusiness = (e: FormEvent) => {
    e.preventDefault();
    if (!business.name.trim()) return setError("Enter your business name.");
    if (!business.country) return setError("Choose your country.");
    if (!business.currency) return setError("Choose your base currency.");
    if (!business.timezone) return setError("Choose your timezone.");
    if (business.email.trim() && !EMAIL_RE.test(business.email.trim())) return setError("The business email doesn't look right.");
    setError(null);
    setStep("owner");
  };

  const submitOwner = async (e: FormEvent) => {
    e.preventDefault();
    if (!owner.firstName.trim()) return setError("Enter your first name.");
    if (!EMAIL_RE.test(owner.email.trim())) return setError("Enter a valid email address.");
    const problem = passwordProblem(owner.password, owner.confirm);
    if (problem) return setError(problem);
    if (setupCodeRequired && !setupCode.trim()) {
      return setError(setupCodeIsToken ? "Enter your SETUP_TOKEN." : "Enter the setup code from the server log.");
    }
    setError(null);
    setSubmitting(true);
    try {
      const trimmed = Object.fromEntries(Object.entries(business).map(([k, v]) => [k, v.trim()]));
      const optional = (v: string) => (v ? v : undefined);
      await apiSend("/api/setup", "POST", {
        business: {
          name: trimmed.name,
          country: trimmed.country,
          currency: trimmed.currency,
          timezone: trimmed.timezone,
          locale: optional(trimmed.locale),
          address1: optional(trimmed.address1),
          city: optional(trimmed.city),
          province: optional(trimmed.province),
          postalCode: optional(trimmed.postalCode),
          phone: optional(trimmed.phone),
          email: optional(trimmed.email),
          taxNumber: optional(trimmed.taxNumber),
        },
        owner: {
          firstName: owner.firstName.trim(),
          lastName: owner.lastName.trim(),
          email: owner.email.trim(),
          password: owner.password,
        },
        ...(setupCodeRequired ? { setupCode: setupCode.trim() } : {}),
      });
      setOwner((o) => ({ ...o, password: "", confirm: "" }));
      setStep("import");
    } catch (err) {
      setError(errorMessage(err, "Setup failed. Please try again."));
    } finally {
      setSubmitting(false);
    }
  };

  /** Leaves the wizard for the import page (the owner is already signed in after setup). */
  const openImport = async () => {
    setSubmitting(true);
    try {
      await navigate({ to: IMPORT_PAGE_PATH });
      await onFinished();
    } finally {
      setSubmitting(false);
    }
  };

  const finish = async () => {
    setSubmitting(true);
    try {
      await onFinished();
    } finally {
      setSubmitting(false);
    }
  };

  const stepIndex = STEPS.findIndex((s) => s.key === step);

  return (
    <AuthLayout wide>
      <ol className="setup-steps" aria-label="Setup progress">
        {STEPS.map((s, i) => (
          <li key={s.key} className={i < stepIndex ? "done" : i === stepIndex ? "current" : ""}>
            <span className="setup-step-dot">{i < stepIndex ? <Check size={12} /> : i + 1}</span>
            {s.label}
          </li>
        ))}
      </ol>

      {step === "business" ? (
        <form className="auth-form" onSubmit={submitBusiness} noValidate>
          <h1 className="auth-title">Welcome to {APP_NAME}</h1>
          <p className="muted" style={{ marginTop: 0 }}>
            Let's set up your business. You can change any of this later in Settings.
          </p>
          <FormError message={error} />
          <div className="form-grid">
            <div className="field full">
              <label htmlFor="biz-name">Business name *</label>
              <input id="biz-name" className="input" autoFocus placeholder="Acme Inc." value={business.name} onChange={(e) => setBiz("name", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-country">Country *</label>
              <select
                id="biz-country"
                className="select"
                value={business.country}
                onChange={(e) => {
                  const country = e.target.value;
                  setBusiness((b) => ({ ...b, country, currency: defaultCurrencyForCountry(country) || b.currency }));
                }}
              >
                <option value="">Choose a country…</option>
                {countries.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="biz-currency">Base currency *</label>
              <select id="biz-currency" className="select" value={business.currency} onChange={(e) => setBiz("currency", e.target.value)}>
                <option value="">Choose a currency…</option>
                {currencies.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="biz-timezone">Timezone *</label>
              <select id="biz-timezone" className="select" value={business.timezone} onChange={(e) => setBiz("timezone", e.target.value)}>
                {timezones.map((z) => (
                  <option key={z.value} value={z.value}>{z.label}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="biz-locale">Number & date format</label>
              <select id="biz-locale" className="select" value={business.locale} onChange={(e) => setBiz("locale", e.target.value)}>
                {locales.map((l) => (
                  <option key={l.value} value={l.value}>{l.label}</option>
                ))}
              </select>
            </div>
            <div className="field full">
              <label htmlFor="biz-address">Street address</label>
              <input id="biz-address" className="input" autoComplete="street-address" value={business.address1} onChange={(e) => setBiz("address1", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-city">City</label>
              <input id="biz-city" className="input" autoComplete="address-level2" value={business.city} onChange={(e) => setBiz("city", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-province">State / province / region</label>
              <input id="biz-province" className="input" autoComplete="address-level1" value={business.province} onChange={(e) => setBiz("province", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-postal">Postal / ZIP code</label>
              <input id="biz-postal" className="input" autoComplete="postal-code" value={business.postalCode} onChange={(e) => setBiz("postalCode", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-phone">Phone</label>
              <input id="biz-phone" className="input" type="tel" autoComplete="tel" value={business.phone} onChange={(e) => setBiz("phone", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-email">Business email</label>
              <input id="biz-email" className="input" type="email" placeholder="billing@example.com" value={business.email} onChange={(e) => setBiz("email", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="biz-tax">Tax registration number</label>
              <input id="biz-tax" className="input" placeholder="Optional (VAT / GST / sales tax ID)" value={business.taxNumber} onChange={(e) => setBiz("taxNumber", e.target.value)} />
            </div>
          </div>
          <div className="auth-actions">
            <button type="submit" className="btn primary">Continue</button>
          </div>
        </form>
      ) : null}

      {step === "owner" ? (
        <form className="auth-form" onSubmit={submitOwner} noValidate>
          <h1 className="auth-title">Create your owner account</h1>
          <p className="muted" style={{ marginTop: 0 }}>
            This account has full access to <strong>{business.name.trim()}</strong>. You can invite your team later.
          </p>
          <FormError message={error} />
          <div className="form-grid">
            <div className="field">
              <label htmlFor="owner-first">First name *</label>
              <input id="owner-first" className="input" autoFocus autoComplete="given-name" placeholder="Jane" value={owner.firstName} onChange={(e) => setOwn("firstName", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="owner-last">Last name</label>
              <input id="owner-last" className="input" autoComplete="family-name" placeholder="Doe" value={owner.lastName} onChange={(e) => setOwn("lastName", e.target.value)} />
            </div>
            <div className="field full">
              <label htmlFor="owner-email">Email *</label>
              <input id="owner-email" className="input" type="email" autoComplete="email" placeholder="jane@example.com" value={owner.email} onChange={(e) => setOwn("email", e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="owner-password">Password *</label>
              <input id="owner-password" className="input" type="password" autoComplete="new-password" value={owner.password} onChange={(e) => setOwn("password", e.target.value)} />
              <span className="field-hint">At least {MIN_PASSWORD_LENGTH} characters.</span>
            </div>
            <div className="field">
              <label htmlFor="owner-confirm">Confirm password *</label>
              <input id="owner-confirm" className="input" type="password" autoComplete="new-password" value={owner.confirm} onChange={(e) => setOwn("confirm", e.target.value)} />
            </div>
            {setupCodeRequired ? (
              <div className="field full">
                <label htmlFor="setup-code">{setupCodeIsToken ? "Setup token *" : "Setup code (from the server log) *"}</label>
                <input id="setup-code" className="input" autoComplete="off" spellCheck={false} value={setupCode} onChange={(e) => setSetupCode(e.target.value)} />
                <span className="field-hint">
                  {setupCodeIsToken ? (
                    <>Enter the SETUP_TOKEN secret you set on the server. It proves you run this deployment.</>
                  ) : (
                    <>
                      To prove you run this deployment, {APP_NAME} printed a one-time setup code to the server log. Run{" "}
                      <code>npx wrangler tail</code>, reload this page, and copy the code from the log.
                    </>
                  )}
                </span>
              </div>
            ) : null}
          </div>
          <div className="auth-actions">
            <button type="button" className="btn ghost" onClick={() => { setError(null); setStep("business"); }} disabled={submitting}>
              Back
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              {submitting ? "Creating account…" : "Create account"}
            </button>
          </div>
        </form>
      ) : null}

      {step === "import" ? (
        <div className="auth-form">
          <h1 className="auth-title">Coming from FreshBooks?</h1>
          <p className="muted" style={{ marginTop: 0 }}>
            {APP_NAME} can import your clients, invoices, estimates, payments, expenses with their receipts, and more from a
            FreshBooks account, right here in the app. You connect your own FreshBooks app, and the import runs in the
            background. You can also do it later from Settings → Import from FreshBooks.
          </p>
          <p style={{ margin: 0 }}>
            <a href={IMPORT_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="link-btn">
              How the import works ↗
            </a>
          </p>
          <div className="auth-actions">
            <button type="button" className="btn ghost" onClick={() => setStep("done")} disabled={submitting}>
              Skip, start fresh
            </button>
            <button type="button" className="btn primary" onClick={openImport} disabled={submitting}>
              {submitting ? "Loading…" : "Import from FreshBooks"}
            </button>
          </div>
        </div>
      ) : null}

      {step === "done" ? (
        <div className="auth-form">
          <h1 className="auth-title">You're all set</h1>
          <p className="muted" style={{ marginTop: 0 }}>
            <strong>{business.name.trim()}</strong> is ready. Next, review your taxes and invoice settings, then add your
            first client.
          </p>
          <div className="auth-actions">
            <button type="button" className="btn primary" onClick={finish} disabled={submitting}>
              {submitting ? "Loading…" : "Go to dashboard"}
            </button>
          </div>
        </div>
      ) : null}
    </AuthLayout>
  );
}
