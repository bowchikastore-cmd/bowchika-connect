export type Folder = { id: string; name: string; ids: string[] };

export function organize(folders: Folder[], op: string, target: string, name: string, ids: string[], known: Set<string>, newId: string) {
  const clean = name.trim().replace(/\s+/g, " ");
  const label = clean.toLowerCase();
  if (op === "create" || op === "rename") {
    if (!clean || clean.length > 60) throw new Error("Use 1–60 characters for the folder name.");
    if (["all workflows","unfiled"].includes(label) || folders.some(f => (op === "create" || f.id !== target) && f.name.toLowerCase() === label))
      throw new Error("Pick a different folder name.");
  }
  if (op === "create") return [...folders, {id:newId, name:clean, ids:[]}];
  if (!(op === "move" && target === "unfiled") && !folders.some(f => f.id === target))
    throw new Error("Folder changed. Refresh and try again.");
  if (op === "rename") return folders.map(f => f.id === target ? {...f,name:clean} : f);
  if (op === "remove") return folders.filter(f => f.id !== target);
  const moving = new Set(ids);
  if (op !== "move" || !moving.size || ids.some(id => !known.has(id))) throw new Error("Select existing workflows.");
  return folders.map(f => ({
    ...f, ids: [...f.ids.filter(id => known.has(id) && !moving.has(id)), ...(f.id === target ? [...moving] : [])],
  }));
}
