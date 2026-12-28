import { QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage } from "../lib/api";
import { canRequest, sessionPermissions } from "../lib/can";
import { notify } from "../lib/notify";

let lastError = { msg: "", at: 0 };
const abandonedLoads = new WeakSet<Promise<unknown>>();

/**
 * A refresh after a save starts a first load over too. React Query only does that for a query that
 * has data already: the answer on its way, read before the save, would stay on the page.
 */
class AppQueryClient extends QueryClient {
  override invalidateQueries(...args: Parameters<QueryClient["invalidateQueries"]>): Promise<void> {
    const [filters, options] = args;
    // Inactive lists aren't refetched. Discard their stale answer and let the next visit load them.
    if (options?.cancelRefetch !== false && filters?.refetchType !== "none")
      for (const query of this.getQueryCache().findAll(filters)) {
        if (
          query.state.data === undefined &&
          query.promise &&
          abandonedLoads.has(query.promise) &&
          !query.isActive()
        )
          void query.cancel({ revert: true });
      }
    return super.invalidateQueries(...args);
  }

  override refetchQueries(...args: Parameters<QueryClient["refetchQueries"]>): Promise<void> {
    const [filters, options] = args;
    if (options?.cancelRefetch !== false)
      for (const query of this.getQueryCache().findAll(filters)) {
        const firstLoad = query.state.data === undefined && query.state.fetchStatus !== "idle";
        if (firstLoad && !query.isDisabled() && !query.isStatic())
          void query.cancel({ silent: true });
      }
    return super.refetchQueries(...args);
  }
}

/**
 * Surface failed queries instead of leaving pages silently empty.
 * - 401s are handled by the session hook (it shows the login screen), so they're not toasted.
 * - A query can opt out with `meta: { silentError: true }` when the page shows its own error UI.
 * - A 403 for data the member's role can't read anyway (see lib/can.ts) is expected, not an error:
 *   the page shows what the role can see. Requests the role should be able to make still toast.
 * - Identical messages within a few seconds are collapsed so one outage doesn't stack ten toasts.
 */
export const queryClient: QueryClient = new AppQueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.meta?.silentError) return;
      if (error instanceof ApiError && error.status === 401) return;
      if (error instanceof ApiError && error.status === 403 && error.path) {
        if (!canRequest(sessionPermissions(queryClient), "GET", error.path)) return;
      }
      const msg = errorMessage(error, "Couldn't load data from the server.");
      const now = Date.now();
      if (msg === lastError.msg && now - lastError.at < 5000) return;
      lastError = { msg, at: now };
      notify(msg, "error");
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        // Don't retry auth/permission/not-found errors; they won't change on retry.
        if (error instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(error.status))
          return false;
        return failureCount < 2;
      },
    },
  },
});

// Track the request a page left behind so a standalone fetchQuery or prefetchQuery can finish.
queryClient.getQueryCache().subscribe(({ type, query }) => {
  if (
    (type === "observerRemoved" || type === "observerOptionsUpdated") &&
    query.state.fetchStatus !== "idle" &&
    query.promise &&
    !query.isActive()
  )
    abandonedLoads.add(query.promise);
});

// The app shows its own "Can't reach the server" screen without a business profile, and keeps the
// one it has when a refresh fails. Set here because several hooks read it.
queryClient.setQueryDefaults(["business-profile"], { meta: { silentError: true } });
