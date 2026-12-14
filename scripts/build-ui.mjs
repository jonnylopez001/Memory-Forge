import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: { index: "browser/index.ts" },
  outdir: "dist/control-ui",
  bundle: true,
  write: false,
  platform: "browser",
  format: "esm",
  target: "es2022",
  legalComments: "none",
});

const assets = outputFiles.map(({ path, contents }) => ({ name: basename(path), contents }))
  .sort((a, b) => a.name.localeCompare(b.name));
const hash = createHash("sha256");
for (const asset of assets) {
  hash.update(JSON.stringify([asset.name, asset.contents.byteLength]));
  hash.update(asset.contents);
}
const assetDir = "dist/control-ui/" + hash.digest("hex");
await mkdir(join(root, assetDir), { recursive: true });
for (const { name, contents } of assets) {
  await writeFile(join(root, assetDir, name), contents);
}

const manifestPath = join(root, "openclaw.plugin.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.controlUi = { entry: assetDir + "/index.js", styles: [assetDir + "/index.css"] };
const temporary = manifestPath + "." + process.pid + ".tmp";
await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
await rename(temporary, manifestPath);
