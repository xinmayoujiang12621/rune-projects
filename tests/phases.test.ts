import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_PHASES, assertProjectPhase, isProjectPhase, nextPhase, normalizePhase, PROJECT_PHASES } from "../src/node/core/phases.ts";

// 9 → 4 段归并映射：与 Rune 客户端 packages/services/src/x9/projectPhases.ts 一一对应，改映射必须两端同步。
const EXPECTED_MAP: Record<string, string> = {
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

test("旧 9 阶段逐一归并到 4 段（规格映射表）", () => {
  for (const legacy of LEGACY_PHASES) {
    assert.equal(normalizePhase(legacy), EXPECTED_MAP[legacy], `legacy phase: ${legacy}`);
  }
  assert.equal(LEGACY_PHASES.length, 9);
  assert.deepEqual(Object.keys(EXPECTED_MAP).sort(), [...LEGACY_PHASES].sort());
});

test("归并值自身保持不变", () => {
  for (const phase of PROJECT_PHASES) {
    assert.equal(normalizePhase(phase), phase);
  }
});

test("未知值兜底为 testing", () => {
  for (const legacy of ["planning", "", "Testing", "development "]) {
    assert.equal(normalizePhase(legacy), "testing", `legacy value: ${legacy}`);
  }
});

test("4 段顺序固定，nextPhase 线性推进且先归并再推进", () => {
  assert.deepEqual(PROJECT_PHASES, ["initiation", "requirements", "development", "testing"]);
  assert.equal(nextPhase("initiation"), "requirements");
  assert.equal(nextPhase("requirements"), "development");
  assert.equal(nextPhase("development"), "testing");
  assert.equal(nextPhase("testing"), null);
  assert.equal(nextPhase("design"), "development");
  assert.equal(nextPhase("environment"), "testing");
  assert.equal(nextPhase("staging"), null);
  assert.equal(nextPhase("retrospective"), null);
});

test("isProjectPhase / assertProjectPhase：只认 4 段归并值", () => {
  for (const phase of PROJECT_PHASES) {
    assert.equal(isProjectPhase(phase), true);
    assert.equal(assertProjectPhase(phase), phase);
  }
  for (const invalid of ["design", "environment", "staging", "monitoring", "retrospective", "planning", "", "Testing"]) {
    assert.equal(isProjectPhase(invalid), false, `invalid value: ${invalid}`);
    assert.throws(() => assertProjectPhase(invalid), /非法项目阶段/);
  }
  assert.throws(
    () => assertProjectPhase("design"),
    /design（仅接受 initiation\/requirements\/development\/testing）/,
  );
});
