export interface Project {
  id: string;
  name: string;
  code: string;
  description: string;
  category: "work" | "life";
  color: string;
  status: "active" | "deleted";
  /** 存储原值（可能是旧 9 阶段任意值）；展示用 normalizePhase 归并到 4 段。 */
  phase: string;
  phaseLabel: string;
  rootPath: string;
  sortOrder: number;
  source: "local" | "cloud";
  cloudId: number | null;
  createdAt: string;
  updatedAt: string;
  totalTodos: number;
  doneTodos: number;
  overdueTodos: number;
}

export interface PhaseRecord {
  id: string;
  projectId: string;
  /** 存储原值（旧 9 阶段之一）；4 段分组展示用 normalizePhase 归并。 */
  phase: string;
  status: "pending" | "active" | "completed";
  startedAt: string | null;
  completedAt: string | null;
  notes: string;
  metadata: string;
  cloudRequirementId: number | null;
}

export interface Todo {
  id: string;
  projectId: string;
  title: string;
  description: string;
  solution: string;
  status: "pending" | "in_progress" | "done";
  priority: "high" | "medium" | "low";
  dueDate: string | null;
  completedAt: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  name: string;
  code?: string;
  description?: string;
  category?: "work" | "life";
  color?: string;
  phaseLabel?: string;
  rootPath?: string;
}

export interface UpdateProjectInput {
  name?: string;
  code?: string | null;
  description?: string;
  category?: "work" | "life";
  color?: string;
  phaseLabel?: string;
  rootPath?: string;
  /** 只接受 4 段归并值（ProjectPhase），其它值 reject。 */
  phase?: ProjectPhase;
}

export interface CreateTodoInput {
  title: string;
  description?: string;
  solution?: string;
  priority?: "high" | "medium" | "low";
  dueDate?: string | null;
}

export type ProjectPhase = "initiation" | "requirements" | "development" | "testing";

export type ServiceType = "fastapi" | "react" | "custom" | "desktop";

/** Windows 下执行 startCommand 的解释器；缺省/POSIX 走 cmd 兜底。 */
export type ServiceShell = "cmd" | "powershell";

export interface ServiceEnvironment {
  name: string;
  url: string;
  branch: string;
}

