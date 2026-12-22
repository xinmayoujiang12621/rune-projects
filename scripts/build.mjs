import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const pluginDir = join(repoRoot, "plugins", "rune-projects");
const sourceDir = join(pluginDir, "src");
const distDir = join(pluginDir, "dist");

const node = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  absWorkingDir: repoRoot,
  // paths.ts 的 distDir() 在 CJS 产物里走 __dirname 分支；import.meta 分支只服务直接跑源码的场景
  logOverride: { "empty-import-meta": "silent" },
};

await mkdir(distDir, { recursive: true });

async function bundleNode(entry, outfile) {
  const startedAt = Date.now();
  await build({ ...node, entryPoints: [join(sourceDir, entry)], outfile: join(distDir, outfile) });
  const bytes = (await readFile(join(distDir, outfile))).length;
  console.log(`built ${outfile} (${(bytes / 1024).toFixed(1)} KiB, ${Date.now() - startedAt} ms)`);
}

await bundleNode("node/supervisor.ts", "supervisor.cjs");
await bundleNode("node/mcp/main.ts", "mcp.cjs");
await bundleNode("node/daemon.ts", "daemon.cjs");
await bundleNode("node/extension.ts", "extension-main.cjs");

async function bundlePanel() {
  const startedAt = Date.now();
  const script = await build({
    entryPoints: [join(sourceDir, "panel", "main.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    write: false,
    legalComments: "none",
    logLevel: "warning",
    absWorkingDir: repoRoot,
  });
  const css = await build({
    entryPoints: [join(sourceDir, "panel", "styles.css")],
    bundle: true,
    platform: "browser",
    write: false,
    logLevel: "warning",
    absWorkingDir: repoRoot,
  });
  const template = await readFile(join(sourceDir, "panel", "index.html"), "utf8");
  const js = script.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const style = css.outputFiles[0].text.replace(/<\/style/gi, "<\\/style");
  const html = template
    .replace("/*__PANEL_CSS__*/", () => style)
    .replace("/*__PANEL_SCRIPT__*/", () => js);
  if (html.includes("/*__PANEL_")) throw new Error("panel template placeholder not replaced");
  await writeFile(join(distDir, "panel.html"), html, "utf8");
    console.log(`built panel.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KiB, ${Date.now() - startedAt} ms)`);
}

await bundlePanel();

