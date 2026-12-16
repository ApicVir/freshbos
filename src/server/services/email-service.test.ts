import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMimeMessage, createEmailTransport, type EmailTransportConfig, parseAddressList } from "./email-service";

const baseConfig: EmailTransportConfig = {
  provider: "smtp",
  apiKey: null,
  host: null,
  port: 587,
  secure: false,
  user: null,
  pass: null,
  from: "billing@example.com",
  fromName: "Acme Inc.",
  allowInsecure: false,
};

const message = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: [],
  subject: "Invoice 0001",
  body: "Hello",
  pdfAttachment: { filename: "Invoice-0001.pdf", buffer: Buffer.from("%PDF-1.4") },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("email transports", () => {
  it("returns null when the selected provider is not configured", () => {
    expect(createEmailTransport({ ...baseConfig })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, provider: "resend" })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, host: "smtp.example.com", from: null })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, host: "smtp.example.com" })?.provider).toBe("smtp");
  });

  it("sends through the Resend HTTP API", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const transport = createEmailTransport({ ...baseConfig, provider: "resend", apiKey: "re_test" })!;
    const result = await transport.send(message);
    expect(result.response).toContain("msg_1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    const body = JSON.parse(String(init.body));
    expect(body.to).toEqual(["jane@example.com"]);
    expect(body.from).toBe('"Acme Inc." <billing@example.com>');
    expect(body.attachments[0].filename).toBe("Invoice-0001.pdf");
  });

  it("reports Postmark errors as failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ErrorCode: 300, Message: "Invalid email" }), { status: 422 })));
    const transport = createEmailTransport({ ...baseConfig, provider: "postmark", apiKey: "pm_test" })!;
    await expect(transport.send(message)).rejects.toThrow(/Invalid email/);
  });
});

describe("MIME building", () => {
  it("strips CR/LF from headers so a subject cannot add recipients", () => {
    const mime = buildMimeMessage({ ...message, subject: "Hi\r\nBcc: evil@example.com", pdfAttachment: null });
    const headerBlock = mime.split("\r\n\r\n")[0];
    expect(headerBlock).not.toMatch(/^Bcc:/m);
  });

  it("rejects invalid recipient addresses", () => {
    expect(() => parseAddressList("jane@example.com, not-an-email")).toThrow(/Invalid email address/);
  });
});
