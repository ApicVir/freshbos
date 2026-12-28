/**
 * Passkeys (#1495): Better Auth's passkey plugin in the directory. A software authenticator (P-256,
 * "none" attestation) stands in for a phone or security key, so registration and sign-in go through
 * the real WebAuthn verification end to end.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { DIRECTORY_MIGRATIONS } from "../directory/schema";
import { createTestDirectory } from "../directory/test-directory";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createBosBooksAuth, passkeyOptions } from "./better-auth";

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const MEMBER = { email: "casey@example.com", password: "Casey-password-42" };

const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const headers = () => ({
  Origin: ORIGIN,
  "cf-connecting-ip": `192.0.2.${(ipCounter++ % 250) + 1}`,
});

// --- A minimal CBOR encoder: what an authenticator's attestation object needs. ---------------
function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
function cbor(value: unknown): Buffer {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf-8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error("unsupported");
}

const b64url = (b: Buffer) => b.toString("base64url");

/** A platform authenticator holding one P-256 credential per site, like a phone's passkey. */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync(
    "ec",
    { namedCurve: "P-256" },
  );
  private counter = 0;
  private userHandle = "";
  constructor(private readonly origin = ORIGIN) {}

  private rpIdHash(rpId: string) {
    return createHash("sha256").update(rpId).digest();
  }

  create(options: {
    challenge: string;
    rp: { id: string };
    user: { id: string };
  }): Record<string, unknown> {
    this.userHandle = options.user.id;
    const jwk = this.key.publicKey.export({ format: "jwk" });
    const coseKey = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      this.rpIdHash(options.rp.id),
      Buffer.from([0x45]), // user present, user verified, attested credential data
      Buffer.alloc(4),
      Buffer.alloc(16), // AAGUID
      idLength,
      this.credentialId,
      cbor(coseKey),
    ]);
    const attestationObject = cbor(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: "webauthn.create",
        challenge: options.challenge,
        origin: this.origin,
      }),
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  get(options: { challenge: string; rpId: string }, flags = 0x05): Record<string, unknown> {
    this.counter++;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([this.rpIdHash(options.rpId), Buffer.from([flags]), count]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: this.origin }),
    );
    const signer = createSign("SHA256");
    signer.update(Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]));
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signer.sign(this.key.privateKey)),
        userHandle: this.userHandle,
      },
    };
  }
}

async function setUp(app = createTestApp()) {
  apps.push(app);
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return app;
}

/** Adds a passkey for whoever is signed in; returns the authenticator that holds it. */
async function addPasskey(
  app: App,
  confirm: Record<string, unknown> = { password: TEST_OWNER.password },
  name = "Work laptop",
) {
  const authenticator = new SoftAuthenticator();
  const options = await app.request(
    "GET",
    "/api/auth/passkey/generate-register-options",
    undefined,
    headers(),
  );
  expect(options.status, JSON.stringify(options.json)).toBe(200);
  const added = await app.request(
    "POST",
    "/api/auth/passkey/verify-registration",
    { response: authenticator.create(options.json), name, ...confirm },
    headers(),
  );
  return { authenticator, added };
}

async function passkeySignIn(app: App, authenticator: SoftAuthenticator, flags?: number) {
  app.setCookie("");
  const options = await app.request(
    "GET",
    "/api/auth/passkey/generate-authenticate-options",
    undefined,
    headers(),
  );
  expect(options.status).toBe(200);
  return app.request(
    "POST",
    "/api/auth/passkey/verify-authentication",
    { response: authenticator.get(options.json, flags) },
    headers(),
  );
}

