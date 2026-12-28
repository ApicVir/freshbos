/** What a plugin can reach and see (#1017), and which manifests are refused. */
import { describe, expect, it, vi } from "vite-plus/test";
import togglManifest from "../../../plugins/toggl/plugin.json";
import { PluginManifest } from "./manifest";
import { sendForPlugin } from "./outbound";

const KEY = "timer_sk_not_a_real_key";
const props = {
  hosts: ["api.timer.example"],
  header: "Authorization",
  prefix: "Bearer ",
  key: KEY,
};
const answering = (body: BodyInit | null, init?: ResponseInit) =>
  vi.fn(async (_url: string, _init: RequestInit) => new Response(body, init));
const ask = (url: string, send = answering("{}"), init?: RequestInit) =>
  sendForPlugin(new Request(url, init), props, send);

describe("a plugin's way out", () => {
  it("adds the key, whatever the plugin put there itself", async () => {
    const send = answering("{}");
    await ask("https://api.timer.example/time?page=2", send, {
      method: "POST",
      headers: { Authorization: "mine", Cookie: "a=b", "Content-Type": "application/json" },
      body: '{"name":"Acme"}',
    });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://api.timer.example/time?page=2");
    expect(Object.fromEntries(init.headers as Headers)).toEqual({
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    });
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"name":"Acme"}');
    expect(init.redirect).toBe("manual");
  });

  it("reaches no other host, port or plain http", async () => {
    for (const url of [
      "https://evil.example/",
      "https://api.timer.example.evil.example/",
      "https://api.timer.example:8443/",
      "http://api.timer.example/",
    ]) {
      const send = answering("{}");
      expect((await ask(url, send)).status, url).toBe(403);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("blanks the key out of what comes back, and passes no cookies on", async () => {
    const res = await ask(
      "https://api.timer.example/me",
      answering(`{"token":"${KEY}"}`, {
        status: 302,
        headers: {
          Location: `https://elsewhere.example/?key=${KEY}`,
          "Set-Cookie": "session=1",
          "X-Quota": "30",
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(await res.text()).toBe('{"token":"[key]"}');
    expect(res.headers.get("location")).toBe("https://elsewhere.example/?key=[key]");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-quota")).toBe("30");
  });

  it("answers with an error when the other app is down, sends too much or sends nothing", async () => {
    const down = vi.fn(async () => {
      throw new Error(`connect failed with ${KEY}`);
    });
    const failed = await ask("https://api.timer.example/", down);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(KEY);
    const big = await ask("https://api.timer.example/", answering("x".repeat(6 * 1024 * 1024)));
    expect(big.status).toBe(502);
    const empty = await ask("https://api.timer.example/", answering(null, { status: 204 }));
    expect(empty.status).toBe(204);
  });
});

describe("a plugin's manifest", () => {
  it("is refused with anything BosBooks doesn't know", () => {
    expect(PluginManifest.safeParse(togglManifest).success).toBe(true);
    for (const wrong of [
      { permissions: ["invoices:write"] },
      { permissions: [] },
      { hosts: ["*.toggl.com"] },
      { hosts: ["127.0.0.1"] },
      { hosts: ["localhost"] },
      { hosts: ["focus.toggl.com:8443"] },
      { hosts: [] },
      { id: "../toggl" },
      { manifestVersion: 2 },
      { surprise: true },
      { key: { ...togglManifest.key, header: "Host" } },
    ])
      expect(
        PluginManifest.safeParse({ ...togglManifest, ...wrong }).success,
        JSON.stringify(wrong),
      ).toBe(false);
  });
});
