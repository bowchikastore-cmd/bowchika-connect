/* global globalThis */
(function (global) {
  var FASTRR_SELECTOR =
    '.shiprocket-headless, .sr-headless-checkout, button[name="sr-headless-button"], #headless-button, .fastrr-checkout-btn, [data-fastrr]';
  var NATIVE_CHECKOUT_SELECTOR =
    'button[name="checkout"], input[name="checkout"], a[href*="/checkout"], .AOV-CDMinimal__CheckoutButton, .easc-checkoutBtn, [data-bc-checkout-trigger]';
  var BUY_NOW_SELECTOR =
    'shopify-accelerated-checkout, shopify-accelerated-checkout-cart, .shopify-payment-button__button, form[action*="/cart/add"] button[type="submit"], form[action*="/cart/add"] input[type="submit"]';

  function parseIsoMs(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    var ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  function createConsentController(customEnv) {
    var env = customEnv || {};
    var win = env.window || (typeof window !== "undefined" ? window : null);
    var doc = env.document || (typeof document !== "undefined" ? document : null);
    var fetchFn =
      env.fetch || (win && typeof win.fetch === "function" ? win.fetch.bind(win) : null);
    var nowFn = env.now || function () { return new Date(); };
    var ObserverCtor =
      env.MutationObserver || (win && win.MutationObserver ? win.MutationObserver : null);
    var store = env.sessionStorage !== undefined
      ? env.sessionStorage
      : (win && win.sessionStorage ? win.sessionStorage : null);

    var host = doc
      ? (doc.querySelector("[data-bc-consent-embed]") || doc.querySelector("[data-bc-consent-widget]"))
      : null;

    var customerId = (host && host.getAttribute("data-logged-in-customer") || "").trim() || "guest";
    var cartToken = (host && host.getAttribute("data-cart-token") || "").trim() || null;
    var initialConsent = (host && host.getAttribute("data-initial-consent") || "").trim();
    var initialConsentAt = (host && host.getAttribute("data-initial-consent-at") || "").trim() || null;
    var initialRevokedAt = (host && host.getAttribute("data-initial-revoked-at") || "").trim() || null;
    var consentCustomer = (host && host.getAttribute("data-consent-customer") || "").trim() || null;

    var state = {
      customerId: customerId,
      cartToken: cartToken,
      optedIn: false,
      consentedAt: null,
      revokedAt: null,
      persisted: true,
      syncStatus: "idle",
      userInteracted: false,
      needsResetSync: false,
      lastError: null,
      syncSeq: 0,
      inFlightPromise: null
    };

    function cacheKeyFor(token, custId) {
      return "bc_wa_consent:" + (token || "nocart") + ":" + (custId || "guest");
    }

    function ownerKeyFor(token) {
      return "bc_wa_cart_owner:" + (token || "nocart");
    }

    function readSessionCache() {
      if (!store) return null;
      try {
        var raw = store.getItem(cacheKeyFor(state.cartToken, state.customerId));
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (!parsed || parsed.customerId !== state.customerId) return null;
        if (state.cartToken && parsed.cartToken && parsed.cartToken !== state.cartToken) return null;
        return parsed;
      } catch {
        return null;
      }
    }

    function writeSessionCache() {
      if (!store) return;
      try {
        store.setItem(
          cacheKeyFor(state.cartToken, state.customerId),
          JSON.stringify({
            customerId: state.customerId,
            cartToken: state.cartToken,
            optedIn: state.optedIn,
            consentedAt: state.consentedAt,
            revokedAt: state.revokedAt
          })
        );
        store.setItem(ownerKeyFor(state.cartToken), state.customerId);
      } catch {
        /* ignore session storage errors */
      }
    }

    function readLastCartOwner() {
      if (!store) return null;
      try {
        return store.getItem(ownerKeyFor(state.cartToken));
      } catch {
        return null;
      }
    }

    function resolveInitialState() {
      var lastOwner = readLastCartOwner();
      var customerSwitched =
        Boolean(consentCustomer && consentCustomer !== state.customerId) ||
        Boolean(lastOwner && lastOwner !== state.customerId);

      if (customerSwitched) {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = nowFn().toISOString();
        state.persisted = initialConsent !== "true";
        state.needsResetSync = initialConsent === "true";
        writeSessionCache();
        return;
      }

      var consentMs = parseIsoMs(initialConsentAt);
      var revokedMs = parseIsoMs(initialRevokedAt);
      if (initialConsent === "false" || (revokedMs !== null && (consentMs === null || revokedMs >= consentMs))) {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = initialRevokedAt;
        state.persisted = true;
        writeSessionCache();
        return;
      }

      if (initialConsent === "true" && consentMs !== null) {
        state.optedIn = true;
        state.consentedAt = initialConsentAt;
        state.revokedAt = null;
        state.persisted = true;
        writeSessionCache();
        return;
      }

      var cached = readSessionCache();
      if (cached && cached.optedIn === true && parseIsoMs(cached.consentedAt) !== null) {
        var cachedMs = parseIsoMs(cached.consentedAt);
        if (revokedMs === null || cachedMs > revokedMs) {
          state.optedIn = true;
          state.consentedAt = cached.consentedAt;
          state.revokedAt = null;
          state.persisted = false;
          return;
        }
      }

      state.optedIn = false;
      state.consentedAt = null;
      state.persisted = true;
      writeSessionCache();
    }

    function ensureHiddenInput(form, name, value) {
      if (!doc || !form || !form.querySelector) return;
      var existing = form.querySelector('input[name="' + name + '"]');
      if (!value) {
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
        return;
      }
      if (!existing) {
        existing = doc.createElement("input");
        existing.type = "hidden";
        existing.name = name;
        form.appendChild(existing);
      }
      existing.value = value;
    }

    function syncFormInputs() {
      if (!doc || !doc.querySelectorAll) return;
      var cartForms = doc.querySelectorAll('form[action*="/cart"], form[action*="/checkout"]');
      for (var i = 0; i < cartForms.length; i++) {
        var f = cartForms[i];
        var action = f.getAttribute ? (f.getAttribute("action") || "") : "";
        if (action.indexOf("/cart/add") !== -1) {
          ensureHiddenInput(f, "properties[_whatsapp_order_updates]", state.optedIn ? "true" : "");
          ensureHiddenInput(
            f,
            "properties[_whatsapp_order_updates_at]",
            state.optedIn && state.consentedAt ? state.consentedAt : ""
          );
        } else {
          ensureHiddenInput(f, "attributes[whatsapp_order_updates]", state.optedIn ? "true" : "false");
          ensureHiddenInput(
            f,
            "attributes[whatsapp_order_updates_at]",
            state.optedIn && state.consentedAt ? state.consentedAt : ""
          );
          ensureHiddenInput(
            f,
            "attributes[whatsapp_order_updates_revoked_at]",
            !state.optedIn && state.revokedAt ? state.revokedAt : ""
          );
          ensureHiddenInput(f, "attributes[whatsapp_consent_customer_id]", state.customerId);
        }
      }
    }

    function renderWidgets() {
      if (!doc || !doc.querySelectorAll) return;
      var checkboxes = doc.querySelectorAll("[data-bc-consent-checkbox]");
      for (var i = 0; i < checkboxes.length; i++) {
        checkboxes[i].checked = Boolean(state.optedIn);
      }
      var widgets = doc.querySelectorAll("[data-bc-consent-widget]");
      for (var j = 0; j < widgets.length; j++) {
        widgets[j].setAttribute("data-bc-sync-status", state.syncStatus);
        var statusEl = widgets[j].querySelector("[data-bc-consent-status]");
        if (statusEl) {
          if (state.syncStatus === "error") {
            statusEl.textContent = state.lastError || "Unable to confirm WhatsApp preference. Please try again.";
            statusEl.style.display = "block";
          } else {
            statusEl.textContent = "";
            statusEl.style.display = "none";
          }
        }
      }
    }

    function buildCartAttributesPayload(channel) {
      var ts = state.optedIn ? state.consentedAt : null;
      return {
        whatsapp_order_updates: state.optedIn ? "true" : "false",
        whatsapp_order_updates_at: ts || "",
        whatsapp_order_updates_revoked_at: !state.optedIn && state.revokedAt ? state.revokedAt : "",
        whatsapp_consent_channel: channel || "shopify_checkout",
        whatsapp_consent_customer_id: state.customerId,
        fastrr_whatsapp_opt_in: state.optedIn ? "true" : "false",
        fastrr_consent_at: ts || ""
      };
    }

    function dispatchEvent(name, detail) {
      if (!doc || !doc.dispatchEvent || typeof win.CustomEvent !== "function") return;
      try {
        doc.dispatchEvent(new win.CustomEvent(name, { detail: detail }));
      } catch {
        /* ignore unsupported CustomEvent */
      }
    }

    function persistToCart(channel) {
      if (!fetchFn) {
        state.persisted = false;
        state.syncStatus = "error";
        state.lastError = "Fetch unavailable to persist consent.";
        renderWidgets();
        return Promise.resolve(false);
      }

      var seq = state.syncSeq;
      var payloadAttrs = buildCartAttributesPayload(channel);
      var expectedValue = payloadAttrs.whatsapp_order_updates;
      state.syncStatus = "syncing";
      state.lastError = null;
      renderWidgets();

      var promise = fetchFn("/cart/update.js", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        keepalive: true,
        body: JSON.stringify({ attributes: payloadAttrs })
      })
        .then(function (res) {
          if (!res || !res.ok) {
            throw new Error("HTTP " + (res ? res.status : "error"));
          }
          return typeof res.json === "function" ? res.json() : { attributes: payloadAttrs };
        })
        .then(function (data) {
          if (seq !== state.syncSeq) return false;
          var savedAttrs = (data && data.attributes) || {};
          if (String(savedAttrs.whatsapp_order_updates || "") !== expectedValue) {
            throw new Error("Cart attributes did not match saved state.");
          }
          if (data && typeof data.token === "string" && data.token) {
            state.cartToken = data.token;
          }
          state.persisted = true;
          state.needsResetSync = false;
          state.syncStatus = "synced";
          state.lastError = null;
          writeSessionCache();
          renderWidgets();
          dispatchEvent("bowchika:consent-synced", {
            optedIn: state.optedIn,
            consentedAt: state.consentedAt
          });
          return true;
        })
        .catch(function (err) {
          if (seq !== state.syncSeq) return false;
          state.persisted = false;
          state.syncStatus = "error";
          state.lastError =
            (err && err.message) || "Unable to save WhatsApp preference. Please retry.";
          renderWidgets();
          dispatchEvent("bowchika:consent-sync-failed", { error: state.lastError });
          return false;
        })
        .then(function (ok) {
          if (state.inFlightPromise === promise) {
            state.inFlightPromise = null;
          }
          return ok;
        });

      state.inFlightPromise = promise;
      return promise;
    }

    function setConsent(checked, channel) {
      var nextOptedIn = Boolean(checked);
      state.userInteracted = true;
      state.syncSeq += 1;
      if (nextOptedIn) {
        state.optedIn = true;
        state.consentedAt = nowFn().toISOString();
        state.revokedAt = null;
      } else {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = nowFn().toISOString();
      }
      state.persisted = false;
      state.needsResetSync = false;
      writeSessionCache();
      syncFormInputs();
      renderWidgets();
      return persistToCart(channel || "shopify_checkout");
    }

    function ensureCartPersisted(channel) {
      if (state.inFlightPromise) {
        return state.inFlightPromise.then(function (ok) {
          if (ok && state.persisted) return true;
          return persistToCart(channel);
        });
      }
      if (!state.persisted || state.needsResetSync) {
        return persistToCart(channel);
      }
      return Promise.resolve(true);
    }

    function bindCheckboxes() {
      if (!doc || !doc.querySelectorAll) return;
      var checkboxes = doc.querySelectorAll("[data-bc-consent-checkbox]");
      for (var i = 0; i < checkboxes.length; i++) {
        var box = checkboxes[i];
        box.checked = Boolean(state.optedIn);
        if (box.dataset && box.dataset.bcBound === "true") continue;
        if (box.dataset) box.dataset.bcBound = "true";
        box.addEventListener("change", function (event) {
          var checked = Boolean(event && event.target && event.target.checked);
          setConsent(checked, "shopify_checkout");
        });
      }
      syncFormInputs();
      renderWidgets();
    }

    function resumeCheckoutTarget(target) {
      if (!target) return;
      if (target.dataset) target.dataset.bcProceeding = "1";
      if (typeof target.click === "function") {
        target.click();
      }
    }

    function handleCheckoutClick(event) {
      var rawTarget = event && event.target;
      if (!rawTarget || typeof rawTarget.closest !== "function") return;

      var fastrrTarget = rawTarget.closest(FASTRR_SELECTOR);
      var nativeTarget = !fastrrTarget ? rawTarget.closest(NATIVE_CHECKOUT_SELECTOR) : null;
      var buyNowTarget = !fastrrTarget && !nativeTarget ? rawTarget.closest(BUY_NOW_SELECTOR) : null;
      var actionTarget = fastrrTarget || nativeTarget || buyNowTarget;
      if (!actionTarget) return;

      if (actionTarget.dataset && actionTarget.dataset.bcProceeding === "1") {
        delete actionTarget.dataset.bcProceeding;
        return;
      }

      var channel = fastrrTarget ? "fastrr_checkout" : "shopify_checkout";
      syncFormInputs();

      var mustConfirmPersistence =
        Boolean(state.inFlightPromise) ||
        !state.persisted ||
        state.needsResetSync;

      if (!mustConfirmPersistence) {
        return;
      }

      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();

      ensureCartPersisted(channel).then(function (ok) {
        if (ok) {
          resumeCheckoutTarget(actionTarget);
        }
      });
    }

    function bindCheckoutHandlers() {
      if (!doc) return;
      var root = doc.documentElement || doc;
      if (root.dataset && root.dataset.bcConsentCheckoutBound === "true") return;
      if (root.dataset) root.dataset.bcConsentCheckoutBound = "true";
      doc.addEventListener("click", handleCheckoutClick, true);
    }

    function observeDynamicDom() {
      if (!ObserverCtor || !doc || !doc.body) return null;
      var observer = new ObserverCtor(function () {
        bindCheckboxes();
      });
      observer.observe(doc.body, { childList: true, subtree: true });
      return observer;
    }

    resolveInitialState();
    bindCheckboxes();
    bindCheckoutHandlers();
    if (state.needsResetSync) {
      persistToCart("customer_switch_reset");
    }
    var observer = observeDynamicDom();

    return {
      getState: function () {
        return {
          customerId: state.customerId,
          cartToken: state.cartToken,
          optedIn: state.optedIn,
          consentedAt: state.consentedAt,
          revokedAt: state.revokedAt,
          persisted: state.persisted,
          syncStatus: state.syncStatus,
          lastError: state.lastError
        };
      },
      setConsent: setConsent,
      ensureCartPersisted: ensureCartPersisted,
      handleCheckoutClick: handleCheckoutClick,
      bindCheckboxes: bindCheckboxes,
      buildCartAttributesPayload: buildCartAttributesPayload,
      destroy: function () {
        if (observer && typeof observer.disconnect === "function") observer.disconnect();
      }
    };
  }

  function boot() {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (!window.__BowchikaConsentController) {
      window.__BowchikaConsentController = createConsentController();
    }
  }

  if (global) {
    global.BowchikaOrderConsent = {
      createConsentController: createConsentController,
      selectors: {
        fastrr: FASTRR_SELECTOR,
        nativeCheckout: NATIVE_CHECKOUT_SELECTOR,
        buyNow: BUY_NOW_SELECTOR
      }
    };
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", boot);
    } else {
      boot();
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
