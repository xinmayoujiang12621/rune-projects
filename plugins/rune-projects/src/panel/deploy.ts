import { bridge, call, errorText } from "./bridge.ts";
import { badge, button, el, emptyHint, fill, icon } from "./dom.ts";
import {
  confirmDialog,
  createBranchDialog,
  dispatchDialog,
  nameDialog,
  secretDialog,
  variableDialog,
} from "./dialogs.ts";
import type {
  DeployCompare,
  DeployConfigCheck,
  DeployJob,
  DeployOverview,
  DeployRun,
  DeploySecret,
  DeployStep,
  DeployVariable,
  DispatchInput,
} from "../node/core/types.ts";
import type { Detail } from "./model.ts";

/**
 * 「部署」标签页：服务组 ↔ GitHub 仓库的操作面（运行 / 分支 / 环境）。
 * GitHub 调用全部走 Node 侧的面板工具；写操作在这里先弹确认框。
 * 详情轮询只同步服务组下拉；GitHub 数据按需加载，仅在有进行中的运行时才轮询。
 */

export interface DeployTabView {
  node: HTMLElement;
  update(): void;
  dispose(): void;
}

export type Toast = (message: string, kind?: "info" | "error" | "success") => void;

type Section = "runs" | "branches" | "environments";

interface ChainStep {
  base: string;
  head: string;
  compare: DeployCompare | null;
  /** 这一环的对比失败时的原因（如远端没有这个分支）；有值时不再显示「检查中…」。 */
  error?: string;
}

export type DeploySection = Section;

/** 供深链接（#tab=deploy&deploy=runs|branches|environments）指定进入哪个分区。 */
export function setDeploySection(section: DeploySection): void {
  view.section = section;
}

/** 跨重渲染保留的界面状态（切到别的标签页再回来不丢上下文）。 */
const view = {
  groupId: null as string | null,
  section: "runs" as Section,
  workflowId: "",
  runId: null as number | null,
  jobId: null as number | null,
  logText: "",
  base: "",
  head: "",
  compare: null as DeployCompare | null,
  chain: [] as ChainStep[],
  environment: "",
  secrets: null as DeploySecret[] | null,
  variables: null as DeployVariable[] | null,
  check: null as DeployConfigCheck | null,
  checkError: null as string | null,
};

const RUN_POLL_MS = 5000;
const RUN_ACTIVE = new Set(["queued", "in_progress", "waiting", "requested", "pending", "action_required"]);
const SECTIONS: Array<[Section, string]> = [
  ["runs", "运行"],
  ["branches", "分支"],
  ["environments", "环境"],
];

