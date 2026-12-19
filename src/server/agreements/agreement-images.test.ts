/**
 * Images in agreement text (#409): kept when they're stored files, served to signers through their
 * link (only the ones the text shows), drawn in the PDF, and part of the content fingerprint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { files } from "../../db/schema";
import { agreementHashInput, sha256Hex } from "../../shared/agreements";
import { resetRateLimit } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let owner = "";
let sends: Array<{ to: string[]; text: string }>;
let png: Uint8Array;

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
/** A real 3×2 RGB PNG. */
async function tinyPng(): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, 3);
  v.setUint32(4, 2);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array([
    0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 10, 20, 30, 40, 50, 60, 70, 80, 90,
  ]);
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function storeImage(sourceId: string, bytes: Uint8Array) {
  await t.storage.put(`uploads/${sourceId}`, bytes, "image/png");
  t.db
    .insert(files)
    .values({
      sourceId,
      originalFilename: `${sourceId}.png`,
      localPath: `uploads/${sourceId}`,
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
}

beforeEach(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  for (const bucket of ["agreement", "agreement-sign", "attachment", "pdf"])
    resetRateLimit(`public:${bucket}:unknown`);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  png = await tinyPng();
  await storeImage("img-logo", png);
  await storeImage("img-other", png);
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

const BODY =
  '<p>Acme Inc. builds the site.</p><img data-file-id="img-logo" alt="Site map">' +
  '<img data-file-id="no-such-file" alt="gone">';

async function sentAgreement() {
  t.setCookie(owner);
  const created = await t.request("POST", "/api/agreements", {
    title: "Website agreement",
    bodyHtml: BODY,
    signers: [{ name: "Sam Client", email: "sam@example.com" }],
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const id = created.json.data.sourceId as string;
  const sent = await t.request("POST", `/api/agreements/${id}/send`, {});
  expect(sent.status, JSON.stringify(sent.json)).toBe(200);
  const mail = sends.find((s) => s.to.includes("sam@example.com"))!;
  const token = /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text)![1];
  return { id, token, data: sent.json.data as Record<string, any> };
}

describe("images in agreements", () => {
  it("keeps stored images, drops unknown ones, and fingerprints the image bytes", async () => {
    const { data } = await sentAgreement();
    expect(data.contentHtml).toBe(
      '<p>Acme Inc. builds the site.</p><img data-file-id="img-logo" alt="Site map">',
    );
    const withImage = await sha256Hex(
      agreementHashInput(data.title, data.contentHtml, [
        { fileId: "img-logo", sha256: await sha256Hex(png) },
      ]),
    );
    expect(data.contentHash).toBe(withImage);
    expect(data.contentHash).not.toBe(
      await sha256Hex(agreementHashInput(data.title, data.contentHtml)),
    );
    expect(data.intact).toBe(true);
  });

  it("serves only the images the text shows, by the signer's link", async () => {
    const { token } = await sentAgreement();
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.contentHtml).toContain('data-file-id="img-logo"');
    const img = await t.app.request(
      `https://books.example.com/api/public/agreements/${token}/images/img-logo`,
    );
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toContain("image/png");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(png);
    for (const other of ["img-other", "no-such-file"]) {
      const res = await t.app.request(
        `https://books.example.com/api/public/agreements/${token}/images/${other}`,
      );
      expect(res.status).toBe(404);
    }
    const bad = await t.app.request(
      "https://books.example.com/api/public/agreements/not-a-token/images/img-logo",
    );
    expect(bad.status).toBe(404);
  });

  it("draws the image in the PDF", async () => {
    const { id } = await sentAgreement();
    const res = await t.app.request(`https://books.example.com/api/agreements/${id}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(res.status).toBe(200);
    const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Width 3 /Height 2");
  });

  it("can't be signed once an image changed after sending", async () => {
    const { id, token } = await sentAgreement();
    const changed = png.slice();
    changed[changed.length - 13] ^= 0xff;
    await t.storage.put("uploads/img-logo", changed, "image/png");
    t.setCookie(owner);
    expect((await t.request("GET", `/api/agreements/${id}`)).json.data.intact).toBe(false);
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.intact).toBe(false);
    const res = await t.request("POST", `/api/public/agreements/${token}/sign`, {
      signature: { type: "typed", text: "Sam Client" },
      consent: true,
    });
    expect(res.status).toBe(409);
  });
});
