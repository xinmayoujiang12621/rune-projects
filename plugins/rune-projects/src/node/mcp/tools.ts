import { existsSync } from "node:fs";
import { ghVersion } from "../core/deploy.ts";
import {
  LEGACY_PHASES,
  normalizePhase,
  phaseLabel,
  PROJECT_PHASES,
} from "../core/phases.ts";
import { resolveProject, resolveService, resolveServiceAnywhere, resolveServiceGroup } from "../core/lookup.ts";
import { launchOwner } from "../core/launchBridge.ts";
import { dataDir, databasePath, distDir, runtimeDir, serviceLogDir } from "../core/paths.ts";
import * as projectStore from "../core/projects.ts";
import { evaluateRuntimeRecord, loadServiceRuntimeStore } from "../core/runtimeStore.ts";
import * as serviceStore from "../core/services.ts";
import type {
  DeployConfig,
  GroupEnvironment,
  Microservice,
  MicroserviceInput,
  PhaseRecord,
  Project,
  ServiceGroupInput,
  Todo,
} from "../core/types.ts";
import {
  b,
  e,
  type Args,
  GROUP_PARAM,
  n,
  optionalBoolean,
  optionalEnum,
  optionalNumber,
  optionalNullableString,
  optionalObjectArray,
  optionalString,
  optionalStringArray,
  optionalStringRecord,
  PROJECT_PARAM,
  requireString,
  s,
  schema,
  SERVICE_PARAM,
  serviceFieldSchema,
  strArray,
  textResult,
  ToolInputError,
  type ToolDefinition,
} from "./args.ts";
import { deployTools } from "./deployTools.ts";

const REDACTED = "<redacted>";

/* ---------------- 视图映射 ---------------- */

function projectView(project: Project) {
  return { ...project, phaseName: phaseLabel(project.phase) };
}

function phaseView(record: PhaseRecord) {
  return { ...record, phaseName: normalizePhase(record.phase) };
}

/** env 里常存 token/密钥：默认打码，避免随列表结果进入对话上下文。 */
function serviceView(service: Microservice, includeEnvValues: boolean): Microservice {
  if (includeEnvValues) return service;
  return {
    ...service,
    env: Object.fromEntries(Object.keys(service.env ?? {}).map((key) => [key, REDACTED])),
  };
}

/* ---------------- 入参装配 ---------------- */

async function resolveDependsOn(projectId: string, entries: string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const entry of entries) {
    resolved.push((await resolveService(projectId, entry)).id);
  }
  return resolved;
}

function buildServiceInput(args: Args, fallbackName?: string): MicroserviceInput {
  const name = optionalString(args, "name") ?? fallbackName;
  if (!name) throw new Error("参数 name 必填");
  const input: MicroserviceInput = { name };
  const set = (key: keyof MicroserviceInput, value: unknown): void => {
    if (value !== undefined) Object.assign(input, { [key]: value });
  };
  set("description", optionalString(args, "description"));
  set("repoUrl", optionalString(args, "repoUrl"));
  set("localPath", optionalString(args, "localPath"));
  set("branch", optionalString(args, "branch"));
  set("port", optionalNumber(args, "port", 0, 65535));
  set("startCommand", optionalString(args, "startCommand"));
  set("venvPath", optionalString(args, "venvPath"));
  set("entryPoint", optionalString(args, "entryPoint"));
  set("serviceType", optionalEnum(args, "serviceType", ["fastapi", "react", "custom", "desktop"]));
  set("shell", optionalEnum(args, "shell", ["cmd", "powershell"]));
  set("host", optionalString(args, "host"));
  set("healthCheckPath", optionalString(args, "healthCheckPath"));
  set("env", optionalStringRecord(args, "env"));
  set("techStack", optionalStringArray(args, "techStack"));
  set("notes", optionalString(args, "notes"));
  set("sortOrder", optionalNumber(args, "sortOrder", 0, 1_000_000));
  return input;
}

