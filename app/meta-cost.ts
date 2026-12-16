// INR ten-thousandths per delivered message. Keep older cards for late events.
// India base tier, effective 1 Oct 2026. Excludes taxes and negotiated discounts.
const cards = [
  {from: Date.parse("2026-10-01T00:00:00+05:30"), marketing:8631, utility:1150},
];
export function deliveryPrice(status:string, phone:unknown, raw:unknown, at:Date) {
  if(status!=="DELIVERED" || typeof raw!=="object" || !raw || !Number.isFinite(at.getTime())) return null;
  const p=raw as Record<string,unknown>;
  const category=String(p.category??"").toLowerCase();
  const kind=String(p.type??"").toLowerCase();
  if(["free_customer_service","free_entry_point","free_tier","free"].includes(kind) ||
    category==="service" || (!kind && p.billable===false)) return {category:category||"free",units:0};
  if(kind!=="regular" && !(kind==="" && p.billable===true))return null;
  if(!/^\+?91\d{10}$/.test(String(phone)) || (category!=="marketing" && category!=="utility"))return null;
  const card=cards.find(c=>at.getTime()>=c.from);
  return card?{category,units:card[category]}:null;
}
export function rupees(units:number, single=false){
  return (units/10000).toLocaleString("en-IN",{style:"currency",currency:"INR",minimumFractionDigits:2,maximumFractionDigits:single?4:2});
}
export function spendText(units:number,known:number,total:number){
  const missing=Math.max(0,total-known);
  return (known||!missing?rupees(units):"Unavailable")+(missing?" · "+missing+" unpriced":"");
}
export function messageCost(status:string,price?:{category:string;units:number}){
  if(status==="SIMULATED")return "Test · "+rupees(0);
  if(price)return rupees(price.units,true)+" · "+price.category;
  if(["DELIVERED","READ","NEEDS_REVIEW"].includes(status))return "Unpriced";
  return ["FAILED","CANCELLED","SKIPPED"].includes(status)?rupees(0):"Pending";
}
