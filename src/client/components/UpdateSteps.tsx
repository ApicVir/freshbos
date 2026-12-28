/**
 * What is left to do by hand after an update, from every release since the steps were last done, so
 * skipping a release doesn't skip its steps (update-steps.json, src/server/update-steps.ts). Owners
 * and admins see the banner until one of them clicks Done. The Update panel (./UpdateBanner.tsx)
 * lists the coming ones before the update.
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, ListChecks } from "lucide-react";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION, compareVersions } from "../../shared/version";
import { apiSend, errorMessage } from "../lib/api";
import { UPDATE_QUERY_KEY, useUpdateInfo } from "../lib/update-info";
import type { UpdateStep } from "../lib/update-info";
import { Modal } from "./form-bits";
import { useToast } from "./toast";

export function UpdateStepList({ steps }: { steps: UpdateStep[] }) {
  return (
    <ul className="update-todo">
      {steps.map((step) => (
        <li key={`${step.version} ${step.title}`}>
          <strong>{step.title}</strong> <span className="muted">since {step.version}</span>
          <p>
            {step.text.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
            {step.doc ? (
              <>
                {" "}
                <a
                  href={`${REPO_URL}/blob/main/${step.doc}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  How to do it <ExternalLink size={12} aria-hidden="true" />
                </a>
              </>
            ) : null}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function UpdateStepsBanner({ role }: { role: string | undefined }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const data = useUpdateInfo(role);
  const done = useMutation({
    mutationFn: () => apiSend("/api/system/update", "POST", { stepsDone: APP_VERSION }),
    onSuccess: () => {
      setOpen(false);
      return queryClient.invalidateQueries({ queryKey: UPDATE_QUERY_KEY });
    },
    onError: (err) => toast(errorMessage(err, "Couldn't save that the steps are done"), "error"),
  });
  const steps = (data?.steps ?? []).filter((s) => compareVersions(s.version, APP_VERSION) <= 0);
  // While the server and this page are on different versions, the other banner says so.
  if (data?.current.version !== APP_VERSION || steps.length === 0) return null;
  return (
    <>
      <div className="update-banner" role="status">
        <ListChecks size={16} aria-hidden="true" />
        <span>
          <strong>
            {APP_NAME} {APP_VERSION}
          </strong>{" "}
          is installed. {steps.length === 1 ? "One thing is" : `${steps.length} things are`} left
          for you to do by hand.
        </span>
        <button
          type="button"
          className="btn primary sm"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          Show {steps.length === 1 ? "it" : "them"}
        </button>
      </div>
      {open ? (
        <Modal
          title="Finish the update"
          onClose={() => setOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setOpen(false)}>
                Not now
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={done.isPending}
                onClick={() => done.mutate()}
              >
                Done
              </button>
            </>
          }
        >
          <p className="update-panel-versions">
            {APP_NAME} can&apos;t do {steps.length === 1 ? "this" : "these"} for you. Click Done
            when you have, and this message goes away for everyone in the business.
          </p>
          <UpdateStepList steps={steps} />
        </Modal>
      ) : null}
    </>
  );
}