describe("passkey options", () => {
  it("are for the host the member signs in on", () => {
    expect(passkeyOptions("http://localhost:5173")).toMatchObject({
      rpID: "localhost",
      origin: "http://localhost:5173",
      rpName: "BosBooks",
    });
    expect(passkeyOptions("https://freshbos.acme.workers.dev")).toMatchObject({
      rpID: "freshbos.acme.workers.dev",
      origin: "https://freshbos.acme.workers.dev",
    });
    expect(passkeyOptions("https://books.example.com")).toMatchObject({
      rpID: "books.example.com",
      authenticatorSelection: { userVerification: "required" },
    });
  });

  it("generates registration options for the signed-in member, and sign-in options for anyone", async () => {
    const directory = createTestDirectory();
    const auth = createBosBooksAuth({
      db: directory.db,
      sqlite: directory.sqlite,
      origin: "http://localhost:5173",
      secret: "s".repeat(32),
    });
    const signIn = await auth.handler(
      new Request("http://localhost:5173/api/auth/passkey/generate-authenticate-options"),
    );
    expect(signIn.status).toBe(200);
    const body = (await signIn.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ rpId: "localhost", userVerification: "required" });
    expect(typeof body.challenge).toBe("string");
    expect(body.allowCredentials).toBeUndefined();
    // Registering needs a session.
    const register = await auth.handler(
      new Request("http://localhost:5173/api/auth/passkey/generate-register-options"),
    );
    expect(register.status).toBe(401);
    directory.sqlite.close();
  });
});

