/* global globalThis */
import assert from "node:assert/strict";
import "./assets/whatsapp-order-consent.js";

const { createConsentController } = globalThis.BowchikaOrderConsent;

function createSessionStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
  };
}

function makeElement(tagName, attrs = {}) {
  const listeners = new Map();
  const attributes = new Map(Object.entries(attrs));
  const children = [];
  const el = {
    tagName: tagName.toUpperCase(),
    dataset: {},
    style: {},
    checked: false,
    name: attrs.name || "",
    type: attrs.type || "",
    value: attrs.value || "",
    textContent: "",
    parentNode: null,
    children,
    setAttribute(k, v) {
      attributes.set(k, String(v));
      if (k === "name") this.name = String(v);
      if (k === "value") this.value = String(v);
      if (k === "type") this.type = String(v);
    },
    getAttribute(k) {
      return attributes.has(k) ? attributes.get(k) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = null;
    },
    querySelector(sel) {
      const nameMatch = /^input\[name="([^"]+)"\]$/.exec(sel);
      if (nameMatch) {
        return children.find((c) => c.tagName === "INPUT" && c.name === nameMatch[1]) || null;
      }
      if (sel === "[data-bc-consent-status]") {
        return children.find((c) => c.getAttribute("data-bc-consent-status") !== null) || null;
      }
      return null;
    },
    matchesSelector(sel) {
      for (const part of sel.split(",").map((s) => s.trim())) {
        if (part.startsWith(".") && String(attributes.get("class") || "").split(/\s+/).includes(part.slice(1))) return true;
        if (part.startsWith("#") && attributes.get("id") === part.slice(1)) return true;
        if (part === 'button[name="checkout"]' && el.tagName === "BUTTON" && el.name === "checkout") return true;
        if (part === 'button[name="sr-headless-button"]' && el.tagName === "BUTTON" && el.name === "sr-headless-button") return true;
        if (part === "[data-fastrr]" && attributes.has("data-fastrr")) return true;
      }
      return false;
    },
    closest(sel) {
      return this.matchesSelector(sel) ? this : null;
    },
    click() {
      this._clickedCount = (this._clickedCount || 0) + 1;
      if (this.onClickHook) this.onClickHook();
    },
    _clickedCount: 0,
  };
  return el;
}

function makeMockDocument({ embedAttrs = {}, boxes = [], widgets = [], forms = [] } = {}) {
  const docListeners = new Map();
  const embed = embedAttrs ? makeElement("div", embedAttrs) : null;
  let observerCallback = null;
  return {
    body: { tagName: "BODY" },
    documentElement: { dataset: {} },
    _boxes: boxes,
    _widgets: widgets,
    _forms: forms,
    createElement(tag) {
      return makeElement(tag);
    },
    querySelector(sel) {
      if (sel === "[data-bc-consent-embed]") return embed;
      if (sel === "[data-bc-consent-widget]") return widgets[0] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-bc-consent-checkbox]") return boxes;
      if (sel === "[data-bc-consent-widget]") return widgets;
      if (sel.includes('form[action*="/cart"]')) return forms;
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchClick(event) {
      for (const fn of docListeners.get("click") || []) fn(event);
    },
    dispatchEvent() {},
    _setObserverCallback(cb) {
      observerCallback = cb;
    },
    _triggerMutation() {
      if (observerCallback) observerCallback();
    },
  };
}

class MockObserver {
  constructor(cb) {
    this._cb = cb;
    MockObserver.latest = this;
  }
  observe() {}
  disconnect() {}
  trigger() {
    this._cb();
  }
}

function makeFetchSpy(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    return handler(url, body, calls.length);
  };
  fn.calls = calls;
  return fn;
}

