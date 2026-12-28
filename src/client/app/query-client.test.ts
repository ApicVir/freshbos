import { QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { queryClient } from "./query-client";

afterEach(() => queryClient.clear());

/** What a list shows when a save finishes while its request, read before the save, is on its way. */
async function shownAfterSave(loadedBefore: boolean) {
  const queryKey = ["resources", "invoices", { search: "acme" }];
  let balance = "100.00";
  const answers: Array<() => void> = [];
  const queryFn = vi.fn(() => {
    const read = balance;
    return new Promise<string>((resolve) => answers.push(() => resolve(read)));
  });
  if (loadedBefore) queryClient.setQueryData(queryKey, "100.00", { updatedAt: 1 });
  const stop = new QueryObserver(queryClient, { queryKey, queryFn }).subscribe(() => {});

  balance = "0.00";
  const refreshed = queryClient.invalidateQueries({ queryKey: ["resources", "invoices"] });
  for (const answer of answers) answer();
  await refreshed;
  stop();
  return { shown: queryClient.getQueryData(queryKey), requests: queryFn.mock.calls.length };
}

it.each([
  ["loaded before", true],
  ["still in its first load", false],
])("a list %s shows a save that finishes meanwhile", async (_, loadedBefore) => {
  expect(await shownAfterSave(loadedBefore)).toEqual({ shown: "0.00", requests: 2 });
});

it("leaves a first load alone that the save doesn't touch", async () => {
  const queryFn = vi.fn(async () => "clients");
  const queryKey = ["resources", "clients"];
  const stop = new QueryObserver(queryClient, { queryKey, queryFn }).subscribe(() => {});
  await queryClient.invalidateQueries({ queryKey: ["resources", "invoices"] });
  await vi.waitFor(() => expect(queryClient.getQueryData(queryKey)).toBe("clients"));
  expect(queryFn).toHaveBeenCalledTimes(1);
  stop();
});

it.each(["unmounted", "disabled"])("reloads a list %s before a save on return", async (mode) => {
  const queryKey = ["resources", "invoices", { search: "paper" }];
  let balance = "100.00";
  const queryFn = vi.fn(async () => balance);
  const options = { queryKey, queryFn };
  const search = new QueryObserver(queryClient, options);
  let stop = search.subscribe(() => {});
  if (mode === "unmounted") stop();
  else search.setOptions({ ...options, enabled: false });
  balance = "0.00";
  await queryClient.invalidateQueries({ queryKey: ["resources", "invoices"] });
  expect(queryFn).toHaveBeenCalledTimes(1);

  if (mode === "unmounted") stop = search.subscribe(() => {});
  else search.setOptions(options);
  await vi.waitFor(() => expect(search.getCurrentResult().fetchStatus).toBe("idle"));
  expect(search.getCurrentResult().data).toBe("0.00");
  stop();
});

it("lets a standalone fetchQuery finish during a save", async () => {
  const queryKey = ["resources", "invoices"];
  const waiting = queryClient.fetchQuery({ queryKey, queryFn: async () => "invoices" });
  await queryClient.invalidateQueries({ queryKey });
  await expect(waiting).resolves.toBe("invoices");
});
