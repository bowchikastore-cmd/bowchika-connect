import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { captureFastrrWebhook } from "../fastrr-webhook.server";

export function loader({ request }: LoaderFunctionArgs) {
  return captureFastrrWebhook(request, "ABANDON_CART");
}

export function action({ request }: ActionFunctionArgs) {
  return captureFastrrWebhook(request, "ABANDON_CART");
}
