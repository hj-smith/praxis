import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { validPlanDate, type DailyPlan } from "../core/daily-plan.ts";
export function createDailyPlanStore(dataDir: string) {
 const root = path.join(dataDir, "plan");
 const file = (date: string) => { if (!validPlanDate(date)) throw new Error("invalid_date"); return path.join(root, `${date}.json`); };
 return {
  read(date: string): DailyPlan | undefined { try { return JSON.parse(readFileSync(file(date), "utf8")); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } },
  write(plan: DailyPlan) { mkdirSync(root, { recursive: true }); writeFileAtomicSync(file(plan.date), JSON.stringify(plan, null, "\t")); },
  list(): string[] { try { return readdirSync(root).filter(x => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).map(x => x.slice(0,-5)).sort(); } catch(e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; } }
 };
}
