import { bridge, call, errorText } from "./bridge.ts";
import { deployTab, setDeploySection, type DeploySection } from "./deploy.ts";
import { badge, button, el, emptyHint, fill, icon } from "./dom.ts";
import { confirmDialog, directoryDialog, groupDialog, projectDialog, scanDialog, serviceDialog } from "./dialogs.ts";
import type { MicroserviceStatus, Todo } from "../node/core/types.ts";
import type { ActionResult, Detail, GroupCard, Launcher, Overview, OverviewProject, PhaseStep, ServiceCard } from "./model.ts";

/**
 * 「项目」面板：项目总览 → 项目详情（服务管理 / 日志 / 待办 / 部署）。
 * 页面骨架只在导航时重建；轮询只刷新状态区域，不打断输入框与日志滚动位置。
 */

type Tab = "services" | "logs" | "todos" | "deploy";

interface TabView {
  node: HTMLElement;
  update(): void;
  /** 离开该标签页时调用：停掉标签页自己的定时器等资源。 */
  dispose?(): void;
}

interface PortBusy {
  port: number;
  holders: string;
}

interface State {
  overview: Overview | null;
  overviewJson: string;
  detail: Detail | null;
  tab: Tab;
  selectedServiceId: string | null;
  logFilter: string;
  logText: string;
  autoScroll: boolean;
  logLines: number;
  busy: Set<string>;
  bootError: string | null;
  polling: boolean;
}

const POLL_MS = 3000;
const LOG_POLL_MS = 1000;
const LOG_LINE_OPTIONS = [100, 300, 1000, 4000];
const TABS: Array<[Tab, string]> = [
  ["services", "服务管理"],
  ["logs", "日志"],
  ["todos", "待办"],
  ["deploy", "部署"],
];
const PRIORITY_LABEL: Record<Todo["priority"], string> = { high: "高", medium: "中", low: "低" };

const state: State = {
  overview: null,
  overviewJson: "",
  detail: null,
  tab: "services",
  selectedServiceId: null,
  logFilter: "",
  logText: "",
  autoScroll: true,
  logLines: 300,
  busy: new Set(),
  bootError: null,
  polling: false,
};

let currentTab: TabView | null = null;
let renderLogView: (() => void) | null = null;
let logPolling = false;
let toastTimer: number | undefined;

function app(): HTMLElement {
  return document.getElementById("app") as HTMLElement;
}

function live(): Detail {
  if (!state.detail) throw new Error("项目详情尚未加载");
  return state.detail;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/* ---------------- 通用 ---------------- */

function toast(message: string, kind: "info" | "error" | "success" = "info"): void {
  let node = document.getElementById("toast");
  if (!node) {
    node = el("div", { id: "toast", role: "status" });
    document.body.appendChild(node);
  }
  node.className = `toast toast-${kind} show`;
  node.textContent = message;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node?.classList.remove("show"), kind === "error" ? 9000 : 3500);
}

function applyHostContext(): void {
  const context = bridge().hostContext;
  if (!context) return;
  if (context.theme) document.documentElement.dataset.theme = context.theme === "dark" ? "dark" : "light";
  const variables = context.styles?.variables;
  if (!variables) return;
  for (const [name, value] of Object.entries(variables)) {
    if (name.startsWith("--") && typeof value === "string") document.documentElement.style.setProperty(name, value);
  }
}

function copyViaExecCommand(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "true");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制到剪贴板", "success");
    return;
  } catch {
    if (copyViaExecCommand(text)) {
      toast("已复制到剪贴板", "success");
      return;
    }
    toast("复制失败：视图未获剪贴板授权", "error");
  }
}

function allCards(detail: Detail): ServiceCard[] {
  return [...detail.groups.flatMap((group) => group.services), ...detail.ungrouped];
}

function findCard(detail: Detail, serviceId: string | null): ServiceCard | undefined {
  return serviceId ? allCards(detail).find((card) => card.id === serviceId) : undefined;
}

function isRunning(card: ServiceCard): boolean {
  return card.runtime.status === "running";
}

function launcherBadge(launcher: Launcher): HTMLElement {
  return launcher === "extension-host"
    ? badge("扩展宿主托管 · 服务跨会话持久", "badge-ok")
    : badge("会话托管 · 服务随会话回收", "badge-warn");
}

