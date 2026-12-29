import { execFile } from "node:child_process";

/**
 * GitHub CLI（gh）封装：部署运维模块唯一的外部依赖。
 * 鉴权、分页、secret 加密都交给 gh；这里只负责拼参数、超时和把失败翻译成面向使用者的中文错误。
 * 环境变量 RUNE_PROJECTS_GH_CMD 可覆盖命令（默认 gh），供非标准安装路径与测试使用。
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const COMMAND_ENV = "RUNE_PROJECTS_GH_CMD";

export interface GhRequest {
  args: string[];
  /** 写入子进程 stdin 的内容（如 secret 值、请求体），不出现在命令行上 */
  stdin?: string;
  timeoutMs?: number;
}

export type GhRunner = (request: GhRequest) => Promise<string>;

export class GhError extends Error {
  /** GitHub HTTP 状态码；本机找不到 gh、超时等非 HTTP 失败为 null */
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "GhError";
    this.status = status;
  }
}

let runnerOverride: GhRunner | null = null;

/** 测试注入：用假实现替换真实的 gh 子进程。 */
export function setGhRunnerForTests(runner: GhRunner | null): void {
  runnerOverride = runner;
}

function baseCommand(): { file: string; args: string[] } {
  const configured = process.env[COMMAND_ENV]?.trim();
  if (!configured) return { file: "gh", args: [] };
  const tokens = [...configured.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? "");
  const [file, ...args] = tokens;
  return file ? { file, args } : { file: "gh", args: [] };
}

function describeStatus(status: number | null, detail: string): string {
  const code = status === null ? "" : `（${status}）`;
  const upstream = detail ? `：${detail}` : "";
  switch (status) {
    case 401:
      return `GitHub 鉴权失败${code}${upstream}。请先执行 gh auth login`;
    case 403:
      return `GitHub 拒绝访问${code}${upstream}。当前账号权限不足，或该操作受分支保护/环境保护规则限制`;
    case 404:
      return `GitHub 上找不到该资源${code}${upstream}。名称可能不存在，或当前账号无权访问`;
    case 409:
    case 422:
      return `GitHub 拒绝了这次操作${code}${upstream}`;
    default:
      return `GitHub 调用失败${code}${upstream}`;
  }
}

/**
 * gh 的报错有两种格式（旧：`gh: HTTP 404: Not Found (https://…)`，新：`gh: Not Found (HTTP 404)`），
 * 这里统一成「状态码 + 上游原话」；拿不到 stderr 时从 execFile 的 message 里把命令回显那一行去掉。
 */
export function translateGhFailure(text: string): GhError {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^Command failed:/i.test(line));
  const status = /HTTP\s+(\d{3})/.exec(lines.join(" "));
  const code = status ? Number(status[1]) : null;
  const detail = lines
    .map((line) => line.replace(/^gh:\s*/i, ""))
    .map((line) => (code === null ? line : line.replace(new RegExp(`^.*?HTTP\\s+${code}:\\s*`), "")))
    .map((line) => (code === null ? line : line.replace(new RegExp(`\\s*\\(HTTP\\s+${code}\\)\\s*$`), "")))
    .map((line) => line.replace(/\s*\(https?:\/\/\S+\)\s*$/, ""))
    .filter((line) => line.length > 0)
    .join("；");
  return new GhError(describeStatus(code, detail), code);
}

async function execGh(request: GhRequest): Promise<string> {
  const { file, args: prefix } = baseCommand();
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...prefix, ...request.args],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
      },
      (error, stdout) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        if (error.code === "ENOENT") {
          reject(
            new GhError(
              "未找到 GitHub CLI（gh）：请安装 https://cli.github.com 并执行 gh auth login；不在 PATH 上时可用环境变量 RUNE_PROJECTS_GH_CMD 指定命令",
            ),
          );
          return;
        }
        if ((error as NodeJS.ErrnoException & { killed?: boolean }).killed) {
          reject(new GhError(`调用 gh 超时（${timeoutMs}ms）：${request.args.join(" ")}`));
          return;
        }
        const stderr = `${error.stderr ?? ""}`.trim();
        const withoutCommand = error.message.split("\n").slice(1).join("\n").trim();
        reject(translateGhFailure(stderr || withoutCommand || error.message));
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(request.stdin ?? "");
  });
}

export async function runGh(request: GhRequest): Promise<string> {
  return runnerOverride ? runnerOverride(request) : execGh(request);
}

export interface GhApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** 响应不是 JSON（如作业日志）时原样返回文本 */
  raw?: boolean;
  timeoutMs?: number;
}

/** gh api：路径以 repos/ 等开头（不含 /api/v3 前缀）。204/空响应返回 null。 */
export async function ghApi<T = unknown>(path: string, options: GhApiOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const search = query.toString();
  const args = ["api", search ? `${path}?${search}` : path, "-H", "Accept: application/vnd.github+json"];
  if (method !== "GET") args.push("-X", method);
  if (options.body !== undefined) args.push("--input", "-");
  const stdout = await runGh({
    args,
    stdin: options.body === undefined ? undefined : JSON.stringify(options.body),
    timeoutMs: options.timeoutMs,
  });
  if (options.raw) return stdout as T;
  const text = stdout.trim();
  if (text.length === 0) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GhError(`GitHub 返回了无法解析的内容：${text.slice(0, 200)}`);
  }
}
