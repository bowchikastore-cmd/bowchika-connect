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
      if (sel === "[data-bc-consent-widget]") {
        return children.find((c) => c.getAttribute("data-bc-consent-widget") !== null) || null;
      }
      return null;
    },
    matchesSelector(sel) {
      for (const part of sel.split(",").map((s) => s.trim())) {
        if (part.startsWith(".") && String(attributes.get("class") || "").split(/\s+/).includes(part.slice(1))) return true;
        if (part.startsWith("#") && attributes.get("id") === part.slice(1)) return true;
        if (part === 'button[name="checkout"]' && el.tagName === "BUTTON" && el.name === "checkout") return true;
        if (part === "[data-rzp-checkout]" && el.getAttribute("data-rzp-checkout") !== null) return true;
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
      if (sel === "[data-bc-consent-checkbox]") {
        const dynamic = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (child.getAttribute?.("data-bc-consent-checkbox") !== null) dynamic.push(child);
            walk(child);
          }
        };
        for (const f of forms) walk(f);
        return [...new Set([...boxes, ...dynamic])];
      }
      if (sel === "[data-bc-consent-widget]") {
        const dynamic = forms.flatMap((f) =>
          (f.children || []).filter((c) => c.getAttribute?.("data-bc-consent-widget") !== null),
        );
        return [...new Set([...widgets, ...dynamic])];
      }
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
    dispatchSubmit(event) {
      for (const fn of docListeners.get("submit") || []) fn(event);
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

  // Advance clock by 10 minutes and click Native checkout button; timestamp MUST stay 10:00:00Z!
  nowMs += 600_000;
  const nativeBtn = makeElement("button", { name: "checkout" });
  doc.dispatchClick({ target: nativeBtn, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(
    ctrl.buildCartAttributesPayload("shopify_checkout").whatsapp_order_updates_at,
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

// 3. Serialized server cart writes + rapid toggles: slower initial opt-in CANNOT overwrite subsequent opt-out on the server!
{
  let nowMs = Date.parse("2026-12-18T11:00:00.000Z");
  const serverCart = { attributes: {} };
  let activeInFlight = 0;
  let maxConcurrent = 0;
  let releaseFirstRequest;

  const serializedFetch = makeFetchSpy(async (_url, body, callNum) => {
    activeInFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, activeInFlight);
    try {
      if (callNum === 1) {
        await new Promise((resolve) => {
          releaseFirstRequest = resolve;
        });
      }
      serverCart.attributes = { ...serverCart.attributes, ...body.attributes };
      return { ok: true, status: 200, json: async () => ({ attributes: serverCart.attributes }) };
    } finally {
      activeInFlight -= 1;
    }
  });

  const box = makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" });
  const doc = makeMockDocument({
    embedAttrs: { "data-cart-token": "cart_race", "data-logged-in-customer": "" },
    boxes: [box],
  });
  const ctrl = createConsentController({
    window: { CustomEvent: class CustomEvent {} },
    document: doc,
    fetch: serializedFetch,
    sessionStorage: createSessionStorage(),
    now: () => new Date(nowMs),
  });

  const p1 = ctrl.setConsent(true, "shopify_checkout");
  nowMs += 1000;
  const p2 = ctrl.setConsent(false, "shopify_checkout");
  nowMs += 500;
  const p3 = ctrl.setConsent(true, "shopify_checkout");
  nowMs += 500;
  const p4 = ctrl.setConsent(false, "shopify_checkout");

  // Even after rapid toggling while request #1 is stalled, NO concurrent second HTTP write has started!
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxConcurrent, 1, "Consent writes must be strictly serialized (single-flight)");
  assert.equal(serializedFetch.calls.length, 1, "Second write waits until first HTTP request completes");

  releaseFirstRequest();
  await Promise.all([p1, p2, p3, p4]);

  assert.equal(maxConcurrent, 1, "At most 1 /cart/update.js request in flight at any time");
  assert.equal(ctrl.getState().optedIn, false, "Client ends opted out");
  assert.equal(ctrl.getState().persisted, true, "Final opt-out reconciled and persisted");
  assert.equal(
    serverCart.attributes.whatsapp_order_updates,
    "false",
    "SERVER cart state must end opted-out (false), never overwritten by stale opt-in!",
  );
  assert.equal(serverCart.attributes.whatsapp_order_updates_revoked_at, "2026-12-18T11:00:02.000Z");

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
    fetch: serializedFetch,
    sessionStorage: createSessionStorage(),
    now: () => new Date(nowMs),
  });
  assert.equal(ctrlReload.getState().optedIn, false, "Revoked cart attribute prevents stale consent");
}

