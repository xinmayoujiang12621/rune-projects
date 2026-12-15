import { normalizePhase, nextPhase, phaseLabel, PROJECT_PHASES } from "./core/phases.ts";
import * as deploy from "./core/deploy.ts";
import { startLaunchServer, type LaunchOwner, type LaunchServer } from "./core/launchBridge.ts";
import { resolveProject } from "./core/lookup.ts";
import * as projectStore from "./core/projects.ts";
import * as serviceStore from "./core/services.ts";
import type {
  BatchImportResult,
  DeployConfig,
  DetectedProject,
  Microservice,
  MicroserviceInput,
  MicroserviceStatus,
  PhaseRecord,
  Project,
  ProjectPhase,
  ScannedProject,
  ServiceGroup,
  ServiceGroupInput,
  CreateTodoInput,
  Todo,
} from "./core/types.ts";

/**
 * ZCode 桌面端扩展入口：在主导航贡献「项目」视图，并为视图提供面板工具。
 * 扩展宿主是独立于会话的常驻 Node 进程，因此这里同时承载「拉起端点」——
 * 会话级 MCP 进程把启动服务委托到这里，服务才能跨会话持久运行。
 */

export interface ExtensionView {
  notify(uri: string): void;
  onDidClose(fn: () => void): unknown;
}

export interface ViewTool {
  description?: string;
  inputSchema?: Record<string, unknown>;
  run(input: Record<string, unknown>, call: { view: ExtensionView }): Promise<unknown>;
}

export interface ViewDefinition {
  entry: string;
  onDidOpen?: (view: ExtensionView) => void;
  tools?: Record<string, ViewTool>;
}

export interface ExtensionContext {
  extension: { id: string; version: string; path: string; dataPath: string };
  log: { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };
  views: {
    register(id: string, definition: ViewDefinition): unknown;
    open(id: string, scope?: string): Promise<void>;
  };
}

type Args = Record<string, unknown>;

let launchServer: LaunchServer | null = null;
const openViews = new Set<ExtensionView>();

/* ---------------- 入参 ---------------- */

function str(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`参数 ${key} 必填`);
  return value;
}

