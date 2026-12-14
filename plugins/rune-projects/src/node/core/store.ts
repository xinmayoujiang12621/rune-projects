import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "./logger.ts";
import { appDataDir, projectDataDir } from "./paths.ts";

const logger = createLogger("store");

type SqliteDatabase = InstanceType<(typeof import("node:sqlite"))["DatabaseSync"]>;

let dbPromise: Promise<SqliteDatabase> | null = null;

export function databasePath(): string {
  return join(appDataDir(), "axin.db");
}

/**
 * 打开（并按最终 schema 补建）与 Rune 客户端共用的 SQLite 库。
 * node:sqlite 用运行时拼出的 specifier 动态 import，避免打包器把它改写成裸包名。
 */
export function openDb(): Promise<SqliteDatabase> {
  dbPromise ??= (async () => {
    const specifier = ["node", "sqlite"].join(":");
    let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
    try {
      ({ DatabaseSync } = (await import(/* @vite-ignore */ specifier)) as typeof import("node:sqlite"));
    } catch (cause) {
      // MCP 由 PATH 上的 node 启动：旧版 Node 没有内置 node:sqlite，底层报错是「未知内置模块」，看不出该怎么办
      throw new Error(
        `内置模块 node:sqlite 不可用：rune-projects 需要 Node 22.13 及以上（当前 ${process.version}），请切换到较新的 Node 后重开会话。`,
        { cause },
      );
    }
    const dir = appDataDir();
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(databasePath());
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    ensureSchema(db);
    return db;
  })();
  return dbPromise;
}

/**
 * 建库后替旧端标记为「已应用」的迁移（名 = 旧端 init.rs 的迁移名）。
 * 旧端启动时按 _migrations 表决定跑哪些迁移，其中 007/008/009/010/012/013/014/015/031/034
 * 含裸 ALTER TABLE ADD COLUMN，对列已存在的库直接报错；因此必须把本清单写入 _migrations。
 */
export const LEGACY_COVERED_MIGRATIONS = [
  "006_projects",
  "007_project_phases",
  "008_project_code",
  "009_todo_fields",
  "010_project_phase_label",
  "012_todo_iteration",
  "013_project_root_path",
  "014_project_source",
  "015_cloud_requirement_id",
  "019_service_group_env_vars",
  "027_bugs",
  "031_github_issue_sync",
  "034_project_coding_root_dirs",
] as const;

export function ensureSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'work',
      color TEXT NOT NULL DEFAULT '#6366f1',
      status TEXT NOT NULL DEFAULT 'active',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'initiation',
      code TEXT NOT NULL DEFAULT '',
      phase_label TEXT NOT NULL DEFAULT '',
      root_path TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'local',
      cloud_id INTEGER,
      coding_root_dirs TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_code ON projects(code) WHERE code != '';
    CREATE INDEX IF NOT EXISTS idx_projects_source ON projects(source);
    CREATE INDEX IF NOT EXISTS idx_projects_cloud_id ON projects(cloud_id);
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority TEXT NOT NULL DEFAULT 'medium',
      due_date TEXT,
      completed_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      solution TEXT NOT NULL DEFAULT '',
      iteration_id TEXT,
      cloud_requirement_id INTEGER,
      github_issue_number INTEGER,
      github_repo_owner TEXT,
      github_repo_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_todos_project ON todos(project_id);
    CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);
    CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date);
    CREATE TABLE IF NOT EXISTS phase_records (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      phase TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at TEXT,
      completed_at TEXT,
      notes TEXT NOT NULL DEFAULT '',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      cloud_requirement_id INTEGER,
      UNIQUE(project_id, phase)
    );
    CREATE INDEX IF NOT EXISTS idx_phase_records_project ON phase_records(project_id);
    CREATE TABLE IF NOT EXISTS service_group_env_vars (
      id TEXT PRIMARY KEY,
      service_group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(service_group_id, name)
    );
    CREATE TABLE IF NOT EXISTS global_env_vars (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bugs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'medium',
      status TEXT NOT NULL DEFAULT 'open',
      steps TEXT NOT NULL DEFAULT '',
      linked_todo_id TEXT,
      service_group_id TEXT,
      resolved_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      github_issue_number INTEGER,
      github_repo_owner TEXT,
      github_repo_name TEXT
    );
  `);
  // 表全部就位后再写迁移标记；INSERT OR IGNORE 保证「先旧后新」既有路径不受影响
  const mark = db.prepare("INSERT OR IGNORE INTO _migrations (name) VALUES (?)");
  for (const name of LEGACY_COVERED_MIGRATIONS) mark.run(name);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function createUuid(): string {
  return crypto.randomUUID();
}

/** 读项目级 JSON（microservices.json / service_groups.json）；文件缺失或损坏返回 null。 */
export function readProjectJson<T>(projectId: string, fileName: string): T | null {
  const path = join(projectDataDir(projectId), fileName);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch (cause) {
    logger.warn("项目 JSON 损坏，按缺失处理:", path, cause);
    return null;
  }
}

/** 原子写项目级 JSON（*.tmp + rename）。 */
export function writeProjectJson(projectId: string, fileName: string, value: unknown): void {
  const dir = projectDataDir(projectId);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, fileName);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf-8");
  renameSync(tmp, target);
}
