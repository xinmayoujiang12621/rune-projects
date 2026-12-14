import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  configPathFromScript,
  detectAt,
  detectNodePort,
  findVenv,
  isOrchestratorWrapper,
  parseFlagPort,
  parseKeyedPort,
  pkgHasWorkspaces,
  scanDirectory,
} from "../src/node/core/scanner.ts";

/**
 * 对齐旧端 src-tauri/src/manager/project_detector.rs 测试模块的场景移植。
 * 夹具全部落在系统临时目录，不触碰真实用户数据，跨平台可跑。
 */

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "x9-scan-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const venvScriptsDir = process.platform === "win32" ? "Scripts" : "bin";
const venvPythonFile = process.platform === "win32" ? "python.exe" : "python";

/* ---------------- 端口解析原语 ---------------- */

test("keyed_port_in_vite_config", () => {
  const txt = "import { defineConfig } from 'vite'\nexport default defineConfig({\n  plugins: [],\n  server: {\n    port: 7300\n  }\n})\n";
  assert.equal(parseKeyedPort(txt, "port"), 7300);
});

test("keyed_port_ignores_import_and_transport", () => {
  assert.equal(parseKeyedPort("import x from 'y';\nconst transport = 1;", "port"), undefined);
});

test("keyed_port_in_uvicorn_run", () => {
  const txt = 'if __name__ == "__main__":\n    uvicorn.run("main:app", host="0.0.0.0", port=9530, reload=True)\n';
  assert.equal(parseKeyedPort(txt, "port"), 9530);
});

test("flag_port_variants", () => {
  assert.equal(parseFlagPort("vite --port 7300"), 7300);
  assert.equal(parseFlagPort("vite --port=7301"), 7301);
  assert.equal(parseFlagPort("next dev -p 3100"), 3100);
  assert.equal(parseFlagPort("pnpm run dev"), undefined);
});

test("config_path_variants", () => {
  assert.equal(configPathFromScript("vite --config apps/employee/vite.config.ts"), "apps/employee/vite.config.ts");
  assert.equal(configPathFromScript('vite --config="apps/x/vite.config.ts"'), "apps/x/vite.config.ts");
  assert.equal(configPathFromScript("vite --config=apps/x/vite.config.ts"), "apps/x/vite.config.ts");
  assert.equal(configPathFromScript("vite"), undefined);
});

/* ---------------- node 端口推断 ---------------- */

test("node_port_from_vite_config", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "vite.config.ts"), "export default { server: { port: 7300 } }");
    assert.equal(await detectNodePort(dir, "vite", false), 7300);
  });
});

test("node_port_from_dev_script_beats_default", async () => {
  assert.equal(await detectNodePort(join("nonexistent", "x"), "vite --port 8080", false), 8080);
});

test("node_port_from_config_flag_file", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "apps", "employee"), { recursive: true });
    await writeFile(join(dir, "apps", "employee", "vite.config.ts"), "export default { server: { port: 5321 } }");
    assert.equal(await detectNodePort(dir, "vite --config apps/employee/vite.config.ts", false), 5321);
  });
});

/* ---------------- detectAt 场景 ---------------- */

test("dev_prefix_scripts_expand_to_projects", async () => {
  await withTempDir(async (base) => {
    const dir = join(base, "frontend");
    for (const [app, port] of [["employee", 5321], ["supplier", 5322]] as const) {
      await mkdir(join(dir, "apps", app), { recursive: true });
      await writeFile(join(dir, "apps", app, "vite.config.ts"), `export default {{ server: {{ port: ${port}} }}`);
    }
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "fenghao-frontend",
        scripts: {
          "dev:employee": "vite --config apps/employee/vite.config.ts",
          "dev:supplier": "vite --config apps/supplier/vite.config.ts",
          build: "npm run build:employee",
        },
      }),
    );
    await writeFile(join(dir, "package-lock.json"), "");
    const detected = await detectAt(dir);
    assert.equal(detected.length, 2, "two dev:* scripts should expand");
    detected.sort((a, b) => a.name.localeCompare(b.name));
    assert.equal(detected[0]!.name, "fenghao-frontend-employee");
    assert.equal(detected[0]!.serviceType, "react");
    assert.equal(detected[0]!.startCommand, "npm run dev:employee");
    assert.equal(detected[0]!.suggestedPort, 5321);
    assert.ok(detected[0]!.evidence.includes("script=dev:employee"));
    assert.ok(detected[0]!.evidence.includes("port=5321"));
    assert.equal(detected[1]!.name, "fenghao-frontend-supplier");
    assert.equal(detected[1]!.startCommand, "npm run dev:supplier");
    assert.equal(detected[1]!.suggestedPort, 5322);
  });
});

