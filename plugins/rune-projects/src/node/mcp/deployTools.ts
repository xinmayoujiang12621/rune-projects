import * as deploy from "../core/deploy.ts";
import {
  b,
  e,
  GROUP_PARAM,
  n,
  optionalBoolean,
  optionalEnum,
  optionalNumber,
  optionalString,
  optionalStringRecord,
  PROJECT_PARAM,
  requireString,
  s,
  schema,
  strMap,
  textResult,
  ToolInputError,
  type Args,
  type ToolDefinition,
} from "./args.ts";

/*
 * 部署运维（操作面）工具：围绕「服务组 ↔ GitHub 仓库」经本机 gh 操作 GitHub。
 * 写操作（合并、建分支、触发、取消、重跑、改 Environment 配置）默认只预演，confirm=true 才执行——
 * 合并到部署分支就是上生产，必须让使用者先看清将要发生什么。
 */

const CONFIRM = b("写操作默认只预演（返回将要执行的计划）；确认无误后传 true 才真正执行");
const BRANCH = s("分支名");
const RUN = n("Actions run id");
const ENVIRONMENT = s("GitHub Environment 名称，如 prod / staging");
const NAME = s("secret 或 variable 的名称（字母、数字、下划线，不能以数字开头）");
const WORKFLOW = {
  anyOf: [{ type: "string" }, { type: "integer" }],
  description: "workflow：id、名称或文件路径（可省略 .github/workflows/ 前缀）",
};
const TARGET = { project: PROJECT_PARAM, group: GROUP_PARAM };

/** workflow 引用可以是数字 id、数字串、名称或路径。 */
function workflowRef(args: Args): string | undefined {
  const value = args.workflow;
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new ToolInputError("参数 workflow 必须为 workflow 的 id、名称或路径");
}

function requireWorkflowRef(args: Args): string {
  const reference = workflowRef(args);
  if (!reference) throw new ToolInputError("参数 workflow 必须为 workflow 的 id、名称或路径");
  return reference;
}

async function targetOf(args: Args): Promise<deploy.DeployTarget> {
  return deploy.resolveDeployTarget(requireString(args, "project"), requireString(args, "group"));
}

function confirmOf(args: Args): boolean {
  return optionalBoolean(args, "confirm") ?? false;
}

function preview(action: string, target: deploy.DeployTarget, detail: Record<string, unknown>) {
  return {
    dryRun: true,
    action,
    repo: `${target.owner}/${target.name}`,
    ...detail,
    next: "以上只是预演；确认无误后带 confirm=true 重新调用才会执行",
  };
}

