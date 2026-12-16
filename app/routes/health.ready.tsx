import prisma from "../db.server";

export async function loader() {
  if (process.env.RENDER !== "true" || process.env.BOWCHIKA_DEV_SHOP)
    return new Response(null, {status:404});
  try {
    // Check migrated columns and connectivity without reading customer data.
    await prisma.$queryRaw`SELECT s."senderEngine", p."units", w."testEnabledAt"
      FROM "WhatsAppDeliverySettings" s, "WhatsAppDeliveryPrice" p, "AutomationWorkflowDraft" w LIMIT 0`;
    return Response.json({ready:true,version:"connect-v2"},{headers:{"Cache-Control":"no-store"}});
  } catch {
    return new Response(null,{status:503});
  }
}