function parsePortBusy(message: string): PortBusy | null {
  const match = /PORT_BUSY::(\{[^\n]*?\})/.exec(message);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as { port?: number; processes?: Array<{ pid: number; name: string }> };
    const holders = (parsed.processes ?? []).map((item) => `PID ${item.pid} ${item.name}`).join("、");
    return { port: parsed.port ?? 0, holders: holders || "其他进程" };
  } catch {
    return null;
  }
}

/* ---------------- 数据刷新 ---------------- */

async function fetchOverview(): Promise<void> {
  const overview = await call<Overview>("panel_overview");
  const json = JSON.stringify(overview);
  const changed = json !== state.overviewJson;
  state.overview = overview;
  state.overviewJson = json;
  if (changed && !state.detail) render();
}

async function fetchDetail(): Promise<void> {
  if (!state.detail) return;
  state.detail = await call<Detail>("panel_project", { projectId: state.detail.project.id });
}

async function refreshDetail(): Promise<void> {
  if (!state.detail) return;
  await fetchDetail();
  const head = document.getElementById("detail-head");
  if (head) fill(head, detailHead(state.detail));
  currentTab?.update();
}

async function tick(): Promise<void> {
  if (state.polling || document.visibilityState === "hidden" || state.bootError) return;
  state.polling = true;
  try {
    if (state.detail) await refreshDetail();
    else await fetchOverview();
  } catch {
    // 轮询失败不打扰用户，下一拍重试
  } finally {
    state.polling = false;
  }
}

async function runAction(
  key: string,
  args: Record<string, unknown>,
  source?: HTMLButtonElement | null,
): Promise<ActionResult | null> {
  if (state.busy.has(key)) return null;
  state.busy.add(key);
  if (source) source.disabled = true;
  try {
    try {
      return await call<ActionResult>("panel_action", args);
    } catch (error) {
      const message = errorText(error);
      const busy = parsePortBusy(message);
      if (!busy) throw error;
      const ok = await confirmDialog(
        `端口 ${busy.port} 正被 ${busy.holders} 占用。强制启动会结束这些进程后启动，继续吗？`,
        "强制启动",
        true,
      );
      if (!ok) return null;
      return await call<ActionResult>("panel_action", { ...args, force: true });
    }
  } catch (error) {
    toast(errorText(error), "error");
    return null;
  } finally {
    state.busy.delete(key);
    if (source) source.disabled = false;
    await refreshDetail().catch(() => undefined);
  }
}

async function startMany(
  key: string,
  args: Record<string, unknown>,
  source: HTMLButtonElement | null,
): Promise<void> {
  const result = await runAction(key, args, source);
  const failed = result?.failed ?? [];
  if (failed.length === 0) return;
  const summary = failed.map((item) => `${item.name}：${item.error}`).join("\n");
  if (!failed.some((item) => item.error.includes("PORT_BUSY"))) {
    toast(`有 ${failed.length} 个服务启动失败：${summary}`, "error");
    return;
  }
  const retry = await confirmDialog(
    `${failed.length} 个服务因端口被占用启动失败。是否强制启动失败项（会结束占用端口的进程）？\n\n${summary}`,
    "强制启动失败项",
    true,
  );
  if (retry) await startMany(`retry:${key}`, { ...args, force: true }, null);
}

/* ---------------- 状态徽标 ---------------- */

function statusDot(status: MicroserviceStatus): HTMLElement {
  const running = status.status === "running";
  return el("span", {
    class: `dot ${running ? "dot-on" : "dot-off"}`,
    title: running ? `运行中 · PID ${status.pid ?? "?"}` : "已停止",
  });
}

function healthBadge(status: MicroserviceStatus): HTMLElement | null {
  if (status.status !== "running" || status.healthStatus === "unknown") return null;
  return status.healthStatus === "healthy" ? badge("healthy", "badge-ok") : badge("unhealthy", "badge-bad");
}

function portHolderNote(status: MicroserviceStatus): HTMLElement | null {
  if (status.status === "running" || !status.portHeldBy) return null;
  const { pid, name } = status.portHeldBy;
  return el(
    "span",
    { class: "note-warn", title: "端口被外部进程占用：服务显示未启动，但该端口有别的进程在服务" },
    icon("warn"),
    ` 端口被 PID ${pid} ${name} 占用`,
  );
}

function ownerBadge(status: MicroserviceStatus): HTMLElement | null {
  if (status.status !== "running" || status.owner !== "external") return null;
  return badge("外部托管", "badge-warn");
}