function buildEnvironments(args: Args): GroupEnvironment[] | undefined {
  const items = optionalObjectArray(args, "environments");
  if (!items) return undefined;
  return items.map((item, index): GroupEnvironment => {
    const name = optionalString(item, "name")?.trim();
    const branch = optionalString(item, "branch")?.trim();
    if (!name || !branch) throw new ToolInputError(`参数 environments 第 ${index + 1} 项的 name 与 branch 必填`);
    const domain = optionalString(item, "domain")?.trim();
    return domain ? { name, branch, domain } : { name, branch };
  });
}

function buildDeployConfig(args: Args): DeployConfig | undefined {
  const value = args.deploy;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new ToolInputError("参数 deploy 必须为对象");
  const source = value as Args;
  const config: DeployConfig = {};
  const workflowFile = optionalString(source, "workflowFile")?.trim();
  if (workflowFile) config.workflowFile = workflowFile;
  const analysisBranch = optionalString(source, "analysisBranch")?.trim();
  if (analysisBranch) config.analysisBranch = analysisBranch;
  const mergeChain = optionalStringArray(source, "mergeChain")
    ?.map((branch) => branch.trim())
    .filter((branch) => branch.length > 0);
  if (mergeChain) config.mergeChain = mergeChain;
  return config;
}

function buildGroupInput(args: Args, fallbackName?: string): ServiceGroupInput {
  const name = optionalString(args, "name") ?? fallbackName;
  if (!name) throw new Error("参数 name 必填");
  const input: ServiceGroupInput = { name };
  const set = (key: keyof ServiceGroupInput, value: unknown): void => {
    if (value !== undefined) Object.assign(input, { [key]: value });
  };
  set("englishName", optionalString(args, "englishName"));
  set("description", optionalString(args, "description"));
  set("localPath", optionalString(args, "localPath"));
  set("repoUrl", optionalString(args, "repoUrl"));
  set("color", optionalNullableString(args, "color"));
  set("icon", optionalNullableString(args, "icon"));
  set("sortOrder", optionalNumber(args, "sortOrder", 0, 1_000_000));
  set("environments", buildEnvironments(args));
  set("deploy", buildDeployConfig(args));
  return input;
}

const groupFieldSchema = {
  name: s("服务组名称"),
  englishName: s("英文代号"),
  description: s("描述"),
  localPath: s("服务组本地根目录"),
  repoUrl: s("仓库地址。做部署运维时填 GitHub 仓库：owner/repo 或 GitHub 链接"),
  color: s("颜色标识"),
  icon: s("图标标识"),
  sortOrder: n("排序序号"),
  environments: {
    type: "array",
    description: "环境→分支映射；传入即整体替换",
    items: {
      type: "object",
      properties: {
        name: s("环境名，如 prod / staging"),
        branch: s("该环境对应的部署分支"),
        domain: s("域名"),
      },
      required: ["name", "branch"],
    },
  },
  deploy: {
    type: "object",
    description: "部署运维配置；传入即整体替换，传 {} 清空",
    properties: {
      workflowFile: s("部署 workflow 文件路径；缺省 .github/workflows/build-docker.yml"),
      analysisBranch: s("检查配置解析 workflow 用的分支；缺省按环境映射/合并链/仓库默认分支推导"),
      mergeChain: strArray('合并链，从开发分支到部署分支，如 ["dev", "dev-deploy-to-test", "deploy"]'),
    },
  },
};

/* ---------------- 工具表 ---------------- */

