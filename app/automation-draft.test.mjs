import assert from "node:assert/strict";
import { validateWorkflow, buildDraftPreview, planDraftTimes, automationPresets } from "./automation-draft.ts";
assert.equal(automationPresets.find(p=>p.key==="review-request")?.delays[0],7*86400,"Product review defaults to 7 days");
const template={id:"t",name:"order",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Order {{1}} for {{2}}"}])};
const step={templateId:"t",delaySeconds:30*3600,mapping:{"body.1":"order.number","body.2":"customer.firstName"}};
const workflow=validateWorkflow("Order follow-up","ORDER_CREATED",[step,{...step,delaySeconds:60}],[template]);
assert.equal(workflow.steps.length,2);
assert.match(buildDraftPreview(workflow.steps[0],template),/Order 1001 for Alex/);
assert.equal(planDraftTimes(workflow.steps,new Date("2026-12-14T00:00:00Z"))[1].toISOString(),"2026-12-15T06:01:00.000Z");
assert.throws(()=>validateWorkflow("Bad","ORDER_CREATED",[{...step,templateId:"another-shop"}],[template]),/approved template/);
assert.throws(()=>validateWorkflow("Bad","ORDER_CREATED",[{...step,delaySeconds:-1}],[template]),/Invalid message step/);
assert.throws(()=>validateWorkflow("Bad","ORDER_CREATED",[{...step,mapping:{}}],[template]),/Map/);
assert.throws(()=>validateWorkflow("Bad","ORDER_CREATED",[{...step,mapping:{"body.1":"shipment.trackingNumber","body.2":"customer.firstName"}}],[template]),/Map/);
console.log("Passed workflow draft validation, preview, mapping and cumulative delay checks.");

const {customerFields,composeCampaign,customerValue}=await import("./composer.ts");
const {deliveryPrice,spendText,messageCost}=await import("./meta-cost.ts");
for(const [id,source] of customerFields){
  const custom={"body.2":"Bowchika"};
  const mapped={...step,custom,mapping:{...step.mapping,"body.2":source}};
  assert.doesNotThrow(()=>validateWorkflow("Field "+id,"ORDER_CREATED",[mapped],[template]));
}
const campaign={templateComponents:JSON.stringify([
  {type:"HEADER",format:"TEXT",text:"Hi {{1}}"},
  {type:"BODY",text:"{{1}} · {{2}} · {{3}}"},
  {type:"BUTTONS",buttons:[{type:"URL",text:"Shop",url:"https://example.com/{{1}}"}]}
]),variableMappingJson:JSON.stringify({"body.1":"latestOrder.orderDate","body.2":"latestOrder.productName","body.3":"custom","custom.body.3":"Offer","button0.1":"custom","custom.button0.1":"sale"}),mediaUrl:null};
const customer={firstName:"Alex",lastName:"Shah",latestOrder:{processedAt:"2026-12-01T20:00:00Z",lineItemsJson:'[{"title":"Jersey"}]'}};
const output=composeCampaign(campaign,JSON.stringify(customer));
assert.match(output.preview,/Hi Alex/);
assert.match(output.preview,/2 Dec 2026 · Jersey · Offer/);
assert.match(output.preview,/example.com\/sale/);
assert.equal(customerValue("name",customer),"Alex Shah");
assert.throws(()=>composeCampaign(campaign,"{}"));
const date=new Date("2026-12-16T00:00:00Z");
const quote=(status,category,type="regular",phone="919000000000")=>deliveryPrice(status,phone,{category,type},date);
const paid=quote("DELIVERED","marketing");
assert.equal(paid.units,8631);
assert.equal(quote("DELIVERED","utility").units,1150);
assert.equal(quote("DELIVERED","utility","free_customer_service").units,0);
assert.equal(quote("DELIVERED","marketing","free_entry_point").units,0);
assert.equal(quote("DELIVERED","marketing","regular","12025550123"),null);
for(const state of ["SENT","FAILED","READ"])assert.equal(quote(state,"marketing"),null);
assert.match(spendText(50*paid.units,50,50),/43.16/);
assert.match(messageCost("READ",paid),/0.8631/);
assert.match(spendText(0,0,1),/unpriced/);
console.log("Passed campaign mapping, draft field parity and delivery pricing checks.");

const {indiaTime,scheduleInput,parseSchedule}=await import("./india-time.ts");
assert.equal(parseSchedule("2026-12-17T00:05").toISOString(),"2026-12-16T18:35:00.000Z");
assert.equal(scheduleInput("2026-12-16T18:35:00Z"),"2026-12-17T00:05");
assert.equal(indiaTime("2026-12-16T18:35:00Z"),"17/12/2026 · 00:05 IST");
assert.equal(parseSchedule(""),null);
assert.ok(Number.isNaN(parseSchedule("2026-02-30T00:00").getTime()));
assert.match(messageCost("SIMULATED"),/0.00/);

assert.doesNotThrow(()=>validateWorkflow("Payment confirmed","ORDER_PAID",[step],[template]));
assert.throws(()=>validateWorkflow("Payment confirmed","ORDER_PAID",[{...step,mapping:{"body.1":"shipment.trackingNumber","body.2":"customer.firstName"}}],[template]),/Map/);

const {verifiedOrderContext,verifiedAbandonedCheckoutContext}=await import("./automation-context.ts");
const order={id:"gid://shopify/Order/1",name:"#1001",email:null,cancelledAt:null,displayFinancialStatus:"PARTIALLY_PAID",phone:"+919000000000",currentTotalPriceSet:{shopMoney:{amount:"1199",currencyCode:"INR"}},shippingAddress:{address1:"Example",city:"Delhi",country:"India",phone:"+919000000000"},customer:{id:"gid://shopify/Customer/1",firstName:"Alex",lastName:"Shah",numberOfOrders:1,amountSpent:{amount:"1199",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000000",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}},lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Gaming Tee",quantity:1}]}};
assert.equal(verifiedOrderContext(order,"ORDER_PAID"),null);
assert.equal(verifiedOrderContext({...order,displayFinancialStatus:"PAID"},"ORDER_PAID").values["order.total"],"1199.00");
assert.equal(verifiedOrderContext(order,"MISSING_CUSTOMER_EMAIL").values["order.number"],"1001");
assert.equal(verifiedOrderContext({...order,email:"alex@example.com"},"MISSING_CUSTOMER_EMAIL"),null);
assert.equal(verifiedOrderContext(order,"FIRST_PURCHASE").values["order.number"],"1001");
assert.equal(verifiedOrderContext(order,"FIRST_PURCHASE",{requirePaid:true}),null);
assert.equal(verifiedOrderContext({...order,customer:{...order.customer,numberOfOrders:2}},"FIRST_PURCHASE"),null);
const withFulfillment={...order,lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Gaming Tee",quantity:1,product:{id:"gid://shopify/Product/1",handle:"gaming-tee",onlineStoreUrl:"https://bowchika.in/products/gaming-tee"}}]},fulfillments:[{id:"gid://shopify/Fulfillment/9",status:"SUCCESS",displayStatus:"IN_TRANSIT",trackingInfo:[{company:"Delhivery",number:"DLV123",url:"https://track.example/DLV123"}]}]};
assert.equal(verifiedOrderContext(withFulfillment,"TRACKING_ASSIGNED",{fulfillmentId:"gid://shopify/Fulfillment/9"}).values["shipment.trackingNumber"],"DLV123");
assert.equal(verifiedOrderContext(withFulfillment,"TRACKING_ASSIGNED",{fulfillmentId:"gid://shopify/Fulfillment/9"}).values["product.url"],"https://bowchika.in/products/gaming-tee");
assert.equal(verifiedOrderContext(withFulfillment,"TRACKING_ASSIGNED",{fulfillmentId:"gid://shopify/Fulfillment/9"}).values["product.handle"],"gaming-tee");
assert.equal(verifiedOrderContext(withFulfillment,"DELIVERED",{fulfillmentId:"gid://shopify/Fulfillment/9"}),null,"FULFILLED/IN_TRANSIT is not DELIVERED");
const deliveredOrder={...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"DELIVERED"}]};
assert.equal(verifiedOrderContext(deliveredOrder,"DELIVERED",{fulfillmentId:"gid://shopify/Fulfillment/9"}).values["shipment.status"],"Delivered");
assert.equal(verifiedOrderContext(deliveredOrder,"IN_TRANSIT",{fulfillmentId:"gid://shopify/Fulfillment/9"}),null,"Obsolete IN_TRANSIT blocked after DELIVERED");
assert.equal(verifiedOrderContext(deliveredOrder,"OUT_FOR_DELIVERY",{fulfillmentId:"gid://shopify/Fulfillment/9"}),null,"Obsolete OUT_FOR_DELIVERY blocked after DELIVERED");
assert.equal(verifiedOrderContext(deliveredOrder,"TRACKING_ASSIGNED",{fulfillmentId:"gid://shopify/Fulfillment/9"}),null,"Obsolete TRACKING_ASSIGNED blocked after DELIVERED");
assert.equal(verifiedOrderContext(deliveredOrder,"DELIVERY_ATTEMPT_FAILED",{fulfillmentId:"gid://shopify/Fulfillment/9"}),null,"Obsolete DELIVERY_ATTEMPT_FAILED blocked after DELIVERED");
assert.equal(verifiedOrderContext({...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],status:"CANCELLED",displayStatus:"CANCELED"}]},"SHIPMENT_CREATED"),null,"Cancelled fulfillment blocked");
assert.equal(verifiedOrderContext({...order,cancelledAt:"2026-12-17T00:00:00Z"},"ORDER_CREATED"),null);
assert.equal(verifiedOrderContext({...order,phone:"+919000000001"},"ORDER_CREATED"),null);
assert.equal(verifiedOrderContext({...order,customer:{...order.customer,defaultPhoneNumber:{...order.customer.defaultPhoneNumber,whatsAppMarketingConsent:{state:"UNSUBSCRIBED"}}}},"ORDER_CREATED"),null);
assert.equal(verifiedOrderContext({...order,lineItems:{...order.lineItems,pageInfo:{hasNextPage:true}}},"ORDER_CREATED").values["order.products"],"");
const checkoutCtx=verifiedAbandonedCheckoutContext({completedAt:null,abandonedCheckoutUrl:"https://bowchika.in/checkouts/cn/tok99",checkoutToken:"tok99",checkoutPhone:"+919000000000",totalPrice:1199,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Gaming Tee",quantity:1}]),consentState:"SUBSCRIBED",customer:{firstName:"Alex",lastName:"Shah",email:null,phone:"+919000000000",numberOfOrders:0,amountSpent:0,currencyCode:"INR"}});
assert.equal(checkoutCtx.values["checkout.recoveryToken"],"tok99");
assert.equal(checkoutCtx.values["checkout.items"],"Gaming Tee × 1");
assert.equal(verifiedAbandonedCheckoutContext({completedAt:null,abandonedCheckoutUrl:null,checkoutToken:"tok99",checkoutPhone:"+919999999999",totalPrice:1199,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Gaming Tee",quantity:1}]),consentState:"SUBSCRIBED",customer:{firstName:"Alex",lastName:"Shah",email:null,phone:"+919000000000",numberOfOrders:0,amountSpent:0,currencyCode:"INR"}}),null,"Checkout phone mismatch fails closed");
assert.equal(verifiedAbandonedCheckoutContext({completedAt:new Date(),abandonedCheckoutUrl:null,checkoutToken:"tok99",totalPrice:1199,currencyCode:"INR",lineItemsJson:"[]",consentState:"SUBSCRIBED",customer:{firstName:"Alex",lastName:"Shah",email:null,phone:"+919000000000",numberOfOrders:0,amountSpent:0,currencyCode:"INR"}}),null);
const fid="gid://shopify/Fulfillment/9";
assert.equal(verifiedOrderContext(order,"SHIPMENT_CREATED",{fulfillmentId:fid}),null,"No fulfillment data fails closed");
assert.equal(verifiedOrderContext(withFulfillment,"OUT_FOR_DELIVERY",{fulfillmentId:fid}),null,"In transit is not out for delivery");
assert.equal(verifiedOrderContext(withFulfillment,"DELIVERY_ATTEMPT_FAILED",{fulfillmentId:fid}),null,"No carrier failure evidence");
assert.equal(verifiedOrderContext(withFulfillment,"TRACKING_ASSIGNED"),null,"Require exact fulfillment ID");
assert.equal(verifiedOrderContext({...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"LABEL_PRINTED"}]},"SHIPMENT_CREATED",{fulfillmentId:fid}),null,"Label printing is not dispatch");
assert.ok(verifiedOrderContext(withFulfillment,"SHIPMENT_CREATED",{fulfillmentId:fid}));
assert.equal(verifiedOrderContext({...deliveredOrder,fulfillments:[...deliveredOrder.fulfillments,{...withFulfillment.fulfillments[0],id:"gid://shopify/Fulfillment/10"}]},"PRODUCT_REVIEW_REQUEST",{fulfillmentId:fid}),null,"Do not review partial delivery");
console.log("Verified send-time order, payment, fulfillment, missing-email, abandoned-checkout, recipient and consent safeguards.");

// A conversation draft reuses the shared template renderer without the large preview header.
const {createElement}=await import("react");
const {renderToStaticMarkup}=await import("react-dom/server");
const {MessagePreview}=await import("./MessagePreview.tsx");
const {getWhatsAppTemplateRequirements}=await import("./whatsapp-shared.ts");
const previewContent=getWhatsAppTemplateRequirements(JSON.stringify([{type:"BODY",text:"Hello *{{1}}* and {{2}}"}]));
const inlinePreview=renderToStaticMarkup(createElement(MessagePreview,{variant:"conversation",content:previewContent,resolve:key=>key==="body.1"?"Alex":undefined}));
assert.match(inlinePreview,/wa-preview-conversation/);
assert.match(inlinePreview,/<strong>.*Alex.*<\/strong>/);
assert.match(inlinePreview,/body 2/);
assert.doesNotMatch(inlinePreview,/wa-title|\*Alex\*/);
const cardPreview=renderToStaticMarkup(createElement(MessagePreview,{content:previewContent,resolve:()=>undefined}));
assert.match(cardPreview,/wa-title/);
console.log("Verified inline conversation preview, live variable rendering and shared card preview.");

const {resolvePresetMappings}=await import("./automation-preset-map.ts");
const mappingSpecs=[["order-confirm",["order_details2","UTILITY",["customer.name","order.number","order.products","order.total","order.shippingAddress"]]],["payment-confirm",["bc_payment_confirmed_v1","UTILITY",["customer.firstName","order.number","order.total"]]],["order-cancel",["bc_order_cancelled_v1","UTILITY",["customer.firstName","order.number"]]],["shipment-confirm",["bc_shipment_confirmed_v1","UTILITY",["customer.firstName","order.number","shipment.trackingNumber","shipment.carrier"]]],["tracking-updates",["bc_out_for_delivery_v1","UTILITY",["customer.firstName","order.number","shipment.trackingNumber"]]],["delivery-confirm",["bc_delivered_v1","UTILITY",["customer.firstName","order.number"]]],["missing-email",["confirm_email","UTILITY",["customer.name"]]],["abandoned-checkout-3",["bc_checkout_reminder_1_v1","MARKETING",["customer.firstName","checkout.items","checkout.recoveryUrl"]],["bc_checkout_reminder_2_v1","MARKETING",["customer.firstName","checkout.recoveryUrl"]],["bc_checkout_reminder_3_v1","MARKETING",["customer.firstName","checkout.recoveryUrl"]]],["first-purchase",["bc_first_purchase_v1","UTILITY",["customer.firstName","order.number"]]],["review-request",["bc_product_review_v1","UTILITY",["customer.firstName","order.number","product.url"]]],["repeat-purchase",["bc_repeat_purchase_v1","MARKETING",["customer.firstName"]]],["win-back",["bc_win_back_v1","MARKETING",["customer.firstName"]]],["vip-appreciation",["bc_vip_appreciation_v1","MARKETING",["customer.firstName"]]]];
const approved=mappingSpecs.flatMap(([, ...specs])=>specs.map(([name,category,sources])=>({id:name,name,category,language:"en",components:JSON.stringify([{type:"BODY",text:"Example "+sources.map((_,i)=>"{{"+(i+1)+"}}").join(" · ")+" thank you."}])})));
const all=resolvePresetMappings(approved);
assert.equal(all.length,13);
assert.equal(all.filter(p=>p.valid).length,13);
assert.equal(all.reduce((n,p)=>n+(p.valid?.steps.length??0),0),15);
assert.equal(resolvePresetMappings(approved.filter(t=>t.name!=="bc_checkout_reminder_2_v1")).find(p=>p.preset.key==="abandoned-checkout-3").valid,null);
assert.equal(resolvePresetMappings(approved.map(t=>t.name==="bc_payment_confirmed_v1"?{...t,category:"MARKETING"}:t)).find(p=>p.preset.key==="payment-confirm").valid,null);
assert.equal(resolvePresetMappings(approved.map(t=>t.name==="bc_payment_confirmed_v1"?{...t,components:JSON.stringify([{type:"BODY",text:"Wrong {{1}}"}])}:t)).find(p=>p.preset.key==="payment-confirm").valid,null);
console.log("Verified all 13 standard workflows, 15 mapped steps, approval/category/schema gates and complete recovery sequence.");

const {latestConfirmedDelivery}=await import("./automation-context.ts");
const completed={...deliveredOrder,displayFulfillmentStatus:"FULFILLED",fulfillments:[{...deliveredOrder.fulfillments[0],deliveredAt:"2026-12-14T00:00:00Z"},{...deliveredOrder.fulfillments[0],id:"gid://shopify/Fulfillment/10",deliveredAt:"2026-12-16T00:00:00Z"}]};
assert.equal(latestConfirmedDelivery(completed)?.toISOString(),"2026-12-16T00:00:00.000Z");
assert.equal(latestConfirmedDelivery({...completed,displayFulfillmentStatus:"PARTIALLY_FULFILLED"}),null);
assert.equal(latestConfirmedDelivery({...completed,fulfillments:[{...completed.fulfillments[0],deliveredAt:null}]}),null);

// Manual mark-as-delivered (deliveredAt/DELIVERED event), inTransitAt, multi-tracking, and destination phone precedence.
const manuallyDeliveredOrder={...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"FULFILLED",deliveredAt:"2026-12-17T12:00:00Z",events:{nodes:[{id:"ev1",status:"DELIVERED",happenedAt:"2026-12-17T12:00:00Z"}]}}]};
assert.equal(verifiedOrderContext(manuallyDeliveredOrder,"DELIVERED",{fulfillmentId:fid})?.values["shipment.status"],"Delivered");
assert.equal(verifiedOrderContext(manuallyDeliveredOrder,"IN_TRANSIT",{fulfillmentId:fid}),null,"Manual deliveredAt blocks obsolete IN_TRANSIT");
assert.equal(verifiedOrderContext({...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"FULFILLED",deliveredAt:null}]},"DELIVERED",{fulfillmentId:fid}),null,"Plain FULFILLED without deliveredAt/event is not DELIVERED");
const inTransitAtOrder={...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"CONFIRMED",inTransitAt:"2026-12-17T10:00:00Z",trackingInfo:[{company:"Delhivery",number:"DLV1",url:"https://track.example/1"},{company:"BlueDart",number:"BD2",url:"https://track.example/2"}]}]};
const transitCtx=verifiedOrderContext(inTransitAtOrder,"SHIPMENT_CREATED",{fulfillmentId:fid});
assert.equal(transitCtx?.values["shipment.trackingNumber"],"DLV1, BD2");
assert.equal(transitCtx?.values["shipment.carrier"],"Delhivery, BlueDart");
assert.ok(verifiedOrderContext({...withFulfillment,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"LABEL_PURCHASED"}]},"TRACKING_ASSIGNED",{fulfillmentId:fid}));
assert.equal(verifiedOrderContext(order,"SHIPMENT_CREATED"),null);
const destResolved=verifiedOrderContext({...withFulfillment,phone:null,shippingAddress:{address1:"A",address2:null,city:"Delhi",province:null,zip:null,country:"India",phone:null},customer:{...order.customer,defaultPhoneNumber:{phoneNumber:"",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}}},"TRACKING_ASSIGNED",{fulfillmentId:fid,destinationPhone:"+919000000777"});
assert.equal(destResolved?.phone,"+919000000777");
assert.equal(verifiedOrderContext(withFulfillment,"TRACKING_ASSIGNED",{fulfillmentId:fid,destinationPhone:"+919000000777"}),null,"Conflicting destination phone fails closed");

