/**
 * universal 引擎（agy / claude / codex / opencode / dsh）用量采集。
 *
 * 为什么需要这一层：宿主对 universal 引擎**只向插件发** `run_start` / `turn_start` /
 * `turn_first_token` / `turn_end` / `run_end`（见 keel `universal-session.js`），
 * 从不发带 `model` / `usageCost` 的 `message` 事件 —— pi 引擎才有。所以插件在
 * `run_end` 时手里没有任何用量，只能写成 `incomplete` 空记录（实测本机 184 条 agy 行全空）。
 *
 * 数据在磁盘上是全的，两个来源：
 *  1. `<dataDir>/universal-sessions/<engine>/<hash>/<convId>.json`
 *     → `stats.tokens {input,output,cacheRead,cacheWrite,total}` + `stats.cost`（**含缓存**）
 *  2. agy 自己的 `<agyDir>/conversations/<driverSessionId>.db` → `gen_metadata.data`
 *     → 每次生成的 protobuf 里带模型名（`gemini-4-neon`）。agy 回报给宿主的模型名恒为
 *     `"default"`，所以真名只能从这里取；取不到就退回 `agy/default`。
 *
 * 采集方式是**增量差分**：每次扫到会话的累计 stats，减上次快照，差额记一条调用。
 * 因此 `calls` +1 的粒度 ≈ 一次 turn（同一轮里的多次模型请求会被合并）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** `plugin-data/usage-ledger/` 下的快照文件（纯缓存，删了会重新累计）。 */
export const UNIVERSAL_STATE_FILE = "universal-state.json";
/** universal 会话根目录名（在宿主 dataDir 下）。 */
export const UNIVERSAL_DIRNAME = "universal-sessions";
/** 单文件解析上限：超过就跳过（会话 JSON 会随对话增长，2MB 级属正常）。 */
const MAX_CONV_BYTES = 64 * 1024 * 1024;
/** 已知引擎目录名（未知目录也照收，引擎名取目录名）。 */
export const KNOWN_ENGINES = ["agy", "claude", "codex", "opencode", "dsh", "durable"];

function toNum(v) {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
}

function toStr(v) {
	if (typeof v !== "string") return null;
	const s = v.trim();
	return s ? s : null;
}

function safeReaddir(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

const MODEL_RE = /(gemini-[0-9a-z][0-9a-z.-]*|claude-[0-9a-z][0-9a-z.-]*|gpt-[0-9a-z][0-9a-z.-]*|deepseek-[0-9a-z][0-9a-z.-]*)/i;

/**
 * 从 agy 的 gen_metadata 里取模型名。
 *
 * `gen_metadata.data` 是 protobuf，我们只做**字符串扫描**（不做字段映射）：连续几条里
 * 出现最多的模型名就是当前模型。读不到就返回 null —— 调用方会退回 `agy/default`，
 * 绝不猜。（agy 升级改了编码，这里会自然退化到 fallback，不会把错名字写进账本。）
 *
 * @param {string} convDir agy 会话目录（含 `<id>.db`）
 * @param {string} driverSessionId agy cascade id
 * @param {number} [limit] 倒序取多少条
 * @returns {string|null}
 */
export function readAgyModelName(convDir, driverSessionId, limit = 6) {
	const id = toStr(driverSessionId);
	if (!convDir || !id) return null;
	let db = null;
	try {
		db = new DatabaseSync(join(convDir, `${id}.db`), { readOnly: true });
		const rows = db.prepare(`SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT ?`).all(limit);
		const tally = new Map();
		for (const row of rows) {
			let text = "";
			try {
				text = Buffer.from(row?.data ?? []).toString("latin1");
			} catch {
				continue;
			}
			const m = MODEL_RE.exec(text);
			if (m) tally.set(m[1], (tally.get(m[1]) ?? 0) + 1);
		}
		let best = null;
		let bestCount = 0;
		for (const [name, count] of tally) {
			if (count > bestCount) {
				best = name;
				bestCount = count;
			}
		}
		return best;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			/* 关不掉不影响结论 */
		}
	}
}

