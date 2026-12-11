import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { captureFastrrWebhook } from "../fastrr-webhook.server";

export function loader({ request }: LoaderFunctionArgs) {
  return captureFastrrWebhook(request, "REAL_TIME");
}

export function action({ request }: ActionFunctionArgs) {
  return captureFastrrWebhook(request, "REAL_TIME");
}
