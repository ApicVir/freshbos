import { useBlocker, useRouter } from "@tanstack/react-router";

/**
 * Asks before leaving a page with unsaved changes: in-app navigation (a link, Back, Cancel) gets a
 * confirm, and closing or reloading the tab gets the browser's own prompt (#523). Changes to the
 * same page's search params are never blocked. Renders nothing; does nothing outside a router.
 */
export function UnsavedChangesGuard(props: { isDirty: () => boolean; message: string }) {
  const router = useRouter({ warn: false });
  return router ? <Guard {...props} /> : null;
}

function Guard({ isDirty, message }: { isDirty: () => boolean; message: string }) {
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      shouldBlockLeave(current.pathname, next.pathname, isDirty(), message),
    enableBeforeUnload: () => isDirty(),
  });
  return null;
}

/** True to stay on the page: there are unsaved changes, it's another page, and the person said no. */
export function shouldBlockLeave(
  currentPath: string,
  nextPath: string,
  dirty: boolean,
  message: string,
  confirm: (message: string) => boolean = (m) => window.confirm(m),
): boolean {
  if (!dirty || currentPath === nextPath) return false;
  return !confirm(message);
}
