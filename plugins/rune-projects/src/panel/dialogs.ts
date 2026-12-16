import { call, errorText } from "./bridge.ts";
import { badge, button, el, fill } from "./dom.ts";
import type { DeployWorkflow, DispatchInput, GroupEnvironment } from "../node/core/types.ts";
import type { DetectedProject, Detail, ProjectDraft, SaveGroupPayload, SaveServicePayload, ScanResult, ServiceCard } from "./model.ts";

/** 模态框：表单（服务/服务组/项目/扫描导入/部署运维）与确认框。 */

let previousFocus: HTMLElement | null = null;

function overlay(): HTMLElement {
  return document.getElementById("overlay") as HTMLElement;
}

function close(): void {
  fill(overlay());
  overlay().classList.remove("open");
  overlay().onclick = null;
  document.removeEventListener("keydown", onKey);
  previousFocus?.focus();
  previousFocus = null;
}

function onKey(event: KeyboardEvent): void {
  if (event.key === "Escape") close();
}

function openModal(title: string, body: HTMLElement, footer: HTMLElement[]): void {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  fill(
    overlay(),
    el(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true" },
      el("div", { class: "modal-head" }, el("h2", {}, title), button("×", close, { class: "btn-ghost", title: "关闭" })),
      el("div", { class: "modal-body" }, body),
      el("div", { class: "modal-foot" }, footer),
    ),
  );
  overlay().classList.add("open");
  overlay().onclick = (event) => {
    if (event.target === overlay()) close();
  };
  document.addEventListener("keydown", onKey);
  body.querySelector<HTMLElement>("input, select, textarea")?.focus();
}

function inlineError(container: HTMLElement, error: unknown): void {
  fill(container, el("div", { class: "alert" }, errorText(error)));
}

export function confirmDialog(message: string, confirmLabel = "确定", danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      close();
      resolve(value);
    };
    openModal("请确认", el("p", { class: "confirm-text" }, message), [
      button("取消", () => done(false), { class: "btn-ghost" }),
      button(confirmLabel, () => done(true), { class: danger ? "btn-danger" : "btn-primary" }),
    ]);
  });
}

// 用 div 而非 label 包裹：勾选列表这类复合控件自带 label 行，嵌套 label 属非法 HTML（渲染错乱且点击会误触第一个勾选框）
function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) {
    control.setAttribute("aria-label", label);
  }
  return el(
    "div",
    { class: "field" },
    el("span", { class: "field-label" }, label),
    control,
    hint ? el("span", { class: "field-hint" }, hint) : null,
  );
}

function textInput(value: string, placeholder = ""): HTMLInputElement {
  return el("input", { type: "text", value, placeholder, spellcheck: "false" });
}

function numberInput(value: number): HTMLInputElement {
  return el("input", { type: "number", value: String(value), min: "0", max: "65535" });
}

function textarea(value: string, placeholder = "", rows = 4): HTMLTextAreaElement {
  return el("textarea", { value, placeholder, spellcheck: "false", rows: String(rows) });
}

function select(options: Array<[string, string]>, value: string): HTMLSelectElement {
  return el(
    "select",
    {},
    options.map(([optionValue, label]) =>
      el("option", { value: optionValue, selected: optionValue === value }, label),
    ),
  );
}

function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) throw new Error(`环境变量格式应为 KEY=VALUE：${line}`);
    env[line.slice(0, index).trim()] = line.slice(index + 1);
  }
  return env;
}

function envToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

/* ---------------- 服务表单 ---------------- */

