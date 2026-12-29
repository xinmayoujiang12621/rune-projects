import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireFileLock, atomicWriteTextFile, withFileLock } from "../src/node/core/fileLock.ts";

/** 远离真实进程空间的伪 pid：isProcessAlive 必然返回 false。 */
const DEAD_PID = 2_000_000_000;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rp-file-lock-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

test("withFileLock：同进程并发读-改-写串行化，结束后不留锁目录与临时文件", async () =>
  withTempDir(async (dir) => {
    const filePath = join(dir, "counter.json");
    await atomicWriteTextFile(filePath, "0");
    const bump = () =>
      withFileLock(filePath, async () => {
        const current = Number(await readFile(filePath, "utf-8"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await atomicWriteTextFile(filePath, String(current + 1));
      });
    await Promise.all(Array.from({ length: 8 }, () => bump()));
    assert.equal(await readFile(filePath, "utf-8"), "8");
    assert.deepEqual(await readdir(dir), ["counter.json"]);
  }));

test("锁目录协议与 Rune 客户端同构：<file>.lock/owner-<token>.json，内容含 pid", async () =>
  withTempDir(async (dir) => {
    const filePath = join(dir, "shared.json");
    const release = await acquireFileLock(filePath, [5], 50, 500);
    const lockDir = `${filePath}.lock`;
    const owners = (await readdir(lockDir)).filter((name) => name.startsWith("owner-") && name.endsWith(".json"));
    assert.equal(owners.length, 1);
    const metadata = JSON.parse(await readFile(join(lockDir, owners[0]!), "utf-8")) as { pid: number };
    assert.equal(metadata.pid, process.pid);
    await release();
    await assert.rejects(() => readdir(lockDir));
  }));

test("持锁期间第二个获取者超时失败，超时错误带插件错误码", async () =>
  withTempDir(async (dir) => {
    const filePath = join(dir, "shared.json");
    const release = await acquireFileLock(filePath, [5], 50, 500);
    await assert.rejects(
      () =>
        withFileLock(filePath, async () => undefined, {
          lockMaxWaitMs: 150,
          lockRetryDelaysMs: [10],
        }),
      (cause: unknown) => (cause as NodeJS.ErrnoException).code === "RUNE_PROJECTS_FILE_LOCK_TIMEOUT",
    );
    await release();
    await withFileLock(filePath, async () => undefined);
  }));

test("属主进程已退出的遗留锁会被回收，不会永久卡死", async () =>
  withTempDir(async (dir) => {
    const filePath = join(dir, "shared.json");
    const lockDir = `${filePath}.lock`;
    await mkdir(lockDir);
    await writeFile(
      join(lockDir, "owner-dead.json"),
      JSON.stringify({ pid: DEAD_PID, createdAt: Date.now(), token: "dead" }),
      "utf-8",
    );
    await withFileLock(filePath, async () => {
      await atomicWriteTextFile(filePath, "reclaimed");
    });
    assert.equal(await readFile(filePath, "utf-8"), "reclaimed");
  }));

test("mutate 抛错时不写入，且锁被释放", async () =>
  withTempDir(async (dir) => {
    const filePath = join(dir, "state.json");
    await atomicWriteTextFile(filePath, "before");
    await assert.rejects(
      () =>
        withFileLock(filePath, async () => {
          await atomicWriteTextFile(filePath, "inside");
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(await readFile(filePath, "utf-8"), "inside");
    await withFileLock(filePath, async () => undefined);
    await assert.rejects(() => readdir(`${filePath}.lock`));
  }));