// Real Indian Shopify formats (10-digit / leading-zero) normalize consistently against subscribed E.164 customer phone.
const indianRawPhoneOrder={...withFulfillment,phone:"09000000000",shippingAddress:{...withFulfillment.shippingAddress,country:"India",phone:"9000000000"}};
assert.equal(verifiedOrderContext(indianRawPhoneOrder,"TRACKING_ASSIGNED",{fulfillmentId:fid,destinationPhone:"9000000000"})?.phone,"+919000000000");
assert.equal(verifiedOrderContext({...indianRawPhoneOrder,customer:{...order.customer,defaultPhoneNumber:{phoneNumber:"+919000000000",whatsAppMarketingConsent:{state:"NOT_SUBSCRIBED",updatedAt:null}}}},"ORDER_CREATED"),null,"NOT_SUBSCRIBED consent fails closed");

// Transactional permission separation: first-time & guest customers with NEVER_SUBSCRIBED + explicit permission pass transactional, while marketing still fails.
const {evaluateOrderAutomationEligibility,extractOrderPermissionSignal}=await import("./automation-context.ts");
const neverSubscribedFirstTime={
  ...order,
  customer:{...order.customer,defaultPhoneNumber:{phoneNumber:"+919000000000",whatsAppMarketingConsent:{state:"NEVER_SUBSCRIBED",updatedAt:null}}},
};
// Phone alone NEVER grants transactional permission.
const missingPermRes=evaluateOrderAutomationEligibility(neverSubscribedFirstTime,"ORDER_CREATED",{templateCategory:"UTILITY"});
assert.equal(missingPermRes.eligible,false);
assert.equal(missingPermRes.code,"MISSING_PERMISSION");
assert.match(missingPermRes.reason,/Missing verified transactional WhatsApp permission/);