/* ---------------- 项目总览 ---------------- */

async function deleteProjectFromOverview(project: OverviewProject): Promise<void> {
  const ok = await confirmDialog(
    `删除项目「${project.name}」？（软删除：不再显示在列表里；服务定义与数据文件保留，运行中的服务不会被停止）`,
    "删除",
    true,
  );
  if (!ok) return;
  try {
    await call("panel_delete_project", { projectId: project.id });
    await fetchOverview();
    render();
    toast("项目已删除", "success");
  } catch (error) {
    toast(errorText(error), "error");
  }
}

function projectCard(project: OverviewProject): HTMLElement {
  const remove = button(icon("trash"), (event) => {
    event.stopPropagation();
    void deleteProjectFromOverview(project);
  }, { class: "btn-icon", title: "删除项目" });
  remove.addEventListener("keydown", (event) => event.stopPropagation());
  return el(
    "div",
    {
      class: "card project-card",
      role: "button",
      tabIndex: 0,
      dataset: { project: project.id },
      onClick: () => void openProject(project.id),
      onKeydown: (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void openProject(project.id);
        }
      },
    },
    el("span", { class: "project-dot", style: { background: project.color || "#6366f1" } }),
    el(
      "div",
      { class: "project-main" },
      el("div", { class: "project-name" }, project.name, project.phaseLabel ? badge(project.phaseLabel, "badge-muted") : null),
      project.description ? el("div", { class: "project-desc" }, project.description) : null,
      el(
        "div",
        { class: "project-meta muted" },
        project.rootPath
          ? el("span", { class: "mono", title: project.rootPath }, project.rootPath)
          : el("span", {}, "未设置工作目录"),
      ),
    ),
    el(
      "div",
      { class: "project-stats" },
      el(
        "span",
        { class: `stat ${project.running > 0 ? "stat-on" : ""}` },
        el("b", {}, String(project.running)),
        ` / ${project.total} 运行中`,
      ),
      project.totalTodos > 0
        ? el(
            "span",
            { class: `stat ${project.overdueTodos > 0 ? "stat-warn" : ""}`, title: "待办：已完成 / 总数 / 逾期" },
            "待办 ",
            el("b", {}, String(project.doneTodos)),
            ` / ${project.totalTodos}`,
            project.overdueTodos > 0 ? ` · 逾期 ${project.overdueTodos}` : "",
          )
        : null,
      badge(project.phaseName, "badge-phase"),
      remove,
    ),
  );
}

function renderList(): void {
  const projects = state.overview?.projects ?? [];
  fill(
    app(),
    el(
      "div",
      { class: "page" },
      el(
        "div",
        { class: "page-head" },
        el("h1", {}, "项目"),
        el("span", { class: "muted" }, `${projects.length} 个`),
        el("span", { class: "spacer" }),
        state.overview ? launcherBadge(state.overview.launcher) : null,
        button([icon("plus"), " 新建项目"], () => projectDialog((id) => void openProject(id)), {
          class: "btn-primary",
        }),
      ),
      projects.length === 0
        ? emptyHint("还没有项目。点右上角「新建项目」，或在对话里让 agent 调用 create_project。")
        : el("div", { class: "cards" }, projects.map(projectCard)),
    ),
  );
}

async function openProject(projectId: string): Promise<void> {
  try {
    state.detail = await call<Detail>("panel_project", { projectId });
    state.tab = "services";
    const cards = allCards(state.detail);
    state.selectedServiceId = (cards.find(isRunning) ?? cards[0])?.id ?? null;
    render();
  } catch (error) {
    toast(errorText(error), "error");
  }
}

function closeProject(): void {
  state.detail = null;
  state.selectedServiceId = null;
  state.logText = "";
  render();
  void tick();
}

/* ---------------- 项目详情 ---------------- */

function phaseStepper(phases: PhaseStep[]): HTMLElement {
  return el(
    "div",
    { class: "stepper" },
    phases.map((step) =>
      el(
        "span",
        { class: `step step-${step.status}`, title: step.notes ? `${step.label}：${step.notes}` : step.label },
        el("i", {}, step.status === "completed" ? "✓" : step.status === "active" ? "●" : "○"),
        step.label,
      ),
    ),
  );
}

