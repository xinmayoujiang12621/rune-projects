import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { rotateLogFileIfNeeded, writeServiceExitState } from "./core/serviceLogs.ts";
import { createLineSplitter, decodeServiceOutput, stripAnsi, type LineSplitter } from "./core/serviceOutput.ts";
import { mutateServiceRuntimeRecords } from "./core/runtimeStore.ts";
import { nowIso } from "./core/store.ts";
import type { SupervisorConfig } from "./core/services.ts";

/**
 * 服务监督进程：作为服务进程的父进程常驻，负责
 * - 把服务 stdout/stderr 逐行去 ANSI、打时间戳后追加到日志文件；
 * - 服务退出时写「进程已退出」标记、记录退出码、清理运行时进程表中的记录。
 * 由 MCP / 面板经 `--detach` 二次 spawn 拉起，不挂在任何 ZCode 进程树上，
 * 因此会话结束、ZCode 退出都不影响它托管的服务。
 */

const FLUSH_INTERVAL_MS = 100;
const FLUSH_BYTES = 64 * 1024;

function usage(): never {
  process.stderr.write("usage: supervisor.cjs [--detach] <config.json>\n");
  process.exit(2);
}

function parseArgs(argv: string[]): { detach: boolean; configFile: string } {
  const detach = argv[0] === "--detach";
  const configFile = detach ? argv[1] : argv[0];
  if (!configFile) usage();
  return { detach, configFile };
}

/** 中介模式：脱离当前进程树再 spawn 一个常驻监督进程，把它的 pid 回显给调用方后即退。 */
function detach(configFile: string): void {
  const child = spawn(process.execPath, [__filename, configFile], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  child.once("error", (error) => {
    process.stderr.write(`spawn supervisor failed: ${String(error)}\n`);
    process.exit(1);
  });
  process.stdout.write(`${child.pid ?? 0}\n`, () => process.exit(0));
}

function killChildTree(child: ChildProcess): void {
  if (!child.pid || process.platform !== "win32") return;
  try {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // best-effort
  }
}

/** 监督进程自身可能以 ELECTRON_RUN_AS_NODE 方式运行，该开关不能传给被托管的服务。 */
function serviceBaseEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function supervise(config: SupervisorConfig): void {
  mkdirSync(dirname(config.logFile), { recursive: true });
  if (existsSync(config.logFile)) rotateLogFileIfNeeded(config.logFile);
  const fd = openSync(config.logFile, "a");

  let pending = "";
  let flushTimer: NodeJS.Timeout | null = null;
  const flush = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending) return;
    try {
      writeSync(fd, pending, null, "utf-8");
    } catch {
      // 磁盘满等写入失败只丢日志，监督进程不能因日志而崩溃拖死服务
    }
    pending = "";
  };
  const write = (text: string): void => {
    pending += text;
    if (Buffer.byteLength(pending, "utf-8") >= FLUSH_BYTES) {
      flush();
      return;
    }
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      flush();
    }, FLUSH_INTERVAL_MS);
  };
  const logLine = (line: string): void => {
    if (line.length === 0) return;
    write(`[${new Date().toTimeString().slice(0, 8)}] ${line}\n`);
  };

  let finished = false;
  const finish = (exitCode: number | null, marker: string): void => {
    if (finished) return;
    finished = true;
    flush();
    logLine(marker);
    flush();
    writeServiceExitState(config.logFile, { lastExitCode: exitCode, exitedAt: nowIso() });
    void mutateServiceRuntimeRecords((records) => {
      const record = records[config.serviceId];
      // 仅当磁盘记录仍指向本监督进程时才清除——防误删其他启动方随后写入的新记录（PID 复用防线）。
      if (record && record.pid === process.pid) delete records[config.serviceId];
    }, config.runtimeFile)
      .catch(() => undefined)
      .finally(() => {
        closeSync(fd);
        process.exit(0);
      });
  };

  const child = spawn(config.command.file, config.command.args, {
    cwd: config.command.cwd || undefined,
    env: { ...serviceBaseEnvironment(), ...config.command.env },
    windowsVerbatimArguments: config.command.verbatimArgs === true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const splitters: LineSplitter[] = [];
  const attach = (stream: NodeJS.ReadableStream | null | undefined): void => {
    if (!stream) return;
    const splitter = createLineSplitter(logLine);
    splitters.push(splitter);
    stream.on("data", (chunk: Buffer) => {
      splitter(stripAnsi(decodeServiceOutput(chunk)));
    });
  };

  logLine(`===== 服务启动 (PID: ${child.pid ?? "?"}) =====`);
  attach(child.stdout);
  attach(child.stderr);

  process.on("uncaughtException", (error) => {
    try {
      logLine(`===== 监督进程异常: ${String(error)} =====`);
    } catch {
      // ignore
    }
    killChildTree(child);
    finish(null, "===== 监督进程已终止，服务随之停止 =====");
  });

  child.once("error", (error) => finish(null, `===== 启动失败: ${String(error)} =====`));
  child.once("exit", (code) => {
    for (const splitter of splitters) logLine(splitter.flush());
    finish(code, `===== 进程已退出 (code: ${code ?? "null"}) =====`);
  });
}

function main(): void {
  const { detach: shouldDetach, configFile } = parseArgs(process.argv.slice(2));
  if (shouldDetach) {
    detach(configFile);
    return;
  }
  let config: SupervisorConfig;
  try {
    config = JSON.parse(readFileSync(configFile, "utf-8")) as SupervisorConfig;
  } catch (error) {
    process.stderr.write(`supervisor: cannot read config: ${String(error)}\n`);
    process.exit(2);
  }
  try {
    unlinkSync(configFile);
  } catch {
    // 中介进程或调用方已清理
  }
  supervise(config);
}

main();
