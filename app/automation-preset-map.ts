import { automationPresets, validateWorkflow, buildDraftPreview, variablesFor, type DraftStep, type TemplateDefinition, type VariableSource } from "./automation-draft";

type Spec = [string, string, VariableSource[]];
const specifications: Record<string, Spec[]> = {
  "order-confirm": [
    [
      "order_details2",
      "UTILITY",
      [
        "customer.name",
        "order.number",
        "order.products",
        "order.total",
        "order.shippingAddress"
      ]
    ]
  ],
  "payment-confirm": [
    [
      "bc_payment_confirmed_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number",
        "order.total"
      ]
    ]
  ],
  "order-cancel": [
    [
      "bc_order_cancelled_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number"
      ]
    ]
  ],
  "shipment-confirm": [
    [
      "bc_shipment_confirmed_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number",
        "shipment.trackingNumber",
        "shipment.carrier"
      ]
    ]
  ],
  "tracking-updates": [
    [
      "bc_out_for_delivery_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number",
        "shipment.trackingNumber"
      ]
    ]
  ],
  "delivery-confirm": [
    [
      "bc_delivered_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number"
      ]
    ]
  ],
  "missing-email": [
    [
      "confirm_email",
      "UTILITY",
      [
        "customer.name"
      ]
    ]
  ],
  "abandoned-checkout-3": [
    [
      "bc_checkout_reminder_1_v1",
      "MARKETING",
      [
        "customer.firstName",
        "checkout.items",
        "checkout.recoveryUrl"
      ]
    ],
    [
      "bc_checkout_reminder_2_v1",
      "MARKETING",
      [
        "customer.firstName",
        "checkout.recoveryUrl"
      ]
    ],
    [
      "bc_checkout_reminder_3_v1",
      "MARKETING",
      [
        "customer.firstName",
        "checkout.recoveryUrl"
      ]
    ]
  ],
  "first-purchase": [
    [
      "bc_first_purchase_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number"
      ]
    ]
  ],
  "review-request": [
    [
      "bc_product_review_v1",
      "UTILITY",
      [
        "customer.firstName",
        "order.number",
        "product.url"
      ]
    ]
  ],
  "repeat-purchase": [
    [
      "bc_repeat_purchase_v1",
      "MARKETING",
      [
        "customer.firstName"
      ]
    ]
  ],
  "win-back": [
    [
      "bc_win_back_v1",
      "MARKETING",
      [
        "customer.firstName"
      ]
    ]
  ],
  "vip-appreciation": [
    [
      "bc_vip_appreciation_v1",
      "MARKETING",
      [
        "customer.firstName"
      ]
    ]
  ]
};

export function resolvePresetMappings(templates: TemplateDefinition[]) {
  return automationPresets.map(preset => {
    const specs = specifications[preset.key] ?? [];
    const missing: string[] = [];
    const steps: DraftStep[] = [];
    for (const [index,[name,category,sources]] of specs.entries()) {
      const template = templates.find(t => t.name === name && t.category === category && t.language === "en");
      if (!template) { missing.push(name); continue; }
      try {
        const mapping = Object.fromEntries(sources.map((source,i)=>["body."+(i+1),source]));
        const actual = variablesFor(template.components).map(f=>f.key).sort();
        if (actual.join("|") !== Object.keys(mapping).sort().join("|")) throw new Error("unexpected template variables");
        const step = {templateId:template.id,delaySeconds:preset.delays[index],mapping};
        buildDraftPreview(step,template);
        steps.push(step);
      } catch { missing.push(name); }
    }
    if (missing.length || specs.length !== preset.delays.length) return {preset,missing,valid:null};
    try {
      return {preset,missing,valid:validateWorkflow(preset.name,preset.trigger,steps,templates,preset.conditions)};
    } catch { return {preset,missing:specs.map(s=>s[0]),valid:null}; }
  });
}
