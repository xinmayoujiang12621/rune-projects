import type {
  DispatchInput,
  WorkflowAnalysis,
  WorkflowEnvMapping,
  WorkflowSecretRef,
  WorkflowVariableRef,
} from "./types.ts";

/**
 * 部署 workflow 文件的静态解析：
 * - parseWorkflowConfig：行扫描提取「分支→环境」映射与引用的 secrets / vars（不是完整 YAML 解析，
 *   只认 GitHub Actions 里常见的写法）。
 * - parseWorkflowDispatchInputs：读 on.workflow_dispatch.inputs，给手动触发的表单用。
 */

export function parseWorkflowConfig(yamlText: string): Omit<WorkflowAnalysis, "found"> {
  const triggerBranches = extractTriggerBranches(yamlText);
  const environments = parseEnvironmentMapping(yamlText).map((env) =>
    env.parsed && env.branches.length === 0 && triggerBranches.length > 0
      ? { ...env, branches: [...triggerBranches] }
      : env,
  );
  return {
    environments,
    secrets: extractSecretsRefs(yamlText),
    variables: extractVariablesRefs(yamlText),
  };
}

function extractTriggerBranches(text: string): string[] {
  const branches: string[] = [];
  let inOnPushBranches = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*on\s*:/.test(line)) continue;
    if (/^\s+push\s*:/.test(line)) continue;
    if (/^\s+branches\s*:/.test(line)) {
      inOnPushBranches = true;
      const rest = line.replace(/^\s*branches\s*:\s*/, "").trim();
      if (rest.startsWith("[")) {
        for (const item of rest.replace(/[[\]'"]/g, "").split(",")) {
          const name = item.trim();
          if (name) branches.push(name);
        }
      }
      continue;
    }
    if (inOnPushBranches) {
      if (/^\s+-\s+/.test(line)) {
        const name = line.replace(/^\s*-\s*/, "").trim().replace(/'/g, "").replace(/"/g, "");
        if (name) branches.push(name);
      } else if (/^\s{0,4}\S/.test(line) && !/^\s*-/.test(line)) {
        break;
      }
    }
  }
  return branches;
}

function parseEnvironmentMapping(text: string): WorkflowEnvMapping[] {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.replace(/\s+$/, "");
    if (!/^\s{2,}environment:/.test(trimmed)) continue;
    const rest = trimmed.replace(/^\s*environment:\s*/, "").trim();

    if (rest && !rest.startsWith("name:") && !rest.includes("${{")) {
      return [{ name: rest, branches: [], parsed: true }];
    }
    if (rest.startsWith("name:") || rest === "") {
      const envIndent = line.match(/^\s*/)?.[0].length ?? 0;
      const nextLines: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const nextLine = lines[next]!.replace(/\s+$/, "");
        if (nextLine === "") continue;
        const nextIndent = nextLine.match(/^\s*/)?.[0].length ?? 0;
        if (nextIndent > envIndent) nextLines.push(nextLine);
        else break;
      }
      const envBlock = rest === "" ? nextLines.join("\n") : `${line}\n${nextLines.join("\n")}`;
      const expr = /\$\{\{(.+?)\}\}/s.exec(envBlock);
      if (expr) return parseEnvExpression(expr[1]!);
      const staticName = /name:\s*['"]?([\w-]+)['"]?/.exec(envBlock);
      if (staticName) return [{ name: staticName[1]!, branches: [], parsed: true }];
    }
    if (rest.includes("${{")) {
      const expr = /\$\{\{(.+?)\}\}/.exec(rest);
      if (expr) return parseEnvExpression(expr[1]!);
    }
    return [{ name: "", branches: [], parsed: false }];
  }
  return [];
}

/** 按顶层分隔符切分：括号内、引号内出现的分隔符不算。 */
function splitTopLevel(expr: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let index = 0; index < expr.length; ) {
    const char = expr[index]!;
    if (quote) {
      if (char === quote) quote = null;
      current += char;
      index += 1;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
      index += 1;
    } else if (char === "(") {
      depth += 1;
      current += char;
      index += 1;
    } else if (char === ")") {
      depth -= 1;
      current += char;
      index += 1;
    } else if (depth === 0 && expr.startsWith(separator, index)) {
      parts.push(current);
      current = "";
      index += separator.length;
    } else {
      current += char;
      index += 1;
    }
  }
  if (current) parts.push(current);
  return parts;
}

