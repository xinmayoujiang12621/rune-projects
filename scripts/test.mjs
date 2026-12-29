import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.on("error", (error) => {
      console.error(error);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

const buildCode = await run(process.execPath, [join(repoRoot, "scripts", "build.mjs")]);
if (buildCode !== 0) process.exit(buildCode);

const tests = (await readdir(join(repoRoot, "tests")))
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => join("tests", name));

const filter = process.argv[2];
const selected = filter ? tests.filter((path) => path.includes(filter)) : tests;

const code = await run(
  process.execPath,
  ["--experimental-strip-types", "--test", "--test-concurrency=2", ...selected],
  { cwd: repoRoot, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
);
process.exit(code);
