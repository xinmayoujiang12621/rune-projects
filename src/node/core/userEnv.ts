import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * 守护进程启动前补全用户环境。部分宿主给 stdio MCP 子进程的环境变量是白名单
 * （只有 PATH / APPDATA / USERPROFILE 等十来个），经它派生的守护进程与所拉起的服务会缺代理、JAVA_HOME 这类变量，
 * 按「登录时的装配顺序」补齐缺失的键，继承到的值优先。
 */

const execFileAsync = promisify(execFile);

type EnvMap = Record<string, string>;

const POWERSHELL_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$option = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$system = @{}
$user = @{}
$machine = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
foreach ($name in $machine.GetValueNames()) {
  $value = $machine.GetValue($name, $null, $option)
  if ($value -is [string]) { $system[$name] = $value }
}
$currentUser = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
foreach ($name in $currentUser.GetValueNames()) {
  $value = $currentUser.GetValue($name, $null, $option)
  if ($value -is [string]) { $user[$name] = $value }
}
@{ system = $system; user = $user } | ConvertTo-Json -Compress -Depth 3
`;

async function readWindowsEnvironment(): Promise<{ system: EnvMap; user: EnvMap } | null> {
  const windows = process.env.SYSTEMROOT?.trim() || "C:\\Windows";
  const exe = join(
    windows,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const encoded = Buffer.from(POWERSHELL_SCRIPT, "utf16le").toString("base64");
  try {
    const { stdout } = await execFileAsync(
      exe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, SystemRoot: windows, WINDIR: process.env.WINDIR || windows },
      },
    );
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, "")) as Partial<{ system: EnvMap; user: EnvMap }>;
    if (!parsed.system || !parsed.user || typeof parsed.system !== "object" || typeof parsed.user !== "object") {
      return null;
    }
    return { system: parsed.system, user: parsed.user };
  } catch {
    return null;
  }
}

/** 系统变量在前、用户变量在后覆盖同名项，PATH 为系统 PATH + 用户 PATH（与登录时的装配顺序一致）。 */
function composeWindowsEnvironment(system: EnvMap, user: EnvMap): Map<string, { name: string; value: string }> {
  const composed = new Map<string, { name: string; value: string }>();
  for (const [name, value] of Object.entries(system)) composed.set(name.toLowerCase(), { name, value });
  for (const [name, value] of Object.entries(user)) {
    const key = name.toLowerCase();
    const existing = composed.get(key);
    composed.set(key, {
      name,
      value: key === "path" && existing ? `${existing.value};${value}` : value,
    });
  }
  return composed;
}

function expandWindowsValue(value: string, composed: Map<string, { name: string; value: string }>): string {
  let current = value;
  for (let pass = 0; pass < 10 && /%[^%]+%/.test(current); pass += 1) {
    const next = current.replace(/%([^%]+)%/g, (match, name: string) => {
      const inherited = process.env[name];
      if (inherited !== undefined) return inherited;
      return composed.get(name.toLowerCase())?.value ?? match;
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

/** 沿父进程链最多回溯 4 代，取环境变量最多的祖先：MCP 的父进程是宿主（完整环境）。 */
function readAncestorEnvironment(): EnvMap | null {
  let pid = process.pid;
  let best: EnvMap | null = null;
  for (let depth = 0; depth < 5; depth += 1) {
    let parent: number;
    try {
      const match = /^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      parent = Number(match?.[1]);
    } catch {
      break;
    }
    if (!Number.isInteger(parent) || parent <= 1) break;
    pid = parent;
    try {
      const entries: EnvMap = {};
      for (const item of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
        const index = item.indexOf("=");
        if (index > 0) entries[item.slice(0, index)] = item.slice(index + 1);
      }
      if (!best || Object.keys(entries).length > Object.keys(best).length) best = entries;
    } catch {
      break;
    }
  }
  return best;
}

async function fullUserEnvironment(): Promise<EnvMap | null> {
  if (process.platform === "win32") {
    const hives = await readWindowsEnvironment();
    if (!hives) return null;
    const composed = composeWindowsEnvironment(hives.system, hives.user);
    return Object.fromEntries(
      [...composed.values()].map(({ name, value }) => [name, expandWindowsValue(value, composed)]),
    );
  }
  if (process.platform === "linux") return readAncestorEnvironment();
  return null;
}

/** 把宿主没传下来的用户级环境变量补进 process.env；读不到（非 Windows/Linux、无 /proc 等）时原样继承。 */
export async function mergeUserEnvironment(): Promise<void> {
  const full = await fullUserEnvironment();
  for (const [name, value] of Object.entries(full ?? {})) {
    if (process.env[name] === undefined) process.env[name] = value;
  }
  if (process.platform === "win32" && !process.env.ComSpec) {
    process.env.ComSpec = join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  }
}