function optStr(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optBool(args: Args, key: string): boolean | undefined {
  return typeof args[key] === "boolean" ? (args[key] as boolean) : undefined;
}

function optInt(args: Args, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

/* ---------------- 视图模型 ---------------- */

interface ServiceCard extends Microservice {
  runtime: MicroserviceStatus;
  dependsOnNames: string[];
}

interface GroupCard extends ServiceGroup {
  services: ServiceCard[];
}

interface PhaseStep {
  phase: ProjectPhase;
  label: string;
  status: "pending" | "active" | "completed";
  notes: string;
}

interface ProjectDetail {
  project: Project & { phaseName: string; nextPhase: ProjectPhase | null };
  groups: GroupCard[];
  ungrouped: ServiceCard[];
  todos: Todo[];
  phases: PhaseStep[];
  launcher: LaunchOwner;
}

async function overview(): Promise<unknown> {
  const projects = await projectStore.listProjects();
  const launcher: LaunchOwner = launchServer ? "extension-host" : "session";
  const items = await Promise.all(
    projects.map(async (project) => {
      const statuses = await serviceStore.getQuickStatuses(project.id);
      return {
        ...project,
        phaseName: phaseLabel(project.phase),
        total: statuses.length,
        running: statuses.filter((status) => status.status === "running").length,
        failed: statuses.filter((status) => status.lastExitCode !== null && status.lastExitCode !== undefined).length,
      };
    }),
  );
  return { launcher, projects: items };
}

function buildPhases(records: PhaseRecord[]): PhaseStep[] {
  return PROJECT_PHASES.map((phase) => {
    const mine = records.filter((record) => normalizePhase(record.phase) === phase);
    const status: PhaseStep["status"] = mine.some((record) => record.status === "active")
      ? "active"
      : mine.length > 0 && mine.every((record) => record.status === "completed")
        ? "completed"
        : "pending";
    const notes = mine
      .map((record) => record.notes.trim())
      .filter((note) => note.length > 0)
      .join("\n");
    return { phase, label: phaseLabel(phase), status, notes };
  });
}

async function projectDetail(projectId: string): Promise<ProjectDetail> {
  const project = await resolveProject(projectId);
  const [services, statuses, groups, todos, phaseRecords] = await Promise.all([
    serviceStore.listMicroservices(project.id),
    serviceStore.getStatuses(project.id),
    serviceStore.listServiceGroups(project.id),
    projectStore.listTodos(project.id),
    projectStore.listPhaseRecords(project.id),
  ]);
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const cards = new Map<string, ServiceCard>();
  for (const service of services) {
    cards.set(service.id, {
      ...service,
      runtime: statusById.get(service.id) ?? {
        id: service.id,
        name: service.name,
        status: "stopped",
        pid: null,
        healthStatus: "unknown",
      },
      dependsOnNames: service.dependsOn
        .map((id) => services.find((item) => item.id === id)?.name ?? id)
        .filter((name) => name.length > 0),
    });
  }
  const grouped = new Set<string>();
  const groupCards: GroupCard[] = groups.map((group) => {
    for (const id of group.serviceIds) grouped.add(id);
    return {
      ...group,
      services: group.serviceIds
        .map((id) => cards.get(id))
        .filter((card): card is ServiceCard => Boolean(card)),
    };
  });
  return {
    project: { ...project, phaseName: phaseLabel(project.phase), nextPhase: nextPhase(project.phase) },
    groups: groupCards,
    ungrouped: services
      .filter((service) => !grouped.has(service.id))
      .map((service) => cards.get(service.id)!)
      .filter((card) => card !== undefined),
    todos,
    phases: buildPhases(phaseRecords),
    launcher: launchServer ? "extension-host" : "session",
  };
}

async function afterAction(projectId: string, extra: object = {}): Promise<Args> {
  return { ok: true, ...extra, statuses: await serviceStore.getStatuses(projectId) };
}

/** 不属于任何服务组的服务 id（面板「未分组」分区的批量启停对象）。 */
async function ungroupedServiceIds(projectId: string): Promise<string[]> {
  const [groups, services] = await Promise.all([
    serviceStore.listServiceGroups(projectId),
    serviceStore.listMicroservices(projectId),
  ]);
  const grouped = new Set(groups.flatMap((group) => group.serviceIds));
  return services.filter((service) => !grouped.has(service.id)).map((service) => service.id);
}

async function runAction(args: Args): Promise<unknown> {
  const action = str(args, "action");
  const projectId = str(args, "projectId");
  const serviceId = optStr(args, "serviceId");
  const groupId = optStr(args, "groupId");
  const force = optBool(args, "force") ?? false;
  switch (action) {
    case "start-service":
      return afterAction(projectId, {
        started: await serviceStore.startMicroservice(projectId, str({ serviceId }, "serviceId"), force),
      });
    case "stop-service":
      await serviceStore.stopMicroservice(str({ serviceId }, "serviceId"));
      return afterAction(projectId);
    case "restart-service":
      return afterAction(projectId, {
        started: await serviceStore.restartMicroservice(
          projectId,
          str({ serviceId }, "serviceId"),
        ),
      });
    case "start-group":
      return afterAction(
        projectId,
        await serviceStore.startServiceGroup(projectId, str({ groupId }, "groupId"), force),
      );
    case "stop-group":
      await serviceStore.stopServiceGroup(projectId, str({ groupId }, "groupId"));
      return afterAction(projectId);
    case "restart-group":
      return afterAction(
        projectId,
        await serviceStore.restartServiceGroup(projectId, str({ groupId }, "groupId")),
      );
    case "start-all":
      return afterAction(projectId, await serviceStore.startAllServices(projectId, force));
    case "stop-all":
      await serviceStore.stopAllServices(projectId);
      return afterAction(projectId);
    case "start-ungrouped":
      return afterAction(
        projectId,
        await serviceStore.startServiceSet(projectId, await ungroupedServiceIds(projectId), force),
      );
    case "stop-ungrouped":
      await serviceStore.stopServiceSet(await ungroupedServiceIds(projectId));
      return afterAction(projectId);
    case "clear-logs":
      await serviceStore.clearLogs(str({ serviceId }, "serviceId"));
      return { ok: true };
    default:
      throw new Error(`未知操作: ${action}`);
  }
}

function serviceInput(args: Args): MicroserviceInput {
  const source = (args.service ?? {}) as Args;
  const input: MicroserviceInput = { name: str(source, "name") };
  const text = (key: string): string | undefined => {
    const value = source[key];
    return typeof value === "string" ? value : undefined;
  };
  const optional: Array<keyof MicroserviceInput> = [
    "description",
    "repoUrl",
    "branch",
    "startCommand",
    "venvPath",
    "entryPoint",
    "host",
    "healthCheckPath",
    "notes",
  ];
  for (const key of optional) {
    const value = text(key);
    if (value !== undefined) Object.assign(input, { [key]: value });
  }
  const localPath = text("localPath");
  if (localPath !== undefined) input.localPath = localPath.trim();
  const port = source.port;
  if (typeof port === "number" && Number.isFinite(port)) input.port = Math.trunc(port);
  const serviceType = text("serviceType");
  if (serviceType) {
    input.serviceType = (
      ["fastapi", "react", "custom", "desktop"] as const
    ).includes(serviceType as Microservice["serviceType"])
      ? (serviceType as Microservice["serviceType"])
      : "custom";
  }
  const shell = text("shell");
  if (shell === "cmd" || shell === "powershell") input.shell = shell;
  if (Array.isArray(source.dependsOn)) {
    input.dependsOn = source.dependsOn.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(source.techStack)) {
    input.techStack = source.techStack.filter((item): item is string => typeof item === "string");
  }
  if (source.env && typeof source.env === "object" && !Array.isArray(source.env)) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source.env as Args)) {
      if (typeof value === "string") env[key] = value;
    }
    input.env = env;
  }
  const sortOrder = source.sortOrder;
  if (typeof sortOrder === "number" && Number.isFinite(sortOrder)) input.sortOrder = Math.trunc(sortOrder);
  return input;
}

