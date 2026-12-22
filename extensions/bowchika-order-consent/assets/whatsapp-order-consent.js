/* global globalThis */
(function (global) {
  var NATIVE_CHECKOUT_SELECTOR =
    'button[name="checkout"], input[name="checkout"], a[href*="/checkout"], .AOV-CDMinimal__CheckoutButton, .easc-checkoutBtn, [data-bc-checkout-trigger]';
  var RAZORPAY_CHECKOUT_SELECTOR =
    '[data-rzp-checkout], [data-razorpay-checkout], .razorpay-checkout-button, #rzp-button1';
  var BUY_NOW_SELECTOR =
    'shopify-accelerated-checkout, shopify-accelerated-checkout-cart, .shopify-payment-button__button, [data-shopify="payment-button"] button';
  var DEFAULT_CHECKOUT_TIMEOUT_MS = 1800;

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
    var checkoutTimeoutMs =
      typeof env.checkoutTimeoutMs === "number" && env.checkoutTimeoutMs > 0
        ? env.checkoutTimeoutMs
        : DEFAULT_CHECKOUT_TIMEOUT_MS;

    var host = doc
      ? (doc.querySelector("[data-bc-consent-embed]") || doc.querySelector("[data-bc-consent-widget]"))
      : null;

    var customerId = (host && host.getAttribute("data-logged-in-customer") || "").trim() || "guest";
    var cartToken = (host && host.getAttribute("data-cart-token") || "").trim() || null;
    var initialConsent = (host && host.getAttribute("data-initial-consent") || "").trim();
    var initialConsentAt = (host && host.getAttribute("data-initial-consent-at") || "").trim() || null;
    var initialRevokedAt = (host && host.getAttribute("data-initial-revoked-at") || "").trim() || null;
    var consentCustomer = (host && host.getAttribute("data-consent-customer") || "").trim() || null;
    var appProxyUrl = (host && host.getAttribute("data-app-proxy-url") || "").trim() || null;

    var state = {
      customerId: customerId,
      cartToken: cartToken,
      optedIn: false,
      consentedAt: null,
      revokedAt: null,
      persisted: true,
      serverMayHoldGrant: initialConsent === "true",
      pendingRevocation: false,
      syncStatus: "idle",
      userInteracted: false,
      needsResetSync: false,
      lastError: null,
      syncSeq: 0,
      inFlightPromise: null,
      queuePromise: null,
      pendingSync: false,
      pendingChannel: null,
      lastServerAttributes: null,
      fallbackNotice: null,
      fallbackSettledForSeq: -1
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
            revokedAt: state.revokedAt,
            serverMayHoldGrant: state.serverMayHoldGrant,
            pendingRevocation: state.pendingRevocation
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
        state.serverMayHoldGrant = initialConsent === "true";
        state.pendingRevocation = initialConsent === "true";
        state.persisted = initialConsent !== "true";
        state.needsResetSync = initialConsent === "true";
        writeSessionCache();
        return;
      }

      var consentMs = parseIsoMs(initialConsentAt);
      var revokedMs = parseIsoMs(initialRevokedAt);
      var cached = readSessionCache();
      var cachedRevokedMs = cached && !cached.optedIn ? parseIsoMs(cached.revokedAt) : null;

      // Preserve a pending local opt-out across page navigations if /cart/update.js previously failed
      // so a stale server cart attribute ("true") never flips the customer back to opted-in.
      if (
        cachedRevokedMs !== null &&
        (consentMs === null || cachedRevokedMs >= consentMs) &&
        (revokedMs === null || cachedRevokedMs >= revokedMs)
      ) {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = cached.revokedAt;
        state.serverMayHoldGrant = initialConsent === "true" || Boolean(cached.serverMayHoldGrant);
        state.pendingRevocation = initialConsent === "true" || Boolean(cached.pendingRevocation);
        state.persisted = !state.pendingRevocation;
        writeSessionCache();
        return;
      }

      if (initialConsent === "false" || (revokedMs !== null && (consentMs === null || revokedMs >= consentMs))) {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = initialRevokedAt;
        state.serverMayHoldGrant = false;
        state.pendingRevocation = false;
        state.persisted = true;
        writeSessionCache();
        return;
      }

      if (initialConsent === "true" && consentMs !== null) {
        state.optedIn = true;
        state.consentedAt = initialConsentAt;
        state.revokedAt = null;
        state.serverMayHoldGrant = true;
        state.pendingRevocation = false;
        state.persisted = true;
        writeSessionCache();
        return;
      }

      if (cached && cached.optedIn === true && parseIsoMs(cached.consentedAt) !== null) {
        var cachedMs = parseIsoMs(cached.consentedAt);
        if (revokedMs === null || cachedMs > revokedMs) {
          state.optedIn = true;
          state.consentedAt = cached.consentedAt;
          state.revokedAt = null;
          state.serverMayHoldGrant = initialConsent === "true";
          state.pendingRevocation = false;
          state.persisted = false;
          return;
        }
      }

      state.optedIn = false;
      state.consentedAt = null;
      state.serverMayHoldGrant = initialConsent === "true";
      state.pendingRevocation = initialConsent === "true";
      state.persisted = !state.pendingRevocation;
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

    function stripUnverifiedOptInInputs() {
      if (!doc || !doc.querySelectorAll) return;
      var cartForms = doc.querySelectorAll('form[action*="/cart"], form[action*="/checkout"]');
      for (var i = 0; i < cartForms.length; i++) {
        var f = cartForms[i];
        var action = f.getAttribute ? (f.getAttribute("action") || "") : "";
        if (action.indexOf("/cart/add") !== -1) {
          ensureHiddenInput(f, "properties[_whatsapp_order_updates]", "");
          ensureHiddenInput(f, "properties[_whatsapp_order_updates_at]", "");
        } else {
          ensureHiddenInput(f, "attributes[whatsapp_order_updates]", "false");
          ensureHiddenInput(f, "attributes[whatsapp_order_updates_at]", "");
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
          if (state.fallbackNotice) {
            statusEl.textContent = state.fallbackNotice;
            statusEl.style.display = "block";
          } else if (state.syncStatus === "error") {
            statusEl.textContent = state.lastError || "Unable to confirm WhatsApp preference. Checkout will continue without WhatsApp updates.";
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
        whatsapp_consent_customer_id: state.customerId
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

    function notifyBackendRevocation(channel) {
      if (!fetchFn || !appProxyUrl || state.customerId === "guest") return;
      try {
        var p = fetchFn(appProxyUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          keepalive: true,
          body: JSON.stringify({
            consent: false,
            action: "revoke",
            channel: channel || "storefront_revocation",
            revokedAt: state.revokedAt || nowFn().toISOString(),
            cartToken: state.cartToken,
            customerId: "gid://shopify/Customer/" + state.customerId
          })
        });
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch {
        /* non-blocking revocation signal */
      }
    }

    function sendBeaconCartAttributes(channel) {
      try {
        var nav = env.navigator !== undefined ? env.navigator : (win && win.navigator ? win.navigator : null);
        if (!nav || typeof nav.sendBeacon !== "function") return;
        var payload = JSON.stringify({ attributes: buildCartAttributesPayload(channel) });
        if (typeof Blob === "function") {
          nav.sendBeacon("/cart/update.js", new Blob([payload], { type: "application/json" }));
        }
      } catch {
        /* ignore unsupported beacon */
      }
    }

    function runSingleWrite(channel) {
      var capturedSeq = state.syncSeq;
      var payloadAttrs = buildCartAttributesPayload(channel);
      var expectedValue = payloadAttrs.whatsapp_order_updates;
      state.syncStatus = "syncing";
      state.lastError = null;
      state.fallbackNotice = null;
      renderWidgets();

      return fetchFn("/cart/update.js", {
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
          if (data && typeof data.token === "string" && data.token) {
            state.cartToken = data.token;
          }
          var savedAttrs = (data && data.attributes) || {};
          if (String(savedAttrs.whatsapp_order_updates || "") !== expectedValue) {
            throw new Error("Cart attributes did not match saved state.");
          }
          state.serverMayHoldGrant = String(savedAttrs.whatsapp_order_updates || "") === "true";
          if (capturedSeq !== state.syncSeq) {
            return { ok: false, stale: true };
          }
          state.persisted = true;
          state.needsResetSync = false;
          state.pendingRevocation = false;
          state.fallbackSettledForSeq = -1;
          state.syncStatus = "synced";
          state.lastError = null;
          state.fallbackNotice = null;
          state.lastServerAttributes = savedAttrs;
          writeSessionCache();
          renderWidgets();
          dispatchEvent("bowchika:consent-synced", {
            optedIn: state.optedIn,
            consentedAt: state.consentedAt,
            serverAttributes: savedAttrs
          });
          return { ok: true, stale: false };
        })
        .catch(function (err) {
          if (capturedSeq !== state.syncSeq) {
            return { ok: false, stale: true };
          }
          state.persisted = false;
          if (!state.optedIn && state.serverMayHoldGrant) {
            state.pendingRevocation = true;
          }
          state.syncStatus = "error";
          state.lastError =
            (err && err.message) || "Unable to save WhatsApp preference.";
          writeSessionCache();
          renderWidgets();
          dispatchEvent("bowchika:consent-sync-failed", { error: state.lastError });
          return { ok: false, stale: false };
        });
    }

    function persistToCart(channel) {
      if (!fetchFn) {
        state.persisted = false;
        state.syncStatus = "error";
        state.lastError = "Fetch unavailable to persist consent.";
        renderWidgets();
        return Promise.resolve(false);
      }

      state.pendingSync = true;
      state.pendingChannel = channel || state.pendingChannel || "shopify_checkout";
      if (state.queuePromise) {
        return state.queuePromise;
      }

      state.queuePromise = (function drainQueue() {
        if (!state.pendingSync) {
          state.queuePromise = null;
          return Promise.resolve(state.persisted);
        }
        state.pendingSync = false;
        var activeChannel = state.pendingChannel || "shopify_checkout";
        state.inFlightPromise = runSingleWrite(activeChannel);
        return state.inFlightPromise.then(function (result) {
          state.inFlightPromise = null;
          if (state.pendingSync || (result && result.stale)) {
            return drainQueue();
          }
          state.queuePromise = null;
          return Boolean(result && result.ok);
        });
      })();

      return state.queuePromise;
    }

    function setConsent(checked, channel) {
      var nextOptedIn = Boolean(checked);
      state.userInteracted = true;
      state.syncSeq += 1;
      state.fallbackNotice = null;
      if (nextOptedIn) {
        state.optedIn = true;
        state.consentedAt = nowFn().toISOString();
        state.revokedAt = null;
        state.pendingRevocation = false;
      } else {
        state.optedIn = false;
        state.consentedAt = null;
        state.revokedAt = nowFn().toISOString();
        state.pendingRevocation = Boolean(state.serverMayHoldGrant);
        notifyBackendRevocation(channel || "shopify_checkout");
      }
      state.persisted = false;
      state.needsResetSync = false;
      state.fallbackSettledForSeq = -1;
      writeSessionCache();
      syncFormInputs();
      renderWidgets();
      return persistToCart(channel || "shopify_checkout");
    }

    function ensureCartPersisted(channel) {
      if (state.queuePromise) {
        return state.queuePromise.then(function (ok) {
          if (ok && state.persisted) return true;
          return persistToCart(channel);
        });
      }
      if (!state.persisted || state.needsResetSync || state.pendingRevocation) {
        return persistToCart(channel);
      }
      return Promise.resolve(true);
    }

    function ensureCheckoutSettled(channel) {
      var settledPromise = ensureCartPersisted(channel).then(function (ok) {
        if (!ok && state.pendingRevocation && !state.optedIn) {
          return new Promise(function (resolve) {
            setTimeout(function () {
              persistToCart(channel).then(resolve);
            }, 80);
          });
        }
        return ok;
      });
      var timerId;
      var timeoutPromise = new Promise(function (resolve) {
        timerId = setTimeout(function () {
          resolve({ timedOut: true, ok: false });
        }, checkoutTimeoutMs);
      });
      return Promise.race([
        settledPromise.then(function (ok) {
          clearTimeout(timerId);
          return { timedOut: false, ok: Boolean(ok) };
        }),
        timeoutPromise
      ]).then(function (res) {
        if (res.ok && state.persisted) {
          syncFormInputs();
          return true;
        }
        // Fail closed on WhatsApp authorization while allowing purchase to proceed safely.
        var reason = res.timedOut ? "request timed out" : (state.lastError || "service unavailable");
        state.syncStatus = "error";
        state.lastError = state.lastError || reason;
        if (state.pendingRevocation) {
          notifyBackendRevocation(channel || "direct_checkout_revocation_fallback");
          sendBeaconCartAttributes(channel || "direct_checkout_revocation_fallback");
          state.fallbackNotice =
            "Could not confirm WhatsApp opt-out (" +
            reason +
            "). Continuing to checkout safely.";
        } else {
          state.fallbackSettledForSeq = state.syncSeq;
          state.fallbackNotice =
            "Could not confirm WhatsApp preference (" +
            reason +
            "). Continuing to checkout without WhatsApp updates.";
        }
        stripUnverifiedOptInInputs();
        writeSessionCache();
        renderWidgets();
        dispatchEvent("bowchika:checkout-fallback", {
          reason: reason,
          pendingRevocation: state.pendingRevocation,
          proceedWithoutConsent: true
        });
        return false;
      });
    }

    function ensureFallbackWidgets() {
      if (!doc || !doc.querySelectorAll || !doc.createElement) return;
      var embed = doc.querySelector("[data-bc-consent-embed]");
      if (!embed || typeof embed.getAttribute !== "function") return;
      if (embed.getAttribute("data-auto-mount") !== "true") return;

      var forms = doc.querySelectorAll('form[action*="/cart"]');
      var labelText =
        embed.getAttribute("data-checkbox-label") || "Receive WhatsApp order & tracking updates";
      var subText =
        embed.getAttribute("data-checkbox-subtext") || "Order confirmation, tracking & delivery updates only.";

      for (var i = 0; i < forms.length; i++) {
        var form = forms[i];
        var action = form.getAttribute ? (form.getAttribute("action") || "") : "";
        if (action.indexOf("/cart/add") !== -1) continue;
        if (form.querySelector && form.querySelector("[data-bc-consent-widget]")) continue;

        var box = doc.createElement("div");
        box.setAttribute("data-bc-consent-widget", "1");
        box.setAttribute("data-bc-auto-mounted", "true");
        box.setAttribute("class", "bc-order-consent bc-order-consent--embed");
        if (box.style) {
          box.style.margin = "10px 0";
          box.style.padding = "10px 12px";
          box.style.borderRadius = "8px";
          box.style.border = "1px solid rgba(148,163,184,0.28)";
        }

        var row = doc.createElement("label");
        if (row.style) {
          row.style.display = "flex";
          row.style.gap = "8px";
          row.style.alignItems = "flex-start";
          row.style.cursor = "pointer";
          row.style.fontSize = "13px";
        }
        var input = doc.createElement("input");
        input.type = "checkbox";
        input.setAttribute("data-bc-consent-checkbox", "1");
        input.checked = Boolean(state.optedIn);

        var copy = doc.createElement("span");
        var strong = doc.createElement("strong");
        strong.textContent = labelText;
        var small = doc.createElement("small");
        small.textContent = " — " + subText;
        copy.appendChild(strong);
        copy.appendChild(small);

        var statusEl = doc.createElement("div");
        statusEl.setAttribute("data-bc-consent-status", "1");
        if (statusEl.style) {
          statusEl.style.display = "none";
          statusEl.style.fontSize = "12px";
          statusEl.style.marginTop = "4px";
        }

        row.appendChild(input);
        row.appendChild(copy);
        box.appendChild(row);
        box.appendChild(statusEl);
        form.appendChild(box);
      }
    }

    function bindCheckboxes() {
      ensureFallbackWidgets();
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

    function isCartCheckoutForm(form) {
      if (!form || !form.getAttribute) return false;
      var action = form.getAttribute("action") || "";
      if (!action || action.indexOf("/cart/add") !== -1) return false;
      return /\/cart\b/.test(action) || action.indexOf("/checkout") !== -1;
    }

    function replayFormSubmit(form, submitter) {
      if (!form) return;
      if (form.dataset) form.dataset.bcProceedingSubmit = "1";
      if (typeof form.requestSubmit === "function") {
        try {
          if (submitter && (!submitter.form || submitter.form === form)) {
            form.requestSubmit(submitter);
          } else {
            form.requestSubmit();
          }
          return;
        } catch {
          /* fallback if submitter is detached or invalid */
        }
      }
      if (submitter && typeof submitter.click === "function") {
        if (submitter.dataset) submitter.dataset.bcProceeding = "1";
        submitter.click();
        return;
      }
      if (submitter && submitter.name) {
        ensureHiddenInput(form, submitter.name, submitter.value || "");
      }
      if (typeof form.submit === "function") {
        form.submit();
      }
    }

    function resumeCheckoutTarget(target, usedFallback) {
      if (!target) return;
      if (target.dataset) {
        target.dataset.bcProceeding = "1";
        if (usedFallback) target.dataset.bcFallbackBypass = "1";
      }
      if (typeof target.click === "function") {
        target.click();
      }
    }

    function handleCheckoutClick(event) {
      var rawTarget = event && event.target;
      if (!rawTarget || typeof rawTarget.closest !== "function") return;

      var nativeTarget = rawTarget.closest(NATIVE_CHECKOUT_SELECTOR);
      var rzpTarget = !nativeTarget ? rawTarget.closest(RAZORPAY_CHECKOUT_SELECTOR) : null;
      var buyNowTarget = !nativeTarget && !rzpTarget ? rawTarget.closest(BUY_NOW_SELECTOR) : null;
      var actionTarget = nativeTarget || rzpTarget || buyNowTarget;
      if (!actionTarget) return;

      if (actionTarget.dataset && actionTarget.dataset.bcProceeding === "1") {
        var bypassed = actionTarget.dataset.bcFallbackBypass === "1";
        delete actionTarget.dataset.bcProceeding;
        delete actionTarget.dataset.bcFallbackBypass;
        if (bypassed) stripUnverifiedOptInInputs();
        return;
      }

      var channel = rzpTarget ? "razorpay_checkout" : "shopify_checkout";
      if (
        !state.persisted &&
        !state.pendingRevocation &&
        (state.fallbackSettledForSeq === state.syncSeq || (state.syncStatus === "error" && !state.optedIn))
      ) {
        stripUnverifiedOptInInputs();
        return;
      }
      syncFormInputs();

      var mustConfirmPersistence =
        Boolean(state.queuePromise) ||
        (!state.persisted && (state.optedIn || state.pendingRevocation)) ||
        state.needsResetSync;

      if (!mustConfirmPersistence) {
        return;
      }

      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();

      ensureCheckoutSettled(channel).then(function (ok) {
        resumeCheckoutTarget(actionTarget, !ok);
      });
    }

    function handleFormSubmit(event) {
      var rawTarget = event && event.target;
      if (!rawTarget) return;
      var targetForm =
        typeof rawTarget.closest === "function"
          ? rawTarget.closest('form[action*="/cart"], form[action*="/checkout"]')
          : rawTarget;
      if (!isCartCheckoutForm(targetForm)) {
        // Ordinary Add-to-Cart forms get synchronous hidden inputs without submit interception.
        syncFormInputs();
        return;
      }

      var submitter = event && event.submitter ? event.submitter : null;
      if (targetForm.dataset && targetForm.dataset.bcProceedingSubmit === "1") {
        var usedFallback = targetForm.dataset.bcFallbackBypass === "1";
        delete targetForm.dataset.bcProceedingSubmit;
        delete targetForm.dataset.bcFallbackBypass;
        if (usedFallback) stripUnverifiedOptInInputs();
        return;
      }

      if (
        !state.persisted &&
        !state.pendingRevocation &&
        (state.fallbackSettledForSeq === state.syncSeq || (state.syncStatus === "error" && !state.optedIn))
      ) {
        stripUnverifiedOptInInputs();
        return;
      }
      syncFormInputs();

      var mustConfirmPersistence =
        Boolean(state.queuePromise) ||
        (!state.persisted && (state.optedIn || state.pendingRevocation)) ||
        state.needsResetSync;

      if (!mustConfirmPersistence) {
        return;
      }

      var channel =
        submitter && typeof submitter.closest === "function" && submitter.closest(RAZORPAY_CHECKOUT_SELECTOR)
          ? "razorpay_checkout"
          : "shopify_checkout";

      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();

      ensureCheckoutSettled(channel).then(function (ok) {
        if (!ok && targetForm.dataset) {
          targetForm.dataset.bcFallbackBypass = "1";
        }
        replayFormSubmit(targetForm, submitter);
      });
    }

    function bindCheckoutHandlers() {
      if (!doc) return;
      var root = doc.documentElement || doc;
      if (root.dataset && root.dataset.bcConsentCheckoutBound === "true") return;
      if (root.dataset) root.dataset.bcConsentCheckoutBound = "true";
      doc.addEventListener("click", handleCheckoutClick, true);
      doc.addEventListener("submit", handleFormSubmit, true);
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
    } else if (state.pendingRevocation) {
      persistToCart("revocation_retry");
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
          serverMayHoldGrant: state.serverMayHoldGrant,
          pendingRevocation: state.pendingRevocation,
          syncStatus: state.syncStatus,
          lastError: state.lastError,
          fallbackNotice: state.fallbackNotice,
          lastServerAttributes: state.lastServerAttributes
        };
      },
      setConsent: setConsent,
      ensureCartPersisted: ensureCartPersisted,
      handleCheckoutClick: handleCheckoutClick,
      handleFormSubmit: handleFormSubmit,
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
        nativeCheckout: NATIVE_CHECKOUT_SELECTOR,
        razorpayCheckout: RAZORPAY_CHECKOUT_SELECTOR,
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