/** microservices.json 单条（microservices 数组元素）。 */
export interface Microservice {
  id: string;
  projectId: string;
  name: string;
  description: string;
  repoUrl: string;
  localPath: string;
  branch: string;
  port: number;
  startCommand: string;
  venvPath: string;
  entryPoint: string;
  serviceType: ServiceType;
  shell?: ServiceShell;
  host: string;
  healthCheckPath: string;
  dependsOn: string[];
  env: Record<string, string>;
  nginxConfig: string;
  dockerImage: string;
  dockerComposePath: string;
  containerName: string;
  environments: ServiceEnvironment[];
  techStack: string[];
  status: string;
  notes: string;
  configServiceCode: string;
  iamServiceCode: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export type MicroserviceInput = Partial<Omit<Microservice, "id" | "projectId" | "createdAt" | "updatedAt">> & {
  name: string;
};

export interface RouteRule {
  id: string;
  path: string;
  type: string;
  targetPort: number;
  description: string;
}

export interface GroupEnvironment {
  name: string;
  branch: string;
  deployServerId?: string;
  domain?: string;
}

/** 服务组的部署运维配置：一个服务组对应一个 GitHub 仓库（repoUrl）。 */
export interface DeployConfig {
  /** 部署 workflow 文件路径；缺省 .github/workflows/build-docker.yml */
  workflowFile?: string;
  /** 检查配置解析 workflow 用的分支；缺省按环境映射/合并链/仓库默认分支推导 */
  analysisBranch?: string;
  /** 合并链，从开发分支到部署分支，如 ["dev", "dev-deploy-to-test", "deploy"] */
  mergeChain?: string[];
}

export interface NginxOverride {
  id: string;
  directive: string;
  value: string;
}

/** service_groups.json 单条（serviceGroups 数组元素）。 */
export interface ServiceGroup {
  id: string;
  projectId: string;
  name: string;
  englishName: string;
  description: string;
  localPath: string;
  repoUrl: string;
  serviceIds: string[];
  configServiceCodes: string[];
  nginxConfig: string;
  environments: GroupEnvironment[];
  routingRules: RouteRule[];
  nginxOverrides: NginxOverride[];
  deploy?: DeployConfig;
  sortOrder: number;
  cloudId: number | null;
  color: string | null;
  icon: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ServiceGroupInput = Partial<Omit<ServiceGroup, "id" | "projectId" | "createdAt" | "updatedAt">> & {
  name: string;
};

/* ---------------- 部署运维（GitHub）视图模型：MCP 工具与面板共用 ---------------- */

export interface DeployRepo {
  owner: string;
  name: string;
  fullName: string;
  url: string;
  defaultBranch: string;
  private: boolean;
}

export interface DeployBranch {
  name: string;
  sha: string;
  protected: boolean;
}

export interface DeployCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
}

export interface DeployCompare {
  repo: string;
  base: string;
  head: string;
  status: string;
  /** head 相对 base 领先的提交数 */
  aheadBy: number;
  /** head 相对 base 落后的提交数 */
  behindBy: number;
  commits: DeployCommit[];
}

export interface DeployRun {
  id: number;
  name: string;
  displayTitle: string;
  status: string;
  conclusion: string | null;
  event: string;
  branch: string;
  sha: string;
  number: number;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface DeployStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface DeployJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  steps: DeployStep[];
}

export interface DeployWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface DeploySecret {
  name: string;
  updatedAt: string | null;
}

export interface DeployVariable {
  name: string;
  value: string;
  updatedAt: string | null;
}

export interface WorkflowEnvMapping {
  name: string;
  branches: string[];
  parsed: boolean;
}

export interface WorkflowSecretRef {
  name: string;
  scope: "global" | "service";
  services: string[] | null;
}

export interface WorkflowVariableRef {
  name: string;
}

export interface WorkflowAnalysis {
  /** 部署 workflow 文件在该分支上是否存在 */
  found: boolean;
  environments: WorkflowEnvMapping[];
  secrets: WorkflowSecretRef[];
  variables: WorkflowVariableRef[];
}

export interface DispatchInput {
  name: string;
  description: string;
  required: boolean;
  default: string;
  type: string;
  options: string[];
}

export interface DeployOverview {
  group: { id: string; name: string };
  repo: DeployRepo;
  workflowFile: string;
  mergeChain: string[];
  /** 服务组上配置的环境 → 分支映射 */
  environments: GroupEnvironment[];
  /** GitHub 上的 Environment 名称 */
  githubEnvironments: string[];
  branches: DeployBranch[];
  workflows: DeployWorkflow[];
  runs: DeployRun[];
}

export interface DeployConfigCheck {
  repo: string;
  environment: string;
  branch: string;
  /** 解析分支的来源：explicit=显式传入 / environments=服务组环境映射 / analysisBranch=服务组解析分支 / mergeChain=合并链起点 / default=仓库默认分支 */
  branchSource: "explicit" | "environments" | "analysisBranch" | "mergeChain" | "default";
  analysis: WorkflowAnalysis;
  missingSecrets: string[];
  missingVariables: string[];
}

export interface PortHolder {
  pid: number;
  name: string;
}

export interface MicroserviceStatus {
  id: string;
  name: string;
  status: "running" | "stopped";
  pid?: number | null;
  healthStatus: "healthy" | "unhealthy" | "unknown";
  lastExitCode?: number | null;
  /** stopped 但端口有监听者——被外部进程占用（不受本插件管理）。null/缺省 = 无。 */
  portHeldBy?: PortHolder | null;
  /** 运行中服务的托管方：plugin = 本插件监督进程（日志可读）；external = 其他进程（日志不在本插件）。 */
  owner?: "plugin" | "external";
}

export interface BatchImportResult {
  total: number;
  imported: number;
  importedIds: string[];
  skipped: number;
  errors: string[];
}

/** detectProjectAt 探测结果；识别不到时返回空对象，字段全部可选。 */
export interface DetectedProject {
  serviceType?: ServiceType;
  suggestedName?: string;
  port?: number;
  startCommand?: string;
  venvPath?: string;
  entryPoint?: string;
  techStack?: string[];
}

/** 目录扫描单条结果。 */
export interface ScannedProject {
  name: string;
  path: string;
  serviceType: ServiceType;
  startCommand: string;
  venvPath: string | null;
  entryPoint: string | null;
  suggestedPort: number;
  techStack: string[];
  confidence: number;
  evidence: string[];
}