function detailHead(detail: Detail): HTMLElement {
  const project = detail.project;
  const cards = allCards(detail);
  const running = cards.filter(isRunning).length;
  const currentPhase =
    detail.phases.find((step) => step.status === "active")?.phase ?? detail.phases.find((step) => step.label === project.phaseName)?.phase;
  const phaseSelect = el(
    "select",
    {
      class: "phase-select",
      title: "切换项目阶段",
      onChange: async () => {
        const label = phaseSelect.selectedOptions[0]?.textContent ?? phaseSelect.value;
        const ok = await confirmDialog(`将项目阶段切换为「${label}」？当前阶段会被标记为已完成。`, "切换阶段");
        if (!ok) {
          phaseSelect.value = currentPhase ?? "";
          return;
        }
        try {
          await call("panel_transition_phase", { projectId: project.id, phase: phaseSelect.value });
          await refreshDetail();
          toast("阶段已切换", "success");
        } catch (error) {
          phaseSelect.value = currentPhase ?? "";
          toast(errorText(error), "error");
        }
      },
    },
    detail.phases.map((step) => el("option", { value: step.phase, selected: step.phase === currentPhase }, step.label)),
  );
  const allBusy = state.busy.has("all");
  return el(
    "div",
    { class: "detail-head" },
    el(
      "div",
      { class: "page-head" },
      button([icon("back"), " 项目总览"], closeProject, { class: "btn-ghost" }),
      el("span", { class: "project-dot", style: { background: project.color || "#6366f1" } }),
      el("h1", { class: "project-title", title: project.description || undefined }, project.name),
      phaseSelect,
      el(
        "span",
        { class: "head-stats" },
        project.phaseLabel ? badge(project.phaseLabel, "badge-muted") : null,
        el("span", { class: "muted" }, `服务 ${running}/${cards.length} 运行中`),
      ),
      el("span", { class: "spacer" }),
      button(
        [icon("play"), " 全部启动"],
        (event) => void startMany("all", { projectId: project.id, action: "start-all" }, event.currentTarget as HTMLButtonElement),
        { class: "btn-primary", disabled: allBusy || cards.length === 0 || running >= cards.length },
      ),
      button(
        [icon("stop"), " 全部停止"],
        (event) => void runAction("all", { projectId: project.id, action: "stop-all" }, event.currentTarget as HTMLButtonElement),
        { disabled: allBusy || running === 0 },
      ),
    ),
    el(
      "div",
      { class: "page-sub" },
      phaseStepper(detail.phases),
      el("span", { class: "spacer" }),
      el("span", { class: "path mono", title: project.rootPath || "" }, project.rootPath || "未设置工作目录"),
      button(icon("edit"), () => directoryDialog(project, () => void refreshDetail()), { class: "btn-icon", title: "设置工作目录" }),
      project.rootPath
        ? button(icon("copy"), () => void copyText(project.rootPath), { class: "btn-icon", title: "复制工作目录" })
        : null,
      launcherBadge(detail.launcher),
    ),
  );
}

function render(): void {
  if (state.bootError) {
    fill(app(), el("div", { class: "boot boot-error" }, state.bootError));
    return;
  }
  currentTab?.dispose?.();
  currentTab = null;
  renderLogView = null;
  if (!state.detail) {
    renderList();
    return;
  }
  const detail = state.detail;
  currentTab =
    state.tab === "services"
      ? servicesTab(detail)
      : state.tab === "logs"
        ? logsTab(detail)
        : state.tab === "todos"
          ? todosTab(detail)
          : deployTab(toast, () => state.detail ?? detail);
  fill(
    app(),
    el(
      "div",
      { class: "page" },
      el("div", { id: "detail-head" }, detailHead(detail)),
      el(
        "div",
        { class: "tabs", role: "tablist" },
        TABS.map(([id, label]) =>
          el(
            "button",
            {
              type: "button",
              role: "tab",
              class: `tab${state.tab === id ? " active" : ""}`,
              onClick: () => {
                state.tab = id;
                render();
                if (id === "logs") void pollLogs();
              },
            },
            label,
          ),
        ),
      ),
      el("div", { class: `tab-body tab-${state.tab}` }, currentTab.node),
    ),
  );
}

/* ---------------- 服务管理 ---------------- */

async function deleteService(card: ServiceCard): Promise<void> {
  const ok = await confirmDialog(`删除服务「${card.name}」？会先停止它并清掉日志，此操作不可撤销。`, "删除", true);
  if (!ok) return;
  try {
    await call("panel_delete_service", { projectId: live().project.id, serviceId: card.id });
    if (state.selectedServiceId === card.id) state.selectedServiceId = null;
    await refreshDetail();
    toast("服务已删除", "success");
  } catch (error) {
    toast(errorText(error), "error");
  }
}

