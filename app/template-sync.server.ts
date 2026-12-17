import {randomUUID} from "node:crypto";
import {Prisma, type PrismaClient} from "@prisma/client";

export type ApprovedTemplateInput = {metaTemplateId:string; name:string; language:string; category:string; components:string};

// Preserve the stable local template ID used by existing campaigns and drafts.
// Batch the rows to avoid hundreds of remote database round-trips, and commit
// all batches together only after the complete provider response is validated.
export async function persistApprovedTemplates(db: PrismaClient, shop: string, rows: ApprovedTemplateInput[], syncedAt = new Date()) {
  if (!rows.length) return;
  await db.$transaction(async tx => {
    for (let offset = 0; offset < rows.length; offset += 50) {
      const values = rows.slice(offset, offset+50).map(t => Prisma.sql`(${randomUUID()},${shop},${t.metaTemplateId},${t.name},${t.language},${t.category},${t.components},${syncedAt})`);
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "ApprovedWhatsAppTemplate" ("id","shop","metaTemplateId","name","language","category","components","syncedAt")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("shop","metaTemplateId") DO UPDATE SET
          "name"=excluded."name", "language"=excluded."language",
          "category"=excluded."category", "components"=excluded."components",
          "syncedAt"=excluded."syncedAt"
      `);
    }
  }, {maxWait:10000,timeout:30000});
}
