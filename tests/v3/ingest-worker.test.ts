import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { DB_FILENAME, IMPORT_STATE_FILE } from "../../lib/v3/paths.mjs";

const rel = "synthetic/session.jsonl";
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 只在工作副本内生成三条虚构的会话消息与独立账本。 */
function fixture() {
	const stateDir = mkdtempSync(join(process.cwd(), ".usage-ledger-ingest-test-"));
	dirs.push(stateDir);
	const sessionsRoot = join(stateDir, "sessions");
	mkdirSync(join(sessionsRoot, "synthetic"), { recursive: true });
	const path = join(sessionsRoot, rel);
	const ts = Date.now();
	const lines = [{ type: "session", version: 3, id: "synthetic", timestamp: new Date(ts).toISOString() }];
	const messages = [1, 2, 3].map((i) => ({
		type: "message", id: `m${i}`,
		message: {
			role: "assistant", model: "test-model", provider: "test-provider",
			timestamp: ts + i, usage: { input: 10, output: i, totalTokens: 10 + i }, stopReason: "stop",
		},
	}));
	writeFileSync(path, [...lines, ...messages].map((line) => JSON.stringify(line)).join("\n"));
	return { stateDir, sessionsRoot, path, checkpoint: join(stateDir, IMPORT_STATE_FILE) };
}

/** 发送 worker 命令并等到对应回复。导入错误由 done 携带。 */
function request(worker: Worker, type: string, reply: string, payload?: object): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		function cleanup() {
			worker.off("message", onMessage);
			worker.off("error", onError);
		}
		function onMessage(msg: { type: string; payload: Record<string, unknown> }) {
			if (msg.type === reply) {
				cleanup();
				resolve(msg.payload);
			} else if (type === "init" && msg.type === "error") {
				onError(new Error(String(msg.payload.message)));
			}
		}
		function onError(err: Error) {
			cleanup();
			reject(err);
		}
		worker.on("message", onMessage);
		worker.once("error", onError);
		worker.postMessage({ type, payload });
	});
}

/** 启动真实导入 worker，退出后再清理测试目录。 */
async function withWorker(f: ReturnType<typeof fixture>, run: (worker: Worker) => Promise<void>) {
	const worker = new Worker(new URL("../../lib/v3/ingest-worker.mjs", import.meta.url));
	try {
		await request(worker, "init", "ready", { stateDir: f.stateDir, sessionsRoot: f.sessionsRoot, batchRows: 2 });
		await run(worker);
	} finally {
		await worker.terminate();
	}
}

it("尾批写库失败时不保存该文件进度；重试未改动的文件只补入缺行", async () => {
	const f = fixture();
	await withWorker(f, async (worker) => {
		const db = new DatabaseSync(join(f.stateDir, DB_FILENAME));
		try {
			db.exec(`CREATE TRIGGER fail_tail BEFORE INSERT ON calls
				WHEN NEW.entry_key LIKE '%:m3'
				BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;`);
			const count = db.prepare("SELECT COUNT(*) AS calls FROM calls");
			expect(await request(worker, "start", "done")).toMatchObject({ error: "synthetic write failure" });
			expect(count.get()).toMatchObject({ calls: 2 });
			if (existsSync(f.checkpoint)) {
				expect(JSON.parse(readFileSync(f.checkpoint, "utf8")).files[rel]).toBeUndefined();
			}

			db.exec("DROP TRIGGER fail_tail");
			expect(await request(worker, "start", "done")).toMatchObject({ rows: 1, skippedFiles: 0 });
			expect(count.get()).toMatchObject({ calls: 3 });
		} finally {
			db.close();
		}
	});
});

it("旧进度重扫补漏，重启后沿用已确认的进度", async () => {
	const f = fixture();
	const { size, mtimeMs } = statSync(f.path);
	writeFileSync(f.checkpoint, JSON.stringify({ files: { [rel]: { size, mtimeMs } } }));
	await withWorker(f, async (worker) => {
		expect(await request(worker, "start", "done")).toMatchObject({ rows: 3, skippedFiles: 0 });
	});
	await withWorker(f, async (worker) => {
		expect(await request(worker, "start", "done")).toMatchObject({ rows: 0, skippedFiles: 1 });
	});
});