function timeAgo(iso: string): string {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return iso;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时前` : iso.slice(0, 10);
}

function isActive(status: string): boolean {
  return RUN_ACTIVE.has(status);
}

function runBadge(run: Pick<DeployRun, "status" | "conclusion">): HTMLElement {
  if (isActive(run.status)) return badge("进行中", "badge-warn");
  if (run.status !== "completed") return badge(run.status, "badge-muted");
  switch (run.conclusion) {
    case "success":
      return badge("成功", "badge-ok");
    case "failure":
      return badge("失败", "badge-bad");
    case "timed_out":
      return badge("超时", "badge-bad");
    case "cancelled":
      return badge("已取消", "badge-muted");
    case "skipped":
      return badge("跳过", "badge-muted");
    default:
      return badge(run.conclusion ?? "完成", "badge-muted");
  }
}

function resultBadge(status: string, conclusion: string | null): HTMLElement {
  if (isActive(status)) return badge("进行中", "badge-warn");
  if (conclusion === "success") return badge("成功", "badge-ok");
  if (conclusion === "failure" || conclusion === "timed_out") return badge("失败", "badge-bad");
  if (conclusion === "cancelled") return badge("已取消", "badge-muted");
  if (conclusion === "skipped") return badge("跳过", "badge-muted");
  return badge(conclusion || status || "等待", "badge-muted");
}

function stepMark(step: DeployStep): string {
  if (step.conclusion === "success") return "✓";
  if (step.conclusion === "failure" || step.conclusion === "timed_out") return "✗";
  if (step.conclusion === "cancelled" || step.conclusion === "skipped") return "−";
  return step.status === "in_progress" ? "●" : "○";
}

function planOf(compare: DeployCompare): string {
  if (compare.aheadBy === 0 && compare.behindBy === 0) return "already-up-to-date";
  if (compare.aheadBy === 0) return "nothing-to-merge";
  return compare.behindBy === 0 ? "fast-forward" : "merge";
}

function planBadge(plan: string): HTMLElement {
  switch (plan) {
    case "fast-forward":
      return badge("可快进", "badge-ok");
    case "merge":
      return badge("需合并提交", "badge-warn");
    case "nothing-to-merge":
      return badge("无新提交", "badge-muted");
    default:
      return badge("已同步", "badge-muted");
  }
}

function compareBadges(compare: DeployCompare): HTMLElement {
  return el(
    "span",
    { class: "compare-badges" },
    badge(`${compare.head} 领先 ${compare.aheadBy}`, compare.aheadBy > 0 ? "badge-ok" : "badge-muted"),
    badge(`落后 ${compare.behindBy}`, compare.behindBy > 0 ? "badge-warn" : "badge-muted"),
    planBadge(planOf(compare)),
  );
}

function externalLink(label: string, href: string): HTMLButtonElement {
  return button(label, () => void bridge().openExternal({ href }), { class: "btn-ghost", title: href });
}

function select(
  options: Array<[string, string]>,
  value: string,
  attrs: Record<string, unknown>,
): HTMLSelectElement {
  return el(
    "select",
    attrs,
    options.map(([optionValue, label]) => el("option", { value: optionValue, selected: optionValue === value }, label)),
  );
}

/** 分支名等「值即标签」的下拉选项。 */
function pairs(names: string[]): Array<[string, string]> {
  return names.map((name) => [name, name]);
}

function resetContext(): void {
  view.runId = null;
  view.jobId = null;
  view.logText = "";
  view.compare = null;
  view.chain = [];
  view.environment = "";
  view.secrets = null;
  view.variables = null;
  view.check = null;
  view.checkError = null;
}

export function deployTab(toast: Toast, current: () => Detail): DeployTabView {
  let overview: DeployOverview | null = null;
  let jobs: DeployJob[] | null = null;
  let runsListNode: HTMLElement | null = null;
  let runsDetailNode: HTMLElement | null = null;
  let loadSeq = 0;
  let groupSignature = "";
  const busy = new Set<string>();

  const boundGroups = () => current().groups.filter((group) => group.repoUrl.trim().length > 0);

  const args = (action: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    projectId: current().project.id,
    groupId: view.groupId,
    action,
    ...extra,
  });

  /** 防重入地执行一个动作：期间禁用触发它的按钮，失败以轻提示报错。 */
  async function act(key: string, source: HTMLElement | null, run: () => Promise<void>): Promise<void> {
    if (busy.has(key)) return;
    busy.add(key);
    source?.setAttribute("disabled", "");
    try {
      await run();
    } catch (error) {
      toast(errorText(error), "error");
    } finally {
      busy.delete(key);
      source?.removeAttribute("disabled");
    }
  }

  /* ---------------- 骨架 ---------------- */

  const groupSelect = el("select", { class: "deploy-group", "aria-label": "服务组", title: "要操作的服务组" });
  groupSelect.addEventListener("change", () => {
    view.groupId = groupSelect.value;
    resetContext();
    void loadAll();
  });
  const repoLabel = el("span", { class: "deploy-repo" });
  const sectionBar = el(
    "div",
    { class: "seg", role: "tablist" },
    SECTIONS.map(([id, label]) =>
      el(
        "button",
        {
          type: "button",
          role: "tab",
          class: `seg-item${view.section === id ? " active" : ""}`,
          onClick: () => {
            view.section = id;
            renderSectionBar();
            renderBody();
            if (!overview) return;
            if (id === "branches") void act("chain", null, loadChain);
            if (id === "environments") void act("env", null, loadEnvironment);
          },
        },
        label,
      ),
    ),
  );
  const body = el("div", { class: "deploy-body" });
  const node = el(
    "div",
    { class: "deploy-tab" },
    el(
      "div",
      { class: "toolbar deploy-head" },
      el("span", { class: "muted" }, "服务组"),
      groupSelect,
      repoLabel,
      el("span", { class: "spacer" }),
      button(icon("refresh"), (event) => void act("reload", event.currentTarget as HTMLButtonElement, loadAll), {
        class: "btn-icon",
        title: "刷新",
      }),
    ),
    sectionBar,
    body,
  );

  function renderSectionBar(): void {
    sectionBar.querySelectorAll<HTMLElement>(".seg-item").forEach((item, index) => {
      item.classList.toggle("active", SECTIONS[index]?.[0] === view.section);
    });
  }

  function renderHead(): void {
    fill(
      repoLabel,
      overview
        ? [
            el("span", { class: "mono" }, overview.repo.fullName),
            el("span", { class: "muted" }, overview.workflowFile),
            externalLink("GitHub ↗", overview.repo.url),
          ]
        : [],
    );
  }

  function renderBody(): void {
    runsListNode = null;
    runsDetailNode = null;
    if (!view.groupId) {
      fill(
        body,
        emptyHint("还没有服务组绑定 GitHub 仓库。到「服务管理」里编辑服务组，把仓库地址填成 owner/repo 或 GitHub 链接。"),
      );
      return;
    }
    if (!overview) return;
    fill(
      body,
      view.section === "runs" ? runsSection() : view.section === "branches" ? branchesSection() : environmentsSection(),
    );
  }

  async function loadAll(): Promise<void> {
    const seq = ++loadSeq;
    overview = null;
    renderHead();
    if (!view.groupId) {
      renderBody();
      return;
    }
    fill(body, emptyHint("正在从 GitHub 加载…"));
    try {
      const result = await call<DeployOverview>("panel_deploy", args("overview"));
      if (seq !== loadSeq) return;
      overview = result;
      view.chain = [];
      renderHead();
      renderBody();
      if (view.section === "branches") void act("chain", null, loadChain);
      if (view.section === "environments") void act("env", null, loadEnvironment);
    } catch (error) {
      if (seq !== loadSeq) return;
      fill(body, el("div", { class: "alert" }, errorText(error)));
    }
  }

  /** 服务组增删改名时同步下拉；当前选中的服务组不再可用则换到第一个并重新加载。 */
  function syncGroups(): boolean {
    const groups = boundGroups();
    const signature = groups.map((group) => `${group.id}:${group.name}`).join("|");
    if (signature !== groupSignature) {
      groupSignature = signature;
      fill(groupSelect, groups.map((group) => el("option", { value: group.id, selected: group.id === view.groupId }, group.name)));
    }
    if (groups.some((group) => group.id === view.groupId)) return false;
    view.groupId = groups[0]?.id ?? null;
    resetContext();
    return true;
  }

  /* ---------------- 运行 ---------------- */

  function runRow(run: DeployRun): HTMLElement {
    return el(
      "div",
      {
        class: `run${view.runId === run.id ? " active" : ""}`,
        role: "button",
        tabIndex: 0,
        onClick: () => void selectRun(run.id),
        onKeydown: (event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            void selectRun(run.id);
          }
        },
      },
      runBadge(run),
      el(
        "div",
        { class: "run-main" },
        el("div", { class: "run-title" }, run.displayTitle || run.name, el("span", { class: "muted mono" }, `#${run.number}`)),
        el(
          "div",
          { class: "run-sub" },
          el("span", {}, run.name),
          el("span", { class: "mono" }, `${run.branch} @ ${run.sha}`),
          el("span", {}, run.event),
          el("span", { class: "muted" }, timeAgo(run.createdAt)),
        ),
      ),
      run.url ? externalLink("GitHub ↗", run.url) : null,
    );
  }

  function jobRow(job: DeployJob): HTMLElement {
    const expanded = view.jobId === job.id;
    return el(
      "div",
      { class: "job" },
      el(
        "div",
        { class: "job-head" },
        resultBadge(job.status, job.conclusion),
        el("span", { class: "job-name" }, job.name),
        job.startedAt ? el("span", { class: "muted" }, `开始于 ${timeAgo(job.startedAt)}`) : null,
        el("span", { class: "spacer" }),
        button(expanded ? "收起日志" : "日志", (event) => void toggleLog(job.id, event.currentTarget as HTMLButtonElement)),
      ),
      job.steps.length === 0
        ? null
        : el(
            "div",
            { class: "steps" },
            job.steps.map((step) =>
              el(
                "span",
                {
                  class: `step-chip${step.conclusion === "failure" || step.conclusion === "timed_out" ? " step-failed" : ""}`,
                  title: `${step.name}：${step.conclusion ?? step.status}`,
                },
                el("i", {}, stepMark(step)),
                step.name,
              ),
            ),
          ),
      expanded && view.logText ? el("pre", { class: "log-view deploy-log", tabindex: "0" }, view.logText) : null,
    );
  }

  function runDetail(run: DeployRun | undefined): HTMLElement {
    const list = jobs ?? [];
    return el(
      "div",
      { class: "deploy-detail" },
      el(
        "div",
        { class: "detail-bar" },
        run ? runBadge(run) : null,
        el("strong", {}, run?.displayTitle || run?.name || `运行 #${view.runId}`),
        run
          ? el("span", { class: "muted mono" }, `${run.branch} @ ${run.sha} · ${run.event} · ${timeAgo(run.createdAt)}`)
          : null,
        el("span", { class: "spacer" }),
        run?.url ? externalLink("GitHub ↗", run.url) : null,
        run && isActive(run.status)
          ? button([icon("stop"), " 取消运行"], (event) => void cancelRun(run, event.currentTarget as HTMLButtonElement))
          : null,
        run && run.status === "completed"
          ? button([icon("restart"), " 重新运行"], (event) => void rerun(run, event.currentTarget as HTMLButtonElement))
          : null,
      ),
      list.length === 0 ? el("span", { class: "muted" }, "尚未产生作业。") : el("div", { class: "jobs" }, list.map(jobRow)),
    );
  }

  function fillRunsList(): void {
    if (!runsListNode) return;
    const runs = overview?.runs ?? [];
    fill(runsListNode, runs.length === 0 ? emptyHint("还没有运行记录。") : runs.map(runRow));
  }

  function fillRunsDetail(): void {
    if (!runsDetailNode) return;
    if (view.runId === null) {
      fill(runsDetailNode);
      return;
    }
    fill(runsDetailNode, runDetail(overview?.runs.find((run) => run.id === view.runId)));
  }

  function runsSection(): HTMLElement {
    const workflows = overview?.workflows ?? [];
    if (view.workflowId && !workflows.some((workflow) => String(workflow.id) === view.workflowId)) view.workflowId = "";
    const filter = select(
      [["", "全部 workflow"], ...workflows.map((workflow): [string, string] => [String(workflow.id), workflow.name])],
      view.workflowId,
      { class: "deploy-filter", "aria-label": "按 workflow 筛选", title: "按 workflow 筛选" },
    );
    filter.addEventListener("change", () => {
      view.workflowId = filter.value;
      void act("runs", null, refreshRuns);
    });
    const trigger = button([icon("play"), " 触发 workflow"], () => openDispatch(), {
      class: "btn-primary",
      disabled: workflows.length === 0,
    });
    runsListNode = el("div", { class: "rows" });
    runsDetailNode = el("div");
    fillRunsList();
    fillRunsDetail();
    return el(
      "div",
      { class: "deploy-tab-inner" },
      el("div", { class: "toolbar" }, filter, el("span", { class: "spacer" }), trigger),
      el("div", { class: "card" }, el("div", { class: "card-head muted" }, "最近运行"), runsListNode),
      runsDetailNode,
    );
  }

  async function selectRun(runId: number): Promise<void> {
    view.runId = runId;
    view.jobId = null;
    view.logText = "";
    jobs = null;
    fillRunsList();
    fillRunsDetail();
    try {
      const result = await call<{ jobs: DeployJob[] }>("panel_deploy", args("run", { run: runId }));
      if (view.runId !== runId) return;
      jobs = result.jobs;
      fillRunsDetail();
    } catch (error) {
      toast(errorText(error), "error");
    }
  }

  async function toggleLog(jobId: number, source: HTMLButtonElement): Promise<void> {
    if (view.jobId === jobId) {
      view.jobId = null;
      view.logText = "";
      fillRunsDetail();
      return;
    }
    view.jobId = jobId;
    view.logText = "加载中…";
    fillRunsDetail();
    await act("log", source, async () => {
      const result = await call<{ text: string }>("panel_deploy", args("logs", { run: view.runId, jobId }));
      if (view.jobId !== jobId) return;
      view.logText = result.text || "（没有取到日志）";
      fillRunsDetail();
    });
  }

  async function refreshRuns(): Promise<void> {
    const result = await call<{ runs: DeployRun[] }>(
      "panel_deploy",
      args("runs", { workflowId: view.workflowId ? Number(view.workflowId) : undefined, limit: 20 }),
    );
    if (!overview) return;
    overview.runs = result.runs;
    if (view.runId !== null) {
      const detail = await call<{ jobs: DeployJob[] }>("panel_deploy", args("run", { run: view.runId }));
      jobs = detail.jobs;
    }
    fillRunsList();
    fillRunsDetail();
  }

  /** 有进行中的运行（或正看着一条）时才拉最新，避免常驻打 GitHub。 */
  async function pollRuns(): Promise<void> {
    if (view.section !== "runs" || !overview || busy.has("runs") || document.visibilityState === "hidden") return;
    const selected = overview.runs.find((run) => run.id === view.runId);
    if (!overview.runs.some((run) => isActive(run.status)) && !(selected && isActive(selected.status))) return;
    await act("runs", null, refreshRuns);
  }

  function openDispatch(): void {
    if (!overview) return;
    const { workflows, branches, repo, mergeChain } = overview;
    dispatchDialog({
      workflows,
      branches: branches.map((branch) => branch.name),
      defaultBranch: mergeChain[mergeChain.length - 1] || repo.defaultBranch,
      loadInputs: (workflow, branch) =>
        call<{ dispatchable: boolean; inputs: DispatchInput[] }>("panel_deploy", args("workflow-inputs", { workflow, branch })),
      onDispatch: async (workflow, branch, inputs) => {
        await call("panel_deploy", args("dispatch", { workflow, branch, inputs }));
        toast(`已在 ${branch} 上触发`, "success");
        await act("runs", null, refreshRuns);
      },
    });
  }

  async function cancelRun(run: DeployRun, source: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog(`取消这次运行？#${run.number} ${run.displayTitle || run.name}（${run.branch}）`, "取消运行", true);
    if (!ok) return;
    await act("cancel", source, async () => {
      await call("panel_deploy", args("cancel", { run: run.id }));
      toast("已请求取消", "success");
      await refreshRuns();
    });
  }

  async function rerun(run: DeployRun, source: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog(`重新运行 #${run.number} ${run.displayTitle || run.name}？会重新执行构建部署。`, "重新运行");
    if (!ok) return;
    await act("rerun", source, async () => {
      await call("panel_deploy", args("rerun", { run: run.id }));
      toast("已重新运行", "success");
      await refreshRuns();
    });
  }

  /* ---------------- 分支 ---------------- */

  function compareView(compare: DeployCompare | null): HTMLElement {
    if (!compare) return el("span", { class: "muted" }, "点「对比」查看差异");
    return el(
      "div",
      { class: "compare" },
      compareBadges(compare),
      compare.commits.length === 0
        ? el("span", { class: "muted" }, "没有差异提交")
        : el(
            "div",
            { class: "commits" },
            compare.commits.map((commit) =>
              el(
                "div",
                { class: "commit" },
                el("span", { class: "mono muted" }, commit.sha.slice(0, 7)),
                el("span", { class: "commit-message", title: commit.message }, commit.message),
                commit.author ? el("span", { class: "muted" }, commit.author) : null,
              ),
            ),
          ),
    );
  }

  async function doMerge(base: string, head: string, syncHead: boolean, source: HTMLButtonElement): Promise<void> {
    const deployBranch = overview?.mergeChain[overview.mergeChain.length - 1];
    const warning = base === deployBranch ? `\n\n${base} 是合并链终点的部署分支，合并后可能直接触发生产部署。` : "";
    const ok = await confirmDialog(
      `把 ${head} 合并到 ${base}？能快进就快进，否则生成合并提交。${warning}`,
      "合并",
      base === deployBranch,
    );
    if (!ok) return;
    await act("merge", source, async () => {
      const result = await call<{ result?: string }>("panel_deploy", args("merge", { base, head, syncHead }));
      toast(result.result ?? "已合并", "success");
      await loadAll();
    });
  }

  function chainRow(step: ChainStep): HTMLElement {
    const compare = step.compare;
    const upToDate = compare !== null && compare.aheadBy === 0;
    return el(
      "div",
      { class: "row chain-row" },
      el("span", { class: "mono" }, step.head),
      el("span", { class: "muted" }, "→"),
      el("span", { class: "mono" }, step.base),
      el("span", { class: "spacer" }),
      compare
        ? compareBadges(compare)
        : step.error
          ? el("span", { class: "chain-error", title: step.error }, step.error)
          : el("span", { class: "muted" }, "检查中…"),
      button("合并", (event) => void doMerge(step.base, step.head, true, event.currentTarget as HTMLButtonElement), {
        disabled: !compare || upToDate,
        title: upToDate ? "已是最新" : undefined,
      }),
    );
  }

  async function loadChain(): Promise<void> {
    const chain = overview?.mergeChain ?? [];
    const steps: ChainStep[] = chain.slice(0, -1).map((head, index) => ({ head, base: chain[index + 1] ?? "", compare: null }));
    view.chain = steps;
    renderBody();
    const results = await Promise.allSettled(
      steps.map((step) => call<DeployCompare>("panel_deploy", args("compare", { base: step.base, head: step.head }))),
    );
    if ((overview?.mergeChain ?? []).join() !== chain.join() || view.section !== "branches") return;
    results.forEach((result, index) => {
      // 失败的那一环要把原因显示出来，否则会永远停在「检查中…」
      if (result.status === "fulfilled") steps[index]!.compare = result.value;
      else steps[index]!.error = errorText(result.reason);
    });
    view.chain = steps;
    renderBody();
  }

  function branchesSection(): HTMLElement {
    const names = (overview?.branches ?? []).map((branch) => branch.name);
    const chain = overview?.mergeChain ?? [];
    const pick = (value: string, fallback: string): string =>
      names.includes(value) ? value : names.includes(fallback) ? fallback : (names[0] ?? "");
    view.base = pick(view.base, chain[chain.length - 1] ?? overview?.repo.defaultBranch ?? "");
    view.head = pick(view.head, chain[0] ?? (names.find((name) => name !== view.base) ?? ""));
    const baseSelect = select(pairs(names), view.base, {
      class: "branch-select",
      "aria-label": "目标分支",
      title: "目标分支（被合并入的一方）",
    });
    const headSelect = select(pairs(names), view.head, {
      class: "branch-select",
      "aria-label": "来源分支",
      title: "来源分支",
    });
    baseSelect.addEventListener("change", () => {
      view.base = baseSelect.value;
    });
    headSelect.addEventListener("change", () => {
      view.head = headSelect.value;
    });
    const syncCheck = el("input", { type: "checkbox", title: "生成合并提交后，把来源分支快进到目标分支" });
    const mergeCompare = el("div");
    const renderMergeCompare = (): void => {
      const match = view.compare && view.compare.base === view.base && view.compare.head === view.head ? view.compare : null;
      fill(mergeCompare, compareView(match));
    };
    renderMergeCompare();
    const compareButton = button("对比", (event) =>
      act("compare", event.currentTarget as HTMLButtonElement, async () => {
        view.base = baseSelect.value;
        view.head = headSelect.value;
        view.compare = await call<DeployCompare>("panel_deploy", args("compare", { base: view.base, head: view.head }));
        renderMergeCompare();
      }),
    );
    const mergeButton = button(
      "合并",
      (event) => void doMerge(baseSelect.value, headSelect.value, syncCheck.checked, event.currentTarget as HTMLButtonElement),
      { class: "btn-primary", disabled: names.length === 0 },
    );
    const createButton = button([icon("plus"), " 新建分支"], () => openCreateBranch(names), { disabled: names.length === 0 });
    return el(
      "div",
      { class: "deploy-tab-inner" },
      chain.length >= 2
        ? el(
            "div",
            { class: "card" },
            el("div", { class: "card-head muted" }, "合并链 ", el("span", { class: "mono" }, chain.join(" → "))),
            view.chain.length === 0 ? el("div", { class: "chain-hint muted" }, "正在检查各段状态…") : el("div", { class: "rows" }, view.chain.map(chainRow)),
          )
        : null,
      el(
        "div",
        { class: "card" },
        el("div", { class: "card-head muted" }, "分支对比与合并"),
        el(
          "div",
          { class: "merge-bar" },
          headSelect,
          el("span", { class: "muted" }, "→"),
          baseSelect,
          compareButton,
          el("span", { class: "spacer" }),
          el("label", { class: "check" }, syncCheck, " 同步来源分支"),
          mergeButton,
        ),
        mergeCompare,
      ),
      el("div", { class: "toolbar" }, createButton),
    );
  }

  function openCreateBranch(names: string[]): void {
    createBranchDialog({
      branches: names,
      onCreated: async (branch, from) => {
        await call("panel_deploy", args("create-branch", { branch, from }));
        toast(`已基于 ${from} 创建分支 ${branch}`, "success");
        await loadAll();
      },
    });
  }

  /* ---------------- 环境 ---------------- */

  function missingRow(name: string, kind: "secret" | "variable"): HTMLElement {
    return el(
      "div",
      { class: "row" },
      el("span", { class: "mono" }, name),
      el("span", { class: "spacer" }),
      button([icon("plus"), kind === "secret" ? " 添加 secret" : " 添加变量"], () => (kind === "secret" ? openSecret(name) : openVariable(name))),
    );
  }

  function missingGroup(title: string, names: string[], kind: "secret" | "variable"): HTMLElement {
    return el(
      "div",
      { class: "missing-group" },
      el("div", { class: "muted" }, title),
      el("div", { class: "rows" }, names.map((name) => missingRow(name, kind))),
    );
  }

  function checkCard(): HTMLElement {
    const check = view.check;
    let content: HTMLElement;
    if (view.checkError) {
      content = el("div", { class: "alert" }, view.checkError);
    } else if (!check) {
      content = el("span", { class: "muted" }, "加载中…");
    } else if (!check.analysis.found) {
      content = el(
        "div",
        { class: "alert" },
        `分支 ${check.branch} 上找不到 ${overview?.workflowFile ?? ""}，无法解析所需配置。可在服务组里调整「部署 workflow」或环境对应的分支。`,
      );
    } else if (check.missingSecrets.length === 0 && check.missingVariables.length === 0) {
      content = el(
        "div",
        { class: "deploy-ready" },
        badge("配置齐全", "badge-ok"),
        el(
          "span",
          { class: "muted" },
          `workflow 引用的 ${check.analysis.secrets.length} 个 secret、${check.analysis.variables.length} 个变量都已配置`,
        ),
      );
    } else {
      content = el(
        "div",
        { class: "missing" },
        check.missingSecrets.length > 0 ? missingGroup("缺少 secret", check.missingSecrets, "secret") : null,
        check.missingVariables.length > 0 ? missingGroup("缺少变量", check.missingVariables, "variable") : null,
      );
    }
    return el(
      "div",
      { class: "card" },
      el(
        "div",
        { class: "card-head muted" },
        "配置清单",
        check ? el("span", { class: "mono" }, `按分支 ${check.branch} 解析${check.branchSource === "default" ? "（仓库默认）" : ""}`) : null,
      ),
      content,
    );
  }

  function listCard<T>(
    title: string,
    hint: string,
    items: T[] | null,
    row: (item: T) => HTMLElement,
    action: HTMLButtonElement,
  ): HTMLElement {
    return el(
      "div",
      { class: "card" },
      el("div", { class: "card-head" }, el("span", { class: "muted" }, title), el("span", { class: "spacer" }), action),
      el("div", { class: "card-hint muted" }, hint),
      items === null
        ? el("div", { class: "chain-hint muted" }, "加载中…")
        : items.length === 0
          ? emptyHint("暂无")
          : el("div", { class: "rows" }, items.map(row)),
    );
  }

  function environmentsSection(): HTMLElement {
    const environments = overview?.githubEnvironments ?? [];
    if (!environments.includes(view.environment)) {
      view.environment = environments[0] ?? "";
      view.secrets = null;
      view.variables = null;
      view.check = null;
      view.checkError = null;
    }
    const envSelect = select(pairs(environments), view.environment, {
      class: "branch-select",
      "aria-label": "Environment",
      title: "GitHub Environment",
    });
    envSelect.addEventListener("change", () => {
      view.environment = envSelect.value;
      view.secrets = null;
      view.variables = null;
      view.check = null;
      view.checkError = null;
      renderBody();
      void act("env", null, loadEnvironment);
    });
    const create = button([icon("plus"), " 新建环境"], () => openCreateEnvironment());
    const remove = button("删除环境", (event) => void removeEnvironment(event.currentTarget as HTMLButtonElement), {
      class: "btn-danger-ghost",
      disabled: !view.environment,
    });
    const check = button([icon("refresh"), " 检查配置"], (event) => void act("env", event.currentTarget as HTMLButtonElement, loadEnvironment), {
      disabled: !view.environment,
    });
    const secretsCard = listCard(
      "Secrets",
      "只显示名称；值保存后不可查看",
      view.secrets,
      (secret) =>
        el(
          "div",
          { class: "row" },
          el("span", { class: "mono" }, secret.name),
          secret.updatedAt ? el("span", { class: "muted" }, `更新于 ${timeAgo(secret.updatedAt)}`) : null,
          el("span", { class: "spacer" }),
          button(icon("trash"), (event) => void removeSecret(secret.name, event.currentTarget as HTMLButtonElement), {
            class: "btn-icon",
            title: `删除 ${secret.name}`,
          }),
        ),
      button([icon("plus"), " 添加"], () => openSecret(), { class: "btn-primary" }),
    );
    const variablesCard = listCard(
      "Variables",
      "变量是明文保存的",
      view.variables,
      (variable) =>
        el(
          "div",
          { class: "row" },
          el("span", { class: "row-main" },
            el("span", { class: "mono" }, variable.name),
            el("span", { class: "row-sub" }, variable.value),
          ),
          button("编辑", () => openVariable(variable.name, variable.value)),
          button(icon("trash"), (event) => void removeVariable(variable.name, event.currentTarget as HTMLButtonElement), {
            class: "btn-icon",
            title: `删除 ${variable.name}`,
          }),
        ),
      button([icon("plus"), " 添加"], () => openVariable(), { class: "btn-primary" }),
    );
    return el(
      "div",
      { class: "deploy-tab-inner" },
      el("div", { class: "toolbar" }, envSelect, create, remove, el("span", { class: "spacer" }), check),
      view.environment ? [checkCard(), el("div", { class: "pair" }, secretsCard, variablesCard)] : emptyHint("这个仓库还没有 Environment。点「新建环境」创建。"),
    );
  }

  async function loadEnvironment(): Promise<void> {
    const environment = view.environment;
    if (!environment) return;
    const [secrets, variables, check] = await Promise.all([
      call<{ secrets: DeploySecret[] }>("panel_deploy", args("secrets", { environment })).catch((error: unknown) => {
        toast(errorText(error), "error");
        return { secrets: [] };
      }),
      call<{ variables: DeployVariable[] }>("panel_deploy", args("variables", { environment })).catch((error: unknown) => {
        toast(errorText(error), "error");
        return { variables: [] };
      }),
      call<DeployConfigCheck>("panel_deploy", args("config-check", { environment })).then(
        (value): DeployConfigCheck | string => value,
        (error: unknown): string => errorText(error),
      ),
    ]);
    if (view.environment !== environment || view.section !== "environments") return;
    view.secrets = secrets.secrets;
    view.variables = variables.variables;
    if (typeof check === "string") {
      view.check = null;
      view.checkError = check;
    } else {
      view.check = check;
      view.checkError = null;
    }
    renderBody();
  }

  function openSecret(name?: string): void {
    secretDialog({
      name,
      onSaved: async (secretName, value) => {
        await call("panel_deploy", args("set-secret", { environment: view.environment, name: secretName, value }));
        toast(`已保存 secret ${secretName}`, "success");
        await loadEnvironment();
      },
    });
  }

  function openVariable(name?: string, value?: string): void {
    variableDialog({
      name,
      value,
      onSaved: async (variableName, variableValue) => {
        await call("panel_deploy", args("set-variable", { environment: view.environment, name: variableName, value: variableValue }));
        toast(`已保存变量 ${variableName}`, "success");
        await loadEnvironment();
      },
    });
  }

  async function removeSecret(name: string, source: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog(`删除 secret「${name}」？此操作不可撤销，依赖它的部署会失败。`, "删除", true);
    if (!ok) return;
    await act("secret", source, async () => {
      await call("panel_deploy", args("delete-secret", { environment: view.environment, name }));
      toast(`已删除 secret ${name}`, "success");
      await loadEnvironment();
    });
  }

  async function removeVariable(name: string, source: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog(`删除变量「${name}」？依赖它的部署会失败。`, "删除", true);
    if (!ok) return;
    await act("variable", source, async () => {
      await call("panel_deploy", args("delete-variable", { environment: view.environment, name }));
      toast(`已删除变量 ${name}`, "success");
      await loadEnvironment();
    });
  }

  function openCreateEnvironment(): void {
    nameDialog({
      title: "新建 Environment",
      label: "环境名",
      hint: "新建的是一套独立的 secrets 与 variables",
      confirmLabel: "创建",
      placeholder: "如 staging",
      onSaved: async (name) => {
        const result = await call<{ environments: string[] }>("panel_deploy", args("create-environment", { environment: name }));
        if (overview) overview.githubEnvironments = result.environments;
        view.environment = name;
        view.secrets = null;
        view.variables = null;
        view.check = null;
        view.checkError = null;
        toast(`已新建环境 ${name}`, "success");
        renderBody();
        await act("env", null, loadEnvironment);
      },
    });
  }

  async function removeEnvironment(source: HTMLButtonElement): Promise<void> {
    const environment = view.environment;
    const ok = await confirmDialog(
      `删除 Environment「${environment}」？其下全部 secrets 与 variables 会一并删除，引用它的部署会失败。`,
      "删除环境",
      true,
    );
    if (!ok) return;
    await act("environment", source, async () => {
      const result = await call<{ environments: string[] }>("panel_deploy", args("delete-environment", { environment }));
      if (overview) overview.githubEnvironments = result.environments;
      view.environment = "";
      view.secrets = null;
      view.variables = null;
      view.check = null;
      view.checkError = null;
      toast(`已删除环境 ${environment}`, "success");
      renderBody();
    });
  }

  /* ---------------- 启动 ---------------- */

  syncGroups();
  renderSectionBar();
  void loadAll();
  const timer = window.setInterval(() => void pollRuns(), RUN_POLL_MS);

  return {
    node,
    update() {
      if (syncGroups()) void loadAll();
    },
    dispose() {
      window.clearInterval(timer);
      loadSeq += 1;
    },
  };
}