// Independent stored transactional permission grants transactional triggers (Order #1595 bug fix!) without requiring marketing consent.
const permGrant={grantedAt:"2026-12-18T00:00:00Z",revokedAt:null,source:"CHECKOUT_ATTRIBUTE"};
for (const txTrigger of ["ORDER_CREATED","ORDER_PAID","FIRST_PURCHASE","MISSING_CUSTOMER_EMAIL"]) {
  const ord={...neverSubscribedFirstTime,displayFinancialStatus:txTrigger==="ORDER_PAID"?"PAID":"PARTIALLY_PAID"};
  const res=evaluateOrderAutomationEligibility(ord,txTrigger,{templateCategory:"UTILITY",transactionalPermission:permGrant});
  assert.equal(res.eligible,true,`Transactional ${txTrigger} succeeds with independent permission even when NEVER_SUBSCRIBED`);
}
// Marketing template on FIRST_PURCHASE or PRODUCT_REVIEW_REQUEST still requires marketing SUBSCRIBED.
const mktFirstRes=evaluateOrderAutomationEligibility(neverSubscribedFirstTime,"FIRST_PURCHASE",{templateCategory:"MARKETING",transactionalPermission:permGrant});
assert.equal(mktFirstRes.eligible,false);
assert.equal(mktFirstRes.code,"MISSING_MARKETING_CONSENT");