// 不用带 g 标志的共享正则做 exec：lastIndex 会跨调用残留，导致第二个分段匹配不到
const REF_NAME_SOURCE = "github\\.ref_name\\s*==\\s*['\"]([^'\"]+)['\"]";

const refNamesIn = (text: string): string[] =>
  [...text.matchAll(new RegExp(REF_NAME_SOURCE, "g"))].map((match) => match[1]!);

function parseEnvExpression(expr: string): WorkflowEnvMapping[] {
  const mappings: WorkflowEnvMapping[] = [];
  for (const segment of splitTopLevel(expr, "||").map((item) => item.trim())) {
    if (!segment || segment === "''" || segment === '""') continue;
    const group = /^\((.+)\)\s*&&\s*['"]([^'"]+)['"]/.exec(segment);
    if (group) {
      const branches = refNamesIn(group[1]!);
      if (branches.length > 0) mappings.push({ name: group[2]!, branches, parsed: true });
      continue;
    }
    const branch = new RegExp(REF_NAME_SOURCE).exec(segment);
    const env = /&&\s*['"]([^'"]+)['"]/.exec(segment);
    if (branch && env) mappings.push({ name: env[1]!, branches: [branch[1]!], parsed: true });
  }
  return mappings.length > 0 ? mappings : [{ name: "", branches: [], parsed: false }];
}

function byScopeThenName(a: WorkflowSecretRef, b: WorkflowSecretRef): number {
  if (a.scope !== b.scope) return a.scope === "global" ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function extractSecretsRefs(text: string): WorkflowSecretRef[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g)) {
    const name = match[1]!;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  const serviceRefs = new Map<string, Set<string>>();
  const caseBlocks = text.split(/\bcase\s+"\$\{\{\s*matrix\.service\s*\}\}"/);
  for (const block of caseBlocks.slice(1)) {
    const service = /(\w[\w-]*)\)\s*\w+=.*\$\{\{\s*secrets\.(\w+)\s*\}\}/.exec(block);
    if (!service) continue;
    const services = serviceRefs.get(service[2]!) ?? new Set<string>();
    services.add(service[1]!);
    serviceRefs.set(service[2]!, services);
  }
  return names
    .map((name): WorkflowSecretRef => {
      const services = serviceRefs.get(name);
      return services ? { name, scope: "service", services: [...services].sort() } : { name, scope: "global", services: null };
    })
    .sort(byScopeThenName);
}

function extractVariablesRefs(text: string): WorkflowVariableRef[] {
  const names: string[] = [];
  for (const match of text.matchAll(/\$\{\{\s*vars\.(\w+)\s*\}\}/g)) {
    if (!names.includes(match[1]!)) names.push(match[1]!);
  }
  return names.sort().map((name) => ({ name }));
}

/* ---------------- 极简 YAML 子集：只读 on.workflow_dispatch.inputs 这类小结构 ---------------- */

interface YamlLine {
  indent: number;
  text: string;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (index === 0 || line[index - 1] === " ")) {
      return line.slice(0, index);
    }
  }
  return line;
}

function toYamlLines(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const content = stripComment(raw.replace(/\s+$/, ""));
    if (!content.trim()) continue;
    lines.push({ indent: content.match(/^ */)![0]!.length, text: content.trim() });
  }
  return lines;
}