// 4. Optional consent persistence during HTTP 503 NEVER blocks checkout, shows error feedback, AND strips unverified consent!
{
  let statusToReturn = 503;
  const fetchFlaky = makeFetchSpy(async (_url, body) => {
    if (statusToReturn >= 500) return { ok: false, status: statusToReturn, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ attributes: body.attributes }) };
  });
  const statusEl = makeElement("span", { "data-bc-consent-status": "" });
  const widget = makeElement("div", { "data-bc-consent-widget": "", "data-cart-token": "cart_503" });
  widget.appendChild(statusEl);
  const cartForm = makeElement("form", { action: "/cart" });
  const nativeBtn = makeElement("button", { name: "checkout" });
  const doc = makeMockDocument({
    embedAttrs: { "data-cart-token": "cart_503" },
    boxes: [makeElement("input", { type: "checkbox", "data-bc-consent-checkbox": "" })],
    widgets: [widget],
    forms: [cartForm],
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

  // During HTTP 503 on checkout click: checkout STILL proceeds safely, clear error shown, AND unverified opt-in stripped!
  let prevented = false;
  doc.dispatchClick({
    target: nativeBtn,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(prevented, true, "Attempts one persistence retry before fallback");
  assert.equal(nativeBtn._clickedCount, 1, "Checkout MUST still proceed on HTTP 503 so customer can purchase!");
  assert.ok(statusEl.textContent.includes("Continuing to checkout without WhatsApp updates"), "Clear error feedback displayed");
  assert.equal(
    cartForm.querySelector('input[name="attributes[whatsapp_order_updates]"]').value,
    "false",
    "Unverified consent MUST fail closed (never send attributes[whatsapp_order_updates]=true without server confirmation)",
  );
  assert.equal(
    cartForm.querySelector('input[name="attributes[whatsapp_order_updates_at]"]'),
    null,
    "Timestamp hidden input must be stripped on fallback",
  );
}

// 6. Auto-mount fallback checkbox inside cart forms + Razorpay trigger gating + form submit gating
{
  const formMissingBlock = makeElement("form", { action: "/cart" });
  const formWithExistingBlock = makeElement("form", { action: "/cart" });
  const existingWidget = makeElement("div", { "data-bc-consent-widget": "1" });
  formWithExistingBlock.appendChild(existingWidget);
  let submitCount = 0;
  formMissingBlock.submit = () => {
    submitCount += 1;
  };
  formMissingBlock.closest = () => formMissingBlock;

  const doc = makeMockDocument({
    embedAttrs: {
      "data-cart-token": "cart_rzp_1",
      "data-auto-mount": "true",
      "data-checkbox-label": "WhatsApp order updates",
      "data-checkbox-subtext": "Tracking & delivery only",
    },
    forms: [formMissingBlock, formWithExistingBlock],
  });

  const { fn: fetchMock, calls } = makeFetchSpy();
  const ctrl = createConsentController({
    document: doc,
    window: {},
    fetch: fetchMock,
    sessionStorage: createSessionStorage(),
    now: () => new Date("2026-12-21T10:00:00.000Z"),
  });

  // Fallback widget auto-mounted into cart form without existing widget, and NOT duplicated into formWithExistingBlock
  const mountedWidget = formMissingBlock.querySelector("[data-bc-consent-widget]");
  assert.ok(mountedWidget, "App Embed auto-mounts checkbox in cart form lacking a block");
  assert.equal(mountedWidget.getAttribute("data-bc-auto-mounted"), "true");
  assert.equal(
    formWithExistingBlock.children.filter((c) => c.getAttribute("data-bc-consent-widget") !== null).length,
    1,
    "Existing Theme Block must not be duplicated",
  );

  // Triggering Razorpay checkout records channel='razorpay_checkout' cleanly when persistence needed
  await ctrl.setConsent(true, "shopify_checkout");
  calls.length = 0;
  const rzpBtn = makeElement("button", { "data-rzp-checkout": "1" });
  doc.dispatchClick({
    target: rzpBtn,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  // Already persisted -> proceeds without regenerating consent timestamp
  assert.equal(calls.length, 0);
  assert.equal(ctrl.getState().consentedAt, "2026-12-21T10:00:00.000Z");

  // Unpersisted /cart form submit preserves submitter & fires requestSubmit(submitter) safely once settled!
  let failOnce = true;
  let replayedWithSubmitter = null;
  let themeSubmitEvents = 0;
  const form3 = makeElement("form", { action: "/cart" });
  const submitterBtn = makeElement("button", { name: "checkout", value: "Check out", type: "submit" });
  form3.appendChild(submitterBtn);
  form3.closest = () => form3;
  form3.requestSubmit = (sub) => {
    replayedWithSubmitter = sub;
    doc3.dispatchSubmit({
      target: form3,
      submitter: sub,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    themeSubmitEvents += 1;
  };
  const doc3 = makeMockDocument({
    embedAttrs: { "data-cart-token": "cart_submit_2" },
    forms: [form3],
  });
  const ctrl3 = createConsentController({
    document: doc3,
    window: {},
    fetch: async (_url, init) => {
      if (failOnce) return { ok: false, status: 503, async json() { return {}; } };
      const parsed = JSON.parse(init.body);
      return { ok: true, status: 200, async json() { return { attributes: parsed.attributes }; } };
    },
    sessionStorage: createSessionStorage(),
    now: () => new Date("2026-12-21T10:06:00.000Z"),
  });
  await ctrl3.setConsent(true);
  failOnce = false;
  let submitPrevented = false;
  doc3.dispatchSubmit({
    target: form3,
    submitter: submitterBtn,
    preventDefault() { submitPrevented = true; },
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(submitPrevented, true, "Unpersisted /cart submit awaits persistence retry");
  assert.equal(replayedWithSubmitter, submitterBtn, "requestSubmit preserves original submitter button (name='checkout')");
  assert.equal(themeSubmitEvents, 1, "Replayed submit fires normal submit event for theme handlers");

  // Ordinary Add-to-Cart (/cart/add) MUST NEVER be prevented or delayed even while consent write is failing/pending!
  const addToCartForm = makeElement("form", { action: "/cart/add" });
  addToCartForm.closest = () => addToCartForm;
  let addPrevented = false;
  const addBtn = makeElement("button", { type: "submit" });
  doc3.dispatchClick({
    target: addBtn,
    preventDefault() { addPrevented = true; },
    stopImmediatePropagation() {},
  });
  doc3.dispatchSubmit({
    target: addToCartForm,
    submitter: addBtn,
    preventDefault() { addPrevented = true; },
    stopImmediatePropagation() {},
  });
  assert.equal(addPrevented, false, "Ordinary Add to Cart click & submit must never be blocked");
}

console.log("Passed storefront WhatsApp consent controller tests: serialized server writes, HTTP 503 non-blocking fallback, fail-closed unverified inputs, submitter preservation, Add-to-Cart safety, auto-mount fallback, and Razorpay trigger support.");
