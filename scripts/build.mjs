import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import esbuild from "esbuild";

const rootDir = process.cwd();
const pkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf8"),
);

const buildDir = path.join(rootDir, "build");
const stageDir = path.join(buildDir, "addon");
const xpiPath = path.join(buildDir, `${pkg.name}.xpi`);

const replacements = {
  __addonName__: pkg.config.addonName,
  __addonID__: pkg.config.addonID,
  __addonRef__: pkg.config.addonRef,
  __addonInstance__: pkg.config.addonInstance,
  __prefsPrefix__: pkg.config.prefsPrefix,
  __author__: pkg.author,
  __description__: pkg.description,
  __homepage__: pkg.homepage,
  __buildVersion__: pkg.version,
  __buildTime__: new Date().toISOString(),
  __updateURL__: `https://github.com/co-reader/co-reader/releases/download/release/update.json`,
};

const TEXT_EXTENSIONS = new Set([
  ".json",
  ".js",
  ".xhtml",
  ".ftl",
  ".css",
  ".svg",
  ".xml",
]);

function copyAndReplace(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyAndReplace(srcPath, destPath);
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXTENSIONS.has(ext)) {
        let content = fs.readFileSync(srcPath, "utf8");
        for (const [token, value] of Object.entries(replacements)) {
          content = content.split(token).join(String(value));
        }
        fs.writeFileSync(destPath, content, "utf8");
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

async function main() {
  fs.rmSync(buildDir, { recursive: true, force: true });
  copyAndReplace(path.join(rootDir, "addon"), stageDir);

  // Rename locale files with addonRef prefix as expected by Zotero Fluent loader
  const localeDir = path.join(stageDir, "locale");
  if (fs.existsSync(localeDir)) {
    for (const locale of fs.readdirSync(localeDir)) {
      const dir = path.join(localeDir, locale);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir)) {
        if (file.endsWith(".ftl") && !file.startsWith(`${pkg.config.addonRef}-`)) {
          fs.renameSync(
            path.join(dir, file),
            path.join(dir, `${pkg.config.addonRef}-${file}`),
          );
        }
      }
    }
  }

  // Bundle TypeScript source with esbuild
  const outScript = path.join(
    stageDir,
    "content",
    "scripts",
    `${pkg.config.addonRef}.js`,
  );
  fs.mkdirSync(path.dirname(outScript), { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(rootDir, "src", "index.ts")],
    bundle: true,
    target: "firefox115",
    format: "iife",
    outfile: outScript,
    define: {
      __env__: JSON.stringify(process.env.NODE_ENV || "production"),
    },
  });

  // Pack XPI archive using Python zipfile (available on all Linux/macOS dev machines)
  execFileSync(
    "python3",
    [
      "-c",
      `
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk(src):
        for f in sorted(files):
            full = os.path.join(root, f)
            rel = os.path.relpath(full, src)
            zf.write(full, rel)
`,
      stageDir,
      xpiPath,
    ],
    { stdio: "inherit" },
  );

  const stat = fs.statSync(xpiPath);
  console.log(`Built ${xpiPath} (${(stat.size / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
