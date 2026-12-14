import { call, errorText } from "./bridge.ts";
import { badge, button, el, fill } from "./dom.ts";
import type { DetectedProject, Detail, ProjectDraft, SaveGroupPayload, SaveServicePayload, ScanResult, ServiceCard } from "./model.ts";

/** 模态框：表单（服务/服务组/项目/扫描导入）与确认框。 */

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
      const payload: SaveServicePayload = {
        projectId: detail.project.id,
        service: {
          id: service?.id,
          name: name.value.trim(),
          description: description.value.trim(),
          serviceType: type.value as SaveServicePayload["service"]["serviceType"],
          localPath: localPath.value.trim(),
          port: Number(port.value) || 0,
          startCommand: startCommand.value.trim(),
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

export function groupDialog(detail: Detail, groupId: string | null, onSaved: () => void): void {
  const group = [...detail.groups].find((item) => item.id === groupId) ?? null;
  const name = textInput(group?.name ?? "");
  const englishName = textInput(group?.englishName ?? "");
  const description = textInput(group?.description ?? "");
  const localPath = textInput(group?.localPath ?? "");
  const repoUrl = textInput(group?.repoUrl ?? "");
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
      const payload: SaveGroupPayload = {
        projectId: detail.project.id,
        group: {
          id: group?.id,
          name: name.value.trim(),
          englishName: englishName.value.trim(),
          description: description.value.trim(),
          localPath: localPath.value.trim(),
          repoUrl: repoUrl.value.trim(),
          color: color.value.trim() || null,
          serviceIds: [...members.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value),
        },
      };
      await call("panel_save_group", payload as unknown as Record<string, unknown>);
      close();
      onSaved();
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });

  openModal(
    group ? `编辑服务组：${group.name}` : "新建服务组",
    el(
      "div",
      { class: "form-grid" },
      field("名称", name),
      field("英文代号", englishName),
      field("描述", description),
      field("本地根目录", localPath),
      field("仓库地址", repoUrl),
      field("颜色标识", color),
      field("成员", members),
      errorBox,
    ),
    [button("取消", close, { class: "btn-ghost" }), save],
  );
}

/* ---------------- 项目表单 ---------------- */

export function projectDialog(onCreated: (projectId: string) => void): void {
  const name = textInput("", "项目名称");
  const code = textInput("", "字母、数字、连字符，需唯一");
  const description = textInput("");
  const category = select(
    [
      ["work", "work"],
      ["life", "life"],
    ],
    "work",
  );
  const errorBox = el("div");
  const save = button("新建项目", async () => {
    save.disabled = true;
    fill(errorBox);
    try {
      const draft: ProjectDraft = {
        name: name.value.trim(),
        code: code.value.trim() || undefined,
        description: description.value.trim() || undefined,
        category: category.value as "work" | "life",
      };
      const { project } = await call<{ project: { id: string } }>("panel_create_project", { project: draft });
      close();
      onCreated(project.id);
    } catch (error) {
      inlineError(errorBox, error);
    } finally {
      save.disabled = false;
    }
  });
  openModal(
    "新建项目",
    el("div", { class: "form-grid" }, field("名称", name), field("代号", code), field("描述", description), field("分类", category), errorBox),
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
