export const CHECKOUT_COLUMNS = [
  { id: "abandonedAt", label: "Last activity (IST)" },
  { id: "customer", label: "Customer & contact" },
  { id: "items", label: "Cart items" },
  { id: "totalPrice", label: "Cart value" },
  { id: "dropOffStage", label: "Drop-off stage" },
  { id: "source", label: "Source" },
  { id: "status", label: "Status" },
  { id: "consent", label: "WhatsApp consent" },
  { id: "automation", label: "Recovery workflow" },
  { id: "recoveryUrl", label: "Recovery link" },
] as const;

export type CheckoutColumnId = (typeof CHECKOUT_COLUMNS)[number]["id"];

export type CheckoutConsentBadge =
  | "MARKETING_SUBSCRIBED"
  | "TRANSACTIONAL_ONLY"
  | "MISSING"
  | "REVOKED_OR_OPTED_OUT";

export type CheckoutManagerFilters = {
  q?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: "ALL" | "OPEN" | "RECOVERED" | "EXPIRED";
  source?: string;
  stage?: string;
  minAmount?: number | null;
  maxAmount?: number | null;
  identifiable?: "ALL" | "IDENTIFIABLE" | "PHONE" | "ANONYMOUS";
  consent?: "ALL" | "ELIGIBLE_MARKETING" | "MARKETING_SUBSCRIBED" | "TRANSACTIONAL_ONLY" | "MISSING" | "REVOKED_OR_OPTED_OUT";
  sortBy?: "abandonedAt" | "totalPrice" | "updatedAtShopify" | "completedAt" | "customerName";
  sortDir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
};
