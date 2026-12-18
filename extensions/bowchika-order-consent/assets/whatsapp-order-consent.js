(function () {
  var STORAGE_KEY = "bc_whatsapp_order_updates";

  function readSavedConsent(initialValue) {
    if (initialValue === "true" || initialValue === "false") return initialValue === "true";
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === "true" || stored === "false") return stored === "true";
    } catch {
      /* ignore storage restrictions */
    }
    return null;
  }

  function writeSavedConsent(optedIn) {
    try {
      window.localStorage.setItem(STORAGE_KEY, optedIn ? "true" : "false");
    } catch {
      /* ignore storage restrictions */
    }
  }

  function syncCartAttributes(optedIn, channel) {
    var value = optedIn ? "true" : "false";
    var timestamp = new Date().toISOString();
    var attributes = {
      whatsapp_order_updates: value,
      whatsapp_order_updates_at: timestamp,
      whatsapp_consent_channel: channel || "shopify_checkout"
    };
    if (channel === "fastrr_checkout") {
      attributes.fastrr_whatsapp_opt_in = value;
      attributes.fastrr_consent_at = timestamp;
    }

    var cartForms = document.querySelectorAll('form[action*="/cart"], form[action*="/checkout"]');
    for (var i = 0; i < cartForms.length; i++) {
      ensureHiddenInput(cartForms[i], "attributes[whatsapp_order_updates]", value);
      ensureHiddenInput(cartForms[i], "attributes[whatsapp_order_updates_at]", timestamp);
      if (channel === "fastrr_checkout") {
        ensureHiddenInput(cartForms[i], "attributes[fastrr_whatsapp_opt_in]", value);
        ensureHiddenInput(cartForms[i], "attributes[fastrr_consent_at]", timestamp);
      }
    }

    return window.fetch("/cart/update.js", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      keepalive: true,
      body: JSON.stringify({ attributes: attributes })
    }).catch(function () {
      return null;
    });
  }

  function ensureHiddenInput(form, name, value) {
    var existing = form.querySelector('input[name="' + name + '"]');
    if (!existing) {
      existing = document.createElement("input");
      existing.type = "hidden";
      existing.name = name;
      form.appendChild(existing);
    }
    existing.value = value;
  }

  function initConsentWidgets() {
    var embed = document.querySelector("[data-bc-consent-embed]");
    var initial = embed ? embed.getAttribute("data-initial-consent") : "";
    var currentConsent = readSavedConsent(initial);

    var checkboxes = document.querySelectorAll("[data-bc-consent-checkbox]");
    for (var i = 0; i < checkboxes.length; i++) {
      var box = checkboxes[i];
      if (box.dataset.bcBound === "true") continue;
      box.dataset.bcBound = "true";
      box.checked = currentConsent === true;
      box.addEventListener("change", function (event) {
        var checked = Boolean(event.target && event.target.checked);
        currentConsent = checked;
        writeSavedConsent(checked);
        for (var j = 0; j < checkboxes.length; j++) {
          checkboxes[j].checked = checked;
        }
        syncCartAttributes(checked, "shopify_checkout");
      });
    }

    if (!document.documentElement.dataset.bcFastrrBound) {
      document.documentElement.dataset.bcFastrrBound = "true";
      document.addEventListener("click", function (event) {
        if (currentConsent === null) return;
        var target = event.target;
        if (!target || !target.closest) return;
        var fastrrBtn = target.closest(
          '#fastrr-checkout-btn, .fastrr-checkout-btn, .shiprocket-headless, [data-fastrr], button[name*="fastrr"]'
        );
        if (fastrrBtn) {
          syncCartAttributes(currentConsent, "fastrr_checkout");
          return;
        }
        var nativeBtn = target.closest('button[name="checkout"], input[name="checkout"], a[href*="/checkout"]');
        if (nativeBtn) {
          syncCartAttributes(currentConsent, "shopify_checkout");
        }
      }, true);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initConsentWidgets);
  } else {
    initConsentWidgets();
  }
})();
