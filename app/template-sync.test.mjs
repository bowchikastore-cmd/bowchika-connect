import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {persistApprovedTemplates} from "./template-sync.server.ts";
const shop="template-test-"+randomUUID()+".myshopify.com";
const secondShop=shop+"-other";
const rows=Array.from({length:121},(_,i)=>({metaTemplateId:String(i),name:"template_"+i,language:"en",category:"UTILITY",components:"[]"}));
try {
  const stamp=new Date("2026-12-01T00:00:00Z");
  await persistApprovedTemplates(prisma,shop,rows,stamp);
  await persistApprovedTemplates(prisma,secondShop,[rows[0]],stamp);
  assert.equal(await prisma.approvedWhatsAppTemplate.count({where:{shop}}),121);
  const before=await prisma.approvedWhatsAppTemplate.findUniqueOrThrow({where:{shop_metaTemplateId:{shop,metaTemplateId:"0"}}});
  const updatedAt=new Date("2026-12-16T00:00:00Z");
  await persistApprovedTemplates(prisma,shop,[{...rows[0],name:"changed"}],updatedAt);
  const after=await prisma.approvedWhatsAppTemplate.findUniqueOrThrow({where:{shop_metaTemplateId:{shop,metaTemplateId:"0"}}});
  assert.equal(after.id,before.id);
  assert.equal(after.name,"changed");
  assert.equal(after.syncedAt.toISOString(),updatedAt.toISOString());
  assert.equal((await prisma.approvedWhatsAppTemplate.findFirstOrThrow({where:{shop:secondShop}})).name,rows[0].name);
  console.log("Template refresh regression passed: bounded batches, stable local IDs and shop isolation.");
} finally {
  await prisma.approvedWhatsAppTemplate.deleteMany({where:{shop:{in:[shop,secondShop]}}});
}
