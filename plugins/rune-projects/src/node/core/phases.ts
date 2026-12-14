/**
 * 项目阶段唯一真源：旧 9 阶段归并为 4 段（立项/需求/开发/测试）。
 * 写路径只接受 4 段归并值；旧 9 阶段存储值只读兼容（归并后展示，不回写）。
 * 纯 domain 模块，无 IO。
 */

import type { ProjectPhase } from "./types.ts";

/** 4 段归并阶段的固定顺序。 */
export const PROJECT_PHASES: readonly ProjectPhase[] = ["initiation", "requirements", "development", "testing"];

/** 旧端固定的 9 个阶段，phase_records 补行与排序以其为准。 */
export const LEGACY_PHASES: readonly string[] = [
  "initiation",
  "requirements",
  "design",
  "environment",
  "development",
  "testing",
  "staging",
  "monitoring",
  "retrospective",
];

const PHASE_LABELS: Record<ProjectPhase, string> = {
  initiation: "立项",
  requirements: "需求",
  development: "开发",
  testing: "测试",
};

const LEGACY_PHASE_MAP: Record<string, ProjectPhase> = {
  initiation: "initiation",
  requirements: "requirements",
  design: "requirements",
  environment: "development",
  development: "development",
  testing: "testing",
  staging: "testing",
  monitoring: "testing",
  retrospective: "testing",
};

/** 存储值（旧 9 阶段或任意历史值）归并到 4 段展示值；未知值兜底为 testing。 */
export function normalizePhase(phase: string): ProjectPhase {
  return LEGACY_PHASE_MAP[phase] ?? "testing";
}

export function phaseLabel(phase: string): string {
  return PHASE_LABELS[normalizePhase(phase)];
}

export function isProjectPhase(phase: string): phase is ProjectPhase {
  return (PROJECT_PHASES as readonly string[]).includes(phase);
}

/** 写路径校验：非 4 段归并值直接 throw（在任何 DB 操作之前调用）。 */
export function assertProjectPhase(phase: string): ProjectPhase {
  if (!isProjectPhase(phase)) {
    throw new Error(`非法项目阶段: ${phase}（仅接受 ${PROJECT_PHASES.join("/")}）`);
  }
  return phase;
}

/** 线性推进：归并当前值后沿 4 段顺序取下一项；已在末段返回 null。 */
export function nextPhase(current: string): ProjectPhase | null {
  const index = PROJECT_PHASES.indexOf(normalizePhase(current));
  return index >= 0 && index < PROJECT_PHASES.length - 1 ? PROJECT_PHASES[index + 1]! : null;
}
