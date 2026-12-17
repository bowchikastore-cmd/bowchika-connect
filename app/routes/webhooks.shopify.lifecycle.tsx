import type {ActionFunctionArgs} from "react-router";
import {authenticate} from "../shopify.server";
import prisma from "../db.server";
import {normalizeLifecycleReceipt,captureLifecycleReceipt} from "../shopify-lifecycle.server";
import {captureAndPlanTestEvent,devAutomationTestAllowed,captureAndPlanLiveEvent,liveAutomationAllowed,productionLifecycleAllowed} from "../automation-test-engine.server";

export const action=async({request}:ActionFunctionArgs)=>{
  // Capture authenticated events with explicit store gates; no direct provider send in this request.
  if(process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED!=="true"||(!process.env.BOWCHIKA_DEV_SHOP&&!process.env.BOWCHIKA_PROD_SHOP))return new Response("Not found",{status:404});
  if(request.method!=="POST")return new Response("Method not allowed",{status:405});
  const length=request.headers.get("content-length");
  if(length&&Number(length)>1024*1024)return new Response("Payload too large",{status:413});
  const {shop,topic,payload}=await authenticate.webhook(request);
  const test=devAutomationTestAllowed(shop);
  if(!test&&!productionLifecycleAllowed(shop))return new Response("Not found",{status:404});
  let receipt;
  try{receipt=normalizeLifecycleReceipt(topic,payload,request.headers);}catch{return new Response("Invalid lifecycle event",{status:400});}
  try{if(test)await captureAndPlanTestEvent(prisma,shop,receipt);else if(liveAutomationAllowed(shop))await captureAndPlanLiveEvent(prisma,shop,receipt);else await captureLifecycleReceipt(prisma,shop,receipt);return new Response(null,{status:200});}
  catch{console.error("Lifecycle receipt persistence failed");return new Response("Try again",{status:503});}
};
