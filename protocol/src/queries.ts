import type { CloudItem } from "./items.js";

export function title(item: CloudItem): string { return item.fields.title?.trim() || "Untitled"; }
export function snippet(item: CloudItem, length = 160): string { return (item.fields.body || item.fields.url || "").replace(/[#*`>\[\]]/g, "").replace(/\s+/g, " ").slice(0, length); }
export function matches(item: CloudItem, query: string): boolean {
  const text = [title(item), item.fields.body, item.fields.url, item.fields.category, ...(item.fields.tags ?? [])].join(" ").toLocaleLowerCase("en");
  return !item.deleted && query.trim().toLocaleLowerCase("en").split(/\s+/).every(word => text.includes(word));
}
export function related(items: CloudItem[], source: CloudItem): CloudItem[] {
  const live = items.filter(item => !item.deleted && item.id !== source.id);
  const ids = new Set([source.fields.sourceId, source.fields.targetId, source.fields.project]);
  for (const edge of live.filter(item => item.kind === "relation")) {
    if (edge.fields.sourceId === source.id) ids.add(edge.fields.targetId);
    if (edge.fields.targetId === source.id) ids.add(edge.fields.sourceId);
  }
  return live.filter(item => ids.has(item.id) || item.fields.sourceId === source.id || item.fields.project === source.id || (item.fields.body ?? "").includes(`[[${title(source)}]]`) || (source.fields.body ?? "").includes(`[[${title(item)}]]`));
}
