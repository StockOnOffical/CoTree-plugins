import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type PluginBuild } from "esbuild";
import archiver from "archiver";
import { computePluginPackageDigest, validatePluginManifest } from "@cotree/agent-plugins";
import { createManifest } from "../src/manifest.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pluginRoot, "../..");

export async function buildSeoPlugin(options: { cleanOldBuilds?: boolean } = {}) {
  const artifacts = path.join(pluginRoot, "artifacts");
  await mkdir(artifacts, { recursive: true });
  if (options.cleanOldBuilds) {
    const entries = await readdir(artifacts, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("build-")) {
        await rm(path.join(artifacts, entry.name), { recursive: true, force: true });
      }
    }
  }
  const release = await mkdtemp(path.join(artifacts, "build-"));
  const packageDir = path.join(release, "package");
  await mkdir(path.join(packageDir, "dist"), { recursive: true });
  await mkdir(path.join(packageDir, "ui"), { recursive: true });

  const nodeAlias = {
    "@cotree/plugin-sdk": path.join(repoRoot, "packages/plugin-sdk/src/index.ts")
  };

  await build({
    entryPoints: [path.join(pluginRoot, "src/index.ts")],
    outfile: path.join(packageDir, "dist/index.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    alias: nodeAlias,
    treeShaking: true,
    legalComments: "none"
  });

  const browserPlugins = [
    {
      name: "sdk-theme",
      setup(builder: PluginBuild) {
        builder.onResolve({ filter: /^@cotree\/plugin-sdk\/theme\.css$/ }, () => ({
          path: path.join(repoRoot, "packages/plugin-sdk/theme.css")
        }));
      }
    }
  ];

  const browserAlias = {
    "@cotree/plugin-sdk": path.join(repoRoot, "packages/plugin-sdk/src/index.ts"),
    "@cotree/plugin-sdk/ui": path.join(repoRoot, "packages/plugin-sdk/src/ui.ts")
  };

  const uiBundled = await build({
    entryPoints: [path.join(pluginRoot, "ui/app.ts")],
    outfile: path.join(packageDir, "ui/app.js"),
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome128",
    alias: browserAlias,
    plugins: browserPlugins,
    treeShaking: true,
    legalComments: "none"
  });
  await Promise.all(uiBundled.outputFiles.map((file) => writeFile(file.path, file.contents)));
  await copyFile(path.join(pluginRoot, "ui/index.html"), path.join(packageDir, "ui/index.html"));

  for (const folder of ["skills", "assets", "evals"]) {
    await cp(path.join(pluginRoot, folder), path.join(packageDir, folder), { recursive: true });
  }
  await cp(path.join(pluginRoot, "README.md"), path.join(packageDir, "README.md"));

  const manifest = createManifest();
  let validation = validatePluginManifest(manifest);
  if (!validation.ok) {
    throw new Error(`Manifest validation failed:\n${JSON.stringify(validation.issues, null, 2)}`);
  }

  const manifestPath = path.join(packageDir, "plugin.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  manifest.integrity.digest = computePluginPackageDigest(packageDir, validation.manifest!).digest;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  validation = validatePluginManifest(manifest);
  if (!validation.ok) {
    throw new Error(`Post-digest manifest validation failed:\n${JSON.stringify(validation.issues, null, 2)}`);
  }
  const verifiedDigest = computePluginPackageDigest(packageDir, validation.manifest!).digest;
  if (verifiedDigest !== manifest.integrity.digest) {
    throw new Error(`Package integrity digest mismatch: expected ${manifest.integrity.digest}, got ${verifiedDigest}`);
  }

  // Keep source plugin.json synchronized (without package digest, for `plugin validate` and `package:plugin`).
  const sourceManifest: Record<string, unknown> = { ...createManifest() };
  delete sourceManifest.integrity;
  await writeFile(path.join(pluginRoot, "plugin.json"), `${JSON.stringify(sourceManifest, null, 2)}\n`, "utf8");

  const archivePath = path.join(release, `${manifest.id}-${manifest.version}.zip`);
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(archivePath, { flags: "wx" });
    const archive = archiver("zip", { zlib: { level: 9 } });
    output.once("close", resolve);
    output.once("error", reject);
    archive.once("error", reject);
    archive.once("warning", reject);
    archive.pipe(output);
    archive.directory(packageDir, false);
    void archive.finalize().catch(reject);
  });

  const sha256 = createHash("sha256").update(await readFile(archivePath)).digest("hex");
  await writeFile(`${archivePath}.sha256`, `${sha256}  ${path.basename(archivePath)}\n`, "utf8");

  const report = {
    pluginId: manifest.id,
    version: manifest.version,
    packageDir,
    archivePath,
    sha256,
    digest: manifest.integrity.digest,
    tools: manifest.tools.length,
    skills: manifest.skills.length,
    agents: manifest.agents.length,
    commands: manifest.contributes.commands.length,
    views: manifest.ui.views.length,
    publisherSigned: false,
    trust: "Host exact-digest trust is required for local plugin code.",
    warnings: validation.issues
  };
  await writeFile(path.join(artifacts, "build-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const cleanOldBuilds = process.argv.includes("--clean");
  console.log(JSON.stringify(await buildSeoPlugin({ cleanOldBuilds }), null, 2));
}