export const deployTools: ToolDefinition[] = [
  {
    name: "deploy_overview",
    description:
      "服务组所绑 GitHub 仓库的部署总览：仓库信息、分支、workflow、最近运行、Environment 列表，以及服务组上的合并链与环境→分支映射。做部署相关操作前先调用。",
    inputSchema: schema(TARGET, ["project", "group"]),
    handler: async (args) => deploy.deployOverview(await targetOf(args)),
  },
  {
    name: "deploy_branches",
    description: "列出仓库分支（最多 100 条）：名称、提交 sha、是否受保护。",
    inputSchema: schema(TARGET, ["project", "group"]),
    handler: async (args) => {
      const target = await targetOf(args);
      return { repo: `${target.owner}/${target.name}`, branches: await deploy.listBranches(target) };
    },
  },
  {
    name: "deploy_compare",
    description:
      "对比两个分支：head 相对 base 领先 / 落后多少提交，以及领先的提交列表。合并前用它看清会带上线什么。",
    inputSchema: schema({ ...TARGET, base: BRANCH, head: BRANCH }, ["project", "group", "base", "head"]),
    handler: async (args) => deploy.compareBranches(await targetOf(args), requireString(args, "base"), requireString(args, "head")),
  },
  {
    name: "deploy_merge",
    description:
      "把 head 合并到 base：能快进就快进，否则生成合并提交。真实操作，可能直接触发生产部署：默认只预演并返回计划，确认后传 confirm=true。",
    inputSchema: schema(
      {
        ...TARGET,
        base: s("目标分支（被合并入的一方，通常是部署分支）"),
        head: s("来源分支（通常是开发分支）"),
        message: s("合并提交说明；缺省 Merge <head> into <base>"),
        syncHead: b("生成合并提交后，是否把 head 快进到 base，让开发分支带上这次合并"),
        confirm: CONFIRM,
      },
      ["project", "group", "base", "head"],
    ),
    handler: async (args) =>
      deploy.mergeBranches(await targetOf(args), requireString(args, "base"), requireString(args, "head"), {
        execute: confirmOf(args),
        message: optionalString(args, "message"),
        syncHead: optionalBoolean(args, "syncHead") ?? false,
      }),
  },
  {
    name: "deploy_create_branch",
    description: "基于现有分支创建新分支。默认只预演，确认后传 confirm=true。",
    inputSchema: schema(
      { ...TARGET, branch: s("新分支名"), from: BRANCH, confirm: CONFIRM },
      ["project", "group", "branch", "from"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const branch = deploy.requireBranchName(requireString(args, "branch"));
      const from = requireString(args, "from");
      if (!confirmOf(args)) return preview("create-branch", target, { branch, from });
      return { dryRun: false, branch: await deploy.createBranch(target, branch, from) };
    },
  },
  {
    name: "deploy_workflows",
    description: "列出仓库的 workflow：id、名称、文件路径、状态。",
    inputSchema: schema(TARGET, ["project", "group"]),
    handler: async (args) => {
      const target = await targetOf(args);
      return { repo: `${target.owner}/${target.name}`, workflows: await deploy.listWorkflows(target) };
    },
  },
  {
    name: "deploy_workflow_inputs",
    description:
      "读取某分支上 workflow 的手动触发输入定义（名称、是否必填、类型、选项、默认值），并附该文件引用的 secrets / vars 与分支→环境映射。",
    inputSchema: schema({ ...TARGET, workflow: WORKFLOW, branch: BRANCH }, ["project", "group", "workflow", "branch"]),
    handler: async (args) => {
      const target = await targetOf(args);
      const branch = requireString(args, "branch");
      const workflow = await deploy.resolveWorkflow(target, requireWorkflowRef(args));
      const [definition, analysis] = await Promise.all([
        deploy.readDispatchInputs(target, workflow, branch),
        deploy.analyzeWorkflow(target, workflow.path, branch),
      ]);
      return { repo: `${target.owner}/${target.name}`, workflow, branch, ...definition, analysis };
    },
  },
  {
    name: "deploy_dispatch",
    description:
      "手动触发 workflow（workflow_dispatch）。真实操作，会启动构建部署：默认只预演（解析并校验输入定义），确认后传 confirm=true。",
    inputSchema: schema(
      {
        ...TARGET,
        workflow: WORKFLOW,
        branch: BRANCH,
        inputs: strMap("workflow_dispatch 的输入，键值对"),
        confirm: CONFIRM,
      },
      ["project", "group", "workflow", "branch"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const branch = requireString(args, "branch");
      const workflow = await deploy.resolveWorkflow(target, requireWorkflowRef(args));
      const inputs = optionalStringRecord(args, "inputs") ?? {};
      const definition = await deploy.readDispatchInputs(target, workflow, branch);
      deploy.validateDispatchInputs(workflow.name, branch, inputs, definition);
      if (!confirmOf(args)) return preview("dispatch", target, { workflow, branch, inputs, definition });
      await deploy.dispatchWorkflow(target, workflow, branch, inputs, definition);
      return { dryRun: false, dispatched: { workflow, branch, inputs } };
    },
  },
  {
    name: "deploy_runs",
    description: "列出 Actions 运行记录（按时间倒序）：状态、结论、分支、提交、触发方式。",
    inputSchema: schema(
      {
        ...TARGET,
        branch: BRANCH,
        workflow: WORKFLOW,
        status: s("按状态筛选：queued / in_progress / completed / waiting / requested / pending"),
        limit: n("条数 1-100，默认 10"),
      },
      ["project", "group"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const workflowArg = workflowRef(args);
      const workflow = workflowArg ? await deploy.resolveWorkflow(target, workflowArg) : undefined;
      const runs = await deploy.listRuns(target, {
        branch: optionalString(args, "branch"),
        workflowId: workflow?.id,
        status: optionalString(args, "status"),
        limit: optionalNumber(args, "limit", 1, 100),
      });
      return { repo: `${target.owner}/${target.name}`, runs };
    },
  },
  {
    name: "deploy_run",
    description: "查看一次运行：所属 workflow、状态，以及各 job 与步骤的执行情况。",
    inputSchema: schema({ ...TARGET, run: RUN }, ["project", "group", "run"]),
    handler: async (args) => {
      const target = await targetOf(args);
      const runId = requireNumber(args, "run");
      const jobs = await deploy.listRunJobs(target, runId);
      const run = (await deploy.listRuns(target, { limit: 100 })).find((item) => item.id === runId) ?? null;
      return { repo: `${target.owner}/${target.name}`, run, jobs };
    },
  },
  {
    name: "deploy_run_logs",
    description: "读取运行日志：传 jobId 只看某个 job，否则拼接该次运行的全部 job 日志（过长时只保留末尾）。",
    inputSchema: schema({ ...TARGET, run: RUN, jobId: n("job id；缺省取全部 job") }, ["project", "group", "run"]),
    handler: async (args) => {
      const target = await targetOf(args);
      const text = await deploy.readRunLogs(target, requireNumber(args, "run"), optionalNumber(args, "jobId", 1, Number.MAX_SAFE_INTEGER) ?? null);
      return textResult(text.length > 0 ? text : "（没有取到日志）");
    },
  },
  {
    name: "deploy_cancel_run",
    description: "取消一次进行中的运行。真实操作：默认只预演，确认后传 confirm=true。",
    inputSchema: schema({ ...TARGET, run: RUN, confirm: CONFIRM }, ["project", "group", "run"]),
    handler: async (args) => {
      const target = await targetOf(args);
      const run = requireNumber(args, "run");
      if (!confirmOf(args)) return preview("cancel-run", target, { run });
      await deploy.cancelRun(target, run);
      return { dryRun: false, cancelled: run };
    },
  },
  {
    name: "deploy_rerun",
    description: "重新运行一次已结束的运行。真实操作，会重新执行构建部署：默认只预演，确认后传 confirm=true。",
    inputSchema: schema({ ...TARGET, run: RUN, confirm: CONFIRM }, ["project", "group", "run"]),
    handler: async (args) => {
      const target = await targetOf(args);
      const run = requireNumber(args, "run");
      if (!confirmOf(args)) return preview("rerun", target, { run });
      await deploy.rerunRun(target, run);
      return { dryRun: false, rerun: run };
    },
  },
  {
    name: "deploy_environments",
    description:
      "GitHub Environment 管理：list 列出名称；create 新建；delete 删除（连同其下全部 secrets 与 variables）。写操作默认只预演，确认后传 confirm=true。",
    inputSchema: schema(
      {
        ...TARGET,
        action: e("操作类型", ["list", "create", "delete"]),
        environment: ENVIRONMENT,
        confirm: CONFIRM,
      },
      ["project", "group", "action"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const action = requireEnum(args, "action", ["list", "create", "delete"]);
      if (action === "list") {
        return { repo: `${target.owner}/${target.name}`, environments: await deploy.listEnvironments(target) };
      }
      const environment = deploy.requireEnvironmentName(requireString(args, "environment"));
      if (!confirmOf(args)) return preview(`${action}-environment`, target, { environment });
      if (action === "create") await deploy.createEnvironment(target, environment);
      else await deploy.deleteEnvironment(target, environment);
      return { dryRun: false, action, environment, environments: await deploy.listEnvironments(target) };
    },
  },
  {
    name: "deploy_secrets",
    description:
      "Environment 的 secret 管理：list 只返回名称（GitHub 不回显值）；set 写入（值只经 stdin 交给 gh 加密，不出现在任何输出里）；delete 删除。写操作默认只预演，确认后传 confirm=true。",
    inputSchema: schema(
      {
        ...TARGET,
        environment: ENVIRONMENT,
        action: e("操作类型", ["list", "set", "delete"]),
        name: NAME,
        value: s("secret 值（仅 set 用；不会回显）"),
        confirm: CONFIRM,
      },
      ["project", "group", "environment", "action"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const environment = deploy.requireEnvironmentName(requireString(args, "environment"));
      const action = requireEnum(args, "action", ["list", "set", "delete"]);
      if (action === "list") {
        return { repo: `${target.owner}/${target.name}`, environment, secrets: await deploy.listSecrets(target, environment) };
      }
      const name = deploy.requireSecretName(requireString(args, "name"));
      if (!confirmOf(args)) return preview(`${action}-secret`, target, { environment, name });
      if (action === "set") {
        await deploy.setSecret(target, environment, name, requireString(args, "value"));
      } else {
        await deploy.deleteSecret(target, environment, name);
      }
      return { dryRun: false, action, environment, name, secrets: await deploy.listSecrets(target, environment) };
    },
  },
  {
    name: "deploy_variables",
    description:
      "Environment 的 variable 管理：list 列出名称与值；set 新建或更新；delete 删除。写操作默认只预演，确认后传 confirm=true。",
    inputSchema: schema(
      {
        ...TARGET,
        environment: ENVIRONMENT,
        action: e("操作类型", ["list", "set", "delete"]),
        name: NAME,
        value: s("变量值（仅 set 用）"),
        confirm: CONFIRM,
      },
      ["project", "group", "environment", "action"],
    ),
    handler: async (args) => {
      const target = await targetOf(args);
      const environment = deploy.requireEnvironmentName(requireString(args, "environment"));
      const action = requireEnum(args, "action", ["list", "set", "delete"]);
      if (action === "list") {
        return { repo: `${target.owner}/${target.name}`, environment, variables: await deploy.listVariables(target, environment) };
      }
      const name = deploy.requireSecretName(requireString(args, "name"));
      if (!confirmOf(args)) return preview(`${action}-variable`, target, { environment, name });
      let outcome: string | undefined;
      if (action === "set") {
        outcome = await deploy.setVariable(target, environment, name, requireString(args, "value"));
      } else {
        await deploy.deleteVariable(target, environment, name);
      }
      return { dryRun: false, action, outcome, environment, name, variables: await deploy.listVariables(target, environment) };
    },
  },
  {
    name: "deploy_config_check",
    description:
      "配置清单检查：解析部署 workflow（服务组 deploy.workflowFile，缺省 .github/workflows/build-docker.yml）引用的 secrets / vars，与指定 Environment 现有配置求差，给出缺失项。解析分支：传入 branch > 服务组上该环境的分支 > 服务组 deploy.analysisBranch > 合并链起点 > 仓库默认分支。",
    inputSchema: schema({ ...TARGET, environment: ENVIRONMENT, branch: s("解析 workflow 用的分支；缺省按服务组配置推导，再不行用仓库默认分支") }, ["project", "group", "environment"]),
    handler: async (args) =>
      deploy.checkConfig(await targetOf(args), deploy.requireEnvironmentName(requireString(args, "environment")), optionalString(args, "branch")),
  },
];

function requireNumber(args: Args, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new ToolInputError(`参数 ${key} 必须为整数`);
  }
  return value;
}

function requireEnum<T extends string>(args: Args, key: string, values: readonly T[]): T {
  const value = optionalEnum(args, key, values);
  if (value === undefined) throw new ToolInputError(`参数 ${key} 必填，取值：${values.join(" / ")}`);
  return value;
}
