/**
 * universal 引擎（agy / claude / codex…）用量采集 + 成本第四态 `no_usage`。
 *
 * 覆盖两条硬事实：
 *  1. 宿主对 universal 引擎只发 run/turn 事件（不带 model/usage），插件落的是 token 全空的
 *     incomplete 行；真用量在会话文件的累计 `stats.tokens` 里 → 必须差分 + 摊回 live 行。
 *  2. 「没报用量」和「缺价」是两件事：前者算不出钱但价格表里有这个模型，后者才是缺价格。
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { aggregateRowOf, diffUniversalConv, scanUniversalConvs } from "../../lib/v3/universal.mjs";
import { applyPricing } from "../../lib/v3/prices.mjs";
import { openStore } from "../../lib/v3/store.mjs";
import { costBuckets, accumulateRows } from "../../lib/v3/metrics.mjs";
import { T0 } from "./support/rows";

const dirs: string[] = [];

function tmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ul-v3-universal-"));
	dirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* 临时目录删不掉不影响结论 */
		}
	}
});

/** 造一个 universal 会话目录：`<root>/<engine>/<hash>/<convId>.json`。 */
function writeConv(root: string, conv: Record<string, unknown>): string {
	const dir = join(root, String(conv.engine ?? "agy"), "d3adb33f");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${conv.id}.json`);
	writeFileSync(file, JSON.stringify(conv));
	return file;
}

function convOf(over: Record<string, unknown> = {}) {
	return {
		id: "uconv-1",
		engine: "agy",
		driverSessionId: "drv-1",
		cwd: "C:/work/proj",
		createdAt: T0,
		updatedAt: T0 + 60_000,
		messages: [
			{ role: "user", timestamp: T0 },
			{ role: "assistant", timestamp: T0 + 1_000, model: "default" },
		],
		stats: { tokens: { input: 100, output: 400, cacheRead: 1_000, cacheWrite: 0, total: 500 }, cost: 0 },
		...over,
	};
}

describe("universal：会话快照扫描", () => {
	it("按 <engine>/<hash>/<id>.json 收集累计用量；坏 JSON 不记账但要报出来", () => {
		const root = tmpDir();
		writeConv(root, convOf());
		writeConv(root, convOf({ id: "uconv-2", engine: "claude" }));
		// 半截 JSON（agy 回合末整份重写，采集可能读到写一半的文件）：不能记进账本，
		// 但必须报进 problems —— 静默跳过等于永远不知道 agy 的用量没进来
		writeFileSync(join(root, "agy", "d3adb33f", "uconv-broken.json"), '{"id":"uconv-broken","stats":');
		const { convs, problems } = scanUniversalConvs({ root });
		expect(problems).toHaveLength(1);
		expect(problems[0].reason.startsWith("read-failed")).toBe(true);
		expect(convs.map((c) => `${c.engine}/${c.convId}`).sort()).toEqual(["agy/uconv-1", "claude/uconv-2"]);
		const agy = convs.find((c) => c.convId === "uconv-1");
		expect(agy?.tokens).toEqual({ input: 100, output: 400, cacheRead: 1_000, cacheWrite: 0, total: 500 });
		expect(agy?.driverSessionId).toBe("drv-1");
	});

	it("known 里 mtime/size 没变的文件不再解析（agy 单文件 2MB+）", () => {
		const root = tmpDir();
		const file = writeConv(root, convOf());
		const first = scanUniversalConvs({ root });
		expect(first.convs).toHaveLength(1);
		const known = { [file]: { size: first.convs[0].size, mtimeMs: first.convs[0].mtimeMs } };
		expect(scanUniversalConvs({ root, known }).convs).toHaveLength(0);
	});
});

describe("universal：累计量 → 增量", () => {
	it("首次见到只记基线，不凭空造历史调用", () => {
		const root = tmpDir();
		writeConv(root, convOf());
		const [conv] = scanUniversalConvs({ root }).convs;
		const { usage, snapshot } = diffUniversalConv(conv, null);
		expect(usage).toBeNull();
		expect(snapshot).toMatchObject({ in: 100, out: 400, cacheRead: 1_000, cost: 0 });
	});

	it("第二次扫描只出差额；agy 的 default 模型名不写进账本", () => {
		const root = tmpDir();
		writeConv(root, convOf());
		const [first] = scanUniversalConvs({ root }).convs;
		const base = diffUniversalConv(first, null).snapshot;
		writeConv(
			root,
			convOf({
				updatedAt: T0 + 120_000,
				stats: { tokens: { input: 150, output: 700, cacheRead: 5_000, cacheWrite: 0, total: 700 }, cost: 0 },
			}),
		);
		const [second] = scanUniversalConvs({ root }).convs;
		const { usage } = diffUniversalConv(second, base);
		expect(usage).toMatchObject({ inTok: 50, outTok: 300, cacheRead: 4_000, cacheWrite: 0, convId: "uconv-1" });
		// 引擎回报的 "default" 是占位，不是模型名
		expect(usage.model).toBe("agy/default");
		expect(usage.provider).toBe("agy");
	});

	it("传入真模型名（agy protobuf 解出来的）就照用；无增量返回 null", () => {
		const root = tmpDir();
		writeConv(root, convOf());
		const [first] = scanUniversalConvs({ root }).convs;
		const base = diffUniversalConv(first, null).snapshot;
		const conv = { ...first, model: "gemini-4-neon", updatedAt: T0 + 9_000 };
		const { usage } = diffUniversalConv(conv, { ...base, out: 0 });
		expect(usage.model).toBe("gemini-4-neon");
		// 累计没变 → 不产出行
		expect(diffUniversalConv({ ...first, tokens: first.tokens }, base).usage).toBeNull();
	});

	it("零基线 = 首轮补历史（有空壳时用），否则只记基线", () => {
		const root = tmpDir();
		writeConv(root, convOf());
		const [conv] = scanUniversalConvs({ root }).convs;
		// 首轮只记基线：没有 prev 也不传零基线 → 不造历史
		expect(diffUniversalConv(conv, null).usage).toBeNull();
		// 传入零基线（worker 在「这段历史有空壳 live 行」时才这么做）→ 整笔累计摊回
		const { usage } = diffUniversalConv(conv, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0, msgs: 0, at: 0 });
		expect(usage).toMatchObject({ inTok: 100, outTok: 400, cacheRead: 1_000 });
	});

	it("聚合行：token 总量精确、走既有 origin 词汇、没有编造耗时", () => {
		const row = aggregateRowOf({
			ts: T0,
			convId: "uconv-1",
			model: "gemini-4-neon",
			provider: "agy",
			project: "C:/work/proj",
			inTok: 10,
			outTok: 20,
			cacheRead: 30,
			cacheWrite: 0,
			costSdk: null,
			entryKey: "u:agy:uconv-1:10:20:30:0",
		});
		expect(row.totalTok).toBe(60);
		// 有 entryKey 的历史数据在库里一律是 backfill（prepareRow 的归一规则）
		expect(row.origin).toBe("backfill");
		expect(row.ttftMs).toBeNull();
		expect(row.genMs).toBeNull();
	});
});

describe("store：把用量摊回 live 空壳行", () => {
	/** 3 条 token 全空的 live 行（宿主只报了 turn 边界）。 */
	function seedPlaceholders(store: ReturnType<typeof openStore>) {
		const rows = [0, 1, 2].map((i) => ({
			ts: T0 + i * 1000,
			entryKey: null,
			convId: "uconv-1",
			status: "incomplete",
			origin: "live",
			inTok: null,
			outTok: null,
			cacheRead: null,
			cacheWrite: null,
			totalTok: null,
			costSource: "no_usage",
		}));
		store.insertBatch(rows, {});
	}

	it("请求次数与时间戳保留，token 均摊且总量等于增量", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		seedPlaceholders(store);
		const before = store.db.prepare("SELECT COUNT(*) c FROM calls").get().c;
		const out = store.applyUsageToLive("uconv-1", {
			fromMs: T0 - 60_000,
			toMs: T0 + 60_000,
			model: "gemini-4-neon",
			provider: "agy",
			inTok: 10,
			outTok: 20,
			cacheRead: 7,
			cacheWrite: 0,
			costSdk: 0,
		});
		expect(out.claimed).toBe(3);
		// 不新增行：一次调用还是三次调用（宿主报的 turn 才是真次数）
		expect(store.db.prepare("SELECT COUNT(*) c FROM calls").get().c).toBe(before);
		const rows = store.db.prepare("SELECT ts, in_tok, out_tok, cache_read, total_tok, status FROM calls ORDER BY ts").all();
		expect(rows.map((r) => r.in_tok).reduce((a, b) => a + b, 0)).toBe(10);
		expect(rows.map((r) => r.out_tok).reduce((a, b) => a + b, 0)).toBe(20);
		expect(rows.map((r) => r.cache_read).reduce((a, b) => a + b, 0)).toBe(7);
		expect(rows.map((r) => r.total_tok).reduce((a, b) => a + b, 0)).toBe(37);
		// 余数给最后一行：10/3 → 3,3,4
		expect(rows.map((r) => r.in_tok)).toEqual([3, 3, 4]);
		expect(rows.every((r) => r.status === "ok")).toBe(true);
		store.close();
	});

	it("摊回后 rollup 与明细一致（旧贡献要先撤掉）", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		seedPlaceholders(store);
		store.applyUsageToLive("uconv-1", { fromMs: T0 - 60_000, toMs: T0 + 60_000, model: "gemini-4-neon", inTok: 30, outTok: 0 });
		const rollupCalls = store.db.prepare("SELECT COALESCE(SUM(calls), 0) c FROM rollup_hour").get().c;
		const detailCalls = store.db.prepare("SELECT COUNT(*) c FROM calls").get().c;
		expect(rollupCalls).toBe(detailCalls);
		// 摊回后不再是「没报用量」
		const noUsage = store.db.prepare("SELECT COALESCE(SUM(no_usage), 0) c FROM rollup_hour").get().c;
		expect(noUsage).toBe(0);
		store.close();
	});

	it("幂等：该笔 entryKey 写到末行，重放同一笔不会双记", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		seedPlaceholders(store);
		const usage = { inTok: 30, outTok: 15, cacheRead: 0, cacheWrite: 0 };
		store.applyUsageToLive("uconv-1", { fromMs: T0 - 60_000, toMs: T0 + 60_000, model: "gemini-4-neon", ...usage, entryKey: "u:agy:uconv-1:30:15:0:0" });
		const keys = store.db.prepare("SELECT entry_key k FROM calls ORDER BY ts").all();
		expect(keys.filter((r) => r.k === "u:agy:uconv-1:30:15:0:0")).toHaveLength(1);
		// 重放：空壳已经被认领（模型已知、有 token）→ claimed 0，只能靠聚合行追加，
		// 那就必须撞唯一键（否则同一笔 token 记两次）
		const again = store.applyUsageToLive("uconv-1", { fromMs: T0 - 60_000, toMs: T0 + 60_000, model: "gemini-4-neon", ...usage, entryKey: "u:agy:uconv-1:30:15:0:0" });
		expect(again.claimed).toBe(0);
		const replay = store.insertBatch([{ ts: T0 + 5_000, entryKey: "u:agy:uconv-1:30:15:0:0", convId: "uconv-1", status: "ok", origin: "backfill", inTok: 30, outTok: 15, totalTok: 45, costSource: "no_usage" }], {});
		expect(store.db.prepare("SELECT COUNT(*) c FROM calls").get().c).toBe(3);
		expect(replay.inserted).toBe(0);
		store.close();
	});

	it("金额按 1e-9 精度均摊，不会全塞给最后一行", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		seedPlaceholders(store);
		store.applyUsageToLive("uconv-1", { fromMs: T0 - 60_000, toMs: T0 + 60_000, model: "m", inTok: 3, outTok: 0, costSdk: 0.0021 });
		const costs = store.db.prepare("SELECT cost_sdk c FROM calls ORDER BY ts").all().map((r) => r.c);
		expect(costs.every((c) => c > 0)).toBe(true);
		expect(Math.round(costs.reduce((a, b) => a + b, 0) * 1e9) / 1e9).toBe(0.0021);
		store.close();
	});

	it("countLivePlaceholders：只数「真空壳」，有 token 的行不算", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		seedPlaceholders(store);
		expect(store.countLivePlaceholders("uconv-1", { fromMs: 0, toMs: T0 + 60_000 })).toBe(3);
		store.applyUsageToLive("uconv-1", { fromMs: T0 - 60_000, toMs: T0 + 60_000, model: "m", inTok: 9 });
		expect(store.countLivePlaceholders("uconv-1", { fromMs: 0, toMs: T0 + 60_000 })).toBe(0);
		store.close();
	});

	it("没有 live 行 → claimed 0（调用方补聚合行），不凭空插行", () => {
		const dir = tmpDir();
		const store = openStore({ dir });
		const out = store.applyUsageToLive("uconv-unknown", { fromMs: 0, toMs: T0 + 60_000, inTok: 5 });
		expect(out.claimed).toBe(0);
		expect(store.db.prepare("SELECT COUNT(*) c FROM calls").get().c).toBe(0);
		store.close();
	});
});

describe("价格四态：缺价 vs 没报用量", () => {
	const price = { priceId: "openrouter:google/gemini-4-neon", version: 6, promptPerM: 1, outputPerM: 2, cacheReadPerM: 0.1 };

	it("token 全 0 → no_usage（价格表里有这个模型，不算缺价）", () => {
		expect(applyPricing({ inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0 }, price).costSource).toBe("no_usage");
		expect(applyPricing({ inTok: null, outTok: null }, price).costSource).toBe("no_usage");
	});

	it("有 token 但没价 → unpriced；有 token 有价 → estimate", () => {
		expect(applyPricing({ inTok: 10 }, null).costSource).toBe("unpriced");
		const priced = applyPricing({ inTok: 1_000_000 }, price);
		expect(priced.costSource).toBe("estimate");
		expect(priced.costEst).toBe(1);
	});

	it("KPI 把两态分开计数（以前 bucket 级粗分会把无用量算成缺价）", () => {
		const rows = [
			{ calls: 2, status: "ok", unpriced: 0, noUsage: 2, inTok: 10, outTok: 5, cacheRead: 0, cacheWrite: 0, reasoningTok: 0, totalTok: 15, costSdk: 0, costEst: 0, e2eSum: 0, e2eN: 0, genSum: 0, genN: 0, outTokTput: 0, rateSum: 0, rateN: 0, cacheN: 0 },
			{ calls: 1, status: "ok", unpriced: 1, noUsage: 0, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, reasoningTok: 0, totalTok: 0, costSdk: 0, costEst: 0, e2eSum: 0, e2eN: 0, genSum: 0, genN: 0, outTokTput: 0, rateSum: 0, rateN: 0, cacheN: 0 },
		];
		const buckets = costBuckets(rows);
		expect(buckets.unpricedCalls).toBe(1);
		expect(buckets.noUsageCalls).toBe(2);
		expect(buckets.isLowerBound).toBe(true);
		const acc = accumulateRows(rows);
		expect(acc.noUsage).toBe(2);
	});
});
