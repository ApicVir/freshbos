/**
 * A plugin's only way out (docs/plugins.md). Its requests go to the hosts in its manifest, over
 * https. The key is added here and blanked out of the answer, so the plugin never holds it.
 */
export type OutboundProps = { hosts: string[]; header: string; prefix: string; key: string };

const TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;
const REQUEST_HEADERS = ["accept", "content-type", "if-none-match"];
/** Cookies are the other app's business; the rest no longer fits once the body has been read. */
const DROPPED_HEADERS = ["set-cookie", "content-encoding", "content-length", "transfer-encoding"];

const refuse = (status: number, error: string) => Response.json({ error }, { status });

async function readUpTo(res: Response, limit: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function sendForPlugin(
  request: Request,
  { hosts, header, prefix, key }: OutboundProps,
  send: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || !hosts.includes(url.host))
    return refuse(403, `This plugin may not reach ${url.protocol}//${url.host}`);

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set(header, prefix + key);

  let res: Response;
  let text: string | null;
  try {
    res = await send(`https://${url.host}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body ? await request.arrayBuffer() : undefined,
      // Followed, a redirect could carry the key to another host.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await readUpTo(res, MAX_ANSWER_BYTES);
  } catch {
    return refuse(502, `${url.host} didn't answer`);
  }
  if (text === null) return refuse(502, `${url.host} sent more than 5 MB`);

  const blank = (value: string) => value.replaceAll(key, "[key]");
  const answer = new Headers();
  for (const [name, value] of res.headers)
    if (!DROPPED_HEADERS.includes(name.toLowerCase())) answer.append(name, blank(value));
  const empty = [204, 205, 304].includes(res.status);
  return new Response(empty ? null : blank(text), { status: res.status, headers: answer });
}
