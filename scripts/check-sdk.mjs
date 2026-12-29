/** Type-check our narrow API contract against an installed OpenClaw SDK. */
import ts from "typescript";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdkRoot = process.env.FORGE_OPENCLAW_PACKAGE_ROOT ?? resolve(
  execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "openclaw",
);
if (!existsSync(resolve(sdkRoot, "package.json"))) {
  console.error(`OpenClaw package not found at ${sdkRoot}. Set FORGE_OPENCLAW_PACKAGE_ROOT to the installed OpenClaw package directory.`);
  process.exit(1);
}
const version = JSON.parse(readFileSync(resolve(sdkRoot, "package.json"), "utf8")).version;
const file = resolve(mkdtempSync(resolve(tmpdir(), "forge-sdk-")), "contract.mts");
writeFileSync(file, `import type { OpenClawPluginDefinition } from ${JSON.stringify(resolve(sdkRoot, "dist/plugin-sdk/plugin-entry.js"))};
import type { MemoryPluginCapability } from ${JSON.stringify(resolve(sdkRoot, "dist/plugin-sdk/memory-host-core.js"))};
import type { ForgeAudience } from ${JSON.stringify(resolve(root, "src/authority.ts"))};
import { createProviderRuntime } from ${JSON.stringify(resolve(root, "src/provider.ts"))};
import plugin from ${JSON.stringify(resolve(root, "src/index.ts"))};
const contract: OpenClawPluginDefinition = plugin;
type Provider = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type Context = Parameters<Provider["open"]>[0]["context"];
type SessionAuthority = Extract<Context["authority"], { kind: "session" }>;
declare const hostAudience: SessionAuthority["audience"];
const forgeAudience: ForgeAudience | undefined = hostAudience;
const runtime: Provider = createProviderRuntime({ search: async () => [], get: async () => null, health: async () => ({ status: "ready" }) }, {});
`);
const program = ts.createProgram([file, resolve(root, "src/host-sdk-ambient.d.ts"), resolve(root, "browser/index.ts")], {
  target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext, noEmit: true,
  strict: true, skipLibCheck: true, allowImportingTsExtensions: true,
  paths: { "openclaw/plugin-sdk/*": [resolve(sdkRoot, "dist/plugin-sdk/*.d.ts")] },
});
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: x => x, getCurrentDirectory: () => root, getNewLine: () => "\n",
  }));
  process.exitCode = 1;
} else {
  console.log(`Plugin API contract matches installed OpenClaw ${version}.`);
}
