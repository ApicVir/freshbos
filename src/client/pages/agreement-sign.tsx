// The signing page for agreements (#361): /sign/:token, one private link per signer. Public: it only
// calls /api/public/agreements/:token, in the agreement's language (src/shared/agreement-i18n.ts).
// The client portal shows the same page at /portal/agreements/:id (#408), through
// /api/portal/agreements/:id, which signs as the signed-in address (read only if it isn't a signer).
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { agreementTranslator } from "../../shared/agreement-i18n";
import { documentTranslator } from "../../shared/document-i18n";
import { DocumentStatusBanner } from "../components/kit";
import { RichTextView } from "../components/kit/RichText";
import { SignaturePad, signatureProblem } from "../components/signature-pad";
import type { SignatureValue } from "../components/signature-pad";
import { Loading } from "../components/ui";
import { PortalShell } from "./public-portal";
import { PublicFetchError, publicGet, publicPost } from "./documents/portal-data";

type SignerStatus = "pending" | "waiting" | "sent" | "viewed" | "signed" | "declined";

type PublicAgreement = {
  agreement: {
    number: string;
    title: string;
    contentHtml: string;
    contentHash: string | null;
    status: string;
    effectiveDate: string | null;
    expiresOn: string | null;
    completedAt: string | null;
    signingOrder: boolean;
    requiresCountersign: boolean;
    language: string;
    locale: string;
    clientName: string | null;
    intact: boolean;
    hasSignedPdf: boolean;
    countersignedBy: string | null;
  };
  business: { name: string; email: string; phone: string; address: string };
  signers: Array<{
    position: number;
    name: string;
    status: SignerStatus;
    signedAt: string | null;
    isYou: boolean;
  }>;
  /** Null in the client portal for an address that isn't one of the signers (read only). */
  you: {
    name: string;
    status: SignerStatus;
    signedAt: string | null;
    canSign: boolean;
    yourTurn: boolean;
  } | null;
};

function fmtDate(locale: string, iso: string | null | undefined): string {
  if (!iso) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? "UTC" : undefined,
    }).format(d);
  } catch {
    return iso.slice(0, 10);
  }
}

export function AgreementSignPage() {
  const { token = "" } = useParams({ strict: false }) as { token?: string };
  return (
    <AgreementSigning url={token ? `/api/public/agreements/${encodeURIComponent(token)}` : ""} />
  );
}

/** An agreement in the client portal (/portal/agreements/:agreementId). */
export function PortalAgreementPage() {
  const { agreementId = "" } = useParams({ strict: false }) as { agreementId?: string };
  return (
    <AgreementSigning
      portal
      url={agreementId ? `/api/portal/agreements/${encodeURIComponent(agreementId)}` : ""}
    />
  );
}

