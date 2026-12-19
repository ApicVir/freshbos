/**
 * The business this tab shows (#290). Each tab keeps its own (sessionStorage), and every staff API
 * request it makes names it (`X-Freshbos-Business`), so switching business in one tab never moves
 * another tab's saves. The `freshbos_business` cookie remembers the business switched to last, for
 * new tabs and for requests that can't carry a header (links, images, downloads).
 *
 * Client pages (/view, /sign, /portal, /c) use their own link's business instead
 * (src/client/pages/documents/portal-data.ts).
 */
const KEY = "freshbos.business";
const ID = /^biz_[a-f0-9]{10}$/;
const COOKIE = "freshbos_business";

function cookieBusiness(): string | null {
  const match = /(?:^|;\s*)freshbos_business=([^;]+)/.exec(document.cookie);
  const value = match?.[1] ? decodeURIComponent(match[1]) : null;
  return value && ID.test(value) ? value : null;
}

/** The tab's business id, or null (the install's first business). */
export function tabBusiness(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.sessionStorage.getItem(KEY);
    return stored && ID.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Makes `businessId` this tab's business from now on (no reload), e.g. right after signing in. */
export function setTabBusiness(businessId: string): void {
  try {
    window.sessionStorage.setItem(KEY, businessId);
  } catch {
    // The cookie the server set still says.
  }
}

/** Opens a business in this tab: remembered for the tab and as the last one, then a fresh load. */
export function switchBusiness(businessId: string, to = "/"): void {
  try {
    window.sessionStorage.setItem(KEY, businessId);
  } catch {
    // Private mode: the cookie still says.
  }
  document.cookie = `${COOKIE}=${encodeURIComponent(businessId)}; Path=/; SameSite=Lax; Max-Age=31536000`;
  window.location.assign(to);
}

/** Staff API paths (not the client pages' public and portal APIs). */
function isStaffApi(url: URL): boolean {
  return (
    url.origin === window.location.origin &&
    url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/api/public/") &&
    !url.pathname.startsWith("/api/portal")
  );
}

let installed = false;

/**
 * Remembers the tab's business on its first load (the cookie's, as it was when the tab opened) and
 * adds `X-Freshbos-Business` to the tab's staff API requests.
 */
export function installTabBusiness(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("business");
    if (fromUrl && ID.test(fromUrl)) window.sessionStorage.setItem(KEY, fromUrl);
    else if (!window.sessionStorage.getItem(KEY)) {
      const fromCookie = cookieBusiness();
      if (fromCookie) window.sessionStorage.setItem(KEY, fromCookie);
    }
  } catch {
    // No sessionStorage: requests follow the cookie.
  }
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const business = tabBusiness();
    if (!business) return original(input, init);
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      window.location.href,
    );
    if (!isStaffApi(url)) return original(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has("X-Freshbos-Business")) headers.set("X-Freshbos-Business", business);
    return original(input, { ...init, headers });
  };
}