// 1. Original timestamp preserved across checkout button clicks; never regenerated.
{
  let nowMs = Date.parse("2026-12-18T10:00:00.000Z");
  const store = createSessionStorage();
  const box1 = makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" });
  const statusSpan = makeElement("span", { "data-bc-consent-status": "" });
  const widget = makeElement("div", {
    "data-bc-consent-widget": "",
    "data-logged-in-customer": "cust_111",
    "data-cart-token": "cart_A",
  });
  widget.appendChild(statusSpan);
  const addForm = makeElement("form", { action: "/cart/add" });
  const doc = makeMockDocument({
    embedAttrs: { "data-logged-in-customer": "cust_111", "data-cart-token": "cart_A" },
    boxes: [box1],
    widgets: [widget],
    forms: [addForm],
  });
  const fetchSpy = makeFetchSpy(async (_url, body) => ({
    ok: true,
    status: 200,
    json: async () => ({ token: "cart_A", attributes: body.attributes }),
  }));

  const ctrl = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: doc,
    fetch: fetchSpy,
    sessionStorage: store,
    MutationObserver: MockObserver,
    now: () => new Date(nowMs),
  });

  await ctrl.setConsent(true, "shopify_checkout");
  assert.equal(ctrl.getState().optedIn, true);
  assert.equal(ctrl.getState().consentedAt, "2026-12-18T10:00:00.000Z");
  assert.equal(
    addForm.querySelector('input[name="properties[_whatsapp_order_updates_at]"]').value,
    "2026-12-18T10:00:00.000Z",
    "Buy Now line-item property captures exact opt-in timestamp",
  );

  // Advance clock by 10 minutes and click Fastrr checkout button; timestamp MUST stay 10:00:00Z!
  nowMs += 600_000;
  const fastrrBtn = makeElement("button", { class: "sr-headless-checkout", name: "sr-headless-button" });
  doc.dispatchClick({ target: fastrrBtn, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(
    ctrl.buildCartAttributesPayload("fastrr_checkout").whatsapp_order_updates_at,
    "2026-12-18T10:00:00.000Z",
    "Checkout button click must not regenerate consent timestamp",
  );
  assert.equal(fetchSpy.calls.length, 1, "No redundant /cart/update.js when already persisted");

  // Shared state syncs dynamically rendered cart drawer checkbox & AOV button via MutationObserver.
  const drawerBox = makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" });
  doc._boxes.push(drawerBox);
  MockObserver.latest.trigger();
  assert.equal(drawerBox.checked, true, "Dynamic cart drawer shares consent state");
  ctrl.destroy();

  // 2. Customer B or Guest on same browser / same or new cart never inherits Customer A consent.
  const fetchReset = makeFetchSpy(async (_url, body) => ({
    ok: true,
    status: 200,
    json: async () => ({ token: "cart_A", attributes: body.attributes }),
  }));
  const boxB = makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" });
  const docCustomerB = makeMockDocument({
    embedAttrs: {
      "data-logged-in-customer": "cust_222",
      "data-cart-token": "cart_A",
      "data-initial-consent": "true",
      "data-initial-consent-at": "2026-12-18T10:00:00.000Z",
      "data-consent-customer": "cust_111",
    },
    boxes: [boxB],
  });
  const ctrlB = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: docCustomerB,
    fetch: fetchReset,
    sessionStorage: store,
    MutationObserver: MockObserver,
    now: () => new Date(nowMs),
  });
  assert.equal(ctrlB.getState().optedIn, false, "Different customer starts unchecked");
  assert.equal(boxB.checked, false);
  assert.equal(fetchReset.calls.length, 1, "Resets stale cart attributes on customer switch");
  assert.equal(fetchReset.calls[0].body.attributes.whatsapp_order_updates, "false");
  ctrlB.destroy();
}

