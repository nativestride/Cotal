import { createHash } from "node:crypto";

export interface DispatchPolicy {
  version: 1;
  cooldownSeconds: number;
  collisionMode: "sequential-sql" | "none" | "exclusive-paths";
  ordering: "priority-transitive-taskId";
  migrationDirectories: string[];
  migrationSuffixes: string[];
  merge: { defaultSquash: boolean; namespaces: Record<string, boolean> };
}
export function parseDispatchPolicy(value: unknown): DispatchPolicy {
  const p = value as DispatchPolicy;
  if (!p || typeof p !== "object" || Object.keys(p).sort().join() !== "collisionMode,cooldownSeconds,merge,migrationDirectories,migrationSuffixes,ordering,version" ||
      p.version !== 1 || !Number.isSafeInteger(p.cooldownSeconds) || p.cooldownSeconds < 0 ||
      !["sequential-sql","none","exclusive-paths"].includes(p.collisionMode) || p.ordering !== "priority-transitive-taskId" ||
      ![p.migrationDirectories,p.migrationSuffixes].every(a=>Array.isArray(a) && a.every(x=>typeof x === "string" && /^[a-z0-9-]+$/.test(x)) && new Set(a).size===a.length) ||
      !p.merge || Object.keys(p.merge).sort().join() !== "defaultSquash,namespaces" || typeof p.merge.defaultSquash !== "boolean" || !p.merge.namespaces || typeof p.merge.namespaces!=="object" || Array.isArray(p.merge.namespaces) || Object.entries(p.merge.namespaces).some(([k,v])=>!k.trim() || typeof v!=="boolean")) throw new Error("Invalid dispatch policy v1");
  return { version: 1, cooldownSeconds: p.cooldownSeconds, collisionMode: p.collisionMode, ordering: p.ordering, migrationDirectories:[...p.migrationDirectories].sort(), migrationSuffixes:[...p.migrationSuffixes].sort(), merge: { defaultSquash:p.merge.defaultSquash, namespaces:Object.fromEntries(Object.entries(p.merge.namespaces).sort(([a],[b])=>a.localeCompare(b))) } };
}
export interface TaskRef { namespace: string; taskId: string }
const key = (r: TaskRef) => JSON.stringify([r.namespace,r.taskId]);
export function mergeSquash(policy: DispatchPolicy, namespace: string): boolean { const p=parseDispatchPolicy(policy); return Object.hasOwn(p.merge.namespaces, namespace) ? p.merge.namespaces[namespace] : p.merge.defaultSquash; }
export interface FrontierTask extends TaskRef {
  ready: boolean;
  humanRequired?: boolean;
  blocked?: boolean;
  priority?: number;
  zones: string[];
  hasAcceptance: boolean;
  openBlockers: TaskRef[];
  mrPaths?: string[] | null;
  active?: boolean;
  lastDispatchEpoch?: number;
}
export interface FrontierSnapshot {
  nowEpoch: number;
  tasks: FrontierTask[];
  /** Open, non-excluded MRs targeting the admission branch, including unlinked MRs. */
  unlinkedMrs?: { namespace: string; paths: string[] | null }[];
}
export function migrationZoneRoot(path: string, policy: DispatchPolicy): string | undefined {
  const clean = path.trim().replace(/^`|`$/g, "").split(/[?*]/)[0].replace(/^\/+|\/+$/g, "");
  if (/\.(md|mdx|test\.ts|spec\.ts|test\.mjs|test\.js)$/i.test(clean)) return;
  const parts = clean.split("/").filter(Boolean);
  const index = parts.findIndex(p => policy.migrationDirectories.includes(p.toLowerCase()) || policy.migrationSuffixes.some(s=>p.toLowerCase().endsWith(s)));
  return index < 0 ? undefined : parts.slice(0, index + 1).join("/");
}
export function zonesCollide(a: string[], b: string[], policy: DispatchPolicy): boolean {
  if (policy.collisionMode === "none") return false;
  if (!a.length || !b.length) return true;
  if (policy.collisionMode === "exclusive-paths") return a.some(x=>b.some(y=>x===y || x.startsWith(y.replace(/\/$/, "")+"/") || y.startsWith(x.replace(/\/$/, "")+"/")));
  const roots = new Set(a.map(p=>migrationZoneRoot(p,policy)).filter(Boolean));
  return b.some(path => { const root = migrationZoneRoot(path,policy); return root !== undefined && roots.has(root); });
}
export function evaluateFrontier(snapshot: FrontierSnapshot, input: DispatchPolicy) {
  const policy = parseDispatchPolicy(input);
  if (!Number.isFinite(snapshot.nowEpoch)) throw new Error("Invalid snapshot time");
  const tasks = [...snapshot.tasks].sort((a,b) => a.namespace.localeCompare(b.namespace) || a.taskId.localeCompare(b.taskId, "en", {numeric:true}));
  const validRef = (r: TaskRef) => typeof r.namespace === "string" && r.namespace.trim() === r.namespace && r.namespace.length > 0 && typeof r.taskId === "string" && r.taskId.trim() === r.taskId && r.taskId.length > 0;
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x=>typeof x === "string" && x.trim().length>0);
  if (new Set(tasks.map(key)).size !== tasks.length || tasks.some(i=>!validRef(i) || [i.active,i.blocked,i.humanRequired].some(v=>v!==undefined && typeof v!=="boolean") || typeof i.ready!=="boolean" || (i.priority!==undefined && (!Number.isSafeInteger(i.priority) || i.priority<0)) || !strings(i.zones) || typeof i.hasAcceptance!=="boolean" || !Array.isArray(i.openBlockers) || !i.openBlockers.every(validRef) || (i.mrPaths!==undefined && i.mrPaths!==null && !strings(i.mrPaths)) || (i.lastDispatchEpoch!==undefined && !Number.isFinite(i.lastDispatchEpoch)))) throw new Error("Invalid snapshot tasks");
  if (snapshot.unlinkedMrs?.some(m=>typeof m.namespace!=="string" || !m.namespace.trim() || (m.paths!==null && !strings(m.paths)))) throw new Error("Invalid snapshot MRs");
  const byKey = new Map(tasks.map(i=>[key(i),i]));
  const active = (i: FrontierTask) => i.active === true;
  const walk = (start: string, reverse: boolean) => {
    const seen = new Set<string>(); const pending = [start];
    while (pending.length) {
      const next=pending.pop()!;
      const neighbors=reverse ? tasks.filter(i=>i.openBlockers.some(b=>key(b)===next)).map(key) : (byKey.get(next)?.openBlockers.map(key) ?? []);
      for (const n of neighbors) if (!seen.has(n)) {seen.add(n);pending.push(n);}
    }
    return seen;
  };
  const activeZones = tasks.filter(i=>i.mrPaths!==undefined || active(i))
    .map(i=>({ ref:{namespace:i.namespace,taskId:i.taskId}, zones:i.mrPaths!==undefined ? i.mrPaths : i.zones }));
  const decisions = tasks.map(i=>{
    const reasons: string[] = [];
    if (active(i) || i.mrPaths!==undefined) reasons.push("active");
    if (i.humanRequired) reasons.push("human");
    if (walk(key(i),false).has(key(i))) reasons.push("dependency-cycle");
    if (i.openBlockers.length || i.blocked) reasons.push("dependencies");
    if (!i.ready || !i.zones.length || !i.hasAcceptance) reasons.push("missing-dor");
    if (i.lastDispatchEpoch !== undefined && snapshot.nowEpoch-i.lastDispatchEpoch < policy.cooldownSeconds) reasons.push("cooldown");
    const relevant=activeZones.filter(a=>a.ref.namespace===i.namespace && key(a.ref)!==key(i));
    const unlinked=(snapshot.unlinkedMrs ?? []).filter(m=>m.namespace===i.namespace);
    if (relevant.some(a=>a.zones===null) || unlinked.some(m=>m.paths===null)) reasons.push("unknown-mr-diff");
    const collisions = relevant.filter(a=>a.zones!==null && a.zones.length>0 && zonesCollide(i.zones,a.zones,policy)).map(a=>a.ref);
    if (collisions.length || unlinked.some(m=>m.paths!==null && m.paths.length>0 && zonesCollide(i.zones,m.paths,policy))) reasons.push("zone-conflict");
    const reachable=walk(key(i),true); reachable.delete(key(i));
    return {namespace:i.namespace,taskId:i.taskId, reasons, collisions, priority: i.priority ?? 2, unblocks:reachable.size};
  });
  const frontier = decisions.filter(d=>!d.reasons.length).sort((a,b)=>a.priority-b.priority || b.unblocks-a.unblocks || a.taskId.localeCompare(b.taskId, "en", {numeric:true}) || a.namespace.localeCompare(b.namespace));
  const batch: TaskRef[] = [];
  for (const d of frontier) if (!batch.some(ref=>ref.namespace===d.namespace && zonesCollide(byKey.get(key(ref))!.zones,byKey.get(key(d))!.zones,policy))) batch.push({namespace:d.namespace,taskId:d.taskId});
  return {version:1 as const, policyHash:createHash("sha256").update(JSON.stringify(policy)).digest("hex"), decisions, frontier, nonCollidingBatch:batch};
}