async function deleteGroup(group: GroupCard): Promise<void> {
  const ok = await confirmDialog(`删除服务组「${group.name}」？组内服务不会被停止或删除。`, "删除", true);
  if (!ok) return;
  try {
    await call("panel_delete_group", { projectId: live().project.id, groupId: group.id });
    await refreshDetail();
    toast("服务组已删除", "success");
  } catch (error) {
    toast(errorText(error), "error");
  }
}

function serviceRow(detail: Detail, card: ServiceCard): HTMLElement {
  const status = card.runtime;
  const running = isRunning(card);
  const projectId = detail.project.id;
  const act = (action: string) => () => void runAction(`svc:${card.id}`, { projectId, action, serviceId: card.id });
  return el(
    "div",
    { class: `row${running ? " is-running" : ""}`, dataset: { service: card.id } },
    statusDot(status),
    el(
      "div",
      { class: "row-main" },
      el(
        "div",
        { class: "row-title" },
        el("span", { class: "row-name" }, card.name),
        badge(card.serviceType, `badge-type type-${card.serviceType}`),
        card.port > 0 ? el("span", { class: "mono muted" }, `:${card.port}`) : null,
        healthBadge(status),
        portHolderNote(status),
        ownerBadge(status),
      ),
      el(
        "div",
        { class: "row-sub" },
        card.dependsOn.length > 0
          ? el("span", { title: `依赖：${card.dependsOnNames.join("、")}` }, `依赖 ${card.dependsOnNames.join("、")}`)
          : null,
        card.localPath ? el("span", { class: "mono path", title: card.localPath }, card.localPath) : null,
        typeof status.lastExitCode === "number" && !running
          ? el("span", { class: `exit-code${status.lastExitCode === 0 ? "" : " bad"}` }, `上次退出码 ${status.lastExitCode}`)
          : null,
      ),
    ),
    el(
      "div",
      { class: "row-actions" },
      running
        ? [
            button([icon("stop"), " 停止"], act("stop-service"), { class: "btn-danger-ghost", title: "停止（结束整棵进程树）" }),
            button(icon("restart"), act("restart-service"), { class: "btn-icon", title: "重启" }),
          ]
        : button(
            [icon("play"), " 启动"],
            (event) =>
              void runAction(
                `svc:${card.id}`,
                { projectId, action: "start-service", serviceId: card.id },
                event.currentTarget as HTMLButtonElement,
              ),
            { class: "btn-primary-ghost", title: "启动（自动先拉起依赖）" },
          ),
      button(icon("edit"), () => serviceDialog(live(), card, () => void refreshDetail()), {
        class: "btn-icon",
        title: "编辑",
      }),
      button(icon("trash"), () => void deleteService(card), { class: "btn-icon", title: "删除" }),
    ),
  );
}

function groupSection(detail: Detail, options: { group: GroupCard | null; name: string; englishName?: string; cards: ServiceCard[] }): HTMLElement {
  const { group, name, englishName, cards } = options;
  const projectId = detail.project.id;
  const runningCount = cards.filter(isRunning).length;
  const key = `grp:${group?.id ?? "ungrouped"}`;
  const busy = state.busy.has(key);
  return el(
    "section",
    { class: "group" },
    el(
      "div",
      { class: "group-head" },
      el("span", { class: "group-name" }, name),
      englishName ? el("span", { class: "mono muted" }, englishName) : null,
      el("span", { class: "muted" }, `${runningCount}/${cards.length} 运行中`),
      group?.description ? el("span", { class: "group-desc muted", title: group.description }, group.description) : null,
      el("span", { class: "spacer" }),
      button(
        [icon("play"), " 启动"],
        (event) =>
          group
            ? void startMany(key, { projectId, action: "start-group", groupId: group.id }, event.currentTarget as HTMLButtonElement)
            : void startMany(key, { projectId, action: "start-ungrouped" }, event.currentTarget as HTMLButtonElement),
        { class: "btn-primary-ghost", disabled: busy || runningCount >= cards.length || cards.length === 0 },
      ),
      button(
        [icon("stop"), " 停止"],
        (event) =>
          void runAction(
            key,
            group ? { projectId, action: "stop-group", groupId: group.id } : { projectId, action: "stop-ungrouped" },
            event.currentTarget as HTMLButtonElement,
          ),
        { disabled: busy || runningCount === 0 },
      ),
      group
        ? [
            button(
              icon("restart"),
              (event) =>
                void runAction(
                  key,
                  { projectId, action: "restart-group", groupId: group.id },
                  event.currentTarget as HTMLButtonElement,
                ),
              { class: "btn-icon", title: "重启整组", disabled: busy },
            ),
            button(icon("edit"), () => groupDialog(live(), group.id, () => void refreshDetail()), {
              class: "btn-icon",
              title: "编辑服务组",
            }),
            button(icon("trash"), () => void deleteGroup(group), { class: "btn-icon", title: "删除服务组（不删除服务）" }),
          ]
        : null,
    ),
    el(
      "div",
      { class: "rows" },
      cards.length === 0 ? emptyHint("组内暂无服务。") : cards.map((card) => serviceRow(detail, card)),
    ),
  );
}

