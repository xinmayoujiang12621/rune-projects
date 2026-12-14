import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "./logger.ts";
import { assertProjectPhase, LEGACY_PHASES } from "./phases.ts";
import { workspaceBaseDir } from "./paths.ts";
import { createUuid, nowIso, openDb, readProjectJson } from "./store.ts";
import type {
  CreateProjectInput,
  CreateTodoInput,
  PhaseRecord,
  Project,
  Todo,
  UpdateProjectInput,
} from "./types.ts";

interface ProjectRow {
  id: string;
  name: string;
  code: string;
  description: string;
  category: string;
  color: string;
  status: string;
  phase: string;
  phase_label: string;
  root_path: string;
  sort_order: number;
  source: string;
  cloud_id: number | null;
  created_at: string;
  updated_at: string;
}

interface TodoRow {
  id: string;
  project_id: string;
  title: string;
  description: string;
  solution: string;
  status: string;
  priority: string;
  due_date: string | null;
  completed_at: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface PhaseRow {
  id: string;
  project_id: string;
  phase: string;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  notes: string;
  metadata: string;
  cloud_requirement_id: number | null;
}

const logger = createLogger("projects");

type TodoStats = { total: number; done: number; overdue: number };

const EMPTY_STATS: TodoStats = { total: 0, done: 0, overdue: 0 };

function mapProject(row: ProjectRow, stats: TodoStats): Project {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    description: row.description,
    category: row.category === "life" ? "life" : "work",
    color: row.color,
    status: row.status === "deleted" ? "deleted" : "active",
    phase: row.phase,
    phaseLabel: row.phase_label,
    rootPath: row.root_path,
    sortOrder: row.sort_order,
    source: row.source === "cloud" ? "cloud" : "local",
    cloudId: row.cloud_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    totalTodos: stats.total,
    doneTodos: stats.done,
    overdueTodos: stats.overdue,
  };
}

function mapTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    solution: row.solution,
    status: row.status === "done" ? "done" : row.status === "in_progress" ? "in_progress" : "pending",
    priority: row.priority === "high" ? "high" : row.priority === "low" ? "low" : "medium",
    dueDate: row.due_date,
    completedAt: row.completed_at,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPhase(row: PhaseRow): PhaseRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    phase: row.phase,
    status: row.status === "active" ? "active" : row.status === "completed" ? "completed" : "pending",
    startedAt: row.started_at,
    completedAt: row.completed_at,
    notes: row.notes,
    metadata: row.metadata,
    cloudRequirementId: row.cloud_requirement_id,
  };
}