test("single_dev_prefix_keeps_package_name", async () => {
  await withTempDir(async (base) => {
    const dir = join(base, "myproj", "frontend");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "web", scripts: { "dev:admin": "vite --port 7001" } }));
    const detected = await detectAt(dir);
    assert.equal(detected.length, 1);
    assert.equal(detected[0]!.name, "myproj-web");
    assert.equal(detected[0]!.startCommand, "npm run dev:admin");
    assert.equal(detected[0]!.suggestedPort, 7001);
  });
});

test("generic_dir_name_gets_parent_prefix", async () => {
  await withTempDir(async (base) => {
    const dir = join(base, "fenghao", "backend");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "requirements.txt"), "");
    const detected = await detectAt(dir);
    assert.equal(detected.length, 1);
    assert.equal(detected[0]!.name, "fenghao-backend");
  });
});

test("specific_names_untouched", async () => {
  await withTempDir(async (base) => {
    const dir = join(base, "fenghao", "payment-svc");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "requirements.txt"), "");
    const detected = await detectAt(dir);
    assert.equal(detected.length, 1);
    assert.equal(detected[0]!.name, "payment-svc");
  });
});

test("build_only_package_json_is_skipped", async () => {
  await withTempDir(async (base) => {
    await writeFile(join(base, "package.json"), JSON.stringify({ name: "lib", scripts: { build: "tsc" } }));
    assert.deepEqual(await detectAt(base), []);
  });
});

test("venv_found_in_parent", async () => {
  await withTempDir(async (base) => {
    const backend = join(base, "backend");
    const scriptsDir = join(base, ".venv", venvScriptsDir);
    await mkdir(backend, { recursive: true });
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, venvPythonFile), "");
    const found = await findVenv(backend, 3);
    assert.ok(found?.endsWith(".venv"), "venv in parent");
    assert.equal(await findVenv(backend, 0), undefined);
  });
});

/* ---------------- 整树扫描与 umbrella 场景 ---------------- */

test("scan_finds_frontend_without_bare_dev_script", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "fenghao");
    const backend = join(root, "backend");
    const frontend = join(root, "frontend");
    await mkdir(join(backend, ".venv", venvScriptsDir), { recursive: true });
    await mkdir(join(frontend, "apps", "employee"), { recursive: true });
    await mkdir(join(frontend, "apps", "supplier"), { recursive: true });
    await writeFile(join(backend, "requirements.txt"), "");
    await writeFile(join(backend, "main.py"), 'import uvicorn\nuvicorn.run("main:app", port=8321)');
    await writeFile(join(backend, ".venv", venvScriptsDir, venvPythonFile), "");
    await writeFile(
      join(frontend, "package.json"),
      JSON.stringify({
        name: "fenghao-frontend",
        scripts: {
          "dev:employee": "vite --config apps/employee/vite.config.ts",
          "dev:supplier": "vite --config apps/supplier/vite.config.ts",
        },
      }),
    );
    await writeFile(join(frontend, "package-lock.json"), "");
    for (const [app, port] of [["employee", 5321], ["supplier", 5322]] as const) {
      await writeFile(join(frontend, "apps", app, "vite.config.ts"), `export default {{ server: {{ port: ${port}} }}`);
    }
    const results = await scanDirectory(root);
    const names = results.map((p) => p.name).sort();
    assert.deepEqual(names, ["fenghao-backend", "fenghao-frontend-employee", "fenghao-frontend-supplier"]);
    const employee = results.find((p) => p.name === "fenghao-frontend-employee");
    assert.equal(employee?.suggestedPort, 5321);
    assert.equal(employee?.startCommand, "npm run dev:employee");
    const supplier = results.find((p) => p.name === "fenghao-frontend-supplier");
    assert.equal(supplier?.suggestedPort, 5322);
  });
});

test("orchestrator_wrapper_variants", () => {
  const suikongRoot = {
    scripts: {
      dev: 'concurrently "npm run start:backend" "npm run start:frontend"',
      "start:frontend": "cd frontend && python -m http.server 3000",
    },
  };
  assert.equal(isOrchestratorWrapper(suikongRoot), true);
  assert.equal(isOrchestratorWrapper({ scripts: { dev: 'concurrently "vite" "tsx watch"' } }), false);
  assert.equal(isOrchestratorWrapper({ scripts: { dev: "cd ../frontend && pnpm run dev:desktop" } }), false);
  assert.equal(isOrchestratorWrapper({ scripts: { dev: "vite" } }), false);
});

