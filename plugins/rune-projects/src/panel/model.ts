import type {
  CreateTodoInput,
  DetectedProject,
  Microservice,
  MicroserviceInput,
  MicroserviceStatus,
  Project,
  ProjectPhase,
  ScannedProject,
  ServiceGroup,
  Todo,
} from "../node/core/types.ts";

/** 面板工具返回的视图模型，与 extension.ts 中的结构一一对应。 */

export type Launcher = "extension-host" | "session";

export interface OverviewProject extends Project {
  phaseName: string;
  total: number;
  running: number;
  failed: number;
}

export interface Overview {
  launcher: Launcher;
  projects: OverviewProject[];
}

export interface ServiceCard extends Microservice {
  runtime: MicroserviceStatus;
  dependsOnNames: string[];
}

export interface GroupCard extends ServiceGroup {
  services: ServiceCard[];
}

export interface PhaseStep {
  phase: ProjectPhase;
  label: string;
  status: "pending" | "active" | "completed";
  notes: string;
}

export interface Detail {
  project: Project & { phaseName: string; nextPhase: ProjectPhase | null };
  groups: GroupCard[];
  ungrouped: ServiceCard[];
  todos: Todo[];
  phases: PhaseStep[];
  launcher: Launcher;
}

export interface StartFailure {
  name: string;
  error: string;
}

export interface ActionResult {
  ok: boolean;
  started?: string[];
  failed?: StartFailure[];
  statuses?: MicroserviceStatus[];
}

export interface SaveServicePayload {
  projectId: string;
  service: MicroserviceInput & { id?: string };
}

export interface SaveGroupPayload {
  projectId: string;
  group: Partial<ServiceGroup> & { name: string };
}

export interface ProjectDraft {
  name: string;
  code?: string;
  description?: string;
  category?: "work" | "life";
  color?: string;
  phaseLabel?: string;
  rootPath?: string;
}

export interface TodoDraft extends CreateTodoInput {
  id?: string;
  status?: "pending" | "in_progress" | "done";
}

export interface ScanResult {
  candidates: ScannedProject[];
  existingPaths: string[];
}

export type { DetectedProject };
