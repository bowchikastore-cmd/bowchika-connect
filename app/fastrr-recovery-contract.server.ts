import { createHmac } from "node:crypto";
import { normalizeE164Phone } from "./whatsapp-shared";

const pointerKeys = ["checkoutId", "abandonedAt", "phone", "shopifyCustomerId", "currency", "amount", "itemTitle"] as const;
type PointerKey = typeof pointerKeys[number];
type Pointer = string[];
type ObjectRecord = Record<string, unknown>;
export type RecoveryContract = {
  version: string;
  checkoutId: Pointer;
  abandonedAt?: Pointer;
  phone?: Pointer;
  shopifyCustomerId?: Pointer;
  currency?: Pointer;
  amount?: Pointer;
  itemTitle?: Pointer;
  amountUnit?: "major" | "minor";
  phoneCountryCode?: string;
  recovery?: { field: Pointer; kind: "url" | "id"; origin: string; path: string; parameter: string };
};

type ContractStatus = { status: "disabled" | "invalid" } | { status: "ready"; contract: RecoveryContract };
const own = (object: ObjectRecord, key: string) => Object.hasOwn(object, key);
const isRecord = (value: unknown): value is ObjectRecord => value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = /^[\w:.-]{1,128}$/;
const unsafeFields = /^(?:__proto__|constructor|prototype)$|otp|one.?time.?password|password|authorization|credit.?card|cvv/i;

function readPointer(value: unknown): Pointer | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 300) return null;
  const parts = value.slice(1).split("/");
  if (parts.length > 8 || parts.some(part => !/^[\w.-]{1,64}$/.test(part) || unsafeFields.test(part))) return null;
  return parts;
}

function readField(payload: unknown, pointer: Pointer | undefined) {
  if (!pointer) return undefined;
  let part: unknown = payload;
  for (const segment of pointer) {
    if (Array.isArray(part) && /^(?:0|[1-9][0-9]{0,2})$/.test(segment)) {
      part = part[Number(segment)];
    } else if (isRecord(part) && own(part, segment)) {
      part = part[segment];
    } else {
      return undefined;
    }
  }
  return part;
}

function trustedRecoveryConfig(value: unknown): RecoveryContract["recovery"] | null {
  if (!isRecord(value) || (value.kind !== "url" && value.kind !== "id")) return null;
  const field = readPointer(value.field);
  const { origin, path, parameter } = value;
  if (!field || typeof origin !== "string" || typeof path !== "string" || typeof parameter !== "string") return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.port) return null;
  } catch {
    return null;
  }
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(path) || !/^[\w-]{1,40}$/.test(parameter)) return null;
  return { field, origin, path, parameter, kind: value.kind };
}

export function loadFastrrRecoveryContract(raw = process.env.FASTRR_ABANDON_CONTRACT_JSON): ContractStatus {
  if (!raw?.trim()) return { status: "disabled" };
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.version !== "string" || !/^[\w.-]{1,40}$/.test(value.version)) {
      return { status: "invalid" };
    }
    const mapped: Partial<Record<PointerKey, Pointer>> = {};
    for (const key of pointerKeys) {
      if (!own(value, key)) continue;
      const pointer = readPointer(value[key]);
      if (!pointer) return { status: "invalid" };
      mapped[key] = pointer;
    }
    if (!mapped.checkoutId) return { status: "invalid" };
    const recovery = own(value, "recovery") ? trustedRecoveryConfig(value.recovery) : undefined;
    if (recovery === null) return { status: "invalid" };
    const { amountUnit, phoneCountryCode } = value;
    if ((mapped.amount || amountUnit !== undefined) && amountUnit !== "major" && amountUnit !== "minor") {
      return { status: "invalid" };
    }
    if (phoneCountryCode !== undefined && (phoneCountryCode !== "91")) {
      return { status: "invalid" };
    }
    return { status: "ready", contract: {
      ...mapped, checkoutId: mapped.checkoutId, version: value.version, amountUnit, phoneCountryCode, recovery,
    } };
  } catch {
    return { status: "invalid" };
  }
}

function phoneNumber(value: unknown, callingCode: string | undefined) {
  const digits = (typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)))
    ? String(value).trim().replace(/[().\s-]/g, "")
    : "";
  if (digits.startsWith("+")) return normalizeE164Phone(digits);
  if (callingCode !== "91") return null;
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  return null;
}

