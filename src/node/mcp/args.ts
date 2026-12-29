export type Args = Record<string, unknown>;

export class ToolInputError extends Error {}

export interface TextResult {
  kind: "text";
  text: string;
}

export const textResult = (text: string): TextResult => ({ kind: "text", text });

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Args) => Promise<unknown>;
}

function fail(key: string, expected: string): never {
  throw new ToolInputError(`参数 ${key} ${expected}`);
}

export function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) return fail(key, "必须为非空字符串");
  return value;
}

export function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return fail(key, "必须为字符串");
  return value;
}

export function optionalNullableString(args: Args, key: string): string | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return fail(key, "必须为字符串或 null");
  return value;
}

export function optionalNumber(args: Args, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return fail(key, "必须为数字");
  if (value < min || value > max) return fail(key, `必须在 ${min}-${max} 之间`);
  return Math.trunc(value);
}

export function optionalBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") return fail(key, "必须为布尔值");
  return value;
}

export function optionalEnum<T extends string>(args: Args, key: string, values: readonly T[]): T | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    return fail(key, `必须为以下之一：${values.join("/")}`);
  }
  return value as T;
}

export function optionalStringArray(args: Args, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return fail(key, "必须为字符串数组");
  }
  return value as string[];
}

export function optionalStringRecord(args: Args, key: string): Record<string, string> | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return fail(key, "必须为对象");
  const record: Record<string, string> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== "string") return fail(key, `的 ${name} 必须为字符串`);
    record[name] = item;
  }
  return record;
}

export function optionalObjectArray(args: Args, key: string): Args[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return fail(key, "必须为数组");
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return fail(key, `第 ${index + 1} 项必须为对象`);
    }
    return item as Args;
  });
}

/* ---------------- JSON Schema 片段 ---------------- */

export const s = (description: string) => ({ type: "string", description });
export const n = (description: string) => ({ type: "integer", description });
export const b = (description: string) => ({ type: "boolean", description });
export const e = (description: string, values: readonly string[]) => ({
  type: "string",
  enum: [...values],
  description,
});
export const strArray = (description: string) => ({ type: "array", items: { type: "string" }, description });
export const strMap = (description: string) => ({
  type: "object",
  additionalProperties: { type: "string" },
  description,
});

export const schema = (properties: Record<string, unknown>, required: readonly string[] = []): Record<
  string,
  unknown
> => ({ type: "object", properties, required: [...required] });

export const PROJECT_PARAM = s("项目 id 或名称");
export const SERVICE_PARAM = s("服务 id 或名称（项目内）");
export const GROUP_PARAM = s("服务组 id 或名称（项目内）");

export const serviceFieldSchema = (): Record<string, unknown> => ({
  name: s("服务名称（项目内唯一）"),
  description: s("服务描述"),
  repoUrl: s("仓库地址"),
  localPath: s("服务本地目录（绝对路径），作为启动时的工作目录"),
  branch: s("分支"),
  port: n("端口 0-65535；0 表示不指定"),
  startCommand: s("启动命令。react 缺省 pnpm run dev；custom 必填；fastapi 忽略此字段"),
  venvPath: s("Python 虚拟环境目录（fastapi 必填）"),
  entryPoint: s("FastAPI 入口，如 main:app；缺省 main:app"),
  serviceType: e("服务类型", ["fastapi", "react", "custom", "desktop"]),
  shell: e("Windows 下执行 startCommand 的解释器（仅非 fastapi 生效）", ["cmd", "powershell"]),
  host: s("监听地址，缺省 0.0.0.0"),
  healthCheckPath: s("健康检查路径，如 /api/health；配置后状态会显示 healthy/unhealthy"),
  dependsOn: strArray("依赖的服务 id 或名称；启动本服务时先按拓扑拉起依赖"),
  env: strMap("注入的环境变量。更新时是整体覆盖：需保留的旧值请先读出再一并传入"),
  techStack: strArray("技术栈标签"),
  notes: s("备注"),
  sortOrder: n("排序序号，越小越靠前"),
});
