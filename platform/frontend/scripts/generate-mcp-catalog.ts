import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { NATIVE_STUDIES } from "../lib/native/catalog";

const destination = resolve(import.meta.dirname, "../../backend/src/mcp/nativeCatalog.json");
const studies = NATIVE_STUDIES.map(({ id, name, aliases, category, overlay, description }) =>
  ({ id, name, aliases: aliases ?? [], category, overlay, description }));
const generated = JSON.stringify(studies, null, 2) + "\n";

if (process.argv.includes("--check")) {
  if (readFileSync(destination, "utf8") !== generated) {
    throw new Error("The MCP study catalog is out of date. Run: node --import tsx scripts/generate-mcp-catalog.ts");
  }
} else {
  writeFileSync(destination, generated);
}