// 3. Consent revoked after checkout / out-of-order late response cannot override subsequent opt-out.
{
  let nowMs = Date.parse("2026-12-18T11:00:00.000Z");
  let resolveSlowGrant;
  const slowFetch = makeFetchSpy((_url, body, callNum) => {
    if (callNum === 1) {
      return new Promise((resolve) => {
        resolveSlowGrant = () => resolve({ ok: true, status: 200, json: async () => ({ attributes: body.attributes }) });
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ attributes: body.attributes }) });
  });
  const box = makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" });
  const doc = makeMockDocument({
    embedAttrs: { "data-cart-token": "cart_race", "data-logged-in-customer": "" },
    boxes: [box],
  });
  const ctrl = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: doc,
    fetch: slowFetch,
    sessionStorage: createSessionStorage(),
    now: () => new Date(nowMs),
  });

  const grantPromise = ctrl.setConsent(true, "shopify_checkout");
  nowMs += 1000;
  const revokeResult = await ctrl.setConsent(false, "shopify_checkout");
  assert.equal(revokeResult, true);
  resolveSlowGrant();
  await grantPromise;

  assert.equal(ctrl.getState().optedIn, false, "Late earlier opt-in response cannot override opt-out");
  assert.equal(ctrl.getState().consentedAt, null);
  assert.equal(ctrl.getState().revokedAt, "2026-12-18T11:00:01.000Z");

  // Reload with revokedAt >= consentedAt keeps box unchecked.
  const docReload = makeMockDocument({
    embedAttrs: {
      "data-cart-token": "cart_revoked_after",
      "data-initial-consent": "true",
      "data-initial-consent-at": "2026-12-18T11:00:00.000Z",
      "data-initial-revoked-at": "2026-12-18T11:05:00.000Z",
    },
    boxes: [makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" })],
  });
  const ctrlReload = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: docReload,
    fetch: slowFetch,
    sessionStorage: createSessionStorage(),
    now: () => new Date(nowMs),
  });
  assert.equal(ctrlReload.getState().optedIn, false, "Revoked cart attribute prevents stale consent");
}

// 4. Failed cart attribute persistence blocks premature checkout proceed and allows retry recovery.
{
  let shouldFail = true;
  const fetchFlaky = makeFetchSpy(async (_url, body) => {
    if (shouldFail) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ attributes: body.attributes }) };
  });
  const statusEl = makeElement("span", { "data-bc-consent-status": "" });
  const widget = makeElement("div", { "data-bc-consent-widget": "", "data-cart-token": "cart_fail" });
  widget.appendChild(statusEl);
  const doc = makeMockDocument({
    embedAttrs: { "data-cart-token": "cart_fail" },
    boxes: [makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" })],
    widgets: [widget],
  });
  const ctrl = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: doc,
    fetch: fetchFlaky,
    sessionStorage: createSessionStorage(),
    now: () => new Date("2026-12-18T12:00:00.000Z"),
  });

  const savedFirst = await ctrl.setConsent(true, "shopify_checkout");
  assert.equal(savedFirst, false);
  assert.equal(ctrl.getState().persisted, false);
  assert.equal(ctrl.getState().syncStatus, "error");
  assert.equal(widget.getAttribute("data-bc-sync-status"), "error");

  const fastrrBtn = makeElement("button", { class: "sr-headless-checkout", name: "sr-headless-button" });
  let prevented = false;
  doc.dispatchClick({
    target: fastrrBtn,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prevented, true, "Unpersisted consent intercepts checkout click");
  assert.equal(fastrrBtn._clickedCount, 0, "Fastrr checkout must NOT proceed while persistence fails");

  // Retry succeeds -> checkout resumes cleanly!
  shouldFail = false;
  doc.dispatchClick({
    target: fastrrBtn,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().persisted, true);
  assert.equal(ctrl.getState().syncStatus, "synced");
  assert.equal(fastrrBtn._clickedCount, 1, "Fastrr checkout proceeds after confirmed persistence");
}

console.log("Passed storefront WhatsApp consent controller tests: timestamp preservation, customer/cart isolation, revocation ordering, dynamic drawer sync, and persistence gating.");