function groupInput(args: Args): ServiceGroupInput {
  const source = (args.group ?? {}) as Args;
  const input: ServiceGroupInput = { name: str(source, "name") };
  for (const key of ["englishName", "description", "localPath", "repoUrl"] as const) {
    const value = source[key];
    if (typeof value === "string") Object.assign(input, { [key]: value });
  }
  if (Array.isArray(source.serviceIds)) {
    input.serviceIds = source.serviceIds.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(source.environments)) {
    input.environments = source.environments
      .filter((item): item is Args => Boolean(item) && typeof item === "object")
      .map((item) => {
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const branch = typeof item.branch === "string" ? item.branch.trim() : "";
        if (!name || !branch) throw new Error("环境的名称与分支都必须填写");
        const domain = typeof item.domain === "string" ? item.domain.trim() : "";
        return domain ? { name, branch, domain } : { name, branch };
      });
  }
  if (source.deploy && typeof source.deploy === "object" && !Array.isArray(source.deploy)) {
    const config = source.deploy as Args;
    const deployConfig: DeployConfig = {};
    const workflowFile = typeof config.workflowFile === "string" ? config.workflowFile.trim() : "";
    if (workflowFile) deployConfig.workflowFile = workflowFile;
    const analysisBranch = typeof config.analysisBranch === "string" ? config.analysisBranch.trim() : "";
    if (analysisBranch) deployConfig.analysisBranch = analysisBranch;
    if (Array.isArray(config.mergeChain)) {
      deployConfig.mergeChain = config.mergeChain
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
    input.deploy = deployConfig;
  }
  const color = source.color;
  if (typeof color === "string" || color === null) input.color = color;
  const icon = source.icon;
  if (typeof icon === "string" || icon === null) input.icon = icon;
  return input;
}

/**
 * 面板的部署运维入口：面板自己负责在写操作前弹确认框，这里一律真实执行（经本机 gh）。
 */
async function deployAction(args: Args): Promise<unknown> {
  const action = str(args, "action");
  const target = await deploy.resolveDeployTarget(str(args, "projectId"), str(args, "groupId"));
  const repo = `${target.owner}/${target.name}`;
  const text = (key: string): string => {
    const value = optStr(args, key);
    if (!value) throw new Error(`参数 ${key} 必填`);
    return value;
  };
  const runId = (): number => {
    const value = optInt(args, "run");
    if (!value) throw new Error("参数 run 必填");
    return value;
  };
  const environment = (): string => deploy.requireEnvironmentName(text("environment"));
  switch (action) {
    case "overview":
      return deploy.deployOverview(target);
    case "runs":
      return {
        repo,
        runs: await deploy.listRuns(target, {
          branch: optStr(args, "branch"),
          workflowId: optInt(args, "workflowId"),
          status: optStr(args, "status"),
          limit: optInt(args, "limit") ?? 10,
        }),
      };
    case "run": {
      const id = runId();
      const [jobs, runs] = await Promise.all([deploy.listRunJobs(target, id), deploy.listRuns(target, { limit: 100 })]);
      return { repo, run: runs.find((run) => run.id === id) ?? null, jobs };
    }
    case "logs":
      return { text: await deploy.readRunLogs(target, runId(), optInt(args, "jobId") ?? null) };
    case "workflow-inputs": {
      const branch = text("branch");
      const workflow = await deploy.resolveWorkflow(target, text("workflow"));
      const [definition, analysis] = await Promise.all([
        deploy.readDispatchInputs(target, workflow, branch),
        deploy.analyzeWorkflow(target, workflow.path, branch),
      ]);
      return { repo, workflow, branch, ...definition, analysis };
    }
    case "dispatch": {
      const branch = text("branch");
      const workflow = await deploy.resolveWorkflow(target, text("workflow"));
      const source = (args.inputs ?? {}) as Args;
      const inputs: Record<string, string> = {};
      for (const [key, value] of Object.entries(source)) if (typeof value === "string") inputs[key] = value;
      const definition = await deploy.readDispatchInputs(target, workflow, branch);
      deploy.validateDispatchInputs(workflow.name, branch, inputs, definition);
      await deploy.dispatchWorkflow(target, workflow, branch, inputs, definition);
      return { ok: true };
    }
    case "cancel":
      await deploy.cancelRun(target, runId());
      return { ok: true };
    case "rerun":
      await deploy.rerunRun(target, runId());
      return { ok: true };
    case "compare":
      return deploy.compareBranches(target, text("base"), text("head"));
    case "merge":
      return deploy.mergeBranches(target, text("base"), text("head"), {
        execute: true,
        message: optStr(args, "message"),
        syncHead: optBool(args, "syncHead") ?? false,
      });
    case "create-branch":
      return { branch: await deploy.createBranch(target, text("branch"), text("from")) };
    case "create-environment":
      await deploy.createEnvironment(target, environment());
      return { environments: await deploy.listEnvironments(target) };
    case "delete-environment":
      await deploy.deleteEnvironment(target, environment());
      return { environments: await deploy.listEnvironments(target) };
    case "secrets":
      return { repo, secrets: await deploy.listSecrets(target, environment()) };
    case "set-secret":
      await deploy.setSecret(target, environment(), text("name"), text("value"));
      return { repo, secrets: await deploy.listSecrets(target, environment()) };
    case "delete-secret":
      await deploy.deleteSecret(target, environment(), text("name"));
      return { repo, secrets: await deploy.listSecrets(target, environment()) };
    case "variables":
      return { repo, variables: await deploy.listVariables(target, environment()) };
    case "set-variable":
      await deploy.setVariable(target, environment(), text("name"), text("value"));
      return { repo, variables: await deploy.listVariables(target, environment()) };
    case "delete-variable":
      await deploy.deleteVariable(target, environment(), text("name"));
      return { repo, variables: await deploy.listVariables(target, environment()) };
    case "config-check":
      return deploy.checkConfig(target, environment(), optStr(args, "branch"));
    default:
      throw new Error(`未知部署操作: ${action}`);
  }
}

function candidateInput(candidate: Args): MicroserviceInput {
  const input: MicroserviceInput = { name: str(candidate, "name") };
  const text = (key: string): string | undefined => {
    const value = candidate[key];
    return typeof value === "string" ? value : undefined;
  };
  const serviceType = text("serviceType");
  if (serviceType) {
    input.serviceType = (
      ["fastapi", "react", "custom", "desktop"] as const
    ).includes(serviceType as Microservice["serviceType"])
      ? (serviceType as Microservice["serviceType"])
      : "custom";
  }
  const localPath = text("path");
  if (localPath) input.localPath = localPath;
  const startCommand = text("startCommand");
  if (startCommand) input.startCommand = startCommand;
  const venvPath = text("venvPath");
  if (venvPath) input.venvPath = venvPath;
  const entryPoint = text("entryPoint");
  if (entryPoint) input.entryPoint = entryPoint;
  if (typeof candidate.suggestedPort === "number" && candidate.suggestedPort > 0) {
    input.port = Math.trunc(candidate.suggestedPort);
  }
  if (Array.isArray(candidate.techStack)) {
    input.techStack = candidate.techStack.filter((item): item is string => typeof item === "string");
  }
  return input;
}

function todoInput(args: Args): CreateTodoInput {
  const source = (args.todo ?? {}) as Args;
  const input: CreateTodoInput = { title: str(source, "title") };
  for (const key of ["description", "solution"] as const) {
    const value = source[key];
    if (typeof value === "string") Object.assign(input, { [key]: value });
  }
  const priority = source.priority;
  if (priority === "high" || priority === "medium" || priority === "low") input.priority = priority;
  const dueDate = source.dueDate;
  if (typeof dueDate === "string") input.dueDate = dueDate;
  return input;
}

export function createPanelTools(): Record<string, ViewTool> {
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: "object",
    properties,
    required,
  });
  const id = { type: "string" };
  return {
    panel_overview: {
      description: "项目总览（轻量状态）",
      inputSchema: object({}),
      run: async () => overview(),
    },
    panel_project: {
      description: "项目详情：服务组/服务卡片、状态、待办、阶段",
      inputSchema: object({ projectId: id }, ["projectId"]),
      run: async (args) => projectDetail(str(args, "projectId")),
    },
    panel_action: {
      description: "启停/重启/清日志",
      inputSchema: object(
        { projectId: id, action: id, serviceId: id, groupId: id, force: { type: "boolean" } },
        ["projectId", "action"],
      ),
      run: async (args) => runAction(args),
    },
    panel_logs: {
      description: "读取服务日志尾部",
      inputSchema: object({ serviceId: id, lines: { type: "integer" } }, ["serviceId"]),
      run: async (args) => {
        const serviceId = str(args, "serviceId");
        const lines = Math.min(optInt(args, "lines") ?? 300, 4000);
        const text = await serviceStore.readRecentLogs(serviceId, Math.max(1, lines));
        return { text, empty: text.length === 0 };
      },
    },
    panel_save_service: {
      description: "新增或更新微服务（带 id 为更新）",
      inputSchema: object({ projectId: id, service: { type: "object" } }, ["projectId", "service"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const input = serviceInput(args);
        const serviceId = optStr((args.service ?? {}) as Args, "id");
        const service = serviceId
          ? await serviceStore.updateMicroservice(projectId, serviceId, input)
          : await serviceStore.createMicroservice(projectId, input);
        return { service, detail: await projectDetail(projectId) };
      },
    },
    panel_delete_service: {
      description: "删除微服务",
      inputSchema: object({ projectId: id, serviceId: id }, ["projectId", "serviceId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        await serviceStore.deleteMicroservice(projectId, str(args, "serviceId"));
        return { detail: await projectDetail(projectId) };
      },
    },
    panel_detect: {
      description: "探测目录的项目类型",
      inputSchema: object({ path: id }, ["path"]),
      run: async (args): Promise<{ detected: DetectedProject }> => ({
        detected: await serviceStore.detectProjectAt(str(args, "path")),
      }),
    },
    panel_scan: {
      description: "扫描目录找出可登记的服务",
      inputSchema: object({ rootPath: id, maxDepth: { type: "integer" } }, ["rootPath"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const candidates: ScannedProject[] = await serviceStore.scanDirectoryForProjects(
          str(args, "rootPath"),
          optInt(args, "maxDepth"),
        );
        const existing = new Set(
          (await serviceStore.listMicroservices(projectId)).map((service) =>
            service.localPath.replace(/[\\/]+$/, "").toLowerCase(),
          ),
        );
        return { candidates, existingPaths: [...existing] };
      },
    },
    panel_import_scan: {
      description: "把扫描结果登记为服务",
      inputSchema: object({ projectId: id, candidates: { type: "array" } }, ["projectId", "candidates"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const candidates = Array.isArray(args.candidates) ? (args.candidates as Args[]) : [];
        const result: BatchImportResult = await serviceStore.importBatch(
          projectId,
          candidates.map(candidateInput),
          optBool(args, "skipDuplicates") ?? true,
        );
        return { result, detail: await projectDetail(projectId) };
      },
    },
    panel_save_group: {
      description: "新增或更新服务组（带 id 为更新）",
      inputSchema: object({ projectId: id, group: { type: "object" } }, ["projectId", "group"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const input = groupInput(args);
        const groupId = optStr((args.group ?? {}) as Args, "id");
        const group = groupId
          ? await serviceStore.updateServiceGroup(projectId, groupId, input)
          : await serviceStore.createServiceGroup(projectId, input);
        return { group, detail: await projectDetail(projectId) };
      },
    },
    panel_delete_group: {
      description: "删除服务组",
      inputSchema: object({ projectId: id, groupId: id }, ["projectId", "groupId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        await serviceStore.deleteServiceGroup(projectId, str(args, "groupId"));
        return { detail: await projectDetail(projectId) };
      },
    },
    panel_deploy: {
      description: "部署运维：运行记录、分支合并、Environment 配置（经本机 GitHub CLI）",
      inputSchema: object(
        {
          projectId: id,
          groupId: id,
          action: id,
          base: id,
          head: id,
          message: id,
          syncHead: { type: "boolean" },
          branch: id,
          workflow: { type: ["string", "integer"] },
          workflowId: { type: "integer" },
          run: { type: "integer" },
          jobId: { type: "integer" },
          inputs: { type: "object" },
          environment: id,
          name: id,
          value: id,
        },
        ["projectId", "groupId", "action"],
      ),
      run: async (args) => deployAction(args),
    },
    panel_create_project: {
      description: "新建项目",
      inputSchema: object({ project: { type: "object" } }, ["project"]),
      run: async (args) => {
        const source = (args.project ?? {}) as Args;
        const project = await projectStore.createProject({
          name: str(source, "name"),
          code: optStr(source, "code"),
          description: optStr(source, "description"),
          category: source.category === "life" ? "life" : "work",
          color: optStr(source, "color"),
          phaseLabel: optStr(source, "phaseLabel"),
          rootPath: optStr(source, "rootPath"),
        });
        return { project, overview: await overview() };
      },
    },
    panel_update_project: {
      description: "更新项目工作目录（传空串清除）",
      inputSchema: object({ projectId: id, rootPath: id }, ["projectId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        await projectStore.updateProject(projectId, { rootPath: optStr(args, "rootPath") ?? "" });
        return { detail: await projectDetail(projectId) };
      },
    },
    panel_delete_project: {
      description: "删除项目（软删除，服务定义与数据文件保留，运行中的服务不会被停止）",
      inputSchema: object({ projectId: id }, ["projectId"]),
      run: async (args) => {
        await projectStore.deleteProject(str(args, "projectId"));
        return { ok: true };
      },
    },
    panel_transition_phase: {
      description: "切换项目阶段",
      inputSchema: object({ projectId: id, phase: id }, ["projectId", "phase"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const phase = str(args, "phase") as ProjectPhase;
        if (!(PROJECT_PHASES as readonly string[]).includes(phase)) throw new Error(`非法项目阶段: ${phase}`);
        await projectStore.transitionToPhase(projectId, phase);
        return projectDetail(projectId);
      },
    },
    panel_save_todo: {
      description: "新增或更新待办（带 id 为更新）",
      inputSchema: object({ projectId: id, todo: { type: "object" } }, ["projectId", "todo"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const source = (args.todo ?? {}) as Args;
        const todoId = optStr(source, "id");
        if (todoId) {
          const patch: Parameters<typeof projectStore.updateTodo>[1] = {
            title: typeof source.title === "string" ? source.title : undefined,
            description: typeof source.description === "string" ? source.description : undefined,
            solution: typeof source.solution === "string" ? source.solution : undefined,
            priority:
              source.priority === "high" || source.priority === "medium" || source.priority === "low"
                ? source.priority
                : undefined,
            dueDate: typeof source.dueDate === "string" ? source.dueDate : undefined,
            status:
              source.status === "pending" || source.status === "in_progress" || source.status === "done"
                ? source.status
                : undefined,
          };
          await projectStore.updateTodo(todoId, patch);
        } else {
          await projectStore.createTodo(projectId, todoInput(args));
        }
        return { todos: await projectStore.listTodos(projectId) };
      },
    },
    panel_delete_todo: {
      description: "删除待办",
      inputSchema: object({ todoId: id }, ["todoId"]),
      run: async (args) => {
        await projectStore.deleteTodo(str(args, "todoId"));
        return { ok: true };
      },
    },
  };
}

export async function activate(ctx: ExtensionContext): Promise<void> {
  ctx.log.info("rune-projects: activating");
  launchServer = await startLaunchServer((config) => serviceStore.launchLocalSupervisor(config));
  ctx.log.info(
    `rune-projects: launch endpoint ready on 127.0.0.1:${launchServer.endpoint.port} (pid ${process.pid})`,
  );
  ctx.views.register("projects", {
    entry: "./dist/panel.html",
    onDidOpen: (view) => {
      openViews.add(view);
      view.onDidClose(() => openViews.delete(view));
    },
    tools: createPanelTools(),
  });
}

export async function deactivate(): Promise<void> {
  openViews.clear();
  const server = launchServer;
  launchServer = null;
  await server?.close();
}
