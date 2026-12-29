import { APP_NAME } from "../shared/app-info";

/**
 * Cloudflare's daily limits on the rows Durable Objects read and write on the Workers Free plan, reset
 * at 00:00 UTC. Past the one for writes (100,000 a day for the account) any write may be refused, and
 * `setAlarm()` is one. https://developers.cloudflare.com/durable-objects/platform/pricing/
 */
export const DAILY_LIMIT_MESSAGE = `${APP_NAME} has used up the database reads or writes Cloudflare's free plan allows in a day. It works again after 00:00 UTC, when the limit resets, or sooner on the Workers Paid plan.`;

/**
 * Cloudflare's docs don't give the error's text. Reports quote "Exceeded allowed rows written in
 * Durable Objects free tier." and "rows read" (#20), so match it loosely. Drizzle keeps it as `cause`.
 */
export function isDailyLimitError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${String(err.cause)}` : String(err);
  return /rows[ _](read|written)/i.test(text) && /free tier/i.test(text);
}