function servicesTab(detail: Detail): TabView {
  const list = el("div", { class: "services-list" });
  const node = el(
    "div",
    { class: "services-tab" },
    el(
      "div",
      { class: "toolbar" },
      button([icon("plus"), " 添加服务"], () => serviceDialog(live(), null, () => void refreshDetail()), { class: "btn-primary" }),
      button(
        "扫描导入",
        () =>
          scanDialog(live(), (summary) => {
            toast(summary, "success");
            void refreshDetail();
          }),
        {},
      ),
      button("新建服务组", () => groupDialog(live(), null, () => void refreshDetail()), {}),
    ),
    list,
  );
  return {
    node,
    update() {
      const current = state.detail ?? detail;
      const cards = allCards(current);
      fill(
        list,
        cards.length === 0
          ? emptyHint("项目下还没有服务。用「添加服务」手动登记，或「扫描导入」自动识别。")
          : [
              ...current.groups.map((group) => groupSection(current, { group, name: group.name, englishName: group.englishName, cards: group.services })),
              current.ungrouped.length > 0
                ? groupSection(current, { group: null, name: "未分组", cards: current.ungrouped })
                : null,
            ],
      );
    },
  };
}

/* ---------------- 日志 ---------------- */

async function pollLogs(): Promise<void> {
  if (logPolling || !state.detail || state.tab !== "logs" || !state.selectedServiceId) return;
  logPolling = true;
  try {
    const result = await call<{ text: string }>("panel_logs", {
      serviceId: state.selectedServiceId,
      lines: state.logLines,
    });
    state.logText = result.text;
    renderLogView?.();
  } catch {
    // 日志拉取失败时保留上一屏，下一拍重试
  } finally {
    logPolling = false;
  }
}

