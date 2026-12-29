import assert from "node:assert/strict";
import test from "node:test";
import type { Microservice } from "../src/node/core/types.ts";
import { buildReactOrCustomCommand, createMicroservice, listMicroservices, updateMicroservice } from "../src/node/core/services.ts";
import { writeProjectJson } from "../src/node/core/store.ts";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

const MICROSERVICES_FILE = "microservices.json";

async function setup(): Promise<IsolatedDirs> {
  return useIsolatedDataDirs("rp-service-defs-");
}

async function run(fn: (dirs: IsolatedDirs) => Promise<void>): Promise<void> {
  const dirs = await setup();
  try {
    await fn(dirs);
  } finally {
    await dirs.restore();
  }
}

function makeService(overrides: Partial<Microservice>): Microservice {
  return {
    id: "s1",
    projectId: "p1",
    name: "svc",
    description: "",
    repoUrl: "",
    localPath: "",
    branch: "",
    port: 0,
    startCommand: "",
    venvPath: "",
    entryPoint: "",
    serviceType: "custom",
    shell: "cmd",
    host: "0.0.0.0",
    healthCheckPath: "",
    dependsOn: [],
    env: {},
    nginxConfig: "",
    dockerImage: "",
    dockerComposePath: "",
    containerName: "",
    environments: [],
    techStack: [],
    status: "unknown",
    notes: "",
    configServiceCode: "",
    iamServiceCode: "",
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

test("updateMicroservice 保留 input 未提供的字段（sortOrder/nginxConfig 等不再被抹掉）", async () =>
  run(async () => {
    const created = await createMicroservice("p1", {
      name: "api",
      port: 8001,
      serviceType: "fastapi",
      venvPath: "D:/code/api/.venv",
      entryPoint: "main:app",
      sortOrder: 3,
      nginxConfig: "server { listen 80; }",
      dockerImage: "registry.example.com/api:1.0",
      dockerComposePath: "deploy/docker-compose.yml",
      containerName: "api-prod",
      environments: [{ name: "prod", url: "https://api.example.com", branch: "main" }],
      notes: "keep me",
    });
    assert.equal(created.status, "unknown");

    // 模拟表单保存：只提交表单管理的字段
    const updated = await updateMicroservice("p1", created.id, {
      name: "api",
      description: "new desc",
      serviceType: "fastapi",
      localPath: "D:/code/api",
      repoUrl: "",
      branch: "main",
      port: 8001,
      host: "0.0.0.0",
      startCommand: "",
      venvPath: "D:/code/api/.venv",
      entryPoint: "main:app",
      healthCheckPath: "/health",
      notes: "keep me",
      configServiceCode: "",
      iamServiceCode: "",
      env: {},
      dependsOn: [],
      techStack: ["python", "fastapi"],
    });

    assert.equal(updated.description, "new desc");
    assert.equal(updated.healthCheckPath, "/health");
    assert.equal(updated.sortOrder, 3);
    assert.equal(updated.nginxConfig, "server { listen 80; }");
    assert.equal(updated.dockerImage, "registry.example.com/api:1.0");
    assert.equal(updated.dockerComposePath, "deploy/docker-compose.yml");
    assert.equal(updated.containerName, "api-prod");
    assert.deepEqual(updated.environments, [{ name: "prod", url: "https://api.example.com", branch: "main" }]);
    assert.equal(updated.id, created.id);
    assert.equal(updated.projectId, "p1");
    assert.equal(updated.createdAt, created.createdAt);

    const persisted = await listMicroservices("p1");
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.nginxConfig, "server { listen 80; }");
    assert.equal(persisted[0]!.sortOrder, 3);
  }));

test("updateMicroservice 显式传空值会清空对应字段", async () =>
  run(async () => {
    const created = await createMicroservice("p1", {
      name: "api",
      port: 8001,
      sortOrder: 3,
      nginxConfig: "server { listen 80; }",
      environments: [{ name: "prod", url: "https://api.example.com", branch: "main" }],
      notes: "some notes",
    });
    const updated = await updateMicroservice("p1", created.id, {
      name: "api",
      nginxConfig: "",
      environments: [],
      sortOrder: 0,
      notes: "",
    });
    assert.equal(updated.nginxConfig, "");
    assert.deepEqual(updated.environments, []);
    assert.equal(updated.sortOrder, 0);
    assert.equal(updated.notes, "");
    assert.equal(updated.port, 8001);
  }));

test("updateMicroservice 不重置运行态 status，input 中的 status 被忽略", async () =>
  run(async () => {
    const created = await createMicroservice("p1", { name: "api", port: 8001 });
    // 旧端会把运行态 status 持久化在 microservices.json 里，直接改写文件模拟
    writeProjectJson("p1", MICROSERVICES_FILE, [{ ...created, status: "running" }]);
    const updated = await updateMicroservice("p1", created.id, { name: "api", status: "stopped" });
    assert.equal(updated.status, "running");
    assert.equal((await listMicroservices("p1"))[0]!.status, "running");
  }));

test("updateMicroservice 类型切换清空不适用字段（对齐旧端语义）", async () =>
  run(async () => {
    const created = await createMicroservice("p1", {
      name: "api",
      serviceType: "fastapi",
      venvPath: "D:/code/api/.venv",
      entryPoint: "main:app",
    });
    const toReact = await updateMicroservice("p1", created.id, { name: "api", serviceType: "react", startCommand: "pnpm dev" });
    assert.equal(toReact.serviceType, "react");
    assert.equal(toReact.venvPath, "");
    assert.equal(toReact.entryPoint, "");
    const backToFastapi = await updateMicroservice("p1", created.id, { name: "api", serviceType: "fastapi" });
    assert.equal(backToFastapi.startCommand, "");
  }));

test("createMicroservice 仍为缺省字段补完整默认值；非法入参拒绝", async () =>
  run(async () => {
    const created = await createMicroservice("p1", { name: "api" });
    assert.equal(created.port, 0);
    assert.equal(created.serviceType, "custom");
    assert.equal(created.shell, "cmd");
    assert.equal(created.host, "0.0.0.0");
    assert.equal(created.status, "unknown");
    assert.equal(created.sortOrder, 0);
    assert.equal(created.nginxConfig, "");
    assert.deepEqual(created.environments, []);
    assert.deepEqual(created.dependsOn, []);
    assert.deepEqual(created.env, {});

    await assert.rejects(() => createMicroservice("p1", { name: "  " }), /服务名称不能为空/);
    await assert.rejects(() => createMicroservice("p1", { name: "x", port: 70000 }), /端口必须在 0-65535 之间/);
    await assert.rejects(() => updateMicroservice("p1", "missing", { name: "x" }), /服务不存在/);
  }));

test("shell 字段：update 白名单持久化，非法值归一化为 cmd", async () =>
  run(async () => {
    const created = await createMicroservice("p1", { name: "api", startCommand: "python app.py" });
    assert.equal(created.shell, "cmd");
    const updated = await updateMicroservice("p1", created.id, { name: "api", shell: "powershell" });
    assert.equal(updated.shell, "powershell");
    assert.equal((await listMicroservices("p1"))[0]!.shell, "powershell");
    const reverted = await updateMicroservice("p1", created.id, { name: "api", shell: "bogus" as never });
    assert.equal(reverted.shell, "cmd");
  }));

test("buildReactOrCustomCommand：缺省/cmd 走 cmd.exe 兜底，powershell 显式选择优先", { skip: process.platform !== "win32" }, () => {
  const raw = '$env:SUIKONG_DISABLE_SIDECAR="1"; pnpm run tauri:dev';

  const cmdFallback = buildReactOrCustomCommand(makeService({ startCommand: "python app.py" }));
  assert.equal(cmdFallback.file, "cmd.exe");
  // 整条命令外再包一层引号并原样传参：否则命令里的双引号会被转义成 \"，带空格的路径、带引号的参数都启动不了
  assert.deepEqual(cmdFallback.args, ["/d", "/s", "/c", '"python app.py"']);
  assert.equal(cmdFallback.verbatimArgs, true);

  const quoted = buildReactOrCustomCommand(makeService({ startCommand: 'node "D:\\a b\\x.js" --msg "hello world"' }));
  assert.deepEqual(quoted.args, ["/d", "/s", "/c", '"node "D:\\a b\\x.js" --msg "hello world""']);
  assert.equal(quoted.verbatimArgs, true);

  const ps = buildReactOrCustomCommand(makeService({ startCommand: raw, shell: "powershell" }));
  assert.equal(ps.file, "powershell.exe");
  assert.deepEqual(ps.args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", raw]);

  const psPm = buildReactOrCustomCommand(makeService({ startCommand: "pnpm run dev", shell: "powershell" }));
  assert.equal(psPm.file, "powershell.exe");
  assert.deepEqual(psPm.args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "pnpm run dev"]);

  const pmResolved = buildReactOrCustomCommand(makeService({ startCommand: "pnpm run dev", shell: "cmd" }));
  if (pmResolved.file !== "cmd.exe") {
    assert.match(pmResolved.file, /node(\.exe)?$/i);
    assert.match(String(pmResolved.args[0]), /pnpm\.cjs$/);
    assert.deepEqual(pmResolved.args.slice(1), ["run", "dev"]);
  }

  // 包管理器命令：引号里的空白保留；带 && 的复合命令交回 shell，不拆成参数喂给包管理器
  const pmQuoted = buildReactOrCustomCommand(
    makeService({ startCommand: 'pnpm exec vite --config "apps/a b/vite.config.ts" --port 5173' }),
  );
  if (pmQuoted.file !== "cmd.exe") {
    assert.deepEqual(pmQuoted.args.slice(1), ["exec", "vite", "--config", "apps/a b/vite.config.ts", "--port", "5173"]);
  }
  const pmCompound = buildReactOrCustomCommand(makeService({ startCommand: "pnpm run build && pnpm run deploy" }));
  assert.equal(pmCompound.file, "cmd.exe");
});

test("react 缺省启动命令为 pnpm run dev，并注入 PORT/HOST", () => {
  const react = buildReactOrCustomCommand(
    makeService({ serviceType: "react", port: 5173, host: "127.0.0.1", localPath: "D:/web" }),
  );
  assert.equal(react.cwd, "D:/web");
  assert.deepEqual(react.env, { PORT: "5173", HOST: "127.0.0.1" });
  assert.throws(
    () => buildReactOrCustomCommand(makeService({ serviceType: "custom", startCommand: "  " })),
    /缺少启动命令/,
  );
});
