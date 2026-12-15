import { GhError, ghApi, runGh } from "./gh.ts";
import { resolveProject, resolveServiceGroup } from "./lookup.ts";
import type {
  DeployBranch,
  DeployCompare,
  DeployConfigCheck,
  DeployJob,
  DeployOverview,
  DeployRepo,
  DeployRun,
  DeploySecret,
  DeployStep,
  DeployVariable,
  DeployWorkflow,
  DispatchInput,
  GroupEnvironment,
  Project,
  ServiceGroup,
  WorkflowAnalysis,
} from "./types.ts";
import { parseWorkflowConfig, parseWorkflowDispatchInputs } from "./workflow.ts";

/**
 * 部署运维（操作面）：围绕「服务组 ↔ GitHub 仓库」做分支合并、Actions 触发与查看、Environment 配置管理。
 * 全部经本机 gh 完成：这里不持有任何凭据，也不落盘 GitHub 侧的数据；secret 值只经 stdin 传给 gh。
 * 值守面（webhook 感知、轮询告警）不在本模块。
 */

export const DEFAULT_WORKFLOW_FILE = ".github/workflows/build-docker.yml";
const LOGS_TIMEOUT_MS = 60_000;
const LOGS_MAX_CHARS = 300_000;
const COMPARE_COMMIT_LIMIT = 50;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BRANCH_PATTERN = /^[\w./-]+$/;

export interface DeployTarget {
  project: Project;
  group: ServiceGroup;
  owner: string;
  name: string;
}

export type MergePlan = "fast-forward" | "merge" | "already-up-to-date" | "nothing-to-merge";