function logsTab(detail: Detail): TabView {
  const tree = el("div", { class: "log-tree" });
  const title = el("span", { class: "log-title" });
  const meta = el("span", { class: "log-meta muted" });
  const view = el("pre", { class: "log-view", tabindex: "0" });
  const search = el("input", {
    type: "search",
    class: "log-search",
    placeholder: "搜索日志…",
    value: state.logFilter,
    onInput: () => {
      state.logFilter = search.value;
      renderLog();
    },
  });
  const auto = el("input", {
    type: "checkbox",
    checked: state.autoScroll,
    onChange: () => {
      state.autoScroll = auto.checked;
      if (auto.checked) renderLog();
    },
  });
  const linesSelect = el(
    "select",
    {
      class: "lines-select",
      title: "加载行数",
      onChange: () => {
        state.logLines = Number(linesSelect.value);
        void pollLogs();
      },
    },
    LOG_LINE_OPTIONS.map((count) => el("option", { value: String(count), selected: count === state.logLines }, `${count} 行`)),
  );

  const treeItem = (card: ServiceCard) =>
    el(
      "button",
      {
        type: "button",
        class: `tree-item${card.id === state.selectedServiceId ? " active" : ""}`,
        onClick: () => {
          state.selectedServiceId = card.id;
          state.logText = "";
          updateTree();
          renderLog();
          void pollLogs();
        },
      },
      statusDot(card.runtime),
      el("span", { class: "tree-name", title: card.localPath || card.name }, card.name),
      card.port > 0 ? el("span", { class: "mono muted" }, `:${card.port}`) : null,
    );

  function updateTree(): void {
    const current = state.detail ?? detail;
    const cards = allCards(current);
    if (!findCard(current, state.selectedServiceId)) state.selectedServiceId = cards[0]?.id ?? null;
    title.textContent = findCard(current, state.selectedServiceId)?.name ?? "未选择服务";
    fill(
      tree,
      cards.length === 0
        ? emptyHint("项目下暂无服务")
        : [
            ...current.groups.map((group) =>
              group.services.length === 0
                ? null
                : el("div", { class: "tree-group" }, el("div", { class: "tree-group-name muted" }, group.name), group.services.map(treeItem)),
            ),
            current.ungrouped.length > 0
              ? el(
                  "div",
                  { class: "tree-group" },
                  current.groups.length > 0 ? el("div", { class: "tree-group-name muted" }, "未分组") : null,
                  current.ungrouped.map(treeItem),
                )
              : null,
          ],
    );
  }

  function renderLog(): void {
    const card = findCard(state.detail ?? detail, state.selectedServiceId);
    const lines = state.logText.length > 0 ? state.logText.split("\n") : [];
    const filter = state.logFilter.trim().toLowerCase();
    const shown = filter ? lines.filter((line) => line.toLowerCase().includes(filter)) : lines;
    if (lines.length === 0) {
      view.textContent = "";
      const external = card && isRunning(card) && card.runtime.owner === "external";
      meta.textContent = external
        ? "该服务由外部进程启动，日志不在本插件。"
        : "暂无日志：该服务尚未由本插件启动过。";
    } else {
      view.textContent = shown.join("\n");
      meta.textContent = filter ? `匹配 ${shown.length} / ${lines.length} 行` : `${lines.length} 行`;
    }
    if (state.autoScroll) view.scrollTop = view.scrollHeight;
  }

  renderLogView = renderLog;
  const node = el(
    "div",
    { class: "logs-tab" },
    tree,
    el(
      "div",
      { class: "log-pane" },
      el(
        "div",
        { class: "log-toolbar" },
        title,
        search,
        el("label", { class: "check" }, auto, " 自动滚动"),
        linesSelect,
        button(icon("refresh"), () => void pollLogs(), { class: "btn-icon", title: "刷新" }),
        button(
          "清空",
          async () => {
            if (!state.selectedServiceId) return;
            if (!(await confirmDialog("清空该服务的日志文件？", "清空", true))) return;
            try {
              await call("panel_action", {
                projectId: live().project.id,
                action: "clear-logs",
                serviceId: state.selectedServiceId,
              });
              state.logText = "";
              renderLog();
              toast("日志已清空", "success");
            } catch (error) {
              toast(errorText(error), "error");
            }
          },
          { title: "清空日志" },
        ),
      ),
      el("div", { class: "log-meta-bar" }, meta),
      view,
    ),
  );
  return {
    node,
    update() {
      updateTree();
      renderLog();
    },
  };
}

/* ---------------- 待办 ---------------- */

function todoRow(projectId: string, todo: Todo): HTMLElement {
  const overdue = todo.status !== "done" && todo.dueDate !== null && todo.dueDate < today();
  const save = async (patch: Record<string, unknown>): Promise<void> => {
    try {
      await call("panel_save_todo", { projectId, todo: { id: todo.id, ...patch } });
      await fetchDetail();
      currentTab?.update();
    } catch (error) {
      toast(errorText(error), "error");
    }
  };
  return el(
    "div",
    { class: `todo${todo.status === "done" ? " is-done" : ""}` },
    el("input", {
      type: "checkbox",
      checked: todo.status === "done",
      title: "标记完成",
      onChange: () => void save({ status: todo.status === "done" ? "pending" : "done" }),
    }),
    el(
      "div",
      { class: "todo-main" },
      el("div", { class: "todo-title", title: todo.description || todo.solution || undefined }, todo.title),
      el(
        "div",
        { class: "todo-sub" },
        badge(PRIORITY_LABEL[todo.priority], `badge-prio prio-${todo.priority}`),
        todo.status === "in_progress" ? badge("进行中", "badge-muted") : null,
        todo.dueDate ? el("span", { class: `due${overdue ? " overdue" : ""}` }, `截止 ${todo.dueDate}`) : null,
      ),
    ),
    button(icon("trash"), async () => {
      if (!(await confirmDialog(`删除待办「${todo.title}」？`, "删除", true))) return;
      try {
        await call("panel_delete_todo", { todoId: todo.id });
        await fetchDetail();
        currentTab?.update();
      } catch (error) {
        toast(errorText(error), "error");
      }
    }, { class: "btn-icon", title: "删除" }),
  );
}