/**
 * 扫一遍 universal 会话目录，返回当前累计用量快照（不写任何东西）。
 * @param {{dataDir?:string, root?:string, engines?:string[], log?:Function, maxFiles?:number,
 *          known?:Object<string,{size:number,mtimeMs:number}>}} opts
 *   `known` = 上次扫描的 `文件 → {size,mtimeMs}`；没变的文件直接跳过（agy 单会话 JSON 有 2MB+，
 *   每 2 分钟全量 JSON.parse 一遍是没必要花的钱）。
 * @returns {{convs:Array<object>, problems:Array<{file:string,reason:string}>}}
 */
export function scanUniversalConvs(opts = {}) {
	const log = typeof opts.log === "function" ? opts.log : () => {};
	const base = toStr(opts.root) ?? (opts.dataDir ? join(opts.dataDir, UNIVERSAL_DIRNAME) : null);
	if (!base) return { convs: [], problems: [] };
	const maxFiles = Math.max(1, Math.trunc(toNum(opts.maxFiles) || 5000));
	let skipped = 0;
	const known = opts.known && typeof opts.known === "object" ? opts.known : null;
	const out = [];
	/** 读不了的文件（半截 JSON / 超限 / 权限）—— 调用方要能看见，不许静默跳过。 */
	const problems = [];
	for (const engineEntry of safeReaddir(base)) {
		if (!engineEntry.isDirectory()) continue;
		const engine = engineEntry.name;
		if (Array.isArray(opts.engines) && opts.engines.length && !opts.engines.includes(engine)) continue;
		const engineDir = join(base, engine);
		for (const hashEntry of safeReaddir(engineDir)) {
			if (!hashEntry.isDirectory()) continue;
			const hashDir = join(engineDir, hashEntry.name);
			for (const fileEntry of safeReaddir(hashDir)) {
				if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
				if (out.length >= maxFiles) return { convs: out, problems };
				const file = join(hashDir, fileEntry.name);
				let stat = null;
				try {
					stat = statSync(file);
				} catch {
					continue;
				}
				const size = stat.size;
				if (size <= 0) continue;
				if (size > MAX_CONV_BYTES) {
					problems.push({ file, reason: `too-large:${size}` });
					continue;
				}
				const prevKnown = known?.[file];
				if (prevKnown && prevKnown.size === size && prevKnown.mtimeMs === stat.mtimeMs) {
					skipped++;
					continue;
				}
				let conv = null;
				try {
					conv = JSON.parse(readFileSync(file, "utf8"));
				} catch (err) {
					// 恰好在写（半截 JSON）→ 跳过，下一轮再读；绝不把半份用量记进账本
					problems.push({ file, reason: `read-failed:${String(err?.message ?? err).slice(0, 60)}` });
					continue;
				}
				if (!conv || typeof conv !== "object") continue;
				const convId = toStr(conv.id) ?? fileEntry.name.replace(/\.json$/, "");
				const tokens = conv.stats?.tokens ?? {};
				const messages = Array.isArray(conv.messages) ? conv.messages : [];
				let lastModel = null;
				for (let i = messages.length - 1; i >= 0; i--) {
					const m = messages[i];
					if (m?.role !== "assistant") continue;
					const name = toStr(m.model);
					if (name) {
						lastModel = name;
						break;
					}
				}
				out.push({
					engine,
					convId,
					file,
					size,
					mtimeMs: stat.mtimeMs,
					cwd: toStr(conv.cwd),
					driverSessionId: toStr(conv.driverSessionId),
					updatedAt: toNum(conv.updatedAt) || toNum(conv.createdAt) || 0,
					messages: messages.length,
					lastModel,
					tokens: {
						input: toNum(tokens.input),
						output: toNum(tokens.output),
						cacheRead: toNum(tokens.cacheRead),
						cacheWrite: toNum(tokens.cacheWrite),
						total: toNum(tokens.total),
					},
					cost: toNum(conv.stats?.cost),
				});
			}
		}
	}
	if (skipped) log("debug", `universal 扫描跳过 ${skipped} 个未变文件`);
	if (!out.length) log("debug", `universal 扫描未发现会话（${base}）`);
	return { convs: out, problems };
}