async function loadStats(projectIds: string[]): Promise<Map<string, TodoStats>> {
  const db = await openDb();
  const stats = new Map<string, TodoStats>();
  const today = new Date().toISOString().slice(0, 10);
  const statement = db.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done,
            COALESCE(SUM(CASE WHEN status != 'done' AND due_date IS NOT NULL AND due_date < ? THEN 1 ELSE 0 END), 0) AS overdue
     FROM todos WHERE project_id = ?`,
  );
  for (const projectId of projectIds) {
    const row = statement.get(today, projectId) as { total: number; done: number; overdue: number } | undefined;
    stats.set(projectId, row ?? EMPTY_STATS);
  }
  return stats;
}

async function ensurePhaseRecords(projectId: string): Promise<void> {
  const db = await openDb();
  const now = nowIso();
  const existing = db.prepare("SELECT phase FROM phase_records WHERE project_id = ?").all(projectId) as unknown as {
    phase: string;
  }[];
  const have = new Set(existing.map((item) => item.phase));
  const insert = db.prepare(
    "INSERT INTO phase_records (id, project_id, phase, status, started_at, completed_at, notes, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const phase of LEGACY_PHASES) {
    if (have.has(phase)) continue;
    insert.run(
      createUuid(),
      projectId,
      phase,
      phase === "initiation" ? "active" : "pending",
      phase === "initiation" ? now : null,
      null,
      "",
      "{}",
      now,
      now,
    );
  }
}

export async function listProjects(): Promise<Project[]> {
  const db = await openDb();
  const rows = db
    .prepare(
      `SELECT id, name, code, description, category, color, status, phase, phase_label, root_path,
              sort_order, source, cloud_id, created_at, updated_at
       FROM projects WHERE status != 'deleted' ORDER BY sort_order ASC, created_at DESC`,
    )
    .all() as unknown as ProjectRow[];
  const stats = await loadStats(rows.map((row) => row.id));
  return rows.map((row) => mapProject(row, stats.get(row.id) ?? EMPTY_STATS));
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  const db = await openDb();
  const name = input.name.trim();
  if (name.length === 0) throw new Error("项目名称不能为空");
  const code = (input.code ?? "").trim();
  if (code) {
    if (!/^[A-Za-z0-9-]+$/.test(code)) throw new Error("项目代号仅允许字母、数字与连字符");
    const dup = db.prepare("SELECT id FROM projects WHERE code = ? AND status != 'deleted' LIMIT 1").get(code);
    if (dup) throw new Error(`项目代号已被使用: ${code}`);
  }
  const id = createUuid();
  const now = nowIso();
  db.prepare(
    "INSERT INTO projects (id, name, code, description, category, color, status, phase, phase_label, root_path, sort_order, source, cloud_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', 'initiation', ?, '', 0, 'local', NULL, ?, ?)",
  ).run(
    id,
    name,
    code,
    input.description ?? "",
    input.category === "life" ? "life" : "work",
    input.color ?? "#6366f1",
    input.phaseLabel ?? "",
    now,
    now,
  );
  await ensurePhaseRecords(id);
  return {
    id,
    name,
    code,
    description: input.description ?? "",
    category: input.category === "life" ? "life" : "work",
    color: input.color ?? "#6366f1",
    status: "active",
    phase: "initiation",
    phaseLabel: input.phaseLabel ?? "",
    rootPath: "",
    sortOrder: 0,
    source: "local",
    cloudId: null,
    createdAt: now,
    updatedAt: now,
    totalTodos: 0,
    doneTodos: 0,
    overdueTodos: 0,
  };
}

export async function updateProject(id: string, patch: UpdateProjectInput): Promise<void> {
  // 阶段写值只接受 4 段归并值；校验先于任何 DB 操作
  const phase = patch.phase === undefined ? undefined : assertProjectPhase(patch.phase);
  const db = await openDb();
  if (patch.code !== undefined && patch.code !== null) {
    const code = patch.code.trim();
    if (code) {
      if (!/^[A-Za-z0-9-]+$/.test(code)) throw new Error("项目代号仅允许字母、数字与连字符");
      const dup = db
        .prepare("SELECT id FROM projects WHERE code = ? AND id != ? AND status != 'deleted' LIMIT 1")
        .get(code, id);
      if (dup) throw new Error(`项目代号已被使用: ${code}`);
    }
  }
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const push = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.name !== undefined) push("name", patch.name.trim());
  if (patch.code !== undefined) push("code", patch.code === null ? "" : patch.code.trim());
  if (patch.description !== undefined) push("description", patch.description);
  if (patch.category !== undefined) push("category", patch.category === "life" ? "life" : "work");
  if (patch.color !== undefined) push("color", patch.color);
  if (patch.phaseLabel !== undefined) push("phase_label", patch.phaseLabel);
  if (patch.rootPath !== undefined) push("root_path", patch.rootPath);
  if (phase !== undefined) push("phase", phase);
  if (sets.length === 0) return;
  push("updated_at", nowIso());
  db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
}

export async function deleteProject(id: string): Promise<void> {
  const db = await openDb();
  db.prepare("UPDATE projects SET status = 'deleted', updated_at = ? WHERE id = ?").run(nowIso(), id);
}

export async function listPhaseRecords(projectId: string): Promise<PhaseRecord[]> {
  const db = await openDb();
  await ensurePhaseRecords(projectId);
  const rows = db.prepare("SELECT * FROM phase_records WHERE project_id = ?").all(projectId) as unknown as PhaseRow[];
  const order = new Map(LEGACY_PHASES.map((phase, index) => [phase, index]));
  return rows
    .map(mapPhase)
    .sort((a, b) => (order.get(a.phase) ?? 99) - (order.get(b.phase) ?? 99));
}

/** 阶段切换：只接受 4 段归并值，旧 9 阶段值/非法值 reject 且不改动数据。 */
export async function transitionToPhase(projectId: string, phase: string): Promise<void> {
  assertProjectPhase(phase);
  const db = await openDb();
  await ensurePhaseRecords(projectId);
  const now = nowIso();
  db.prepare(
    "UPDATE phase_records SET status = 'completed', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE project_id = ? AND status = 'active'",
  ).run(now, now, projectId);
  db.prepare(
    "UPDATE phase_records SET status = 'active', started_at = COALESCE(started_at, ?), updated_at = ? WHERE project_id = ? AND phase = ?",
  ).run(now, now, projectId, phase);
  db.prepare("UPDATE projects SET phase = ?, updated_at = ? WHERE id = ?").run(phase, now, projectId);
}

export async function updatePhaseRecord(
  projectId: string,
  phase: string,
  patch: { notes?: string; metadata?: string },
): Promise<void> {
  const db = await openDb();
  await ensurePhaseRecords(projectId);
  if (patch.notes !== undefined) {
    db.prepare("UPDATE phase_records SET notes = ?, updated_at = ? WHERE project_id = ? AND phase = ?").run(
      patch.notes,
      nowIso(),
      projectId,
      phase,
    );
  }
  if (patch.metadata !== undefined) {
    db.prepare("UPDATE phase_records SET metadata = ?, updated_at = ? WHERE project_id = ? AND phase = ?").run(
      patch.metadata,
      nowIso(),
      projectId,
      phase,
    );
  }
}

export async function listTodos(projectId: string): Promise<Todo[]> {
  const db = await openDb();
  const rows = db
    .prepare("SELECT * FROM todos WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC")
    .all(projectId) as unknown as TodoRow[];
  return rows.map(mapTodo);
}

export async function createTodo(projectId: string, input: CreateTodoInput): Promise<Todo> {
  const db = await openDb();
  const title = input.title.trim();
  if (title.length === 0) throw new Error("待办标题不能为空");
  const id = createUuid();
  const now = nowIso();
  db.prepare(
    "INSERT INTO todos (id, project_id, title, description, solution, status, priority, due_date, completed_at, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, 0, ?, ?)",
  ).run(id, projectId, title, input.description ?? "", input.solution ?? "", input.priority ?? "medium", input.dueDate ?? null, now, now);
  return {
    id,
    projectId,
    title,
    description: input.description ?? "",
    solution: input.solution ?? "",
    status: "pending",
    priority: input.priority ?? "medium",
    dueDate: input.dueDate ?? null,
    completedAt: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateTodo(
  todoId: string,
  patch: Partial<CreateTodoInput> & { status?: "pending" | "in_progress" | "done" },
): Promise<void> {
  const db = await openDb();
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const push = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.title !== undefined) push("title", patch.title.trim());
  if (patch.description !== undefined) push("description", patch.description);
  if (patch.solution !== undefined) push("solution", patch.solution);
  if (patch.priority !== undefined) push("priority", patch.priority);
  if (patch.dueDate !== undefined) push("due_date", patch.dueDate);
  if (patch.status !== undefined) {
    push("status", patch.status);
    push("completed_at", patch.status === "done" ? nowIso() : null);
  }
  if (sets.length === 0) return;
  push("updated_at", nowIso());
  db.prepare(`UPDATE todos SET ${sets.join(", ")} WHERE id = ?`).run(...values, todoId);
}

export async function deleteTodo(todoId: string): Promise<void> {
  const db = await openDb();
  db.prepare("DELETE FROM todos WHERE id = ?").run(todoId);
}

/** 项目工作目录：root_path 优先；未设置时分配 {appData}\.zcode\workspace\<项目名> 并回写。 */
export async function getProjectWorkspacePath(projectId: string): Promise<string> {
  const db = await openDb();
  const row = db
    .prepare("SELECT name, code, description, phase, root_path FROM projects WHERE id = ?")
    .get(projectId) as
    | { name: string; code: string; description: string; phase: string; root_path: string }
    | undefined;
  if (!row) throw new Error(`项目不存在: ${projectId}`);
  let dir = row.root_path.trim();
  if (dir.length === 0) {
    const safeName = row.name.replace(/[<>:"/\\|?*]/g, "").trim().replace(/\s+/g, "-") || projectId.slice(0, 8);
    const base = workspaceBaseDir();
    let candidate = join(base, safeName);
    const marker = join(candidate, ".x9-project");
    if (existsSync(candidate) && (!existsSync(marker) || readFileSync(marker, "utf-8") !== projectId)) {
      candidate = join(base, `${safeName}-${projectId.slice(0, 8)}`);
    }
    mkdirSync(candidate, { recursive: true });
    writeFileSync(join(candidate, ".x9-project"), projectId, "utf-8");
    dir = candidate;
    db.prepare("UPDATE projects SET root_path = ?, updated_at = ? WHERE id = ?").run(dir, nowIso(), projectId);
  }
  // 项目业务信息直接注入工作区（AGENTS.md 会被 agent 自动加载为上下文），
  // 这样对话里问"这个项目是做什么的"无需调用任何工具。
  try {
    const services =
      readProjectJson<Array<{ name: string; description: string; serviceType: string; port: number }>>(
        projectId,
        "microservices.json",
      ) ?? [];
    const lines = [
      "# rune-projects 项目上下文（自动生成，请勿手改）",
      "",
      "- 项目名称：" + row.name,
      "- 项目代号：" + (row.code || "无"),
      "- 项目描述：" + (row.description || "（无）"),
      "- 当前阶段：" + row.phase,
      "- 工作目录：" + dir,
      "",
      "## 已注册微服务",
      ...(services.length === 0
        ? ["（暂无）"]
        : services.map(
            (service) =>
              "- " +
              service.name +
              "（" +
              service.serviceType +
              (service.port > 0 ? ":" + service.port : "") +
              "）" +
              (service.description ? "：" + service.description : ""),
          )),
    ];
    writeFileSync(join(dir, "AGENTS.md"), lines.join("\n"), "utf-8");
  } catch (cause) {
    // 上下文生成失败不影响目录分配。
    logger.debug("生成项目上下文失败:", cause);
  }
  return dir;
}
