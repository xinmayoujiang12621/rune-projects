import { listProjects } from "./projects.ts";
import { listMicroservices, listServiceGroups } from "./services.ts";
import type { Microservice, Project, ServiceGroup } from "./types.ts";

/**
 * id 或名称解析：先按 id 精确匹配，再按名称精确匹配（不区分大小写）；
 * 名称不唯一时拒绝并提示改用 id，避免 agent 误操作同名对象。
 */
function pick<T extends { id: string; name: string }>(items: T[], idOrName: string, kind: string): T {
  const wanted = idOrName.trim();
  if (wanted.length === 0) throw new Error(`${kind}标识不能为空`);
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byName = items.filter((item) => item.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `${kind}名「${wanted}」不唯一，请改用 id：${byName.map((item) => `${item.name}(${item.id})`).join("、")}`,
    );
  }
  const available = items.map((item) => item.name).join("、");
  throw new Error(`未找到${kind}「${wanted}」${available ? `。可用：${available}` : "（当前为空）"}`);
}

export async function resolveProject(idOrName: string): Promise<Project> {
  return pick(await listProjects(), idOrName, "项目");
}

export async function resolveService(projectId: string, idOrName: string): Promise<Microservice> {
  return pick(await listMicroservices(projectId), idOrName, "服务");
}

export async function resolveServiceGroup(projectId: string, idOrName: string): Promise<ServiceGroup> {
  return pick(await listServiceGroups(projectId), idOrName, "服务组");
}

/** 不带项目上下文按 id 或名称全局定位服务（名称跨项目重名时拒绝）。 */
export async function resolveServiceAnywhere(
  idOrName: string,
): Promise<{ project: Project; service: Microservice }> {
  const projects = await listProjects();
  const byId: Array<{ project: Project; service: Microservice }> = [];
  const byName: Array<{ project: Project; service: Microservice }> = [];
  const wanted = idOrName.trim();
  const lower = wanted.toLowerCase();
  if (wanted.length === 0) throw new Error("服务标识不能为空");
  for (const project of projects) {
    for (const service of await listMicroservices(project.id)) {
      if (service.id === wanted) byId.push({ project, service });
      else if (service.name.toLowerCase() === lower) byName.push({ project, service });
    }
  }
  if (byId.length === 1) return byId[0]!;
  if (byId.length > 1) throw new Error(`服务 id「${wanted}」出现在多个项目中，请同时给出项目`);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `服务名「${wanted}」在多个项目中出现，请同时给出项目：${byName.map(({ project }) => project.name).join("、")}`,
    );
  }
  throw new Error(`未找到服务「${wanted}」`);
}
