import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { parseGithubRepo, resolveDeployTarget } from "../src/node/core/deploy.ts";
import { translateGhFailure } from "../src/node/core/gh.ts";
import { createProject } from "../src/node/core/projects.ts";
import { openDb } from "../src/node/core/store.ts";
import { tools } from "../src/node/mcp/tools.ts";
import type { ToolDefinition } from "../src/node/mcp/args.ts";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

/**
 * 部署运维：经 RUNE_PROJECTS_GH_CMD 注入假 gh（tests/fixtures/fakeGh.mjs），走真实的子进程路径；
 * 假 gh 把每次调用的参数与 stdin 记到 FAKE_GH_LOG，测试据此断言「预演不写、确认才写、secret 值不进命令行」。
 */

const fakeGh = join(import.meta.dirname, "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
const node = process.execPath.replace(/\\/g, "/");
const logFile = join(tmpdir(), `rp-fake-gh-${process.pid}.log`);
const ghCommand = `"${node}" "${fakeGh}"`;
process.env.RUNE_PROJECTS_GH_CMD = ghCommand;
process.env.FAKE_GH_LOG = logFile;

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

function tool(name: string): ToolDefinition {
  const found = tools.find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 应存在`);
  return found;
}

async function attempt<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<Outcome<T>> {
  try {
    return { ok: true, value: (await tool(name).handler(args)) as T };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function run<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const outcome = await attempt<T>(name, args);
  assert.ok(outcome.ok, `${name} 不应失败：${outcome.ok ? "" : outcome.message}`);
  return outcome.value;
}

async function failure(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const outcome = await attempt(name, args);
  assert.equal(outcome.ok, false, `${name} 应失败`);
  return outcome.ok ? "" : outcome.message;
}

interface GhCall {
  args: string[];
  stdin: string;
}

function calls(): GhCall[] {
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as GhCall);
}

function clearCalls(): void {
  writeFileSync(logFile, "");
}

let dirs: IsolatedDirs;
let project = "";
const core = { project: "", group: "核心" };

before(async () => {
  dirs = await useIsolatedDataDirs("rp-deploy-");
  project = (await createProject({ name: "部署项目", code: "deploy-demo" })).id;
  core.project = project;
  await run("create_service_group", {
    project,
    name: "核心",
    repoUrl: "https://github.com/acme/widgets",
    environments: [
      { name: "prod", branch: "deploy" },
      { name: "staging", branch: "dev-deploy-to-test", domain: "staging.example.com" },
    ],
    deploy: { mergeChain: ["dev", "dev-deploy-to-test", "deploy"] },
  });
  await run("create_service_group", { project, name: "未绑定" });
  await run("create_service_group", { project, name: "无映射", repoUrl: "acme/widgets" });
  await run("create_service_group", { project, name: "自建 GitLab", repoUrl: "gitlab.com/team/repo" });
  writeFileSync(logFile, "");
});

after(async () => {
  (await openDb()).close();
  rmSync(logFile, { force: true });
  await dirs.restore();
});

test("仓库地址接受 owner/repo、HTTPS、SSH 与带用户的写法；非 GitHub 站点保留 host 供上层拒绝", () => {
  const expected = { host: "github.com", owner: "acme", name: "widgets" };
  for (const form of [
    "acme/widgets",
    "  https://github.com/acme/widgets  ",
    "https://github.com/acme/widgets.git",
    "git@github.com:acme/widgets.git",
    "https://x-access-token@github.com/acme/widgets.git",
    "github.com/acme/widgets",
  ]) {
    assert.deepEqual(parseGithubRepo(form), expected, form);
  }
  assert.deepEqual(parseGithubRepo("gitlab.com/team/repo.git"), { host: "gitlab.com", owner: "team", name: "repo" });
  assert.equal(parseGithubRepo(""), null);
  assert.equal(parseGithubRepo("not a repo"), null);
});

test("服务组可保存环境→分支映射与合并链；未绑定或绑定到非 GitHub 仓库时给出可操作的提示", async () => {
  const groups = await run<{ groups: Array<{ name: string; environments: unknown[]; deploy?: unknown }> }>(
    "list_service_groups",
    { project },
  );
  const coreGroup = groups.groups.find((item) => item.name === "核心")!;
  assert.deepEqual(coreGroup.environments, [
    { name: "prod", branch: "deploy" },
    { name: "staging", branch: "dev-deploy-to-test", domain: "staging.example.com" },
  ]);
  assert.deepEqual(coreGroup.deploy, { mergeChain: ["dev", "dev-deploy-to-test", "deploy"] });
  assert.equal(groups.groups.find((item) => item.name === "未绑定")?.deploy, undefined);

  await assert.rejects(resolveDeployTarget(project, "未绑定"), /尚未绑定 GitHub 仓库.*update_service_group/);
  await assert.rejects(resolveDeployTarget(project, "自建 GitLab"), /只支持 GitHub.com 仓库.*gitlab\.com/);
  await assert.rejects(resolveDeployTarget(project, "不存在"), /未找到服务组「不存在」/);

  const badEnvironment = await failure("update_service_group", {
    project,
    group: "核心",
    environments: [{ name: "prod" }],
  });
  assert.match(badEnvironment, /environments 第 1 项的 name 与 branch 必填/);

  const cleared = await run<{ group: { deploy?: unknown } }>("update_service_group", { project, group: "无映射", deploy: {} });
  assert.deepEqual(cleared.group.deploy, {});
});

test("deploy_overview 汇总仓库、分支、workflow、运行与 Environment，并带上服务组的合并链", async () => {
  const overview = await run<{
    repo: { fullName: string; defaultBranch: string };
    workflowFile: string;
    mergeChain: string[];
    githubEnvironments: string[];
    branches: Array<{ name: string; protected: boolean }>;
    workflows: Array<{ id: number }>;
    runs: unknown[];
  }>("deploy_overview", core);
  assert.equal(overview.repo.fullName, "acme/widgets");
  assert.equal(overview.repo.defaultBranch, "main");
  assert.equal(overview.workflowFile, ".github/workflows/build-docker.yml");
  assert.deepEqual(overview.mergeChain, ["dev", "dev-deploy-to-test", "deploy"]);
  assert.deepEqual(overview.githubEnvironments, ["production", "staging"]);
  assert.deepEqual(overview.branches.map((branch) => branch.name), ["main", "dev", "dev-deploy-to-test", "deploy", "feature/conflict"]);
  assert.equal(overview.branches.find((branch) => branch.name === "deploy")?.protected, true);
  assert.equal(overview.workflows.length, 2);
  assert.equal(overview.runs.length, 3);
});

test("deploy_merge 默认只预演：返回计划且不产生任何写调用", async () => {
  clearCalls();
  const preview = await run<{ dryRun: boolean; plan: string; compare: { aheadBy: number; commits: unknown[] } }>(
    "deploy_merge",
    { ...core, base: "deploy", head: "dev-deploy-to-test" },
  );
  assert.equal(preview.dryRun, true);
  assert.equal(preview.plan, "fast-forward");
  assert.equal(preview.compare.aheadBy, 2);
  assert.equal(preview.compare.commits.length, 2);
  assert.equal(calls().some((call) => call.args.includes("-X")), false);
  await failure("deploy_merge", { ...core, base: "dev", head: "dev" });
  await failure("deploy_compare", { ...core, base: "nope", head: "dev" });
});

test("deploy_merge 确认后：能快进就快进，分叉则生成合并提交，冲突时给出明确提示", async () => {
  clearCalls();
  const fastForward = await run<{ dryRun: boolean; plan: string; result: string }>("deploy_merge", {
    ...core,
    base: "deploy",
    head: "dev-deploy-to-test",
    confirm: true,
  });
  assert.equal(fastForward.dryRun, false);
  assert.match(fastForward.result ?? "", /已快进/);
  const patch = calls().find((call) => call.args.includes("PATCH"));
  assert.deepEqual(patch?.args.slice(0, 2), ["api", "repos/acme/widgets/git/refs/heads/deploy"]);
  const patchBody = JSON.parse(patch?.stdin ?? "{}") as { sha?: string; force?: boolean };
  assert.equal(patchBody.force, false);
  assert.match(patchBody.sha ?? "", /^[0-9a-f]{40}$/);

  clearCalls();
  const merged = await run<{ plan: string; headSynced: boolean }>("deploy_merge", {
    ...core,
    base: "dev-deploy-to-test",
    head: "dev",
    confirm: true,
    syncHead: true,
  });
  assert.equal(merged.plan, "merge");
  assert.equal(merged.headSynced, true);
  const mergePost = calls().find((call) => call.args[1] === "repos/acme/widgets/merges");
  assert.deepEqual(JSON.parse(mergePost?.stdin ?? "{}"), {
    base: "dev-deploy-to-test",
    head: "dev",
    commit_message: "Merge dev into dev-deploy-to-test",
  });
  assert.ok(calls().some((call) => call.args[1] === "repos/acme/widgets/git/refs/heads/dev"));

  const upToDate = await run<{ plan: string; result: string }>("deploy_merge", {
    ...core,
    base: "main",
    head: "dev-deploy-to-test",
    confirm: true,
  });
  assert.equal(upToDate.plan, "already-up-to-date");
  assert.match(upToDate.result ?? "", /已同步/);

  await run("deploy_merge", { ...core, base: "deploy", head: "feature/conflict" });
  const conflict = await failure("deploy_merge", { ...core, base: "deploy", head: "feature/conflict", confirm: true });
  assert.match(conflict, /合并冲突/);
});

test("deploy_create_branch 默认预演；确认后基于源分支建出，重名报错", async () => {
  clearCalls();
  const preview = await run<{ dryRun: boolean }>("deploy_create_branch", { ...core, branch: "feature/x", from: "dev" });
  assert.equal(preview.dryRun, true);
  assert.equal(calls().some((call) => call.args.includes("POST")), false);

  const created = await run<{ branch: { name: string; sha: string } }>("deploy_create_branch", {
    ...core,
    branch: "feature/x",
    from: "dev",
    confirm: true,
  });
  assert.equal(created.branch.name, "feature/x");
  const exists = await failure("deploy_create_branch", { ...core, branch: "main", from: "dev", confirm: true });
  assert.match(exists, /分支 main 已存在/);
  await failure("deploy_create_branch", { ...core, branch: "bad name", from: "dev" });
});

test("deploy_secrets：列表只回名称；写入的值只走 stdin，不进命令行也不进返回值", async () => {
  clearCalls();
  const list = await run<{ secrets: Array<{ name: string }> }>("deploy_secrets", { ...core, environment: "prod", action: "list" });
  assert.deepEqual(list.secrets.map((secret) => secret.name), ["ALIYUN_PASSWORD", "DEPLOY_USER", "CONFIG_TOKEN"]);

  const preview = await run<{ dryRun: boolean }>("deploy_secrets", {
    ...core,
    environment: "prod",
    action: "set",
    name: "SERVICE_TOKEN",
    value: "s3cr3t-value",
  });
  assert.equal(preview.dryRun, true);
  assert.equal(calls().some((call) => call.args[0] === "secret"), false);

  const set = await run("deploy_secrets", { ...core, environment: "prod", action: "set", name: "SERVICE_TOKEN", value: "s3cr3t-value", confirm: true });
  assert.equal(JSON.stringify(set).includes("s3cr3t-value"), false);
  const secretCalls = calls().filter((call) => call.args[0] === "secret");
  assert.equal(secretCalls.length, 1);
  assert.deepEqual(secretCalls[0]?.args, ["secret", "set", "SERVICE_TOKEN", "--env", "prod", "--repo", "acme/widgets"]);
  assert.equal(secretCalls[0]?.stdin, "s3cr3t-value");
  assert.equal(calls().some((call) => call.args.some((arg) => arg.includes("s3cr3t-value"))), false);

  await run("deploy_secrets", { ...core, environment: "prod", action: "delete", name: "SERVICE_TOKEN", confirm: true });
  assert.ok(calls().some((call) => call.args.includes("DELETE") && call.args[1] === "repos/acme/widgets/environments/prod/secrets/SERVICE_TOKEN"));

  assert.match(await failure("deploy_secrets", { ...core, environment: "prod", action: "set", name: "1bad", value: "x" }), /名称不合法/);
  assert.match(
    await failure("deploy_secrets", { ...core, environment: "prod", action: "set", name: "GITHUB_TOKEN", value: "x" }),
    /保留前缀/,
  );
  assert.match(await failure("deploy_secrets", { ...core, environment: "prod" }), /参数 action 必填/);
});

test("deploy_variables：已存在则更新、不存在则新建；Environment 增删需确认", async () => {
  clearCalls();
  const list = await run<{ variables: Array<{ name: string; value: string }> }>("deploy_variables", {
    ...core,
    environment: "prod",
    action: "list",
  });
  assert.equal(list.variables[0]?.value, "registry.cn-hangzhou.aliyuncs.com");

  const updated = await run<{ outcome: string }>("deploy_variables", {
    ...core,
    environment: "prod",
    action: "set",
    name: "ALIYUN_REGISTRY",
    value: "new.example.com",
    confirm: true,
  });
  assert.equal(updated.outcome, "updated");
  const created = await run<{ outcome: string }>("deploy_variables", {
    ...core,
    environment: "prod",
    action: "set",
    name: "ALIYUN_USERNAME",
    value: "deployer",
    confirm: true,
  });
  assert.equal(created.outcome, "created");
  const patch = calls().find((call) => call.args.includes("PATCH"));
  assert.deepEqual(JSON.parse(patch?.stdin ?? "{}"), { value: "new.example.com" });

  const createPreview = await run<{ dryRun: boolean }>("deploy_environments", { ...core, action: "create", environment: "qa" });
  assert.equal(createPreview.dryRun, true);
  await run("deploy_environments", { ...core, action: "create", environment: "qa", confirm: true });
  await run("deploy_environments", { ...core, action: "delete", environment: "qa", confirm: true });
  assert.ok(calls().some((call) => call.args.includes("PUT") && call.args[1] === "repos/acme/widgets/environments/qa"));
  assert.ok(calls().some((call) => call.args.includes("DELETE") && call.args[1] === "repos/acme/widgets/environments/qa"));
  assert.match(await failure("deploy_environments", { ...core, action: "delete", environment: "  " }), /参数 environment 必须为非空字符串/);
  assert.match(await failure("deploy_runs", { ...core, workflow: {} }), /参数 workflow 必须为 workflow 的 id、名称或路径/);
});

test("deploy_config_check：按服务组的环境映射选分支，给出缺失的 secrets 与 variables", async () => {
  const check = await run<{
    branch: string;
    branchSource: string;
    missingSecrets: string[];
    missingVariables: string[];
    analysis: { found: boolean; secrets: Array<{ name: string }>; environments: unknown[] };
  }>("deploy_config_check", { ...core, environment: "staging" });
  assert.equal(check.branch, "dev-deploy-to-test");
  assert.equal(check.branchSource, "environments");
  assert.equal(check.analysis.found, true);
  assert.deepEqual(check.analysis.secrets.map((secret) => secret.name), ["ALIYUN_PASSWORD", "DEPLOY_USER", "SERVICE_TOKEN"]);
  assert.deepEqual(check.missingSecrets, ["SERVICE_TOKEN"]);
  assert.deepEqual(check.missingVariables, ["ALIYUN_USERNAME"]);

  const explicit = await run<{ branch: string; branchSource: string }>("deploy_config_check", { ...core, environment: "prod", branch: "dev" });
  assert.equal(explicit.branch, "dev");
  assert.equal(explicit.branchSource, "explicit");

  // 没有环境映射时退到解析分支（deploy.analysisBranch），再退合并链起点，最后回落仓库默认分支
  await run("update_service_group", {
    project,
    group: "无映射",
    deploy: { analysisBranch: "dev", mergeChain: ["develop", "main"] },
  });
  const configured = await run<{ branch: string; branchSource: string }>("deploy_config_check", { project, group: "无映射", environment: "prod" });
  assert.equal(configured.branch, "dev");
  assert.equal(configured.branchSource, "analysisBranch");
  await run("update_service_group", { project, group: "无映射", deploy: { mergeChain: ["develop", "main"] } });
  const chainHead = await run<{ branch: string; branchSource: string }>("deploy_config_check", { project, group: "无映射", environment: "prod" });
  assert.equal(chainHead.branch, "develop");
  assert.equal(chainHead.branchSource, "mergeChain");
  await run("update_service_group", { project, group: "无映射", deploy: {} });
  const fallback = await run<{ branch: string; branchSource: string }>("deploy_config_check", { project, group: "无映射", environment: "prod" });
  assert.equal(fallback.branch, "main");
  assert.equal(fallback.branchSource, "default");
});

test("deploy_dispatch：先解析并校验输入定义，预演不触发，确认后才发出", async () => {
  clearCalls();
  const inputs = await run<{
    workflow: { id: number; path: string };
    dispatchable: boolean;
    inputs: Array<{ name: string; required: boolean; options: string[] }>;
    analysis: { found: boolean };
  }>("deploy_workflow_inputs", { ...core, workflow: "build-docker.yml", branch: "dev" });
  assert.equal(inputs.workflow.id, 11);
  assert.equal(inputs.dispatchable, true);
  assert.deepEqual(inputs.inputs.map((input) => [input.name, input.required, input.options]), [
    ["service", true, ["api", "web"]],
    ["dry_run", false, []],
  ]);
  assert.equal(inputs.analysis.found, true);

  assert.match(await failure("deploy_dispatch", { ...core, workflow: 11, branch: "deploy" }), /缺少必填输入：service/);
  assert.match(
    await failure("deploy_dispatch", { ...core, workflow: 11, branch: "deploy", inputs: { service: "api", extra: "1" } }),
    /未定义的输入：extra/,
  );
  assert.match(
    await failure("deploy_dispatch", { ...core, workflow: "lint.yml", branch: "main", inputs: { service: "api" } }),
    /没有 workflow_dispatch 触发器/,
  );
  assert.match(await failure("deploy_dispatch", { ...core, workflow: "nope", branch: "dev" }), /未找到 workflow「nope」/);
  assert.equal(calls().some((call) => call.args.includes("POST")), false);

  const preview = await run<{ dryRun: boolean }>("deploy_dispatch", {
    ...core,
    workflow: "Build & Deploy",
    branch: "deploy",
    inputs: { service: "api" },
  });
  assert.equal(preview.dryRun, true);
  assert.equal(calls().some((call) => call.args.includes("POST")), false);

  await run("deploy_dispatch", { ...core, workflow: "Build & Deploy", branch: "deploy", inputs: { service: "api", dry_run: "true" }, confirm: true });
  const post = calls().find((call) => call.args.includes("POST"));
  assert.equal(post?.args[1], "repos/acme/widgets/actions/workflows/11/dispatches");
  assert.deepEqual(JSON.parse(post?.stdin ?? "{}"), { ref: "deploy", inputs: { service: "api", dry_run: "true" } });
});

test("deploy_runs / deploy_run / deploy_run_logs：筛选、作业明细与日志拼接", async () => {
  const runs = await run<{ runs: Array<{ id: number; conclusion: string | null }> }>("deploy_runs", {
    ...core,
    workflow: "Build & Deploy",
    limit: 5,
  });
  assert.deepEqual(runs.runs.map((run) => run.id), [101, 100]);
  assert.equal(runs.runs[0]?.conclusion, null);

  const detail = await run<{ run: { id: number } | null; jobs: Array<{ id: number; steps: unknown[] }> }>("deploy_run", {
    ...core,
    run: 101,
  });
  assert.equal(detail.run?.id, 101);
  assert.equal(detail.jobs.length, 2);
  assert.equal(detail.jobs[0]?.steps.length, 3);

  const logs = await run<{ kind: string; text: string }>("deploy_run_logs", { ...core, run: 101 });
  assert.equal(logs.kind, "text");
  assert.match(logs.text, /deploy api: connecting/);
  assert.match(logs.text, /日志不可用/);

  const single = await run<{ text: string }>("deploy_run_logs", { ...core, run: 101, jobId: 7 });
  assert.doesNotMatch(single.text, /日志不可用/);
  assert.match(await failure("deploy_run", { ...core, run: 999 }), /找不到该资源（404）/);
  assert.match(await failure("deploy_run_logs", { ...core, run: "abc" }), /参数 run 必须为整数/);
});

test("deploy_cancel_run / deploy_rerun 默认预演，确认后才发出", async () => {
  clearCalls();
  assert.equal((await run<{ dryRun: boolean }>("deploy_cancel_run", { ...core, run: 101 })).dryRun, true);
  assert.equal((await run<{ dryRun: boolean }>("deploy_rerun", { ...core, run: 100 })).dryRun, true);
  assert.equal(calls().some((call) => call.args.includes("POST")), false);
  await run("deploy_cancel_run", { ...core, run: 101, confirm: true });
  await run("deploy_rerun", { ...core, run: 100, confirm: true });
  assert.deepEqual(
    calls().filter((call) => call.args.includes("POST")).map((call) => call.args[1]),
    ["repos/acme/widgets/actions/runs/101/cancel", "repos/acme/widgets/actions/runs/100/rerun"],
  );
});

test("gh 缺失、GitHub 报错都翻译成可操作的中文提示；status 报告 gh 版本", async () => {
  assert.match(await failure("deploy_branches", { project, group: "未绑定" }), /尚未绑定 GitHub 仓库/);
  assert.match(await failure("deploy_branches", { project: "不存在", group: "核心" }), /未找到项目「不存在」/);

  process.env.RUNE_PROJECTS_GH_CMD = '"C:/no/such/rune-projects-gh-missing.exe"';
  try {
    assert.match(await failure("deploy_branches", core), /未找到 GitHub CLI（gh）.*gh auth login/s);
  } finally {
    process.env.RUNE_PROJECTS_GH_CMD = ghCommand;
  }

  const status = await run<{ githubCli: string | null }>("status");
  assert.equal(status.githubCli, "gh version 9.9.9 (fake)");
});

test("Environment 不存在时报错点明是哪个环境，而不是笼统的找不到资源", async () => {
  const environments = await run<{ environments: string[] }>("deploy_environments", { ...core, action: "list" });
  assert.deepEqual(environments.environments, ["production", "staging"]);
  assert.match(await failure("deploy_secrets", { ...core, environment: "ghost", action: "list" }), /Environment「ghost」不存在/);
  assert.match(
    await failure("deploy_variables", { ...core, environment: "ghost", action: "set", name: "A", value: "b", confirm: true }),
    /Environment「ghost」不存在/,
  );
  assert.match(await failure("deploy_config_check", { ...core, environment: "ghost" }), /Environment「ghost」不存在/);
});

test("gh 的新旧两种报错格式都翻译成「状态码 + 上游原话」，不夹带命令回显", () => {
  const modern = translateGhFailure("gh: Not Found (HTTP 404)\n");
  assert.equal(modern.status, 404);
  assert.match(modern.message, /找不到该资源（404）：Not Found。名称可能不存在/);

  const legacy = translateGhFailure("gh: HTTP 409: Merge conflict (https://api.github.com/repos/a/b/merges)\n");
  assert.equal(legacy.status, 409);
  assert.match(legacy.message, /（409）：Merge conflict$/);
  assert.doesNotMatch(legacy.message, /https?:\/\//);

  const withEcho = translateGhFailure("Command failed: gh api repos/a/b -H Accept: x\ngh: Not Found (HTTP 404)\n");
  assert.doesNotMatch(withEcho.message, /Command failed/);
  assert.equal(withEcho.status, 404);

  const network = translateGhFailure("gh: network unreachable");
  assert.equal(network.status, null);
  assert.match(network.message, /GitHub 调用失败：network unreachable$/);
});

test("部署工具都有 project / group 入参，写操作都带 confirm 且默认预演", () => {
  const deploy = tools.filter((item) => item.name.startsWith("deploy_"));
  assert.equal(deploy.length, 17);
  for (const item of deploy) {
    const properties = item.inputSchema.properties as Record<string, unknown>;
    assert.ok("project" in properties && "group" in properties, `${item.name} 应接受 project / group`);
    assert.ok(item.description.length > 10, `${item.name} 缺少描述`);
    if ("confirm" in properties) {
      assert.match(item.description, /confirm=true/, `${item.name} 应在描述里说明预演规则`);
    }
  }
  const readOnly = ["deploy_overview", "deploy_branches", "deploy_compare", "deploy_workflows", "deploy_workflow_inputs", "deploy_runs", "deploy_run", "deploy_run_logs", "deploy_config_check"];
  assert.deepEqual(
    deploy.filter((item) => "confirm" in (item.inputSchema.properties as Record<string, unknown>)).map((item) => item.name),
    deploy.map((item) => item.name).filter((name) => !readOnly.includes(name)),
  );
});
