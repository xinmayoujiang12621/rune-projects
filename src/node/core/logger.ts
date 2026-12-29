import { format } from "node:util";

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

type Level = "debug" | "warn";

function enabledLevel(): Level {
  return process.env.RUNE_PROJECTS_DEBUG?.trim() ? "debug" : "warn";
}

/** 统一写 stderr：MCP 进程的 stdout 是协议通道，绝不能混入日志。 */
export function createLogger(scope: string): Logger {
  const write = (entry: string, args: unknown[]): void => {
    try {
      process.stderr.write(`[${scope}] ${entry} ${format(...args)}\n`);
    } catch {
      // stderr 不可写时丢弃日志
    }
  };
  return {
    debug: (...args) => {
      if (enabledLevel() === "debug") write("debug:", args);
    },
    info: (...args) => {
      if (enabledLevel() === "debug") write("info:", args);
    },
    warn: (...args) => write("warn:", args),
    error: (...args) => write("error:", args),
  };
}