describe("passkey table", () => {
  it("is directory migration 12, with the plugin's columns", () => {
    expect(DIRECTORY_MIGRATIONS.find((m) => m.id === 12)?.name).toBe("passkeys");
    const directory = createTestDirectory();
    const columns = (
      directory.sqlite.prepare(`PRAGMA table_info("auth_passkey")`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(columns.sort()).toEqual(
      [
        "aaguid",
        "backed_up",
        "counter",
        "created_at",
        "credential_id",
        "device_type",
        "id",
        "name",
        "public_key",
        "transports",
        "user_id",
      ].sort(),
    );
    directory.sqlite.close();
  });
});

describe("passkeys", () => {
  it("adds, lists, renames and removes a passkey, and signs in with it", async () => {
    const app = await setUp();
    const { authenticator, added } = await addPasskey(app);
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    expect(added.json).toMatchObject({ name: "Work laptop", deviceType: "singleDevice" });

    const listed = await app.request("GET", "/api/auth/passkey/list-user-passkeys");
    expect(listed.status).toBe(200);
    expect(listed.json).toHaveLength(1);
    const id = listed.json[0].id as string;

    const renamed = await app.request(
      "POST",
      "/api/auth/passkey/update-passkey",
      { id, name: "Phone" },
      headers(),
    );
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
    expect(renamed.json.passkey.name).toBe("Phone");

    const signedIn = await passkeySignIn(app, authenticator);
    expect(signedIn.status, JSON.stringify(signedIn.json)).toBe(200);
    expect(signedIn.json.switchBusiness).toBeUndefined();
    const session = await app.request("GET", "/api/auth/session");
    expect(session.json).toMatchObject({ authenticated: true });
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);

    const events = app.sqlite
      .prepare("SELECT type, payload_json AS payload FROM app_events WHERE type LIKE 'auth.%'")
      .all() as Array<{ type: string; payload: string }>;
    const types = events.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(["auth.passkey.add", "auth.passkey.rename", "auth.login"]),
    );
    expect(
      events.some((e) => e.type === "auth.login" && JSON.parse(e.payload).method === "passkey"),
    ).toBe(true);

    // Removing the last passkey is fine: the password still signs in.
    const removed = await app.request(
      "POST",
      "/api/auth/passkey/delete-passkey",
      { id },
      headers(),
    );
    expect(removed.status).toBe(200);
    expect((await app.request("GET", "/api/auth/passkey/list-user-passkeys")).json).toEqual([]);
    expect((await passkeySignIn(app, authenticator)).status).toBe(401);
    const password = await app.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      headers(),
    );
    expect(password.status).toBe(200);
  });

  it("asks for the password to add one, and a two-factor code when that's on", async () => {
    const app = await setUp();
    expect((await addPasskey(app, {})).added.status).toBe(400);
    expect((await addPasskey(app, { password: "not-the-password" })).added.status).toBe(400);
    expect(app.directory.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_passkey").get()).toEqual({
      n: 0,
    });

    const enabled = await app.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      headers(),
    );
    expect(enabled.status).toBe(200);
    app.directory.sqlite.prepare("UPDATE auth_user SET two_factor_enabled = 1").run();
    const noCode = await addPasskey(app);
    expect(noCode.added.status).toBe(403);
    expect(noCode.added.json.twoFactorRequired).toBe(true);
    const backup = enabled.json.backupCodes[0] as string;
    const withCode = await addPasskey(app, { password: TEST_OWNER.password, code: backup });
    expect(withCode.added.status, JSON.stringify(withCode.added.json)).toBe(200);

    // A passkey sign-in is strong on its own: no two-factor code is asked for.
    const signedIn = await passkeySignIn(app, withCode.authenticator);
    expect(signedIn.status, JSON.stringify(signedIn.json)).toBe(200);
    expect(signedIn.json.twoFactorRedirect).toBeUndefined();
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);
    // While the password still asks for one.
    app.setCookie("");
    const password = await app.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      headers(),
    );
    expect(password.json).toMatchObject({ twoFactorRequired: true, authenticated: false });
  });

  it("lets a login without a password (SSO only) add one only soon after signing in", async () => {
    const app = await setUp();
    app.directory.sqlite.prepare("UPDATE auth_account SET password = NULL").run();
    expect((await addPasskey(app, {})).added.status).toBe(200);
    app.directory.sqlite
      .prepare("UPDATE auth_session SET created_at = ?")
      .run(Date.now() - 11 * 60 * 1000);
    const stale = await addPasskey(app, {});
    expect(stale.added.status).toBe(403);
    expect(stale.added.json.reauth).toBe("signIn");
  });

  it("refuses a sign-in where the authenticator didn't verify the person", async () => {
    const app = await setUp();
    const { authenticator } = await addPasskey(app);
    // User present, not verified.
    const res = await passkeySignIn(app, authenticator, 0x01);
    expect(res.status).not.toBe(200);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
  });

  it("refuses a ceremony from another origin", async () => {
    const app = await setUp();
    const authenticator = new SoftAuthenticator("https://evil.example.net");
    const options = await app.request(
      "GET",
      "/api/auth/passkey/generate-register-options",
      undefined,
      headers(),
    );
    const added = await app.request(
      "POST",
      "/api/auth/passkey/verify-registration",
      { response: authenticator.create(options.json), password: TEST_OWNER.password },
      headers(),
    );
    expect(added.status).toBe(400);
  });

  it("gives a passkey session the member's role, as a password session has", async () => {
    const app = await setUp();
    const owner = app.getCookie();
    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: MEMBER.email,
      role: "employee",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    const memberId = invited.json.data.userSourceId as string;
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    app.setCookie("");
    expect(
      (await app.request("POST", "/api/auth/reset-password", { token, password: MEMBER.password }))
        .status,
    ).toBe(200);
    app.setCookie("");
    expect(
      (
        await app.request(
          "POST",
          "/api/auth/login",
          { identifier: MEMBER.email, password: MEMBER.password },
          headers(),
        )
      ).status,
    ).toBe(200);
    const paths = ["/api/team-members", "/api/settings/business", "/api/resources/clients"];
    const withPassword: number[] = [];
    for (const path of paths) withPassword.push((await app.request("GET", path)).status);
    expect(withPassword).toContain(403);

    const { authenticator, added } = await addPasskey(app, { password: MEMBER.password });
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    expect((await passkeySignIn(app, authenticator)).status).toBe(200);
    const withPasskey: number[] = [];
    for (const path of paths) withPasskey.push((await app.request("GET", path)).status);
    expect(withPasskey).toEqual(withPassword);

    // Archived: the passkey doesn't open the business any more.
    app.setCookie(owner);
    const archived = await app.request("PUT", `/api/team-members/${memberId}`, {
      status: "Archived",
    });
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);
    const refused = await passkeySignIn(app, authenticator);
    expect(refused.status).toBe(403);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
  });

  it("opens the business the person belongs to when the sign-in reached another", async () => {
    const app = await setUp();
    const { authenticator } = await addPasskey(app);
    const other = createSecondBusiness(app);
    apps.push(other);
    const res = await passkeySignIn(other, authenticator);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.switchBusiness).toBe(
      app.directory.service.registerBusiness("primary", "").businessId,
    );
    expect(other.getCookie()).toContain("bosbooks_business=");
  });

  it("keeps someone else's passkeys out of reach", async () => {
    const app = await setUp();
    await addPasskey(app);
    const id = (await app.request("GET", "/api/auth/passkey/list-user-passkeys")).json[0].id;
    app.setCookie("");
    const anonymous = await app.request(
      "POST",
      "/api/auth/passkey/delete-passkey",
      { id },
      headers(),
    );
    expect(anonymous.status).toBe(401);
    expect(app.directory.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_passkey").get()).toEqual({
      n: 1,
    });
  });
});
