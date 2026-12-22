/* global globalThis */
(function (global) {
  // WhatsApp storefront consent gating has been removed.
  // Kept as a no-op script so any cached theme references exit cleanly.
  global.BowchikaWhatsAppConsent = {
    removed: true,
    createConsentController: function () {
      return {
        getState: function () {
          return { removed: true };
        },
        destroy: function () {},
      };
    },
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
