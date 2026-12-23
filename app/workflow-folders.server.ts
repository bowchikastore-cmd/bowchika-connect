import prisma from "./db.server";
import { organize, type Folder } from "./workflow-folders";

export async function folderState(shop:string) {
  const row = await prisma.automationFolderState.findUnique({where:{shop}});
  return {version:row?.revision ?? 0, folders:JSON.parse(row?.folders ?? "[]") as Folder[]};
}

export async function updateFolders(shop:string, form: FormData) {
  const state = await folderState(shop);
  const stale = () => Response.json({error:"Folders changed. Refresh before saving."},{status:409});
  if (String(state.version) !== form.get("version")) return stale();
  const op = String(form.get("operation"));
  const known = await prisma.automationWorkflowDraft.findMany({where:{shop},select:{id:true}});
  const id = crypto.randomUUID();
  let folders: string;
  try {
    folders = JSON.stringify(organize(state.folders,op,String(form.get("folder")),String(form.get("label") || ""),
      form.getAll("ids").map(String),new Set(known.map(w=>w.id)),id));
  } catch(error) {
    return Response.json({error:error instanceof Error ? error.message : "Check your selection."},{status:400});
  }
  if (!state.version) {
    try { await prisma.automationFolderState.create({data:{shop,folders}}); }
    catch(error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") return stale();
      throw error;
    }
  } else {
    const row = await prisma.automationFolderState.updateMany({where:{shop,revision:state.version},data:{folders,revision:{increment:1}}});
    if (!row.count) return stale();
  }
  return Response.json({success:op === "move" ? "Workflows moved." : "Folders updated."});
}