/**
 * 会话累计快照 → 差分用量。
 *
 * 只算「这次比上次多了多少」，**不决定**这些用量落在哪一行：
 * 宿主对 universal 引擎会为每次模型请求发一对 turn_start/turn_end（不带用量），
 * 插件已经按那一对落了「token 全空的 live 行」——那才是真实的请求次数与耗时。
 * 所以差额交给 `store.applyUsageToLive()` 摊回这些行；没有 live 行（插件当时没跑）
 * 才由调用方补一条聚合行。
 *
 * @param {object} conv 来自 {@link scanUniversalConvs}
 * @param {object|null} prev 上次快照
 * @returns {{usage:object|null, snapshot:object}}
 */
export function diffUniversalConv(conv, prev) {
	const t = conv?.tokens ?? {};
	const snapshot = {
		file: conv?.file ?? null,
		size: toNum(conv?.size),
		mtimeMs: toNum(conv?.mtimeMs),
		in: toNum(t.input),
		out: toNum(t.output),
		cacheRead: toNum(t.cacheRead),
		cacheWrite: toNum(t.cacheWrite),
		cost: toNum(conv?.cost),
		msgs: toNum(conv?.messages),
		at: toNum(conv?.updatedAt),
	};
	// 首次见到这个会话：只记基线，不凭空造历史（历史量已在会话文件里累计，
	// 但既不知道它发生在哪些天，也不知道分几次，硬摊等于编数据）
	if (!prev) return { usage: null, snapshot };
	const dIn = Math.max(0, snapshot.in - toNum(prev.in));
	const dOut = Math.max(0, snapshot.out - toNum(prev.out));
	const dCacheRead = Math.max(0, snapshot.cacheRead - toNum(prev.cacheRead));
	const dCacheWrite = Math.max(0, snapshot.cacheWrite - toNum(prev.cacheWrite));
	const dCost = Math.max(0, snapshot.cost - toNum(prev.cost));
	const dMsgs = Math.max(0, snapshot.msgs - toNum(prev.msgs));
	if (dIn + dOut + dCacheRead + dCacheWrite <= 0 && dCost <= 0) return { usage: null, snapshot };
	const model =
		conv?.model && conv.model !== "default"
			? conv.model
			: conv?.lastModel && conv.lastModel !== "default"
				? conv.lastModel
				: `${conv?.engine ?? "universal"}/default`;
	const usage = {
		ts: snapshot.at || Date.now(),
		convId: conv?.convId ?? null,
		engine: conv?.engine ?? null,
		model,
		provider: conv?.engine ?? null,
		project: conv?.cwd ?? null,
		inTok: dIn,
		outTok: dOut,
		cacheRead: dCacheRead,
		cacheWrite: dCacheWrite,
		costSdk: dCost > 0 ? dCost : null,
		msgs: dMsgs,
		// 幂等键：累计值（只增不减）+ 会话 → 同一次增量只会落一次
		entryKey: `u:${conv?.engine ?? "universal"}:${conv?.convId ?? "-"}:${snapshot.in}:${snapshot.out}:${snapshot.cacheRead}:${snapshot.cacheWrite}`,
	};
	return { usage, snapshot };
}

/** 没有 live 行可摊时用的聚合行（一次扫描一条，token 总量精确、粒度粗）。 */
export function aggregateRowOf(usage) {
	if (!usage) return null;
	const total = usage.inTok + usage.outTok + usage.cacheRead + usage.cacheWrite;
	return {
		ts: usage.ts,
		entryKey: usage.entryKey,
		convId: usage.convId,
		model: usage.model,
		provider: usage.provider,
		project: usage.project,
		status: "ok",
		// 沿用既有词汇：有 entryKey 的历史数据一律记 backfill（prepareRow 里也是这么归一的）
		origin: "backfill",
		inTok: usage.inTok,
		outTok: usage.outTok,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		reasoningTok: null,
		totalTok: total,
		costSdk: usage.costSdk,
		costEst: null,
		costSource: usage.costSdk ? "sdk" : null,
		priceId: null,
		priceVersion: null,
		ttftMs: null,
		genMs: null,
		e2eMs: null,
		stopReason: null,
	};
}

export default {
	scanUniversalConvs,
	diffUniversalConv,
	aggregateRowOf,
	readAgyModelName,
	UNIVERSAL_DIRNAME,
	UNIVERSAL_STATE_FILE,
};