type RecoveryLinkStatus = "NOT_CONFIGURED" | "MISSING" | "INVALID_FORMAT" | "ORIGIN_MISMATCH" |
  "PATH_MISMATCH" | "UNEXPECTED_PARAMETERS" | "INVALID_RESUME_ID" | "VALIDATED";

function inspectRecoveryLink(contract: RecoveryContract["recovery"], payload: unknown): {
  recoveryUrl: string | null;
  recoveryLinkStatus: RecoveryLinkStatus;
} {
  const unavailable = (recoveryLinkStatus: Exclude<RecoveryLinkStatus, "VALIDATED">) => ({ recoveryUrl: null, recoveryLinkStatus });
  if (!contract) return unavailable("NOT_CONFIGURED");
  const raw = readField(payload, contract.field);
  if (raw == null || raw === "") return unavailable("MISSING");
  if (typeof raw !== "string" || raw.length > 1024 || /[\s\\]/.test(raw)) return unavailable("INVALID_FORMAT");
  try {
    const url = contract.kind === "url" ? new URL(raw) : new URL(contract.path, contract.origin);
    if (url.username || url.password || url.hash) return unavailable("INVALID_FORMAT");
    if (url.origin !== contract.origin) return unavailable("ORIGIN_MISMATCH");
    if (url.pathname !== contract.path) return unavailable("PATH_MISMATCH");
    const value = contract.kind === "id" ? raw : url.searchParams.get(contract.parameter);
    if (contract.kind === "url" && [...url.searchParams.keys()].some(key => key !== contract.parameter)) {
      return unavailable("UNEXPECTED_PARAMETERS");
    }
    if (!value || !identifier.test(value) || url.searchParams.getAll(contract.parameter).length > 1) {
      return unavailable("INVALID_RESUME_ID");
    }
    url.searchParams.set(contract.parameter, value);
    return { recoveryUrl: url.toString(), recoveryLinkStatus: "VALIDATED" };
  } catch {
    return unavailable("INVALID_FORMAT");
  }
}

function amountMinor(value: unknown, unit: RecoveryContract["amountUnit"], currency: string | null) {
  // Bowchika's India recovery preview uses INR with two decimal places.
  if (!unit || currency !== "INR" || (typeof value !== "string" && typeof value !== "number")) return null;
  const raw = String(value);
  const pattern = unit === "minor" ? /^\d{1,10}$/ : /^\d{1,8}(?:\.\d{1,2})?$/;
  if (!pattern.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  const parsed = unit === "minor" ? Number(whole) : Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return parsed <= 2147483647 ? parsed : null;
}

export function normalizeFastrrAbandonment(payload: unknown, contract: RecoveryContract, receipt: {
  shop: string; id: string; receivedAt: Date; key: Buffer;
}) {
  const value = readField(payload, contract.checkoutId);
  const reference = typeof value === "string" ? value.trim() : Number.isSafeInteger(value) ? String(value) : "";
  if (!reference || reference.length > 256 || /[\s\p{C}]/u.test(reference)) return null;
  const rawEventTime = readField(payload, contract.abandonedAt);
  const providerTime = typeof rawEventTime === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(rawEventTime)
    ? new Date(rawEventTime) : null;
  if (contract.abandonedAt && (!providerTime || !Number.isFinite(providerTime.getTime()) ||
    providerTime.getTime() > receipt.receivedAt.getTime() + 5 * 60_000)) return null;
  const customer = readField(payload, contract.shopifyCustomerId);
  const currency = readField(payload, contract.currency);
  const currencyCode = typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : null;
  const item = readField(payload, contract.itemTitle);
  return {
    id: createHmac("sha256", receipt.key).update("abandoned-checkout\0").update(receipt.shop).update("\0").update(reference).digest("hex"),
    shop: receipt.shop,
    contractVersion: contract.version,
    receiptId: receipt.id,
    phoneNumber: phoneNumber(readField(payload, contract.phone), contract.phoneCountryCode),
    shopifyCustomerId: typeof customer === "string" && /^gid:\/\/shopify\/Customer\/[1-9]\d{0,19}$/.test(customer) ? customer : null,
    ...inspectRecoveryLink(contract.recovery, payload),
    currencyCode,
    cartAmountMinor: amountMinor(readField(payload, contract.amount), contract.amountUnit, currencyCode),
    itemTitle: typeof item === "string" ? item.trim().replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 200) || null : null,
    abandonedAt: providerTime ?? receipt.receivedAt,
    lastObservedAt: receipt.receivedAt,
  };
}
export type NormalizedFastrrAbandonment = NonNullable<ReturnType<typeof normalizeFastrrAbandonment>>;
