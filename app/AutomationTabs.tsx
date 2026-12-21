import { Link } from "react-router";

export type AutomationNavTab = "workflows" | "logs" | "events" | "abandoned-checkouts";

export function AutomationTabs({
  activeTab,
  workflowCount,
  onSelectTab,
}: {
  activeTab: AutomationNavTab;
  workflowCount?: number;
  onSelectTab?: (tab: "workflows" | "logs" | "events") => void;
}) {
  const workflowsLabel = typeof workflowCount === "number" ? `Workflows (${workflowCount})` : "Workflows";
  const renderLocalTab = (tab: "workflows" | "logs" | "events", label: string, to: string) => {
    const active = activeTab === tab;
    if (onSelectTab) {
      return (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={active}
          onClick={() => onSelectTab(tab)}
        >
          {label}
        </button>
      );
    }
    return (
      <Link
        key={tab}
        to={to}
        role="tab"
        aria-selected={active}
        aria-current={active ? "page" : undefined}
        className="wa-tab-link"
      >
        {label}
      </Link>
    );
  };

  return (
    <div className="wa-tabs" role="tablist" aria-label="Automations sections">
      {renderLocalTab("workflows", workflowsLabel, "/app/automations")}
      {renderLocalTab("logs", "Execution & recipient logs", "/app/automations?tab=logs")}
      {renderLocalTab("events", "Shopify events & checkouts", "/app/automations?tab=events")}
      <Link
        to="/app/abandoned-checkouts"
        role="tab"
        aria-selected={activeTab === "abandoned-checkouts"}
        aria-current={activeTab === "abandoned-checkouts" ? "page" : undefined}
        className="wa-tab-link"
      >
        Abandoned Checkouts
      </Link>
    </div>
  );
}
