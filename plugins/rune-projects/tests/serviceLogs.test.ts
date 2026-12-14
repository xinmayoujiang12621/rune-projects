import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearServiceLogs,
  readLogTail,
  readServiceExitState,
  rotateLogFileIfNeeded,
  SERVICE_LOG_ROTATE_BYTES,
  serviceLogPath,
  statePathForLog,
  writeServiceExitState,
} from "../src/node/core/serviceLogs.ts";
import { createLineSplitter, decodeServiceOutput, stripAnsi } from "../src/node/core/serviceOutput.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rp-service-logs-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

test("createLineSplitter：跨 chunk 的半行先缓存，flush 吐出残余", () => {
  const lines: string[] = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter("first\r\nsec");
  assert.deepEqual(lines, ["first"]);
  splitter("ond line\nthird\r\n");
  assert.deepEqual(lines, ["first", "second line", "third"]);
  assert.equal(splitter.flush(), "");
  splitter("tail without newline");
  assert.equal(splitter.flush(), "tail without newline");
  assert.equal(splitter.flush(), "");
});

test("decodeServiceOutput：UTF-8 原样返回；非法 UTF-8 字节按 GBK 重试", () => {
  assert.equal(decodeServiceOutput(Buffer.from("纯 UTF-8 中文", "utf-8")), "纯 UTF-8 中文");
  // “中文”的 GBK 编码（D6 D0 CE C4），按 UTF-8 解码会得到替换符
  assert.equal(decodeServiceOutput(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])), "中文");
  assert.equal(stripAnsi("\u001b[32mok\u001b[0m plain\u001b[1;31m"), "ok plain");
});

test("readLogTail：只返回末尾 N 行；文件不存在或为空返回空串", async () =>
  withTempDir(async (dir) => {
    const logFile = join(dir, "a.log");
    assert.equal(readLogTail(logFile, 10), "");
    await writeFile(logFile, "", "utf-8");
    assert.equal(readLogTail(logFile, 10), "");
    const lines = Array.from({ length: 500 }, (_, index) => `[00:00:00] line ${index}`);
    await writeFile(logFile, `${lines.join("\n")}\n`, "utf-8");
    assert.equal(readLogTail(logFile, 3), lines.slice(-3).join("\n"));
    assert.equal(readLogTail(logFile, 1000), lines.join("\n"));
    assert.equal(readLogTail(logFile, 0), lines.at(-1));
  }));

test("readLogTail：大文件按块从尾部回读", async () =>
  withTempDir(async (dir) => {
    const logFile = join(dir, "big.log");
    const filler = "x".repeat(200);
    const total = 5000;
    await writeFile(logFile, `${Array.from({ length: total }, (_, index) => `${index}${filler}`).join("\n")}\n`, "utf-8");
    const tail = readLogTail(logFile, 50);
    const rows = tail.split("\n");
    assert.equal(rows.length, 50);
    assert.ok(rows[0]!.startsWith(`${total - 50}${filler}`));
    assert.ok(rows.at(-1)!.startsWith(`${total - 1}${filler}`));
  }));

test("退出状态：写入-读回-损坏回退 null；状态文件与日志同目录", async () =>
  withTempDir(async (dir) => {
    const logFile = join(dir, "svc.log");
    assert.equal(readServiceExitState(logFile), null);
    writeServiceExitState(logFile, { lastExitCode: 3, exitedAt: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(readServiceExitState(logFile), { lastExitCode: 3, exitedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(statePathForLog(logFile), join(dir, "svc.state.json"));
    await writeFile(statePathForLog(logFile), "not json", "utf-8");
    assert.equal(readServiceExitState(logFile), null);
  }));

test("轮转：超过阈值才轮转，且只保留一代 .1", async () =>
  withTempDir(async (dir) => {
    const logFile = join(dir, "svc.log");
    await assert.rejects(() => stat(logFile));
    rotateLogFileIfNeeded(logFile);
    await writeFile(logFile, "small", "utf-8");
    rotateLogFileIfNeeded(logFile);
    await assert.rejects(() => stat(`${logFile}.1`));

    await writeFile(`${logFile}.1`, "older generation", "utf-8");
    await writeFile(logFile, "y".repeat(SERVICE_LOG_ROTATE_BYTES + 1), "utf-8");
    rotateLogFileIfNeeded(logFile);
    await assert.rejects(() => stat(logFile));
    assert.equal((await stat(`${logFile}.1`)).size, SERVICE_LOG_ROTATE_BYTES + 1);
  }));

test("clearServiceLogs：截断日志文件；不存在的服务静默返回", async () =>
  withTempDir(async (dir) => {
    const previous = process.env.RUNE_PROJECTS_DATA_DIR;
    process.env.RUNE_PROJECTS_DATA_DIR = dir;
    try {
      await mkdir(join(dir, "runtime", "service-logs"), { recursive: true });
      await writeFile(serviceLogPath("svc-1"), "[00:00:00] hello\n", "utf-8");
      clearServiceLogs("svc-1");
      assert.equal(readLogTail(serviceLogPath("svc-1"), 10), "");
      appendFileSync(serviceLogPath("svc-1"), "[00:00:01] after clear\n", "utf-8");
      assert.equal(readLogTail(serviceLogPath("svc-1"), 10), "[00:00:01] after clear");
      clearServiceLogs("never-existed");
      assert.equal(await readFile(serviceLogPath("never-existed"), "utf-8").then(() => "exists", () => "missing"), "missing");
    } finally {
      if (previous === undefined) delete process.env.RUNE_PROJECTS_DATA_DIR;
      else process.env.RUNE_PROJECTS_DATA_DIR = previous;
    }
  }));