function todosTab(detail: Detail): TabView {
  const summary = el("div", { class: "todo-summary muted" });
  const list = el("div", { class: "todo-list" });
  const titleInput = el("input", { type: "text", class: "todo-input", placeholder: "新增待办，回车添加" });
  const priority = el(
    "select",
    { class: "priority-select", title: "优先级" },
    (["high", "medium", "low"] as const).map((value) => el("option", { value, selected: value === "medium" }, PRIORITY_LABEL[value])),
  );
  const due = el("input", { type: "date", class: "due-input", title: "截止日期" });
  const add = async (): Promise<void> => {
    const title = titleInput.value.trim();
    if (!title) return;
    try {
      await call("panel_save_todo", {
        projectId: live().project.id,
        todo: { title, priority: priority.value, dueDate: due.value || undefined },
      });
      titleInput.value = "";
      due.value = "";
      await fetchDetail();
      currentTab?.update();
    } catch (error) {
      toast(errorText(error), "error");
    }
  };
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void add();
  });
  const node = el(
    "div",
    { class: "todos-tab" },
    el("div", { class: "todo-composer" }, titleInput, priority, due, button([icon("plus"), " 添加"], () => void add(), { class: "btn-primary" })),
    summary,
    list,
  );
  return {
    node,
    update() {
      const current = state.detail ?? detail;
      const todos = [...current.todos].sort((a, b) => Number(a.status === "done") - Number(b.status === "done"));
      const done = todos.filter((todo) => todo.status === "done").length;
      const overdue = todos.filter(
        (todo) => todo.status !== "done" && todo.dueDate !== null && todo.dueDate < today(),
      ).length;
      summary.textContent = todos.length === 0 ? "暂无待办" : `${done}/${todos.length} 已完成${overdue > 0 ? ` · ${overdue} 逾期` : ""}`;
      fill(list, todos.length === 0 ? emptyHint("暂无待办。在上方输入标题后回车添加。") : todos.map((todo) => todoRow(current.project.id, todo)));
    },
  };
}

/* ---------------- 启动 ---------------- */

/**
 * 深链接：#project=<id>&tab=services|logs|todos|deploy&dialog=project|service|group|scan|directory[&service=<id>][&deploy=runs|branches|environments]，
 * 用于直达某个项目的某个标签页或直接弹出某个对话框（排障与预览用）。
 */
async function applyDeepLink(): Promise<void> {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  if (params.get("dialog") === "project") {
    projectDialog((id) => void openProject(id));
    return;
  }
  const projectId = params.get("project");
  if (!projectId) return;
  const tab = params.get("tab");
  await openProject(projectId);
  if (state.detail && tab && TABS.some(([id]) => id === tab)) {
    const section = params.get("deploy") as DeploySection | null;
    if (tab === "deploy" && section && ["runs", "branches", "environments"].includes(section)) setDeploySection(section);
    state.tab = tab as Tab;
    render();
    if (tab === "logs") void pollLogs();
  }
  const dialog = params.get("dialog");
  if (!state.detail || !dialog) return;
  const detail = state.detail;
  if (dialog === "service") {
    const target = params.get("service");
    const service = [...detail.groups.flatMap((group) => group.services), ...detail.ungrouped].find((item) => item.id === target);
    serviceDialog(detail, service ?? null, () => void refreshDetail());
  } else if (dialog === "group") groupDialog(detail, null, () => void refreshDetail());
  else if (dialog === "scan") scanDialog(detail, () => undefined);
  else if (dialog === "directory") directoryDialog(detail.project, () => void refreshDetail());
}

async function boot(): Promise<void> {
  try {
    await bridge().ready();
    applyHostContext();
    bridge().subscribe(applyHostContext);
  } catch (error) {
    state.bootError = `${errorText(error)}\n\n如果是在 ZCode 之外打开的这个页面，属正常现象。`;
    render();
    return;
  }
  try {
    await fetchOverview();
    await applyDeepLink();
  } catch (error) {
    state.bootError = `面板初始化失败：${errorText(error)}`;
    render();
    return;
  }
  window.setInterval(() => void tick(), POLL_MS);
  window.setInterval(() => void pollLogs(), LOG_POLL_MS);
}

void boot();
