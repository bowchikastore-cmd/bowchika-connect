import type { HeadersFunction, LinksFunction, LoaderFunctionArgs } from "react-router";
import { Link, Outlet, useLoaderData, useNavigation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";
import { ThemeProvider, usePreferences } from "../theme-provider";
import { ToastProvider } from "../Toast";
import styles from "../app.css?url";

function HeaderThemeToggle() {
  const { theme, setTheme } = usePreferences();
  return (
    <div className="bc-shell-controls" role="group" aria-label="Color theme">
      <button
        type="button"
        className="bc-setting-choice"
        aria-pressed={theme === "dark"}
        onClick={() => setTheme("dark")}
      >
        Dark
      </button>
      <button
        type="button"
        className="bc-setting-choice"
        aria-pressed={theme === "light"}
        onClick={() => setTheme("light")}
      >
        Light
      </button>
    </div>
  );
}

const workspaceLinkProps = { href: "/app", rel: "home" as const };

export const links: LinksFunction = () => [{ rel: "stylesheet", href: styles }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const loadingPage = navigation.state !== "idle" && (!navigation.formMethod || navigation.formMethod.toUpperCase() === "GET");

  return (
    <AppProvider apiKey={apiKey}>
      <ThemeProvider>
        <ToastProvider>
          <div id="bowchika-app">
            <header className="bc-shell-header">
              <Link className="bc-brand" to="/app" aria-label="Bowchika Connect home">
                <img src="/bowchika-mark.svg" alt="" />
                <span>
                  <span className="bc-brand-name">Bowchika Connect</span>
                  <span className="bc-brand-tagline">Customer conversations. Made simpler.</span>
                </span>
              </Link>
              <HeaderThemeToggle />
            </header>
            <s-app-nav>
              <s-link {...workspaceLinkProps}>Dashboard</s-link>
              <s-link href="/app/campaigns">Campaigns</s-link>
              <s-link href="/app/automations">Automations</s-link>
              <s-link href="/app/abandoned-checkouts">Abandoned Checkouts</s-link>
              <s-link href="/app/inbox">Inbox</s-link>
              <s-link href="/app/logs">Message Logs</s-link>
              <s-link href="/app/settings">Settings</s-link>
            </s-app-nav>
            <main className="bc-main" aria-busy={loadingPage}>
              {loadingPage && <div className="bc-route-handoff" aria-hidden="true"><span /><span /><span /></div>}
              <Outlet />
            </main>
            <footer className="bc-footer">Made by Rudraksh, with GPT &amp; a questionable amount of coffee ☕<span className="bc-liquid-heart">❤️</span></footer>
          </div>
        </ToastProvider>
      </ThemeProvider>
    </AppProvider>
  );
}

// Preserve Shopify response and redirect handling for the embedded app.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
