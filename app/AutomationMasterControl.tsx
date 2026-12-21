import { useFetcher } from "react-router";
import { useActionToast } from "./Toast";

export function AutomationMasterControl({
  available,
  enabled,
  effective,
  ownerOnly,
  ownerLast4,
}: {
  available: boolean;
  enabled: boolean;
  effective: boolean;
  ownerOnly: boolean;
  ownerLast4: string | null;
}) {
  const action = useFetcher<{ error?: string; success?: string }>();
  useActionToast(action.data);
  const busy = action.state !== "idle";
  const activeIntent = String(action.formData?.get("intent") ?? "");
  const masterBusy = busy && activeIntent === "automation-master";
  const audienceBusy = busy && activeIntent === "automation-audience";

  return (
    <section className="wa-gate-card bc-elevated-card" aria-label="Automation sending controls" style={{ margin: "12px 0" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
        <div>
          <strong>Automation sending</strong>
          <p style={{ fontSize: 12, color: "var(--bc-muted)", margin: "5px 0" }}>
            Master switch for started workflows. Inbox and campaigns are unaffected.
          </p>
        </div>
        <action.Form method="post" action="/app/automations">
          <input type="hidden" name="intent" value="automation-master" />
          <input type="hidden" name="enabled" value={String(!enabled)} />
          <button
            type="submit"
            role="switch"
            aria-label="Automation sending"
            aria-checked={enabled}
            aria-busy={masterBusy}
            data-loading={masterBusy ? "true" : undefined}
            className="bc-button bc-squash-switch bc-progress-button"
            disabled={!available || busy || (!enabled && ownerOnly && !ownerLast4)}
          >
            <span className="bc-switch-track" aria-hidden="true">
              <span />
            </span>
            <span>{masterBusy ? "Saving…" : enabled ? "ON" : "OFF"}</span>
          </button>
        </action.Form>
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          borderTop: "1px solid var(--bc-border)",
          paddingTop: 12,
        }}
      >
        <div>
          <strong>{ownerOnly ? "Owner-only testing" : "All eligible customers"}</strong>
          <p style={{ fontSize: 12, color: "var(--bc-muted)", margin: "5px 0" }}>
            {ownerOnly
              ? ownerLast4
                ? `Utility templates only, verified number ending ${ownerLast4}.`
                : "No verified recipient configured; sends blocked."
              : "Eligible real customers can receive messages from started workflows."}
          </p>
        </div>
        <action.Form
          method="post"
          action="/app/automations"
          onSubmit={(e) => {
            if (
              ownerOnly &&
              !window.confirm(
                "Switch to all eligible customers? When the master switch is turned on, started workflows may send actual customer messages. Coordinate with old automation providers to avoid duplicates.",
              )
            ) {
              e.preventDefault();
            }
          }}
        >
          <input type="hidden" name="intent" value="automation-audience" />
          <input type="hidden" name="enabled" value={String(!ownerOnly)} />
          <button
            type="submit"
            aria-busy={audienceBusy}
            data-loading={audienceBusy ? "true" : undefined}
            className="bc-button bc-progress-button"
            disabled={!available || busy || enabled}
          >
            {audienceBusy
              ? "Switching…"
              : ownerOnly
                ? "Switch to live customers"
                : "Use owner-only testing"}
          </button>
        </action.Form>
      </div>
      <p style={{ fontSize: 12, color: "var(--bc-muted)" }}>
        {!available
          ? "Server-level automation capability is unavailable."
          : enabled
            ? effective
              ? "Enabled; only started workflows send to the selected audience."
              : "Master preference on, but global WhatsApp sending is blocked."
            : "OFF — new sending is stopped. Queued jobs are held and may resume; changing audience cancels old queued jobs."}
        {enabled ? " Turn master off before changing audience." : ""}
      </p>
      {action.data?.error && (
        <p role="alert" style={{ color: "var(--bc-danger)" }}>
          {action.data.error}
        </p>
      )}
      {action.data?.success && (
        <p role="status" style={{ color: "var(--bc-success)" }}>
          {action.data.success}
        </p>
      )}
    </section>
  );
}