function splitFlow(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "[" || char === "{") {
      depth += 1;
      current += char;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      current += char;
    } else if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(text: string): unknown {
  const value = text.trim();
  if (value.length === 0) return null;
  if (value.startsWith("[") && value.endsWith("]")) return splitFlow(value.slice(1, -1)).map(parseScalar);
  const quoted = /^(["'])(.*)\1$/.exec(value);
  if (quoted) return quoted[1] === '"' ? quoted[2]!.replace(/\\"/g, '"') : quoted[2]!;
  if (value === "true" || value === "True" || value === "TRUE") return true;
  if (value === "false" || value === "False" || value === "FALSE") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value === "null" || value === "~") return null;
  return value;
}

/** 拆 `key: value`；冒号必须位于引号/括号之外且后面是空格或行尾（`${{ a: b }}` 之类不会被误拆）。 */
function splitEntry(text: string): { key: string; rest: string } | null {
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[" || char === "{" || char === "(") {
      depth += 1;
    } else if (char === "]" || char === "}" || char === ")") {
      depth -= 1;
    } else if (char === ":" && depth === 0 && (index === text.length - 1 || text[index + 1] === " ")) {
      return { key: String(parseScalar(text.slice(0, index))), rest: text.slice(index + 1).trim() };
    }
  }
  return null;
}

function parseBlock(lines: YamlLine[], pos: { index: number }, indent: number): unknown {
  const first = lines[pos.index];
  if (!first || first.indent < indent) return null;
  if (first.text === "-" || first.text.startsWith("- ")) return parseSequence(lines, pos, first.indent);
  return parseMapping(lines, pos, first.indent);
}

function parseSequence(lines: YamlLine[], pos: { index: number }, indent: number): unknown[] {
  const items: unknown[] = [];
  while (pos.index < lines.length) {
    const line = lines[pos.index]!;
    if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) break;
    if (line.text === "-") {
      pos.index += 1;
      items.push(parseBlock(lines, pos, indent + 1));
      continue;
    }
    const rest = line.text.slice(2).trim();
    if (splitEntry(rest)) {
      // `- key: value` 是一个缩进多两格的映射，就地改写后按映射解析
      lines[pos.index] = { indent: indent + 2, text: rest };
      items.push(parseMapping(lines, pos, indent + 2));
    } else {
      pos.index += 1;
      items.push(parseScalar(rest));
    }
  }
  return items;
}

function parseMapping(lines: YamlLine[], pos: { index: number }, indent: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  while (pos.index < lines.length) {
    const line = lines[pos.index]!;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      pos.index += 1;
      continue;
    }
    const entry = splitEntry(line.text);
    if (!entry) break;
    pos.index += 1;
    if (entry.rest === "") {
      result[entry.key] = parseBlock(lines, pos, indent + 1);
    } else if (/^[|>][+-]?$/.test(entry.rest)) {
      const collected: string[] = [];
      while (pos.index < lines.length && lines[pos.index]!.indent > indent) {
        collected.push(lines[pos.index]!.text);
        pos.index += 1;
      }
      result[entry.key] = collected.join("\n");
    } else {
      result[entry.key] = parseScalar(entry.rest);
    }
  }
  return result;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

/** 读 on.workflow_dispatch.inputs；on 不含 workflow_dispatch 时 dispatchable=false。 */
export function parseWorkflowDispatchInputs(yamlText: string): { dispatchable: boolean; inputs: DispatchInput[] } {
  const lines = toYamlLines(yamlText);
  const start = lines.findIndex((line) => line.indent === 0 && /^(['"]?)on\1\s*:/.test(line.text));
  if (start < 0) return { dispatchable: false, inputs: [] };
  let end = start + 1;
  while (end < lines.length && lines[end]!.indent > 0) end += 1;
  const pos = { index: 0 };
  const parsed = parseMapping(lines.slice(start, end), pos, 0) as Record<string, unknown>;
  const on = parsed.on ?? parsed["true"];
  let dispatchable = false;
  let inputsRaw: unknown = {};
  if (typeof on === "string") {
    dispatchable = on === "workflow_dispatch";
  } else if (Array.isArray(on)) {
    dispatchable = on.map(String).includes("workflow_dispatch");
  } else if (on && typeof on === "object") {
    const record = on as Record<string, unknown>;
    dispatchable = "workflow_dispatch" in record;
    const dispatch = record.workflow_dispatch;
    inputsRaw = dispatch && typeof dispatch === "object" ? ((dispatch as Record<string, unknown>).inputs ?? {}) : {};
  }
  const inputs: DispatchInput[] = [];
  if (inputsRaw && typeof inputsRaw === "object" && !Array.isArray(inputsRaw)) {
    for (const [name, spec] of Object.entries(inputsRaw as Record<string, unknown>)) {
      const record = spec && typeof spec === "object" && !Array.isArray(spec) ? (spec as Record<string, unknown>) : {};
      const fallback = record.default;
      const fallbackText =
        typeof fallback === "boolean" ? (fallback ? "true" : "false") : fallback === undefined || fallback === null ? "" : String(fallback);
      inputs.push({
        name,
        description: typeof record.description === "string" ? record.description : "",
        required: record.required === true,
        default: fallbackText,
        type: typeof record.type === "string" ? record.type : "string",
        options: stringArray(record.options),
      });
    }
  }
  return { dispatchable, inputs };
}
