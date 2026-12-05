/** Generate only the config schema; preserve hand-authored plugin metadata. */
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { PluginConfigSchema } from "../src/config.js";
const url = new URL("../openclaw.plugin.json", import.meta.url);
const manifest = JSON.parse(readFileSync(url, "utf8"));
const schema = z.toJSONSchema(PluginConfigSchema, { target: "draft-7", io: "input" });
// OpenClaw 2026.11.10 validates a discovered plugin even when its `config` is
// absent. Forge supplies a complete DEFAULT_CONFIG in that case, so the
// manifest must not reject the absent top-level object before the plugin runs.
delete schema.required;
if (process.argv.includes("--check")) {
  if (JSON.stringify(manifest.configSchema) !== JSON.stringify(schema)) {
    throw new Error("Manifest config schema is stale; run npm run manifest:generate");
  }
  console.log("Manifest config schema matches the runtime schema.");
} else {
  manifest.configSchema = schema;
  writeFileSync(url, JSON.stringify(manifest, null, 2) + "\n");
}