// COD vs Prepaid order financial check & precise skip reasons.
const codPaidCheck=evaluateOrderAutomationEligibility({...neverSubscribedFirstTime,displayFinancialStatus:"PENDING"},"ORDER_PAID",{templateCategory:"UTILITY",transactionalPermission:permGrant});
assert.equal(codPaidCheck.eligible,false);
assert.equal(codPaidCheck.code,"PAYMENT_NOT_CONFIRMED");
assert.match(codPaidCheck.reason,/PENDING/);
assert.equal(evaluateOrderAutomationEligibility({...neverSubscribedFirstTime,displayFinancialStatus:"PENDING"},"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:permGrant}).eligible,true);

// Guest checkout (customer === null) with Shopify-native/checkout attribute passes transactional and formats name from shippingAddress.
const guestOrder={
  ...neverSubscribedFirstTime,
  customer:null,
  phone:null,
  customAttributes:[{key:"whatsapp_order_updates",value:"yes"}],
  shippingAddress:{name:"Asha Rao",address1:"MG Road",address2:null,city:"Bengaluru",province:"KA",zip:"560001",country:"India",phone:"9000000000"},
};
const guestRes=evaluateOrderAutomationEligibility(guestOrder,"ORDER_CREATED",{templateCategory:"UTILITY"});
assert.equal(guestRes.eligible,true,"Guest checkout with Shopify-native consent passes");
if (guestRes.eligible) {
  assert.equal(guestRes.context.phone,"+919000000000");
  assert.equal(guestRes.context.customer.firstName,"Asha");
  assert.equal(guestRes.context.permissionSource,"CHECKOUT_ATTRIBUTE");
}
assert.equal(extractOrderPermissionSignal({customAttributes:[{key:"WhatsApp Opt-in",value:"false"}]}).status,"DENIED");

// Precise skip reasons for invalid phone, suppression opt-out, cancelled order, and incorrect fulfillment status.
assert.equal(evaluateOrderAutomationEligibility({...guestOrder,phone:"123",shippingAddress:{...guestOrder.shippingAddress,phone:"123"}},"ORDER_CREATED",{templateCategory:"UTILITY"}).code,"INVALID_PHONE");
assert.equal(evaluateOrderAutomationEligibility({...neverSubscribedFirstTime,cancelledAt:"2026-12-18T00:00:00Z"},"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:permGrant}).code,"CANCELLED_ORDER");
assert.equal(evaluateOrderAutomationEligibility(neverSubscribedFirstTime,"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:permGrant,suppression:{lastOptOutAt:"2026-12-18T05:00:00Z"}}).code,"OPTED_OUT");
assert.equal(evaluateOrderAutomationEligibility({...neverSubscribedFirstTime,fulfillments:[{...withFulfillment.fulfillments[0],displayStatus:"FULFILLED"}]},"DELIVERED",{fulfillmentId:fid,templateCategory:"UTILITY",transactionalPermission:permGrant}).code,"INCORRECT_FULFILLMENT_STATUS");

// Stale order attributes (older than or equal to revocation, or without timestamp) must NEVER override STOP/revocation.
const revokedGrant={grantedAt:"2026-12-18T10:00:00Z",revokedAt:"2026-12-18T10:05:00Z",source:"CHECKOUT_ATTRIBUTE"};
assert.equal(evaluateOrderAutomationEligibility({...guestOrder,createdAt:"2026-12-18T10:00:00Z"},"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:revokedGrant}).code,"OPTED_OUT","Stale older order attribute blocked after revocation");
assert.equal(evaluateOrderAutomationEligibility(guestOrder,"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:revokedGrant}).code,"OPTED_OUT","Timeless order attribute blocked after revocation");
assert.equal(evaluateOrderAutomationEligibility({...guestOrder,createdAt:"2026-12-18T10:20:00Z",customAttributes:[{key:"whatsapp_order_updates",value:"yes"},{key:"whatsapp_order_updates_at",value:"2026-12-18T10:20:00Z"}]},"ORDER_CREATED",{templateCategory:"UTILITY",transactionalPermission:revokedGrant}).eligible,true,"Newer order consent strictly after revocation passes");
assert.equal(extractOrderPermissionSignal({customAttributes:[{key:"whatsapp_order_updates",value:"true"},{key:"whatsapp_order_updates",value:"false"}]}).status,"DENIED","Conflicting opt-out wins");
assert.equal(extractOrderPermissionSignal({customAttributes:[{key:"whatsapp_order_updates",value:"true"},{key:"whatsapp_order_updates_revoked_at",value:"2026-12-18T10:30:00Z"}]}).status,"DENIED","Explicit revoked timestamp wins");
assert.equal(extractOrderPermissionSignal({customAttributes:[{key:"whatsapp_order_updates",value:"true"}],orderCreatedAt:"2026-12-18T10:00:00Z"}).at,null,"Missing timestamp must not renew older consent");
assert.equal(extractOrderPermissionSignal({customAttributes:[{key:"fastrr_whatsapp_opt_in",value:"yes"}]}).status,"NONE","Legacy provider attributes do not grant new permission");

// Production order #1596 scenario: legacy Bowchika sr checkout with ZERO consent attributes & NEVER_SUBSCRIBED marketing fails closed cleanly
const legacyOrder1596 = {
  ...neverSubscribedFirstTime,
  name: "#1596",
  tags: ["Bowchika: sr checkout"],
  customAttributes: [],
};
const order1596Result = evaluateOrderAutomationEligibility(legacyOrder1596, "ORDER_CREATED", { templateCategory: "UTILITY" });
assert.equal(order1596Result.eligible, false, "Order #1596 without consent fails closed");
assert.equal(order1596Result.code, "MISSING_PERMISSION");

// Explicit Razorpay checkout transactional attribute grants UTILITY updates independently of NEVER_SUBSCRIBED marketing
const razorpayOrderWithConsent = {
  ...neverSubscribedFirstTime,
  name: "#1597",
  customAttributes: [
    { key: "razorpay_whatsapp_opt_in", value: "true" },
    { key: "razorpay_whatsapp_opt_in_at", value: "2026-12-21T08:00:00Z" },
  ],
};
const rzpUtility = evaluateOrderAutomationEligibility(razorpayOrderWithConsent, "ORDER_CREATED", { templateCategory: "UTILITY" });
assert.equal(rzpUtility.eligible, true, "Razorpay explicit transactional consent allows UTILITY message even if NEVER_SUBSCRIBED");
const rzpMarketing = evaluateOrderAutomationEligibility(razorpayOrderWithConsent, "ORDER_CREATED", { templateCategory: "MARKETING" });
assert.equal(rzpMarketing.eligible, false, "Transactional Razorpay opt-in must NOT grant marketing messages");

// New customer with verified transactional checkout permission succeeds for UTILITY even if Shopify marketing is UNSUBSCRIBED, while MARKETING stays blocked (OPTED_OUT).
const unsubWithTxOrder = {
  ...neverSubscribedFirstTime,
  name: "#1598",
  customAttributes: [
    { key: "whatsapp_order_updates", value: "true" },
    { key: "whatsapp_order_updates_at", value: "2026-12-22T09:00:00Z" },
  ],
  customer: {
    ...neverSubscribedFirstTime.customer,
    defaultPhoneNumber: {
      phoneNumber: "+919000000000",
      whatsAppMarketingConsent: { state: "UNSUBSCRIBED", updatedAt: "2026-12-01T00:00:00Z" },
    },
  },
};
const unsubTxUtility = evaluateOrderAutomationEligibility(unsubWithTxOrder, "ORDER_CREATED", { templateCategory: "UTILITY" });
assert.equal(unsubTxUtility.eligible, true, "Explicit transactional opt-in sends UTILITY order confirmation despite marketing UNSUBSCRIBED");
const unsubTxMarketing = evaluateOrderAutomationEligibility(unsubWithTxOrder, "ORDER_CREATED", { templateCategory: "MARKETING" });
assert.equal(unsubTxMarketing.eligible, false, "Marketing template remains blocked when marketing is UNSUBSCRIBED");
assert.equal(unsubTxMarketing.code, "OPTED_OUT");
const unsubTxStop = evaluateOrderAutomationEligibility(unsubWithTxOrder, "ORDER_CREATED", {
  templateCategory: "UTILITY",
  suppression: { lastOptOutAt: "2026-12-22T10:00:00Z" },
});
assert.equal(unsubTxStop.eligible, false, "Newer inbound STOP suppression still blocks transactional order confirmation");
assert.equal(unsubTxStop.code, "OPTED_OUT");

// UI layout & skipped/consent contract checks across Automations & Abandoned Checkouts
import fs from "node:fs";
const appCss = fs.readFileSync("app/app.css", "utf8");
const automationsTsx = fs.readFileSync("app/routes/app.automations.tsx", "utf8");
const abandonedTsx = fs.readFileSync("app/routes/app.abandoned-checkouts.tsx", "utf8");
const tabsTsx = fs.readFileSync("app/AutomationTabs.tsx", "utf8");
assert.ok(appCss.includes(".bc-input"), "Dark .bc-input styles exist in app.css");
assert.ok(appCss.includes(".bc-menu"), "Overflow .bc-menu styles exist in app.css");
assert.ok(appCss.includes(".bc-err-details"), "Expandable .bc-err-details styles exist in app.css");
assert.ok(abandonedTsx.includes('inlineSize="large"'), "Abandoned Checkouts uses full-width inlineSize=large");
assert.ok(automationsTsx.includes("<AutomationTabs") && abandonedTsx.includes("<AutomationTabs"), "Both routes share AutomationTabs");
assert.ok(tabsTsx.includes('aria-selected={active}'), "Shared tabs expose accessible active states");
assert.ok(automationsTsx.includes("<small>Skipped</small>"), "Automations dashboard displays separate global Skipped stat card");
assert.ok(automationsTsx.includes('row.status === "SKIPPED"') && automationsTsx.includes('row.status === "CANCELLED"'), "Automations separates SKIPPED and CANCELLED counters");
assert.ok(automationsTsx.includes('className="bc-menu"'), "Automations rows use compact overflow menu");
assert.ok(abandonedTsx.includes("CONSENT_BADGE_LABELS"), "Abandoned Checkouts uses human-readable consent badges");

console.log("Passed shared transactional vs marketing eligibility, Shopify-native/guest consent, #1596/#1597 Razorpay audit, UI contracts, and precise skip-reason checks.");
