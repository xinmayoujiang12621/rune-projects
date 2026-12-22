import assert from "node:assert/strict";
import test from "node:test";
import { createPanelTools } from "../src/node/panelTools.ts";
import * as projects from "../src/node/core/projects.ts";
import { useIsolatedDataDirs } from "./helpers.ts";

interface CreatedProject {
  project: { id: string };
}

test("panel_update_project 部分更新：仅覆盖传入字段", async () => {
  await useIsolatedDataDirs("rp-panel-tools-");
  const tools = createPanelTools();
  const created = (await tools.panel_create_project.run(
    { project: { name: "旧名", code: "old-code", description: "旧描述", rootPath: "D:\\tmp\\rp-old" } },
  )) as CreatedProject;
  const id = created.project.id;

  await tools.panel_update_project.run({ projectId: id, project: { name: "新名" } });
  const renamed = (await projects.listProjects()).find((item) => item.id === id);
  assert.ok(renamed, "项目应存在");
  assert.equal(renamed.name, "新名");
  assert.equal(renamed.code, "old-code");
  assert.equal(renamed.description, "旧描述");
  assert.equal(renamed.rootPath, "D:\\tmp\\rp-old");
});

test("panel_update_project 空串清除 rootPath/code/description", async () => {
  await useIsolatedDataDirs("rp-panel-tools-clear-");
  const tools = createPanelTools();
  const created = (await tools.panel_create_project.run(
    { project: { name: "示例", code: "demo", description: "描述", rootPath: "D:\\tmp\\rp-demo" } },
  )) as CreatedProject;
  const id = created.project.id;

  await tools.panel_update_project.run(
    { projectId: id, project: { rootPath: "", code: "", description: "" } },
  );
  const project = (await projects.listProjects()).find((item) => item.id === id);
  assert.ok(project, "项目应存在");
  assert.equal(project.rootPath, "");
  assert.equal(project.code, "");
  assert.equal(project.description, "");
  assert.equal(project.name, "示例");
});

test("panel_update_project 拒绝空名称", async () => {
  await useIsolatedDataDirs("rp-panel-tools-name-");
  const tools = createPanelTools();
  const created = (await tools.panel_create_project.run({ project: { name: "占位" } })) as CreatedProject;
  await assert.rejects(
    () => tools.panel_update_project.run({ projectId: created.project.id, project: { name: "   " } }),
    /项目名称不能为空/,
  );
});