/** The agreement behind `url` (its API: GET, /viewed, /sign, /decline, /pdf). */
function AgreementSigning({ url, portal = false }: { url: string; portal?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({
    enabled: Boolean(url),
    queryKey: ["public-agreement", url],
    queryFn: () => publicGet<{ data: PublicAgreement }>(url).then((r) => r.data),
    retry: false,
  });
  const data = q.data;
  const t = useMemo(() => agreementTranslator(data?.agreement.language), [data]);
  const [signature, setSignature] = useState<SignatureValue>({
    type: "typed",
    text: "",
    image: null,
  });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const viewed = useRef(false);
  const language = data?.agreement.language;

  // The whole page is in the agreement's language, so screen readers read it with the right rules.
  useEffect(() => {
    if (!language || typeof document === "undefined") return;
    const root = document.documentElement;
    const before = root.lang;
    root.lang = language;
    return () => {
      root.lang = before;
    };
  }, [language]);

  useEffect(() => {
    const name = data?.you?.name;
    if (name && !signature.text) setSignature((s) => (s.text ? s : { ...s, text: name }));
    if (data && !viewed.current && data.you?.canSign) {
      viewed.current = true;
      void publicPost(`${url}/viewed`, {});
    }
  }, [data, signature.text, url]);

  if (!url || q.isError) {
    // The portal session ended: back to the sign-in page.
    if (portal && q.error instanceof PublicFetchError && q.error.status === 401) {
      window.location.assign("/portal");
      return <Loading />;
    }
    const notFound = q.error instanceof PublicFetchError && q.error.status === 404;
    const en = agreementTranslator("en");
    return (
      <PortalShell>
        <div
          className="card pad"
          style={{ textAlign: "center", padding: "48px 32px", maxWidth: 560, margin: "48px auto" }}
        >
          <h2 style={{ marginTop: 0 }}>{notFound || !url ? en("notFound") : en("signError")}</h2>
          {portal ? (
            <a className="btn" href="/portal">
              {documentTranslator("en")("backToAccount")}
            </a>
          ) : (
            <p className="muted">{en("notFoundHint")}</p>
          )}
        </div>
      </PortalShell>
    );
  }
  if (q.isLoading || !data) return <Loading />;

  const { agreement, business, signers, you } = data;
  const locale = agreement.locale;
  const reload = () => qc.invalidateQueries({ queryKey: ["public-agreement", url] });
  const dt = documentTranslator(agreement.language);

  const sign = async () => {
    setError("");
    const problem = signatureProblem(signature);
    if (problem) return setError(problem === "name" ? t("nameRequired") : t("drawEmpty"));
    if (!consent) return setError(t("consentRequired"));
    setBusy(true);
    try {
      const res = await publicPost<{ code?: string }>(`${url}/sign`, {
        signature: {
          type: signature.type,
          text: signature.text,
          ...(signature.type === "drawn" ? { image: signature.image } : {}),
        },
        consent: true,
        contentHash: agreement.contentHash,
      });
      if (!res.ok) {
        setError(
          res.data.code === "content_changed"
            ? t("changedError", { business: business.name })
            : res.data.error || t("signError"),
        );
        return;
      }
      await reload();
    } catch {
      setError(t("signError"));
    } finally {
      setBusy(false);
    }
  };

  const decline = async () => {
    setBusy(true);
    setError("");
    const res = await publicPost(`${url}/decline`, { reason });
    setBusy(false);
    if (!res.ok) return setError(res.data.error || t("signError"));
    setDeclining(false);
    await reload();
  };

  const status = agreement.status;
  const banner = (() => {
    if (!agreement.intact)
      return { tone: "overdue", text: t("changedError", { business: business.name }) };
    if (status === "completed")
      return {
        tone: "paid",
        text: t("completed", { date: fmtDate(locale, agreement.completedAt) }),
      };
    if (status === "voided")
      return { tone: "overdue", text: t("voided", { business: business.name }) };
    if (status === "expired")
      return {
        tone: "overdue",
        text: t("expired", { date: fmtDate(locale, agreement.expiresOn) }),
      };
    if (status === "declined")
      return {
        tone: "overdue",
        text: you?.status === "declined" ? t("declinedByYou") : t("declined"),
      };
    if (status === "awaiting_countersign")
      return { tone: "sent", text: t("awaitingCountersign", { business: business.name }) };
    if (!you) return { tone: "sent", text: dt("agreementViewOnly") };
    if (you.status === "signed")
      return {
        tone: "paid",
        text: `${t("signedThanks", { date: fmtDate(locale, you.signedAt) })} ${t("waitingForOthers")}`,
      };
    if (!you.yourTurn) return { tone: "sent", text: t("notYourTurn") };
    return {
      tone: "sent",
      text: agreement.expiresOn
        ? `${t("reviewAndSign")} · ${t("signBy", { date: fmtDate(locale, agreement.expiresOn) })}`
        : t("reviewAndSign"),
    };
  })();

  const statusText = (s: PublicAgreement["signers"][number]) => {
    if (s.status === "signed") return t("statusSigned", { date: fmtDate(locale, s.signedAt) });
    if (s.status === "declined") return t("statusDeclined");
    if (s.status === "viewed") return t("statusViewed");
    if (s.status === "waiting" || s.status === "pending") return t("statusWaiting");
    return t("statusSent");
  };

  return (
    <PortalShell
      company={{
        name: business.name,
        email: business.email,
        phone: business.phone,
        street: "",
        cityProvincePostal: "",
        country: "",
      }}
      title={`${agreement.title} · ${business.name}`}
      t={documentTranslator(agreement.language)}
      ownHeading
      actions={
        <>
          {portal ? (
            <a className="btn" href="/portal">
              {dt("backToAccount")}
            </a>
          ) : null}
          {/* The portal offers the signed PDF only. */}
          {!portal || status === "completed" ? (
            <a className="btn" href={`${url}/pdf`}>
              {status === "completed" ? t("downloadSigned") : t("downloadPdf")}
            </a>
          ) : null}
          <button type="button" className="btn" onClick={() => window.print()}>
            {t("print")}
          </button>
        </>
      }
    >
      <div lang={agreement.language}>
        <div className="no-print" style={{ marginBottom: 14 }} role="status">
          <DocumentStatusBanner status={banner.tone} message={banner.text} />
        </div>
        <article className="card pad" style={{ padding: "32px 36px" }}>
          <div className="muted" style={{ fontSize: 13 }}>
            {t("agreementNo", { number: agreement.number })} ·{" "}
            {t("from", { business: business.name })}
          </div>
          <h1 style={{ margin: "6px 0 4px", fontSize: 24 }}>{agreement.title}</h1>
          <div className="muted" style={{ fontSize: 13, marginBottom: 18 }}>
            {[
              agreement.clientName
                ? t("labelValue", { label: t("preparedFor"), value: agreement.clientName })
                : "",
              agreement.effectiveDate
                ? t("labelValue", {
                    label: t("effectiveDate"),
                    value: fmtDate(locale, agreement.effectiveDate),
                  })
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <RichTextView
            html={agreement.contentHtml}
            imageSrc={(fileId) => `${url}/images/${encodeURIComponent(fileId)}`}
          />
        </article>

        <section className="card pad" style={{ marginTop: 16 }} aria-labelledby="signers-heading">
          <h2 id="signers-heading" style={{ fontSize: 16, marginTop: 0 }}>
            {t("signers")}
          </h2>
          <ol style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 6 }}>
            {signers.map((s) => (
              <li key={s.position}>
                <strong>{s.name}</strong>
                {s.isYou ? ` (${t("you")})` : ""} · <span className="muted">{statusText(s)}</span>
              </li>
            ))}
            {agreement.countersignedBy ? (
              <li>
                <strong>{agreement.countersignedBy}</strong> ·{" "}
                <span className="muted">{t("countersignedBy", { business: business.name })}</span>
              </li>
            ) : null}
          </ol>
        </section>

        {you?.canSign ? (
          <section
            className="card pad no-print"
            style={{ marginTop: 16, marginBottom: 32 }}
            aria-labelledby="sign-heading"
          >
            <h2 id="sign-heading" style={{ fontSize: 16, marginTop: 0 }}>
              {t("yourSignature")}
            </h2>
            <SignaturePad
              value={signature}
              onChange={setSignature}
              labels={{
                typeTab: t("typeTab"),
                drawTab: t("drawTab"),
                typeLabel: t("typeLabel"),
                drawLabel: t("drawLabel"),
                drawHint: t("drawHint"),
                clear: t("clear"),
              }}
            />
            <label
              style={{
                display: "flex",
                gap: 8,
                alignItems: "flex-start",
                marginTop: 14,
                fontSize: 13.5,
              }}
            >
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <span>{t("consent")}</span>
            </label>
            {error ? (
              <div role="alert" style={{ color: "#b91c1c", marginTop: 10, fontSize: 13.5 }}>
                {error}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void sign()}
              >
                {busy ? t("signing") : t("sign")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setDeclining((v) => !v)}
              >
                {t("decline")}
              </button>
            </div>
            {declining ? (
              <div style={{ marginTop: 14, display: "grid", gap: 8 }}>
                <label htmlFor="decline-reason" style={{ fontWeight: 600, fontSize: 13 }}>
                  {t("declineReason")}
                </label>
                <textarea
                  id="decline-reason"
                  className="input"
                  rows={3}
                  maxLength={1000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    onClick={() => void decline()}
                  >
                    {t("declineConfirm")}
                  </button>
                  <button type="button" className="btn" onClick={() => setDeclining(false)}>
                    {t("cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    </PortalShell>
  );
}