export function parseGithubRepo(repoUrl: string): { host: string; owner: string; name: string } | null {
  const text = repoUrl.trim().replace(/^(?:https?|ssh|git):\/\//i, "");
  if (!text) return null;
  const url = /^(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[?#].*)?$/.exec(text);
  if (url) return { host: url[1]!, owner: url[2]!, name: url[3]! };
  const bare = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  return bare ? { host: "github.com", owner: bare[1]!, name: bare[2]! } : null;
}

export async function resolveDeployTarget(projectIdOrName: string, groupOrId: string): Promise<DeployTarget> {
  const project = await resolveProject(projectIdOrName);
  const group = await resolveServiceGroup(project.id, groupOrId);
  const parsed = parseGithubRepo(group.repoUrl);
  if (!parsed) {
    throw new Error(
      `服务组「${group.name}」尚未绑定 GitHub 仓库：请用 update_service_group 设置 repoUrl（owner/repo 或 GitHub 地址）`,
    );
  }
  if (parsed.host.toLowerCase() !== "github.com") {
    throw new Error(`只支持 GitHub.com 仓库，服务组「${group.name}」的仓库地址指向 ${parsed.host}`);
  }
  return { project, group, owner: parsed.owner, name: parsed.name };
}

export function workflowFileOf(group: ServiceGroup): string {
  return group.deploy?.workflowFile?.trim() || DEFAULT_WORKFLOW_FILE;
}

export function mergeChainOf(group: ServiceGroup): string[] {
  return (group.deploy?.mergeChain ?? []).map((branch) => branch.trim()).filter((branch) => branch.length > 0);
}

/** 检查配置解析 workflow 的分支来源：显式传入 > 服务组环境映射 > 服务组解析分支 > 合并链起点 > 仓库默认分支。 */
export type ConfigCheckBranchSource = "explicit" | "environments" | "analysisBranch" | "mergeChain" | "default";

const enc = encodeURIComponent;
const repoPath = (target: DeployTarget): string => `repos/${enc(target.owner)}/${enc(target.name)}`;
const fullName = (target: DeployTarget): string => `${target.owner}/${target.name}`;
const fileUrl = (path: string): string => path.split("/").map(enc).join("/");
// 分支名在路径里按路径段处理：斜杠保持原样，只编码其余特殊字符（与 GitHub 自己的 URL 一致）
const ref = (branch: string): string => fileUrl(branch);
const firstLine = (text: string | undefined, limit = 120): string => (text ?? "").split("\n")[0]?.trim().slice(0, limit) ?? "";

export async function ghVersion(): Promise<string | null> {
  try {
    const output = await runGh({ args: ["--version"], timeoutMs: 5000 });
    return output.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

async function fetchRepo(target: DeployTarget): Promise<DeployRepo> {
  const repo = await ghApi<{ full_name: string; html_url: string; default_branch: string | null; private: boolean }>(
    repoPath(target),
  );
  return {
    owner: target.owner,
    name: target.name,
    fullName: repo.full_name,
    url: repo.html_url,
    defaultBranch: repo.default_branch ?? "",
    private: repo.private,
  };
}

/* ---------------- 分支 ---------------- */

export async function listBranches(target: DeployTarget): Promise<DeployBranch[]> {
  // 该接口直接返回数组；兼容包了一层 { branches: [...] } 的形式
  const data = await ghApi<
    | Array<{ name: string; commit?: { sha?: string }; protected?: boolean }>
    | { branches?: Array<{ name: string; commit?: { sha?: string }; protected?: boolean }> }
  >(`${repoPath(target)}/branches`, { query: { per_page: 100 } });
  return (Array.isArray(data) ? data : (data?.branches ?? [])).map((branch) => ({
    name: branch.name,
    sha: branch.commit?.sha ?? "",
    protected: Boolean(branch.protected),
  }));
}

async function branchSha(target: DeployTarget, branch: string): Promise<string> {
  const data = await ghApi<{ commit?: { sha?: string } }>(`${repoPath(target)}/branches/${ref(branch)}`);
  const sha = data?.commit?.sha;
  if (!sha) throw new GhError(`分支 ${branch} 不存在`, 404);
  return sha;
}

interface RawCommit {
  sha: string;
  commit?: { message?: string; author?: { name?: string; date?: string } };
}

function commitView(commit: RawCommit) {
  return {
    sha: commit.sha,
    message: firstLine(commit.commit?.message),
    author: commit.commit?.author?.name ?? "",
    date: commit.commit?.author?.date ?? "",
  };
}

export async function compareBranches(target: DeployTarget, base: string, head: string): Promise<DeployCompare> {
  if (base === head) throw new Error("不能对比相同分支");
  let data: { status?: string; ahead_by?: number; behind_by?: number; commits?: RawCommit[] } | null;
  try {
    data = await ghApi(`${repoPath(target)}/compare/${ref(base)}...${ref(head)}`);
  } catch (error) {
    if (error instanceof GhError && error.status === 404) throw new GhError(`分支不存在：${base} 或 ${head}`, 404);
    throw error;
  }
  return {
    repo: fullName(target),
    base,
    head,
    status: data?.status ?? "unknown",
    aheadBy: data?.ahead_by ?? 0,
    behindBy: data?.behind_by ?? 0,
    commits: (data?.commits ?? []).slice(0, COMPARE_COMMIT_LIMIT).map(commitView),
  };
}

export function planMerge(comparison: DeployCompare): MergePlan {
  if (comparison.aheadBy === 0 && comparison.behindBy === 0) return "already-up-to-date";
  if (comparison.aheadBy === 0) return "nothing-to-merge";
  return comparison.behindBy === 0 ? "fast-forward" : "merge";
}

export interface MergeResult {
  dryRun: boolean;
  repo: string;
  base: string;
  head: string;
  plan: MergePlan;
  compare: DeployCompare;
  result?: string;
  headSynced?: boolean;
}

/**
 * head → base：能快进就快进，否则生成合并提交。syncHead 只在生成了合并提交时生效——
 * 合并后把 head 快进到 base，让开发分支带上这次合并。
 */
export async function mergeBranches(
  target: DeployTarget,
  base: string,
  head: string,
  options: { execute: boolean; message?: string; syncHead?: boolean },
): Promise<MergeResult> {
  const comparison = await compareBranches(target, base, head);
  const plan = planMerge(comparison);
  const summary = { repo: fullName(target), base, head, plan, compare: comparison };
  if (!options.execute) return { dryRun: true, ...summary };
  if (plan === "fast-forward") {
    await ghApi(`${repoPath(target)}/git/refs/heads/${ref(base)}`, {
      method: "PATCH",
      body: { sha: await branchSha(target, head), force: false },
    });
    return { dryRun: false, ...summary, result: `已快进：${base} 指向了 ${head} 的最新提交` };
  }
  if (plan === "merge") {
    try {
      await ghApi(`${repoPath(target)}/merges`, {
        method: "POST",
        body: { base, head, commit_message: options.message?.trim() || `Merge ${head} into ${base}` },
      });
    } catch (error) {
      if (error instanceof GhError && error.status === 409) {
        throw new GhError(`${head} → ${base} 存在合并冲突，无法自动合并；请先在本地解决冲突后再试`, 409);
      }
      throw error;
    }
    let headSynced = false;
    if (options.syncHead) {
      try {
        await ghApi(`${repoPath(target)}/git/refs/heads/${ref(head)}`, {
          method: "PATCH",
          body: { sha: await branchSha(target, base), force: false },
        });
        headSynced = true;
      } catch (error) {
        if (!(error instanceof GhError && error.status === 422)) throw error;
      }
    }
    return {
      dryRun: false,
      ...summary,
      result: `已合并：${head} → ${base}（生成合并提交）`,
      headSynced,
    };
  }
  return {
    dryRun: false,
    ...summary,
    result: plan === "already-up-to-date" ? "两个分支已同步，无需合并" : `${head} 没有 ${base} 之外的提交，无需合并`,
  };
}

export function requireBranchName(branch: string): string {
  const name = branch.trim();
  if (!BRANCH_PATTERN.test(name) || name.startsWith("-") || name.includes("..")) {
    throw new Error(`分支名不合法：${branch}`);
  }
  return name;
}

export async function createBranch(target: DeployTarget, branch: string, from: string): Promise<DeployBranch> {
  const name = requireBranchName(branch);
  const sha = await branchSha(target, from);
  try {
    await ghApi(`${repoPath(target)}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${name}`, sha },
    });
  } catch (error) {
    if (error instanceof GhError && error.status === 422) throw new GhError(`分支 ${name} 已存在`, 422);
    throw error;
  }
  return { name, sha, protected: false };
}

/* ---------------- workflow 与运行 ---------------- */

interface RawWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export async function listWorkflows(target: DeployTarget): Promise<DeployWorkflow[]> {
  const data = await ghApi<{ workflows?: RawWorkflow[] }>(`${repoPath(target)}/actions/workflows`);
  return (data?.workflows ?? []).map((workflow) => ({
    id: workflow.id,
    name: workflow.name,
    path: workflow.path,
    state: workflow.state,
  }));
}

/** workflow 参数可填 id、名称或文件路径（可省略 .github/workflows/ 前缀）。 */
export async function resolveWorkflow(target: DeployTarget, reference: string): Promise<DeployWorkflow> {
  const workflows = await listWorkflows(target);
  const wanted = reference.trim();
  const wantedPath = wanted.toLowerCase().startsWith(".github/") ? wanted : `.github/workflows/${wanted}`;
  const found =
    workflows.find((workflow) => String(workflow.id) === wanted) ??
    workflows.find((workflow) => workflow.path.toLowerCase() === wantedPath.toLowerCase()) ??
    workflows.find((workflow) => workflow.name.toLowerCase() === wanted.toLowerCase());
  if (!found) {
    const available = workflows.map((workflow) => `${workflow.name}(${workflow.id})`).join("、");
    throw new Error(`未找到 workflow「${wanted}」${available ? `。可用：${available}` : "（仓库里还没有 workflow）"}`);
  }
  return found;
}

async function readWorkflowFile(target: DeployTarget, path: string, branch: string): Promise<string | null> {
  let data: { content?: string; encoding?: string } | null;
  try {
    data = await ghApi(`${repoPath(target)}/contents/${fileUrl(path)}`, { query: { ref: branch } });
  } catch (error) {
    if (error instanceof GhError && error.status === 404) return null;
    throw error;
  }
  if (typeof data?.content !== "string") return null;
  return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf8").toString("utf8");
}

export async function analyzeWorkflow(
  target: DeployTarget,
  path: string,
  branch: string,
): Promise<WorkflowAnalysis> {
  const text = await readWorkflowFile(target, path, branch);
  if (text === null) return { found: false, environments: [], secrets: [], variables: [] };
  return { found: true, ...parseWorkflowConfig(text) };
}

export async function readDispatchInputs(
  target: DeployTarget,
  workflow: DeployWorkflow,
  branch: string,
): Promise<{ dispatchable: boolean; inputs: DispatchInput[] }> {
  const text = await readWorkflowFile(target, workflow.path, branch);
  if (text === null) throw new Error(`分支 ${branch} 上没有 ${workflow.path}`);
  return parseWorkflowDispatchInputs(text);
}

/** 按 workflow_dispatch 的输入定义校验入参：必填缺项与未定义的键都报错。 */
export function validateDispatchInputs(
  workflowName: string,
  branch: string,
  inputs: Record<string, string>,
  definition?: { dispatchable: boolean; inputs: DispatchInput[] },
): void {
  if (!definition) return;
  if (!definition.dispatchable) {
    throw new Error(`workflow「${workflowName}」在分支 ${branch} 上没有 workflow_dispatch 触发器，无法手动触发`);
  }
  const known = new Set(definition.inputs.map((input) => input.name));
  const missing = definition.inputs.filter((input) => input.required && !inputs[input.name]).map((input) => input.name);
  if (missing.length > 0) throw new Error(`缺少必填输入：${missing.join("、")}`);
  const unknown = Object.keys(inputs).filter((key) => !known.has(key));
  if (unknown.length > 0) throw new Error(`未定义的输入：${unknown.join("、")}`);
}

export async function dispatchWorkflow(
  target: DeployTarget,
  workflow: DeployWorkflow,
  branch: string,
  inputs: Record<string, string>,
  definition?: { dispatchable: boolean; inputs: DispatchInput[] },
): Promise<void> {
  validateDispatchInputs(workflow.name, branch, inputs, definition);
  await ghApi(`${repoPath(target)}/actions/workflows/${workflow.id}/dispatches`, {
    method: "POST",
    body: { ref: branch, inputs },
  });
}

interface RawRun {
  id: number;
  name: string;
  display_title?: string;
  status: string;
  conclusion?: string | null;
  event?: string;
  head_branch?: string | null;
  head_sha?: string | null;
  run_number?: number;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

function runView(run: RawRun): DeployRun {
  return {
    id: run.id,
    name: run.name,
    displayTitle: run.display_title ?? "",
    status: run.status,
    conclusion: run.conclusion ?? null,
    event: run.event ?? "",
    branch: run.head_branch ?? "",
    sha: (run.head_sha ?? "").slice(0, 7),
    number: run.run_number ?? 0,
    createdAt: run.created_at ?? "",
    updatedAt: run.updated_at ?? "",
    url: run.html_url ?? "",
  };
}

export interface RunFilter {
  branch?: string;
  workflowId?: number;
  status?: string;
  limit?: number;
}

export async function listRuns(target: DeployTarget, filter: RunFilter = {}): Promise<DeployRun[]> {
  const data = await ghApi<{ workflow_runs?: RawRun[] }>(`${repoPath(target)}/actions/runs`, {
    query: {
      per_page: Math.min(Math.max(filter.limit ?? 10, 1), 100),
      branch: filter.branch,
      workflow_id: filter.workflowId,
      status: filter.status,
    },
  });
  return (data?.workflow_runs ?? []).map(runView);
}

export async function listRunJobs(target: DeployTarget, runId: number): Promise<DeployJob[]> {
  const data = await ghApi<{
    jobs?: Array<{
      id: number;
      name: string;
      status: string;
      conclusion?: string | null;
      started_at?: string | null;
      completed_at?: string | null;
      steps?: Array<{ number?: number; name?: string; status?: string; conclusion?: string | null }>;
    }>;
  }>(`${repoPath(target)}/actions/runs/${runId}/jobs`, { query: { per_page: 100 } });
  return (data?.jobs ?? []).map((job) => ({
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    steps: (job.steps ?? []).map((step, index): DeployStep => ({
      number: step.number ?? index + 1,
      name: step.name ?? "",
      status: step.status ?? "",
      conclusion: step.conclusion ?? null,
    })),
  }));
}

export async function readJobLog(target: DeployTarget, jobId: number): Promise<string> {
  const log = await ghApi<string>(`${repoPath(target)}/actions/jobs/${jobId}/logs`, {
    raw: true,
    timeoutMs: LOGS_TIMEOUT_MS,
  });
  // GitHub 的日志归档带 UTF-8 BOM
  return (log ?? "").replace(/^\uFEFF/, "");
}

/** jobId 缺省时拼接该 run 的全部 job 日志；单个 job 取不到不影响其余。 */
export async function readRunLogs(target: DeployTarget, runId: number, jobId?: number | null): Promise<string> {
  if (jobId) {
    return `=== job ${jobId} ===\n${await readJobLog(target, jobId)}`;
  }
  const jobs = await listRunJobs(target, runId);
  const sections = await Promise.all(
    jobs.map(async (job) => {
      try {
        return `=== ${job.name} (${job.status}${job.conclusion ? `/${job.conclusion}` : ""}) ===\n${await readJobLog(target, job.id)}`;
      } catch (error) {
        return `=== ${job.name} (${job.status}) ===\n（日志不可用：${error instanceof Error ? error.message : String(error)}）`;
      }
    }),
  );
  const text = sections.join("\n\n");
  return text.length > LOGS_MAX_CHARS ? `…（已截断，仅保留最后 ${LOGS_MAX_CHARS} 字符）\n${text.slice(-LOGS_MAX_CHARS)}` : text;
}

export async function cancelRun(target: DeployTarget, runId: number): Promise<void> {
  await ghApi(`${repoPath(target)}/actions/runs/${runId}/cancel`, { method: "POST" });
}

export async function rerunRun(target: DeployTarget, runId: number): Promise<void> {
  await ghApi(`${repoPath(target)}/actions/runs/${runId}/rerun`, { method: "POST" });
}

/* ---------------- Environment 配置 ---------------- */

export function requireSecretName(name: string): string {
  const trimmed = name.trim();
  if (!NAME_PATTERN.test(trimmed)) {
    throw new Error(`名称不合法：${name}（只允许字母、数字、下划线，且不能以数字开头）`);
  }
  if (/^github_/i.test(trimmed) || trimmed.toUpperCase() === "CI") {
    throw new Error(`名称 ${trimmed} 是 GitHub 保留前缀，不能用作 secret / variable 名`);
  }
  return trimmed;
}

export function requireEnvironmentName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("环境名不能为空");
  return trimmed;
}

export async function listEnvironments(target: DeployTarget): Promise<string[]> {
  try {
    const data = await ghApi<{ environments?: Array<{ name: string }> }>(`${repoPath(target)}/environments`);
    return (data?.environments ?? []).map((environment) => environment.name);
  } catch (error) {
    if (error instanceof GhError && error.status === 404) return [];
    throw error;
  }
}

export async function createEnvironment(target: DeployTarget, environment: string): Promise<void> {
  await ghApi(`${repoPath(target)}/environments/${enc(requireEnvironmentName(environment))}`, {
    method: "PUT",
    body: {},
  });
}

export async function deleteEnvironment(target: DeployTarget, environment: string): Promise<void> {
  await ghApi(`${repoPath(target)}/environments/${enc(requireEnvironmentName(environment))}`, { method: "DELETE" });
}

const envPath = (target: DeployTarget, environment: string): string =>
  `${repoPath(target)}/environments/${enc(environment)}`;

/** Environment 不存在时 GitHub 只回 404：补上「是哪个环境」的上下文，免得被读成仓库找不到。 */
async function inEnvironment<T>(environment: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GhError && error.status === 404) {
      throw new GhError(`Environment「${environment}」不存在，或当前账号无权访问（404）`, 404);
    }
    throw error;
  }
}

export async function listSecrets(target: DeployTarget, environment: string): Promise<DeploySecret[]> {
  const data = await inEnvironment(environment, () =>
    ghApi<{ secrets?: Array<{ name: string; updated_at?: string | null }> }>(`${envPath(target, environment)}/secrets`),
  );
  return (data?.secrets ?? []).map((secret) => ({ name: secret.name, updatedAt: secret.updated_at ?? null }));
}

/** secret 值只经 stdin 传给 gh（由 gh 做公钥加密），不进命令行、不进日志、不落盘。 */
export async function setSecret(target: DeployTarget, environment: string, name: string, value: string): Promise<void> {
  await inEnvironment(environment, () =>
    runGh({
      args: ["secret", "set", requireSecretName(name), "--env", environment, "--repo", fullName(target)],
      stdin: value,
    }),
  );
}

export async function deleteSecret(target: DeployTarget, environment: string, name: string): Promise<void> {
  await ghApi(`${envPath(target, environment)}/secrets/${enc(requireSecretName(name))}`, { method: "DELETE" });
}

export async function listVariables(target: DeployTarget, environment: string): Promise<DeployVariable[]> {
  const data = await inEnvironment(environment, () =>
    ghApi<{ variables?: Array<{ name: string; value: string; updated_at?: string | null }> }>(
      `${envPath(target, environment)}/variables`,
    ),
  );
  return (data?.variables ?? []).map((variable) => ({
    name: variable.name,
    value: variable.value,
    updatedAt: variable.updated_at ?? null,
  }));
}

export async function setVariable(
  target: DeployTarget,
  environment: string,
  name: string,
  value: string,
): Promise<"created" | "updated"> {
  const key = requireSecretName(name);
  try {
    await inEnvironment(environment, () =>
      ghApi(`${envPath(target, environment)}/variables`, { method: "POST", body: { name: key, value } }),
    );
    return "created";
  } catch (error) {
    if (!(error instanceof GhError && error.status === 409)) throw error;
    await ghApi(`${envPath(target, environment)}/variables/${enc(key)}`, { method: "PATCH", body: { value } });
    return "updated";
  }
}

export async function deleteVariable(target: DeployTarget, environment: string, name: string): Promise<void> {
  await ghApi(`${envPath(target, environment)}/variables/${enc(requireSecretName(name))}`, { method: "DELETE" });
}

export async function checkConfig(
  target: DeployTarget,
  environment: string,
  branch?: string,
): Promise<DeployConfigCheck> {
  const explicit = branch?.trim();
  const mapped = target.group.environments.find((item) => item.name === environment)?.branch.trim();
  const analysisBranch = target.group.deploy?.analysisBranch?.trim() || "";
  const chainHead = mergeChainOf(target.group)[0] ?? "";
  const branchName = explicit || mapped || analysisBranch || chainHead || (await fetchRepo(target)).defaultBranch;
  if (!branchName) throw new Error("仓库没有默认分支，无法解析 workflow；请传入 branch");
  const [analysis, secrets, variables] = await Promise.all([
    analyzeWorkflow(target, workflowFileOf(target.group), branchName),
    listSecrets(target, environment),
    listVariables(target, environment),
  ]);
  const secretNames = new Set(secrets.map((secret) => secret.name));
  const variableNames = new Set(variables.map((variable) => variable.name));
  const branchSource: ConfigCheckBranchSource = explicit
    ? "explicit"
    : mapped
      ? "environments"
      : analysisBranch
        ? "analysisBranch"
        : chainHead
          ? "mergeChain"
          : "default";
  return {
    repo: fullName(target),
    environment,
    branch: branchName,
    branchSource,
    analysis,
    missingSecrets: analysis.secrets.map((secret) => secret.name).filter((name) => !secretNames.has(name)),
    missingVariables: analysis.variables.map((variable) => variable.name).filter((name) => !variableNames.has(name)),
  };
}

export async function deployOverview(target: DeployTarget): Promise<DeployOverview> {
  const [repo, branches, workflows, runs, githubEnvironments] = await Promise.all([
    fetchRepo(target),
    listBranches(target),
    listWorkflows(target),
    listRuns(target, { limit: 10 }),
    listEnvironments(target),
  ]);
  const environments: GroupEnvironment[] = target.group.environments ?? [];
  return {
    group: { id: target.group.id, name: target.group.name },
    repo,
    workflowFile: workflowFileOf(target.group),
    mergeChain: mergeChainOf(target.group),
    environments,
    githubEnvironments,
    branches,
    workflows,
    runs,
  };
}
