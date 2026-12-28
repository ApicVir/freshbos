/** GET /api/system/update, shared by the update banner and the steps left to do by hand. */
import { useQuery } from "@tanstack/react-query";
import { APP_VERSION, versionSkew } from "../../shared/version";
import { apiGet } from "./api";
import { useCanRead } from "./can";

export type UpdateStep = { version: string; title: string; text: string; doc?: string };

export type UpdateInfo = {
  current: { version: string; commit: string };
  latest: { version: string; url: string; publishedAt: string | null; name: string | null } | null;
  updateAvailable: boolean;
  /** The newer release fixes a security advisory for this version. */
  security?: boolean;
  howToUpdateUrl?: string;
  /** This copy's Update Freshbos pull request and workflow, when the repository is known. */
  updateLinks?: { pullRequest: string; runWorkflow: string; compare?: string } | null;
  /** Left to do by hand, up to the newest release. A server still on an older version sends none. */
  steps?: UpdateStep[];
};

export const UPDATE_QUERY_KEY = ["system-update"] as const;
/** How often to ask again while the server finishes an update. */
const UPDATING_REFETCH_MS = 30_000;

/** Undefined for everyone but owners, and admins whose Settings module is on (src/shared/api-permissions.ts). */
export function useUpdateInfo(role: string | undefined): UpdateInfo | undefined {
  const canRead = useCanRead();
  const enabled = (role === "owner" || role === "admin") && canRead("/api/system/update");
  const { data } = useQuery({
    queryKey: UPDATE_QUERY_KEY,
    queryFn: () => apiGet<UpdateInfo>("/api/system/update"),
    enabled,
    staleTime: 12 * 60 * 60 * 1000,
    retry: false,
    refetchInterval: (query) =>
      versionSkew(APP_VERSION, query.state.data?.current.version) === "server-updating"
        ? UPDATING_REFETCH_MS
        : false,
  });
  return enabled ? data : undefined;
}
