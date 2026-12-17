import {normalizeE164Phone} from "./whatsapp-shared";
export type CommerceOrder={
  id:string;name:string;cancelledAt:string|null;displayFinancialStatus:string;phone:string|null;
  currentTotalPriceSet:{shopMoney:{amount:string;currencyCode:string}};
  shippingAddress:{address1:string|null;address2:string|null;city:string|null;province:string|null;zip:string|null;country:string|null;phone:string|null}|null;
  customer:{id:string;firstName:string|null;lastName:string|null;numberOfOrders:string|number;amountSpent:{amount:string;currencyCode:string};defaultEmailAddress:{emailAddress:string}|null;defaultPhoneNumber:{phoneNumber:string;whatsAppMarketingConsent:{state:string;updatedAt:string|null}|null}|null}|null;
  lineItems:{pageInfo:{hasNextPage:boolean};nodes:{name:string;quantity:number}[]};
};
export function verifiedOrderContext(order:CommerceOrder,trigger:string){
  if(trigger==="ORDER_CANCELLED"?!order.cancelledAt:!!order.cancelledAt)return null;
  if(trigger==="ORDER_PAID"&&order.displayFinancialStatus!=="PAID")return null;
  const c=order.customer,p=c?.defaultPhoneNumber;
  const phone=normalizeE164Phone(p?.phoneNumber??"");
  // Use the current subscribed Shopify phone only. Never route to a different
  // shipping/billing/order phone or infer consent from the existence of an order.
  if(!c||!phone||p?.whatsAppMarketingConsent?.state!=="SUBSCRIBED")return null;
  const orderPhone=normalizeE164Phone(order.phone??order.shippingAddress?.phone??"");
  if(orderPhone&&orderPhone!==phone)return null;
  const total=order.currentTotalPriceSet.shopMoney;
  const address=order.shippingAddress;
  const customer={firstName:c.firstName,lastName:c.lastName,email:c.defaultEmailAddress?.emailAddress,phone,numberOfOrders:c.numberOfOrders,amountSpent:c.amountSpent.amount,currencyCode:c.amountSpent.currencyCode};
  const values:Record<string,string>={
    "order.number":order.name.replace(/^#/,""),
    "order.products":order.lineItems.pageInfo.hasNextPage?"":order.lineItems.nodes.map(i=>i.name+" × "+i.quantity).join(", "),
    "order.total":Number.isFinite(Number(total.amount))?Number(total.amount).toFixed(2):"",
    "order.currency":total.currencyCode,
    "order.shippingAddress":address?[address.address1,address.address2,address.city,address.province,address.zip,address.country].filter(Boolean).join(", "):"",
  };
  return {phone,values,customer};
}
