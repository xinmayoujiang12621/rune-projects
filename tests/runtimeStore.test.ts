import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluateRuntimeRecord,
  isPidAlive,
  loadServiceRuntimeStore,
  saveServiceRuntimeStore,
  SERVICE_STARTING_RECORD_TTL_MS,
  type ServiceRuntimeRecord,
} from "../src/node/core/runtimeStore.ts";

/** 远离真实进程空间的伪 pid：isPidAlive 必然返回 false（不存在的进程）。 */
const DEAD_PID = 2_000_000_000;

function record(overrides: Partial<ServiceRuntimeRecord> = {}): ServiceRuntimeRecord {
  return {
    pid: 0,
    ownerPid: 4242,
    startedAt: new Date().toISOString(),
    serviceId: "svc-1",
    projectId: "proj-1",
    ...overrides,
  };
}

test("evaluateRuntimeRecord：pid 存活→running、pid=0 新记录→starting、占位超时→stopped", () => {
  // 用测试进程自身 pid 做存活断言（Windows 没有 1 号进程）。
  assert.equal(evaluateRuntimeRecord(record({ pid: process.pid })), "running");
  assert.equal(evaluateRuntimeRecord(record({ pid: 0 })), "starting");
  const stale = Date.now() - SERVICE_STARTING_RECORD_TTL_MS - 1_000;
  assert.equal(evaluateRuntimeRecord(record({ pid: 0, startedAt: new Date(stale).toISOString() })), "stopped");
  assert.equal(evaluateRuntimeRecord(undefined), "stopped");
  assert.equal(evaluateRuntimeRecord(record({ pid: 0, startedAt: "not-a-date" })), "stopped");
  assert.equal(evaluateRuntimeRecord(record({ pid: DEAD_PID })), "stopped");
});

test("isPidAlive：非法 pid 恒为 false", () => {
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(Number.NaN), false);
});

test("运行时存储：落盘-读回-损坏回退，文件格式与 Rune 客户端同构", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rp-runtime-store-"));
  try {
    const filePath = join(dir, "runtime.json");
    assert.deepEqual(loadServiceRuntimeStore(filePath), {});
    // 损坏文件回退空 store（与 microservices.json 的拒覆盖语义不同：运行时事实可再生）
    await writeFile(filePath, "{broken", "utf-8");
    assert.deepEqual(loadServiceRuntimeStore(filePath), {});

    await saveServiceRuntimeStore({ "svc-1": record({ pid: 123 }) }, filePath);
    const roundtrip = loadServiceRuntimeStore(filePath);
    assert.equal(roundtrip["svc-1"]?.pid, 123);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(filePath, "utf-8"))), ["services"]);
    assert.equal(Object.keys(roundtrip["svc-1"]!).sort().join(","), "ownerPid,pid,projectId,serviceId,startedAt");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