export const tools: ToolDefinition[] = [
  {
    name: "status",
    description: "插件自检：数据目录、监督进程脚本是否就位、项目/服务/运行中数量。排障或确认环境时先调用。",
    inputSchema: schema({}),
    handler: async () => {
      const projects = await projectStore.listProjects();
      const counts = await Promise.all(projects.map((project) => serviceStore.listMicroservices(project.id)));
      const running = Object.values(loadServiceRuntimeStore()).filter(
        (record) => evaluateRuntimeRecord(record) === "running",
      ).length;
      const supervisorScript = serviceStore.supervisorScriptPath();
      return {
        ok: true,
        node: process.version,
        platform: process.platform,
        pid: process.pid,
        launcher: launchOwner(),
        supervisorScript,
        supervisorReady: existsSync(supervisorScript),
        githubCli: await ghVersion(),
        data: {
          dataDir: dataDir(),
          database: databasePath(),
          runtimeDir: runtimeDir(),
          serviceLogDir: serviceLogDir(),
        },
        distDir: distDir(),
        counts: { projects: projects.length, services: counts.reduce((sum, list) => sum + list.length, 0), running },
      };
    },
  },
  {
    name: "list_projects",
    description: "列出全部项目（含阶段、待办统计、工作目录）。",
    inputSchema: schema({}),
    handler: async () => ({
      projects: (await projectStore.listProjects()).map(projectView),
    }),
  },
  {
    name: "create_project",
    description: "新建项目并返回其 id（同时补齐阶段记录）。真实写入本地数据库，确认后再调用。",
    inputSchema: schema(
      {
        name: s("项目名称"),
        code: s("项目代号：字母、数字、连字符，需唯一"),
        description: s("项目描述"),
        category: e("分类", ["work", "life"]),
        color: s("主题色，如 #6366f1"),
        phaseLabel: s("期数标签，如 一期"),
      },
      ["name"],
    ),
    handler: async (args) => ({
      project: projectView(
        await projectStore.createProject({
          name: requireString(args, "name"),
          code: optionalString(args, "code"),
          description: optionalString(args, "description"),
          category: optionalEnum(args, "category", ["work", "life"]),
          color: optionalString(args, "color"),
          phaseLabel: optionalString(args, "phaseLabel"),
        }),
      ),
    }),
  },
  {
    name: "update_project",
    description: "更新项目信息（仅覆盖传入的字段）。phase 只接受 4 段归并值；要走阶段流转请用 transition_phase。",
    inputSchema: schema(
      {
        project: PROJECT_PARAM,
        name: s("项目名称"),
        code: s("项目代号；传空串清除"),
        description: s("项目描述"),
        category: e("分类", ["work", "life"]),
        color: s("主题色"),
        phaseLabel: s("期数标签"),
        rootPath: s("项目工作目录（绝对路径）"),
        phase: e("阶段", PROJECT_PHASES),
      },
      ["project"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const rootPath = optionalString(args, "rootPath");
      await projectStore.updateProject(project.id, {
        name: optionalString(args, "name"),
        code: optionalNullableString(args, "code"),
        description: optionalString(args, "description"),
        category: optionalEnum(args, "category", ["work", "life"]),
        color: optionalString(args, "color"),
        phaseLabel: optionalString(args, "phaseLabel"),
        rootPath,
        phase: optionalEnum(args, "phase", PROJECT_PHASES),
      });
      return { project: projectView((await projectStore.listProjects()).find((item) => item.id === project.id)!) };
    },
  },
  {
    name: "delete_project",
    description: "软删除项目（标记 deleted，服务定义与数据文件保留，运行中的服务不会停止）。真实操作，确认后再调用。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      await projectStore.deleteProject(project.id);
      return { deleted: projectView(project) };
    },
  },
  {
    name: "project_workspace_path",
    description: "获取项目工作目录（即项目 rootPath）；未设置时报错，可先用 update_project 设置。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      return { project: projectView(project), path: await projectStore.getProjectWorkspacePath(project.id) };
    },
  },
  {
    name: "list_phase_records",
    description: "列出项目各阶段记录（旧 9 阶段存储，按 4 段归并展示）。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      return { records: (await projectStore.listPhaseRecords(project.id)).map(phaseView) };
    },
  },
  {
    name: "transition_phase",
    description: "切换项目阶段：当前阶段置为 completed，目标阶段置为 active。真实操作，确认后再调用。",
    inputSchema: schema({ project: PROJECT_PARAM, phase: e("目标阶段", PROJECT_PHASES) }, ["project", "phase"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const phase = optionalEnum(args, "phase", PROJECT_PHASES);
      if (!phase) throw new Error("参数 phase 必填");
      await projectStore.transitionToPhase(project.id, phase);
      return { project: project.name, phase, records: (await projectStore.listPhaseRecords(project.id)).map(phaseView) };
    },
  },
  {
    name: "update_phase_record",
    description: "更新某个阶段记录的备注或元数据（JSON 字符串）。",
    inputSchema: schema(
      { project: PROJECT_PARAM, phase: e("阶段键", LEGACY_PHASES), notes: s("备注"), metadata: s("元数据（JSON 字符串）") },
      ["project", "phase"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const phase = optionalEnum(args, "phase", LEGACY_PHASES);
      if (!phase) throw new Error("参数 phase 必填");
      await projectStore.updatePhaseRecord(project.id, phase, {
        notes: optionalString(args, "notes"),
        metadata: optionalString(args, "metadata"),
      });
      return { records: (await projectStore.listPhaseRecords(project.id)).map(phaseView) };
    },
  },
  {
    name: "list_todos",
    description: "列出项目待办。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      return { todos: await projectStore.listTodos(project.id) };
    },
  },
  {
    name: "create_todo",
    description: "新建项目待办，返回其 id。",
    inputSchema: schema(
      {
        project: PROJECT_PARAM,
        title: s("标题"),
        description: s("描述"),
        solution: s("解决方案"),
        priority: e("优先级", ["high", "medium", "low"]),
        dueDate: s("截止日期 YYYY-MM-DD"),
      },
      ["project", "title"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const todo: Todo = await projectStore.createTodo(project.id, {
        title: requireString(args, "title"),
        description: optionalString(args, "description"),
        solution: optionalString(args, "solution"),
        priority: optionalEnum(args, "priority", ["high", "medium", "low"]),
        dueDate: optionalString(args, "dueDate"),
      });
      return { todo };
    },
  },
  {
    name: "update_todo",
    description: "更新待办（仅覆盖传入的字段）；status 设为 done 时自动记录完成时间。",
    inputSchema: schema(
      {
        todoId: s("待办 id（来自 list_todos）"),
        title: s("标题"),
        description: s("描述"),
        solution: s("解决方案"),
        priority: e("优先级", ["high", "medium", "low"]),
        dueDate: s("截止日期 YYYY-MM-DD"),
        status: e("状态", ["pending", "in_progress", "done"]),
      },
      ["todoId"],
    ),
    handler: async (args) => {
      const todoId = requireString(args, "todoId");
      await projectStore.updateTodo(todoId, {
        title: optionalString(args, "title"),
        description: optionalString(args, "description"),
        solution: optionalString(args, "solution"),
        priority: optionalEnum(args, "priority", ["high", "medium", "low"]),
        dueDate: optionalString(args, "dueDate"),
        status: optionalEnum(args, "status", ["pending", "in_progress", "done"]),
      });
      return { ok: true, todoId };
    },
  },
  {
    name: "delete_todo",
    description: "删除待办。真实操作，确认后再调用。",
    inputSchema: schema({ todoId: s("待办 id") }, ["todoId"]),
    handler: async (args) => {
      const todoId = requireString(args, "todoId");
      await projectStore.deleteTodo(todoId);
      return { ok: true, todoId };
    },
  },
  {
    name: "list_services",
    description:
      "列出项目下已登记的微服务定义。env 的值默认打码（里面常存密钥）；需要读真实值（例如要合并修改 env）时传 includeEnvValues=true。",
    inputSchema: schema({
      project: PROJECT_PARAM,
      includeEnvValues: b("是否返回 env 真实值，默认 false"),
    }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const include = optionalBoolean(args, "includeEnvValues") ?? false;
      const services = await serviceStore.listMicroservices(project.id);
      return { project: project.name, services: services.map((service) => serviceView(service, include)) };
    },
  },
  {
    name: "register_service",
    description:
      "在项目下登记微服务定义（仅登记配置，不启动；登记后用 start_service 启动）。不确定启动命令/端口时可先用 detect_project 或 scan_directory 探测。真实操作，确认后再调用。",
    inputSchema: schema(
      { project: PROJECT_PARAM, ...serviceFieldSchema() },
      ["project", "name"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const input = buildServiceInput(args);
      if (input.dependsOn) input.dependsOn = await resolveDependsOn(project.id, input.dependsOn);
      const service = await serviceStore.createMicroservice(project.id, input);
      return { service: serviceView(service, false) };
    },
  },
  {
    name: "update_service",
    description:
      "更新微服务定义（仅覆盖传入的字段，name 可省略）。注意 env 是整体覆盖。真实操作，确认后再调用。",
    inputSchema: schema({ project: PROJECT_PARAM, service: SERVICE_PARAM, ...serviceFieldSchema() }, ["project", "service"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const existing = await resolveService(project.id, requireString(args, "service"));
      const input = buildServiceInput(args, existing.name);
      if (input.dependsOn) input.dependsOn = await resolveDependsOn(project.id, input.dependsOn);
      const service = await serviceStore.updateMicroservice(project.id, existing.id, input);
      return { service: serviceView(service, false) };
    },
  },
  {
    name: "delete_service",
    description: "删除微服务定义（会先停止它、从所属服务组移除、清掉日志）。真实操作，确认后再调用。",
    inputSchema: schema({ project: PROJECT_PARAM, service: SERVICE_PARAM }, ["project", "service"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const service = await resolveService(project.id, requireString(args, "service"));
      await serviceStore.deleteMicroservice(project.id, service.id);
      return { deleted: serviceView(service, false) };
    },
  },
  {
    name: "import_services",
    description: "批量登记微服务（适合配合 scan_directory 的结果一次性导入）；同名默认跳过。",
    inputSchema: schema(
      {
        project: PROJECT_PARAM,
        services: {
          type: "array",
          description: "微服务定义数组，字段同 register_service",
          items: schema(serviceFieldSchema(), ["name"]),
        },
        skipDuplicates: b("同名是否跳过，默认 true"),
      },
      ["project", "services"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const items = optionalObjectArray(args, "services");
      if (!items) throw new Error("参数 services 必填");
      const inputs: MicroserviceInput[] = [];
      for (const item of items) {
        const input = buildServiceInput(item);
        if (input.dependsOn) input.dependsOn = await resolveDependsOn(project.id, input.dependsOn);
        inputs.push(input);
      }
      return {
        result: await serviceStore.importBatch(project.id, inputs, optionalBoolean(args, "skipDuplicates")),
      };
    },
  },
  {
    name: "start_service",
    description:
      "启动微服务（自动先按依赖拓扑拉起 dependsOn）。服务由脱离会话的监督进程托管：ZCode 桌面端在运行时经扩展宿主拉起，可跨会话持久运行，任务结束后不会自动停止，用完请 stop_service；纯 CLI 会话（桌面端未运行）启动的服务随会话结束被回收。端口被占时默认接管（force=true，会结束占用端口的进程）。",
    inputSchema: schema({
      project: PROJECT_PARAM,
      service: SERVICE_PARAM,
      force: b("端口被占用时是否结束占用进程后启动，默认 true"),
    }, ["project", "service"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const service = await resolveService(project.id, requireString(args, "service"));
      const force = optionalBoolean(args, "force") ?? true;
      const started = await serviceStore.startMicroservice(project.id, service.id, force);
      return { started, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  {
    name: "stop_service",
    description: "停止微服务（结束整棵进程树）。service 可只填名称，插件会在全部项目中定位。",
    inputSchema: schema({ service: SERVICE_PARAM, project: s("项目 id 或名称；服务名跨项目重名时必填") }, ["service"]),
    handler: async (args) => {
      const target = await resolveServiceTarget(args);
      await serviceStore.stopMicroservice(target.service.id);
      return { stopped: target.service.name, statuses: await serviceStore.getStatuses(target.project.id) };
    },
  },
  {
    name: "restart_service",
    description: "重启微服务（停止 → 等端口释放 → 启动）。",
    inputSchema: schema({ project: PROJECT_PARAM, service: SERVICE_PARAM }, ["project", "service"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const service = await resolveService(project.id, requireString(args, "service"));
      const started = await serviceStore.restartMicroservice(project.id, service.id);
      return { started, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  {
    name: "start_all_services",
    description: "启动项目下全部服务（按依赖拓扑排序，已在运行的跳过）。",
    inputSchema: schema({
      project: PROJECT_PARAM,
      force: b("端口被占用时是否结束占用进程后启动，默认 false"),
    }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const result = await serviceStore.startAllServices(project.id, optionalBoolean(args, "force") ?? false);
      return { ...result, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  {
    name: "stop_all_services",
    description: "停止全部运行中的服务；给出 project 时只停该项目。真实操作，确认后再调用。",
    inputSchema: schema({ project: PROJECT_PARAM }),
    handler: async (args) => {
      const projectArg = optionalString(args, "project");
      const project = projectArg ? await resolveProject(projectArg) : undefined;
      const targets = await serviceStore.stopAllServices(project?.id);
      return { stopped: targets.map((record) => ({ serviceId: record.serviceId, projectId: record.projectId })) };
    },
  },
  {
    name: "service_statuses",
    description: "查询项目各服务的实时状态（运行/停止、pid、健康检查、外部端口占用、托管方）。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const statuses = await serviceStore.getStatuses(project.id);
      return {
        project: project.name,
        running: statuses.filter((status) => status.status === "running").length,
        total: statuses.length,
        statuses,
      };
    },
  },
  {
    name: "service_logs",
    description: "读取服务最近日志（默认末尾 100 行，每行带时间戳）。外部进程启动的服务日志可能不在本插件，会如实提示。",
    inputSchema: schema({
      service: SERVICE_PARAM,
      project: s("项目 id 或名称；服务名跨项目重名时必填"),
      lines: n("读取行数，默认 100，上限 4000"),
    }, ["service"]),
    handler: async (args) => {
      const target = await resolveServiceTarget(args);
      const lines = Math.min(optionalNumber(args, "lines", 1, 4000) ?? 100, 4000);
      const record = loadServiceRuntimeStore()[target.service.id];
      const owner = serviceStore.serviceOwner(record);
      const log = await serviceStore.readRecentLogs(target.service.id, lines);
      const notes: string[] = [];
      if (!log) {
        notes.push(
          owner === "external"
            ? "该服务由外部进程托管，日志不在本插件。"
            : "暂无日志：该服务尚未由本插件启动过。",
        );
      }
      const header = `# ${target.service.name} 最近 ${lines} 行日志`;
      return textResult([header, ...notes.map((note) => `> ${note}`), log].filter(Boolean).join("\n"));
    },
  },
  {
    name: "clear_service_logs",
    description: "清空某服务的日志文件。",
    inputSchema: schema({ service: SERVICE_PARAM, project: s("项目 id 或名称") }, ["service"]),
    handler: async (args) => {
      const target = await resolveServiceTarget(args);
      await serviceStore.clearLogs(target.service.id);
      return { cleared: target.service.name };
    },
  },
  {
    name: "detect_project",
    description: "探测单个目录的项目类型，给出建议的服务类型、名称、端口、启动命令、venv 与入口。",
    inputSchema: schema({ path: s("目录绝对路径") }, ["path"]),
    handler: async (args) => ({ detected: await serviceStore.detectProjectAt(requireString(args, "path")) }),
  },
  {
    name: "scan_directory",
    description: "递归扫描目录，找出可登记为微服务的子项目（默认深度 4，上限 6）。",
    inputSchema: schema({ rootPath: s("根目录绝对路径"), maxDepth: n("扫描深度 1-6") }, ["rootPath"]),
    handler: async (args) => ({
      candidates: await serviceStore.scanDirectoryForProjects(
        requireString(args, "rootPath"),
        optionalNumber(args, "maxDepth", 1, 6),
      ),
    }),
  },
  {
    name: "list_service_groups",
    description: "列出项目下的服务组。",
    inputSchema: schema({ project: PROJECT_PARAM }, ["project"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      return { groups: await serviceStore.listServiceGroups(project.id) };
    },
  },
  {
    name: "create_service_group",
    description: "新建服务组；serviceIds 可填服务 id 或名称。真实操作，确认后再调用。",
    inputSchema: schema(
      {
        project: PROJECT_PARAM,
        ...groupFieldSchema,
        serviceIds: strArray("组内服务 id 或名称"),
      },
      ["project", "name"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const serviceIds = optionalStringArray(args, "serviceIds");
      const group = await serviceStore.createServiceGroup(project.id, {
        ...buildGroupInput(args),
        ...(serviceIds ? { serviceIds: await resolveDependsOn(project.id, serviceIds) } : {}),
      });
      return { group };
    },
  },
  {
    name: "update_service_group",
    description: "更新服务组（仅覆盖传入的字段）。",
    inputSchema: schema(
      {
        project: PROJECT_PARAM,
        group: GROUP_PARAM,
        ...groupFieldSchema,
        serviceIds: strArray("组内服务 id 或名称；传入即整体替换成员"),
      },
      ["project", "group"],
    ),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const group = await resolveServiceGroup(project.id, requireString(args, "group"));
      const serviceIds = optionalStringArray(args, "serviceIds");
      const updated = await serviceStore.updateServiceGroup(project.id, group.id, {
        ...buildGroupInput(args, group.name),
        ...(serviceIds ? { serviceIds: await resolveDependsOn(project.id, serviceIds) } : {}),
      });
      return { group: updated };
    },
  },
  {
    name: "delete_service_group",
    description: "删除服务组（不停止组内服务、不删除服务定义；云端同步来的组不能删）。",
    inputSchema: schema({ project: PROJECT_PARAM, group: GROUP_PARAM }, ["project", "group"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const group = await resolveServiceGroup(project.id, requireString(args, "group"));
      await serviceStore.deleteServiceGroup(project.id, group.id);
      return { deleted: group };
    },
  },
  {
    name: "start_service_group",
    description: "启动整个服务组（按依赖拓扑排序，已在运行的跳过）。",
    inputSchema: schema({
      project: PROJECT_PARAM,
      group: GROUP_PARAM,
      force: b("端口被占用时是否结束占用进程后启动，默认 false"),
    }, ["project", "group"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const group = await resolveServiceGroup(project.id, requireString(args, "group"));
      const result = await serviceStore.startServiceGroup(
        project.id,
        group.id,
        optionalBoolean(args, "force") ?? false,
      );
      return { ...result, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  {
    name: "stop_service_group",
    description: "停止整个服务组。",
    inputSchema: schema({ project: PROJECT_PARAM, group: GROUP_PARAM }, ["project", "group"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const group = await resolveServiceGroup(project.id, requireString(args, "group"));
      await serviceStore.stopServiceGroup(project.id, group.id);
      return { stopped: group.name, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  {
    name: "restart_service_group",
    description: "重启整个服务组（先全部停止，再按拓扑启动）。",
    inputSchema: schema({ project: PROJECT_PARAM, group: GROUP_PARAM }, ["project", "group"]),
    handler: async (args) => {
      const project = await resolveProject(requireString(args, "project"));
      const group = await resolveServiceGroup(project.id, requireString(args, "group"));
      const result = await serviceStore.restartServiceGroup(project.id, group.id);
      return { ...result, statuses: await serviceStore.getStatuses(project.id) };
    },
  },
  ...deployTools,
];

async function resolveServiceTarget(args: Args): Promise<{ project: Project; service: Microservice }> {
  const serviceArg = requireString(args, "service");
  const projectArg = optionalString(args, "project");
  if (!projectArg) return resolveServiceAnywhere(serviceArg);
  const project = await resolveProject(projectArg);
  return { project, service: await resolveService(project.id, serviceArg) };
}