export function serviceDialog(detail: Detail, service: ServiceCard | null, onSaved: () => void): void {
  const isNew = !service;
  const name = textInput(service?.name ?? "");
  const description = textInput(service?.description ?? "");
  const type = select(
    [
      ["custom", "custom（任意启动命令）"],
      ["fastapi", "fastapi（venv + uvicorn）"],
      ["react", "react（前端 dev server）"],
      ["desktop", "desktop（桌面端 dev）"],
    ],
    service?.serviceType ?? "custom",
  );
  const localPath = textInput(service?.localPath ?? "", "D:\\projects\\xxx\\backend");
  const port = numberInput(service?.port ?? 0);
  const startCommand = textarea(service?.startCommand ?? "", "pnpm run dev", 2);
  const venvPath = textInput(service?.venvPath ?? "", "D:\\projects\\xxx\\.venv");
  const entryPoint = textInput(service?.entryPoint ?? "", "main:app");
  const shell = select(
    [
      ["cmd", "cmd.exe（缺省）"],
      ["powershell", "powershell"],
    ],
    service?.shell ?? "cmd",
  );
  const host = textInput(service?.host ?? "0.0.0.0");
  const health = textInput(service?.healthCheckPath ?? "", "/api/health");
  const notes = textInput(service?.notes ?? "");
  const envText = textarea(envToText(service?.env ?? {}), "KEY=VALUE，每行一条");
  const errorBox = el("div");

  const others = [...detail.groups.flatMap((group) => group.services), ...detail.ungrouped].filter(
    (item) => item.id !== service?.id,
  );
  const dependsBox = el(
    "div",
    { class: "checks" },
    others.length === 0
      ? el("span", { class: "muted" }, "（项目内暂无其他服务）")
      : others.map((item) =>
          el(
            "label",
            { class: "check" },
            el("input", { type: "checkbox", value: item.id, checked: service?.dependsOn.includes(item.id) }),
            el("span", {}, item.name),
          ),
        ),
  );

  const commandField = field("启动命令", startCommand, "fastapi 类型忽略此字段；react 缺省 pnpm run dev");
  const shellField = field("执行解释器（Windows）", shell);
  const venvField = field("虚拟环境目录", venvPath);
  const entryField = field("入口", entryPoint);
  const syncType = (): void => {
    const isFastapi = type.value === "fastapi";
    commandField.hidden = isFastapi;
    shellField.hidden = isFastapi;
    venvField.hidden = !isFastapi;
    entryField.hidden = !isFastapi;
    startCommand.required = !isFastapi && type.value !== "react";
  };
  type.addEventListener("change", syncType);

  const detect = button("探测", async () => {
    const path = localPath.value.trim();
    if (!path) return;
    detect.disabled = true;
    try {
      const { detected } = await call<{ detected: DetectedProject }>("panel_detect", { path });
      if (detected.serviceType) type.value = detected.serviceType;
      if (!name.value.trim() && detected.suggestedName) name.value = detected.suggestedName;
      if (detected.port !== undefined && (Number(port.value) || 0) === 0) port.value = String(detected.port);
      if (detected.startCommand) startCommand.value = detected.startCommand;
      if (detected.venvPath) venvPath.value = detected.venvPath;
      if (detected.entryPoint) entryPoint.value = detected.entryPoint;
      syncType();
      fill(errorBox, el("div", { class: "hint" }, "已按目录内容填入建议值，请核对后保存。"));
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      detect.disabled = false;
    }
  });

  const save = button(isNew ? "登记服务" : "保存", async () => {
    save.disabled = true;
    fill(errorBox);
    try {
      const serviceName = name.value.trim();
      if (!serviceName) throw new Error("服务名称不能为空");
      const command = startCommand.value.trim();
      if (type.value === "custom" && command.length === 0) throw new Error("请填写启动命令");
      const payload: SaveServicePayload = {
        projectId: detail.project.id,
        service: {
          id: service?.id,
          name: serviceName,
          description: description.value.trim(),
          serviceType: type.value as SaveServicePayload["service"]["serviceType"],
          localPath: localPath.value.trim(),
          port: Number(port.value) || 0,
          startCommand: command,
          venvPath: venvPath.value.trim(),
          entryPoint: entryPoint.value.trim(),
          shell: shell.value as "cmd" | "powershell",
          host: host.value.trim() || "0.0.0.0",
          healthCheckPath: health.value.trim(),
          notes: notes.value,
          dependsOn: [...dependsBox.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value),
          env: parseEnv(envText.value),
        },
      };
      await call("panel_save_service", payload as unknown as Record<string, unknown>);
      close();
      onSaved();
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });

  openModal(
    isNew ? "添加服务" : `编辑服务：${service.name}`,
    el(
      "div",
      { class: "form-grid" },
      field("名称", name),
      field("类型", type),
      field("描述", description),
      field(
        "本地目录",
        el("div", { class: "inline" }, localPath, detect),
        "启动时的工作目录，填绝对路径",
      ),
      field("端口", port, "0 表示不指定；配置后启动前会做端口占用预检"),
      commandField,
      shellField,
      venvField,
      entryField,
      field("监听地址", host),
      field("健康检查路径", health, "配置后状态会显示 healthy / unhealthy"),
      field("依赖的服务", dependsBox, "启动本服务时先按依赖拓扑拉起"),
      field("环境变量", envText),
      field("备注", notes),
      errorBox,
    ),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
  syncType();
}

/* ---------------- 服务组表单 ---------------- */

type EnvironmentDraft = { name: string; branch: string; domain?: string };

/** 环境→分支的多行编辑器；行内名称或分支任一为空的行在保存时丢弃。 */
function environmentRows(initial: GroupEnvironment[]): { node: HTMLElement; read(): EnvironmentDraft[] } {
  const rows = el("div", { class: "env-rows" });
  const row = (value: Partial<GroupEnvironment>): HTMLElement => {
    const item = el(
      "div",
      { class: "env-row" },
      textInput(value.name ?? "", "环境，如 prod"),
      textInput(value.branch ?? "", "分支，如 deploy"),
      textInput(value.domain ?? "", "域名（可选）"),
    );
    item.appendChild(button("×", () => item.remove(), { class: "btn-icon", title: "移除" }));
    return item;
  };
  for (const value of initial) rows.appendChild(row(value));
  return {
    node: el("div", { class: "env-editor" }, rows, button("+ 添加环境", () => rows.appendChild(row({})))),
    read: () =>
      [...rows.querySelectorAll<HTMLElement>(".env-row")]
        .map((item) => {
          const [name, branch, domain] = item.querySelectorAll<HTMLInputElement>("input");
          return { name: name?.value.trim() ?? "", branch: branch?.value.trim() ?? "", domain: domain?.value.trim() ?? "" };
        })
        .filter((item) => item.name.length > 0 || item.branch.length > 0)
        .map((item) => (item.domain ? item : { name: item.name, branch: item.branch })),
  };
}

function parseMergeChain(text: string): string[] {
  return text.split(/->|,|，|→|>/).map((item) => item.trim()).filter((item) => item.length > 0);
}

export function groupDialog(detail: Detail, groupId: string | null, onSaved: (groupId: string) => void, title = "新建服务组"): void {
  const group = [...detail.groups].find((item) => item.id === groupId) ?? null;
  const name = textInput(group?.name ?? "");
  const englishName = textInput(group?.englishName ?? "");
  const description = textInput(group?.description ?? "");
  const localPath = textInput(group?.localPath ?? "");
  const repoUrl = textInput(group?.repoUrl ?? "", "owner/repo 或 GitHub 链接");
  const environments = environmentRows(group?.environments ?? []);
  const analysisBranch = textInput(group?.deploy?.analysisBranch ?? "", "缺省按环境映射/合并链/仓库默认分支推导");
  const mergeChain = textInput((group?.deploy?.mergeChain ?? []).join(" → "), "dev → dev-deploy-to-test → deploy");
  const workflowFile = textInput(group?.deploy?.workflowFile ?? "", ".github/workflows/build-docker.yml");
  const color = textInput(group?.color ?? "");
  const errorBox = el("div");
  const all = [...detail.groups.flatMap((item) => item.services), ...detail.ungrouped];
  const members = el(
    "div",
    { class: "checks" },
    all.length === 0
      ? el("span", { class: "muted" }, "（项目内暂无服务，可先建组后添加）")
      : all.map((service) =>
          el(
            "label",
            { class: "check" },
            el("input", {
              type: "checkbox",
              value: service.id,
              checked: group ? group.serviceIds.includes(service.id) : !detail.groups.some((item) => item.serviceIds.includes(service.id)),
            }),
            el("span", {}, service.name),
          ),
        ),
  );

  const save = button(group ? "保存" : "新建服务组", async () => {
    save.disabled = true;
    fill(errorBox);
    try {
      const groupName = name.value.trim();
      if (!groupName) throw new Error("服务组名称不能为空");
      const chain = parseMergeChain(mergeChain.value);
      const workflow = workflowFile.value.trim();
      const analysis = analysisBranch.value.trim();
      // 没填任何部署配置、原本也没有时不写 deploy，避免给无关服务组留一个空配置
      const hasDeploy = workflow.length > 0 || analysis.length > 0 || chain.length > 0 || Boolean(group?.deploy);
      const payload: SaveGroupPayload = {
        projectId: detail.project.id,
        group: {
          id: group?.id,
          name: groupName,
          englishName: englishName.value.trim(),
          description: description.value.trim(),
          localPath: localPath.value.trim(),
          repoUrl: repoUrl.value.trim(),
          environments: environments.read(),
          ...(hasDeploy
            ? { deploy: { workflowFile: workflow || undefined, analysisBranch: analysis || undefined, mergeChain: chain } }
            : {}),
          color: color.value.trim() || null,
          serviceIds: [...members.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value),
        },
      };
      const saved = await call<{ group: { id: string } }>("panel_save_group", payload as unknown as Record<string, unknown>);
      close();
      onSaved(saved.group.id);
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });

  openModal(
    group ? `编辑服务组：${group.name}` : title,
    el(
      "div",
      { class: "form-grid" },
      field("名称", name),
      field("英文代号", englishName),
      field("描述", description),
      field("本地根目录", localPath),
      field("仓库地址", repoUrl, "「部署」标签页按它操作 GitHub：分支合并、触发 Actions、环境配置"),
      field("颜色标识", color),
      field("环境 → 分支", environments.node, "每个环境对应的部署分支；检查配置清单时优先按它选解析分支"),
      field("解析分支", analysisBranch, "检查配置解析 workflow 用的分支，一般填开发分支"),
      field("合并链", mergeChain, "从开发分支到部署分支，用 → 或逗号分隔"),
      field("部署 workflow", workflowFile, "留空用 .github/workflows/build-docker.yml"),
      field("成员", members, "勾选属于该服务组的服务"),
      errorBox,
    ),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

/* ---------------- 部署运维表单 ---------------- */

type Saved<T extends unknown[]> = (...values: T) => void | Promise<void>;

/** 表单弹窗的保存骨架：必填校验 → 调用方异步保存 → 关闭；失败原地把错误显示出来。 */
function submitForm(
  save: HTMLButtonElement,
  errorBox: HTMLElement,
  run: () => Promise<void>,
): void {
  save.addEventListener("click", () => {
    fill(errorBox);
    save.disabled = true;
    run()
      .then(() => close())
      .catch((error: unknown) => inlineError(errorBox, error))
      .finally(() => {
        save.disabled = false;
      });
  });
}

export function secretDialog(options: { name?: string; onSaved: Saved<[string, string]> }): void {
  const name = textInput(options.name ?? "", "如 DEPLOY_USER");
  const value = el("input", {
    type: "password",
    placeholder: "经本机 gh 加密上传，保存后不可查看",
    spellcheck: "false",
    autocomplete: "off",
  });
  const errorBox = el("div");
  const save = button("保存", () => undefined, { class: "btn-primary" });
  submitForm(
    save,
    errorBox,
    async () => {
      if (!name.value.trim() || !value.value) throw new Error("名称与值都必须填写");
      await options.onSaved(name.value.trim(), value.value);
    },
  );
  openModal(
    "添加 secret",
    el("div", { class: "form-grid" }, field("名称", name), field("值", value), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

export function variableDialog(options: { name?: string; value?: string; onSaved: Saved<[string, string]> }): void {
  const name = textInput(options.name ?? "", "如 DEPLOY_HOST");
  const value = textInput(options.value ?? "", "变量值（明文保存）");
  const errorBox = el("div");
  const save = button("保存", () => undefined, { class: "btn-primary" });
  submitForm(
    save,
    errorBox,
    async () => {
      if (!name.value.trim()) throw new Error("名称必须填写");
      await options.onSaved(name.value.trim(), value.value);
    },
  );
  openModal(
    options.name ? "编辑变量" : "添加变量",
    el("div", { class: "form-grid" }, field("名称", name), field("值", value), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

/** 单个文本输入的弹窗：新建 Environment 等。 */
export function nameDialog(options: {
  title: string;
  label: string;
  hint?: string;
  confirmLabel: string;
  placeholder?: string;
  onSaved: Saved<[string]>;
}): void {
  const input = textInput("", options.placeholder);
  const errorBox = el("div");
  const save = button(options.confirmLabel, () => undefined, { class: "btn-primary" });
  submitForm(
    save,
    errorBox,
    async () => {
      if (!input.value.trim()) throw new Error(`${options.label}必须填写`);
      await options.onSaved(input.value.trim());
    },
  );
  openModal(
    options.title,
    el("div", { class: "form-grid" }, field(options.label, input, options.hint), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

export function createBranchDialog(options: { branches: string[]; onCreated: Saved<[string, string]> }): void {
  const branch = textInput("", "新分支名，如 feature/login");
  const from = select(
    options.branches.map((name) => [name, name]),
    options.branches[0] ?? "",
  );
  const errorBox = el("div");
  const save = button("创建", () => undefined, { class: "btn-primary" });
  save.disabled = options.branches.length === 0;
  submitForm(
    save,
    errorBox,
    async () => {
      if (!branch.value.trim()) throw new Error("分支名必须填写");
      await options.onCreated(branch.value.trim(), from.value);
    },
  );
  openModal(
    "创建分支",
    el("div", { class: "form-grid" }, field("新分支", branch), field("基于分支", from), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

function dispatchControl(input: DispatchInput, branches: string[]): HTMLInputElement | HTMLSelectElement {
  if (input.type === "boolean") {
    return select(
      [
        ["", "（默认）"],
        ["true", "true"],
        ["false", "false"],
      ],
      input.default,
    );
  }
  if (input.type === "choice" || input.options.length > 0) {
    return select(
      [["", input.required ? "请选择" : "（默认）"], ...input.options.map((option): [string, string] => [option, option])],
      input.options.includes(input.default) ? input.default : "",
    );
  }
  if (input.type === "environment") {
    return select(
      [["", input.required ? "请选择" : "（默认）"], ...branches.map((name): [string, string] => [name, name])],
      input.default,
    );
  }
  return textInput(input.default, input.description || input.name);
}

/** 手动触发 workflow：选定 workflow 与分支后拉取输入定义，按定义渲染表单。 */
export function dispatchDialog(options: {
  workflows: DeployWorkflow[];
  branches: string[];
  defaultBranch: string;
  loadInputs: (workflow: string, branch: string) => Promise<{ dispatchable: boolean; inputs: DispatchInput[] }>;
  onDispatch: Saved<[string, string, Record<string, string>]>;
}): void {
  const workflow = select(
    options.workflows.map((item) => [String(item.id), item.name]),
    String(options.workflows[0]?.id ?? ""),
  );
  const branch = select(
    options.branches.map((name) => [name, name]),
    options.branches.includes(options.defaultBranch) ? options.defaultBranch : (options.branches[0] ?? ""),
  );
  const errorBox = el("div");
  const form = el("div");
  const fire = button("触发", () => undefined, { class: "btn-primary" });
  let definition: { dispatchable: boolean; inputs: DispatchInput[] } | null = null;
  let controls: Array<HTMLInputElement | HTMLSelectElement> = [];

  const load = async (): Promise<void> => {
    definition = null;
    controls = [];
    fire.disabled = true;
    fill(errorBox);
    fill(form, el("span", { class: "muted" }, "读取输入定义…"));
    try {
      const result = await options.loadInputs(workflow.value, branch.value);
      definition = result;
      controls = result.inputs.map((input) => dispatchControl(input, options.branches));
      fill(
        form,
        result.dispatchable
          ? result.inputs.length === 0
            ? el("span", { class: "muted" }, "该 workflow 没有输入项。")
            : result.inputs.map((input, index) =>
                field(
                  input.name,
                  controls[index]!,
                  [input.required ? "必填" : "", input.type !== "string" ? input.type : "", input.description].filter(Boolean).join(" · "),
                ),
              )
          : el("div", { class: "alert" }, `「${workflow.selectedOptions[0]?.textContent}」在分支 ${branch.value} 上没有 workflow_dispatch 触发器，无法手动触发。`),
      );
      fire.disabled = !result.dispatchable;
    } catch (error) {
      fill(form);
      inlineError(errorBox, error);
    }
  };

  submitForm(
    fire,
    errorBox,
    async () => {
      if (!definition) throw new Error("输入定义尚未加载");
      const inputs: Record<string, string> = {};
      definition.inputs.forEach((input, index) => {
        const value = controls[index]!.value.trim();
        if (value) inputs[input.name] = value;
      });
      const missing = definition.inputs.filter((input, index) => input.required && !controls[index]!.value.trim());
      if (missing.length > 0) throw new Error(`缺少必填输入：${missing.map((input) => input.name).join("、")}`);
      await options.onDispatch(workflow.value, branch.value, inputs);
    },
  );
  workflow.addEventListener("change", () => void load());
  branch.addEventListener("change", () => void load());
  void load();

  openModal(
    "手动触发 workflow",
    el(
      "div",
      { class: "form-grid" },
      field("Workflow", workflow),
      field("分支", branch, "会在这个分支上启动构建部署"),
      form,
      errorBox,
    ),
    [button("取消", close, { class: "btn-ghost" }), fire],
  );
}

/* ---------------- 项目表单 ---------------- */

export interface ProjectFormTarget {
  id: string;
  name: string;
  code: string;
  description: string;
  category: "work" | "life";
  rootPath: string;
}

export function projectDialog(onSaved: (projectId: string) => void, target?: ProjectFormTarget): void {
  const editing = target !== undefined;
  const name = textInput(target?.name ?? "", "项目名称");
  const code = textInput(target?.code ?? "", "字母、数字、连字符，需唯一");
  const description = textInput(target?.description ?? "");
  const rootPath = textInput(target?.rootPath ?? "", "可选，绝对路径");
  const category = select(
    [
      ["work", "work"],
      ["life", "life"],
    ],
    target?.category ?? "work",
  );
  const errorBox = el("div");
  const save = button(editing ? "保存修改" : "新建项目", async () => {
    save.disabled = true;
    fill(errorBox);
    try {
      let savedId: string;
      if (editing) {
        await call("panel_update_project", {
          projectId: target.id,
          project: {
            name: name.value.trim(),
            code: code.value.trim(),
            description: description.value.trim(),
            category: category.value as "work" | "life",
            rootPath: rootPath.value.trim(),
          },
        });
        savedId = target.id;
      } else {
        const draft: ProjectDraft = {
          name: name.value.trim(),
          code: code.value.trim() || undefined,
          description: description.value.trim() || undefined,
          category: category.value as "work" | "life",
          rootPath: rootPath.value.trim() || undefined,
        };
        const { project } = await call<{ project: { id: string } }>("panel_create_project", { project: draft });
        savedId = project.id;
      }
      close();
      onSaved(savedId);
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });
  openModal(
    editing ? "编辑项目" : "新建项目",
    el("div", { class: "form-grid" }, field("名称", name), field("代号", code), field("描述", description), field("工作目录", rootPath), field("分类", category), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

export function directoryDialog(project: { id: string; rootPath: string }, onSaved: () => void): void {
  const rootPath = textInput(project.rootPath, "真实存在的本地绝对路径");
  const errorBox = el("div");
  const save = button("保存", async () => {
    save.disabled = true;
    fill(errorBox);
    try {
      await call("panel_update_project", { projectId: project.id, project: { rootPath: rootPath.value.trim() } });
      close();
      onSaved();
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });
  openModal(
    "工作目录",
    el("div", { class: "form-grid" }, field("目录", rootPath, "留空表示未设置"), errorBox),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

/* ---------------- 扫描导入 ---------------- */

function normalizePath(path: string): string {
  return path.replace(/[\\/]+$/, "").toLowerCase();
}

export function scanDialog(detail: Detail, onImported: (summary: string) => void): void {
  const rootPath = textInput(detail.project.rootPath || "");
  const list = el("div", { class: "scan-list" }, el("span", { class: "muted" }, "填写根目录后点击「扫描」。"));
  const errorBox = el("div");
  const importButton = button("导入选中项", () => undefined, { class: "btn-primary" });
  importButton.disabled = true;
  let candidates: ScanResult["candidates"] = [];

  const scan = button("扫描", async () => {
    if (!rootPath.value.trim()) return;
    scan.disabled = true;
    fill(errorBox);
    fill(list, el("span", { class: "muted" }, "扫描中…"));
    try {
      const result = await call<ScanResult>("panel_scan", { projectId: detail.project.id, rootPath: rootPath.value.trim() });
      candidates = result.candidates;
      const existing = new Set(result.existingPaths);
      importButton.disabled = candidates.length === 0;
      fill(
        list,
        candidates.length === 0
          ? el("span", { class: "muted" }, "未发现可登记的子项目。")
          : candidates.map((candidate, index) => {
              const exists = existing.has(normalizePath(candidate.path));
              return el(
                "label",
                { class: "scan-item" },
                el("input", { type: "checkbox", checked: !exists, "data-index": String(index) }),
                el("span", { class: "scan-main" }, el("strong", {}, candidate.name), el("code", {}, candidate.path)),
                badge(candidate.serviceType, `badge-type type-${candidate.serviceType}`),
                candidate.suggestedPort > 0 ? el("span", { class: "muted" }, `:${candidate.suggestedPort}`) : null,
                candidate.startCommand ? el("code", { class: "scan-cmd" }, candidate.startCommand) : null,
                exists ? badge("已登记", "badge-muted") : null,
              );
            }),
      );
    } catch (error) {
      fill(list, el("span", { class: "muted" }, "扫描失败。"));
      inlineError(errorBox, error);
    } finally {
      scan.disabled = false;
    }
  });

  const runImport = async (): Promise<void> => {
    const selected = [...list.querySelectorAll<HTMLInputElement>("input:checked")].map(
      (input) => candidates[Number(input.dataset.index)],
    );
    if (selected.length === 0) return;
    importButton.disabled = true;
    fill(errorBox);
    try {
      const { result } = await call<{ result: { imported: number; skipped: number; errors: string[] } }>(
        "panel_import_scan",
        { projectId: detail.project.id, candidates: selected },
      );
      close();
      onImported(`已登记 ${result.imported} 个服务，跳过 ${result.skipped} 个同名服务。`);
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      importButton.disabled = false;
    }
  };
  importButton.addEventListener("click", () => void runImport());

  openModal(
    "扫描并登记服务",
    el(
      "div",
      { class: "form-grid" },
      field("扫描根目录", el("div", { class: "inline" }, rootPath, scan), "递归识别 FastAPI / Node / Tauri / Rust / Go 等子项目"),
      list,
      errorBox,
    ),
    [button("取消", close, { class: "btn-ghost" }), importButton],
  );
}
