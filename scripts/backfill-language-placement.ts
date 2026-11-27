/** One-time, idempotent repair for the explicitly authorized legacy placement. */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ReviewSessions } from "../mcp/auth.ts";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";
export const PLACEMENT_ID = "chat_mwc0l7aq_55c4a130";
export async function backfillLanguagePlacement(dataDir: string, registryFile: string) {
 const file = path.join(dataDir, "chats", PLACEMENT_ID + ".json");
 const source = fs.readFileSync(file, "utf8"), record = JSON.parse(source);
 const language = { target: "en", native: "zh-CN" };
 if (record.language !== undefined && (record.language.target !== language.target || record.language.native !== language.native)) throw new Error("Placement already has a different language context");
 const languageAdded = record.language === undefined;
 if (languageAdded) {
  // Insert just the field: saved messages, answers, timestamps and formatting retain their original bytes.
  const end = source.lastIndexOf("}");
  writeFileAtomicSync(file, source.slice(0, end) + ',\n\t"language": ' + JSON.stringify(language) + "\n" + source.slice(end));
 }
 const registry = new ReviewSessions(registryFile);
 const registered = await registry.has(PLACEMENT_ID);
 if (!registered) await registry.add(PLACEMENT_ID);
 return { session_id: PLACEMENT_ID, language_added: languageAdded, registry_added: !registered };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
 const [dataDir, registryFile] = process.argv.slice(2);
 if (!dataDir || !registryFile) throw new Error("Usage: backfill-language-placement.ts DATA_DIR REVIEW_REGISTRY_FILE");
 console.log(JSON.stringify(await backfillLanguagePlacement(dataDir, registryFile)));
}