test("workspaces_field_marks_umbrella", () => {
  assert.equal(pkgHasWorkspaces({ workspaces: ["apps/*"] }), true);
  assert.equal(pkgHasWorkspaces({ workspaces: [] }), false);
  assert.equal(pkgHasWorkspaces({ scripts: {} }), false);
});

async function writeUmbrellaFixture(root: string): Promise<void> {
  const backend = join(root, "backend");
  const frontend = join(root, "frontend");
  await mkdir(backend, { recursive: true });
  await mkdir(frontend, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "login-system",
      scripts: {
        dev: 'concurrently "npm run start:backend" "npm run start:frontend"',
        "start:frontend": "cd frontend && python -m http.server 3000",
      },
    }),
  );
  await writeFile(join(backend, "requirements.txt"), "");
  await writeFile(join(backend, "main.py"), "from fastapi import FastAPI\napp = FastAPI()");
  await writeFile(join(frontend, "package.json"), JSON.stringify({ name: "web", scripts: { dev: "vite --port 7300" } }));
}

function sortedNames(projects: Array<{ name: string }>): string[] {
  return projects.map((p) => p.name).sort();
}

test("scan_descends_into_orchestrator_wrapper", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "repo");
    await mkdir(root, { recursive: true });
    await writeUmbrellaFixture(root);
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), ["repo-backend", "repo-web"]);
  });
});

test("multi_child_node_parent_is_umbrella", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "repo");
    for (const app of ["app1", "app2"]) {
      const dir = join(root, app);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: app, scripts: { dev: "vite" } }));
    }
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "shell", scripts: { dev: "pnpm -r dev" } }));
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), ["app1", "app2"]);
  });
});

test("vite_root_not_umbrella_even_with_marker_children", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "myproj");
    for (const app of ["app1", "app2"]) {
      const dir = join(root, app);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: app, scripts: { dev: "vite" } }));
    }
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "vite" } }));
    await writeFile(join(root, "vite.config.ts"), "export default { server: { port: 7300 } }");
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), [`${basename(base)}-app`]);
  });
});

test("pnpm_workspace_marker_is_umbrella", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "repo");
    const app = join(root, "app");
    await mkdir(app, { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "mono", scripts: { dev: "pnpm -r dev" } }));
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - app\n");
    await writeFile(join(app, "package.json"), JSON.stringify({ name: "webapp", scripts: { dev: "vite" } }));
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), ["webapp"]);
  });
});

test("dev_delegating_parent_stays", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "repo");
    const tauriDir = join(root, "src-tauri");
    const engine = join(root, "python-engine");
    await mkdir(tauriDir, { recursive: true });
    await mkdir(engine, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "suikong-desktop", scripts: { dev: "cd ../frontend && pnpm run dev:desktop" } }),
    );
    await writeFile(join(tauriDir, "Cargo.toml"), '[package]\nname = "app"\n');
    await writeFile(join(engine, "requirements.txt"), "");
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), ["suikong-desktop"]);
  });
});

test("python_root_with_wrapper_pkg_stays", async () => {
  await withTempDir(async (base) => {
    const root = join(base, "repo");
    const frontend = join(root, "frontend");
    await mkdir(frontend, { recursive: true });
    await writeFile(join(root, "requirements.txt"), "");
    await writeFile(join(root, "main.py"), "from fastapi import FastAPI\napp = FastAPI()");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "wrapper",
        scripts: {
          dev: 'concurrently "npm run a" "npm run b"',
          "start:frontend": "cd frontend && python -m http.server 3000",
        },
      }),
    );
    await writeFile(join(frontend, "package.json"), JSON.stringify({ name: "web", scripts: { dev: "vite" } }));
    const results = await scanDirectory(root);
    assert.deepEqual(sortedNames(results), ["repo"]);
  });
});

/* ---------------- 服务接口面 ---------------- */

test("scanDirectoryForProjects 对非目录路径 reject（对齐旧端错误语义）", async () => {
  await assert.rejects(scanDirectory(join(tmpdir(), "x9-scan-definitely-missing-dir")), /路径不存在或不是目录/);
});
