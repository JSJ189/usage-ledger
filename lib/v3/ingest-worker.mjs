/**
 * 导入 worker（合同 §4.8）：**唯一**允许在后台做重活的地方。
 *
 * 职责：
 *  - 消费 `ingest.mjs` 的 `iterSessionRows`（异步生成器，一次一个文件，流式）；
 *  - 写库前先 `priceBook.apply(row)` 补成本，再 `store.insertBatch(rows, {rollupVersion})`；
 *  - 把本次 rollup delta（§4.9 形状）推回主线程，≤200 行/条消息；
 *  - 迁移 v2 账本（`migrate`）、重算某天（`recalc`）也在这里跑。
 *
 * 线程约束：worker 里**只**碰自己的可写 SQLite 连接 + 文件读取 + 价格表；
 * 绝不 import 宿主（`host.*`）任何东西。
 */
import { parentPort } from "node:worker_threads";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { iterSessionRows, scanSessionFiles } from "./ingest.mjs";
import { createPriceBook } from "./prices.mjs";
import { migrateLegacyV2 } from "./migrate.mjs";
import { openStore } from "./store.mjs";
import { IMPORT_STATE_FILE, statePath, UNIVERSAL_STATE_FILE } from "./paths.mjs";
import { scanUniversalConvs, diffUniversalConv, aggregateRowOf, readAgyModelName } from "./universal.mjs";
import { dayKeyOf } from "./metrics.mjs";

/** 单条 `rollup` 消息最多带多少行（合同 §4.8）。 */
export const ROLLUP_MSG_ROWS = 200;
/** 状态文件写盘节流。 */
export const STATE_WRITE_THROTTLE_MS = 5_000;

const DAY_MS = 86_400_000;

/** @type {{dir:string, stateDir:string, sessionsRoot:string, days:number, batchRows:number,
 *          legacyLedgerPath:string|null, needMigrate:boolean, chunkBytes:number, maxFiles:number,
 *          priceOverrides:object}|null} */
let cfg = null;
let store = null;
let priceBook = null;
let rollupVersion = 0;
let running = false;
let phase = "idle";
let stopFlag = null; // 'pause' | 'cancel' | null
let paused = false;
let errors = [];
let state = { files: {}, updatedAt: 0 };
let stateDirtyAt = 0;
let migrated = false;
/** 迁移结束后要不要补跑一次修复（schema 升级留下的标志）。 */
let needsRepairAfterMigrate = false;

function post(type, payload) {
	try {
		parentPort?.postMessage({ type, payload });
	} catch {
		/* 主线程已退出：忽略 */
	}
}

function log(level, ...args) {
	if (level === "error") post("error", { code: "log", message: args.map(String).join(" ") });
}

function loadState(stateDir) {
	const path = statePath(stateDir, IMPORT_STATE_FILE);
	try {
		if (!existsSync(path)) return { files: {}, updatedAt: 0 };
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object") return { files: {}, updatedAt: 0 };
		return {
			...parsed,
			files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
		};
	} catch {
		return { files: {}, updatedAt: 0 };
	}
}

/** 状态写盘：节流 5s，且**绝不抛错**（状态文件只是加速开关，坏了不影响账本）。 */
function saveState(force = false) {
	if (!cfg?.stateDir) return;
	const at = Date.now();
	if (!force && at - stateDirtyAt < STATE_WRITE_THROTTLE_MS) return;
	stateDirtyAt = at;
	state.updatedAt = at;
	state.sessionsRoot = cfg.sessionsRoot ?? state.sessionsRoot ?? null;
	state.rollupVersion = rollupVersion;
	try {
		writeFileSync(statePath(cfg.stateDir, IMPORT_STATE_FILE), JSON.stringify(state));
	} catch {
		/* 磁盘满/权限问题：ignored，下次再试 */
	}
}

function init(payload = {}) {
	const nextDir = payload.stateDir ?? payload.dir ?? "";
	// 重复 init（例如主线程只改了会话目录）不要重建连接，只更新配置
	if (store && cfg && cfg.stateDir === nextDir) {
		cfg = {
			...cfg,
			sessionsRoot: payload.sessionsRoot ?? cfg.sessionsRoot,
			days: Number(payload.days) > 0 ? Number(payload.days) : cfg.days,
			batchRows: Math.min(2000, Math.max(1, Number(payload.batchRows) || cfg.batchRows)),
			legacyLedgerPath: payload.legacyLedgerPath ?? cfg.legacyLedgerPath,
			priceOverrides: payload.priceOverrides ?? cfg.priceOverrides,
		};
		// priceEntries 让主线程一眼看出 worker 读到的价格表规模（对不上就是 dir 配错）
	let priceEntries = null;
	let priceVersion = null;
	let pricePath = null;
	try {
		const st = priceBook?.status?.();
		priceEntries = st?.entries ?? st?.count ?? null;
		priceVersion = st?.version ?? null;
		pricePath = st?.path ?? st?.cachePath ?? null;
	} catch {
		/* ignore */
	}
	post("ready", { migrated, rollupVersion, sessionsRoot: cfg.sessionsRoot, priceEntries, priceVersion, pricePath, priceDir: cfg.priceCachePath || cfg.stateDir });
		return;
	}
	if (store) {
		try {
			store.close();
		} catch {
			/* ignore */
		}
		store = null;
	}
	cfg = {
		dir: payload.dir ?? "",
		stateDir: payload.stateDir ?? payload.dir ?? "",
		sessionsRoot: payload.sessionsRoot ?? "",
		days: Number(payload.days) > 0 ? Number(payload.days) : 30,
		batchRows: Math.min(2000, Math.max(1, Number(payload.batchRows) || 500)),
		legacyLedgerPath: payload.legacyLedgerPath ?? null,
		needMigrate: payload.needMigrate === true,
		chunkBytes: Number(payload.chunkBytes) || 1024 * 1024,
		maxFiles: Number(payload.maxFiles) || 5000,
		priceOverrides: payload.priceOverrides ?? {},
		// universal 引擎（agy/claude/codex…）会话目录 + agy 自己的 protobuf 库目录
		universalRoot: payload.universalRoot ?? null,
		agyConvDir: payload.agyConvDir ?? null,
		// 价格快照文件所在目录：主线程的 priceBook 在哪读，worker 就在哪读（否则两边各读一份会一边有价一边没价）
		priceCachePath: payload.priceCachePath ?? payload.priceDir ?? null,
	};
	store = openStore({ dir: cfg.stateDir, log });
	priceBook = createPriceBook({
		dir: cfg.priceCachePath || cfg.stateDir,
		log,
		getSettingsSnapshot: () => ({ priceOverrides: cfg.priceOverrides }),
	});
	try {
		priceBook.load();
	} catch {
		/* 空价格表继续 */
	}
	rollupVersion = Number(store.metaGet("rollup_version") ?? 0) || 0;
	migrated = Boolean(store.metaGet("migrated_at"));
	state = loadState(cfg.stateDir);
	// 旧版可能在写库成功前就保存了进度；忽略旧进度，让常规扫描幂等补漏。
	if (state.committedFilesV1 !== true) state = { files: {}, committedFilesV1: true };
	post("ready", { migrated, rollupVersion, sessionsRoot: cfg.sessionsRoot });
	// 注意：schema 升级后的修复（no_usage 回填 + 全量重算）由主线程显式发 `repair` 触发，
	// 不在这里自动跑——迁移也会写 rollup，两边撞车等于白算一遍。
	// 迁移发生时价目表经常还没抓到，行会整批落成 unpriced。价目表有了就在 worker 里补一次，不占主线程。
	if (migrated && (priceBook?.status?.().entries ?? 0) > 0) {
		setTimeout(() => {
			void runReprice();
		}, 400);
	}
}

/** 价格表刷新后置 true：这一轮把旧版本的估算行也重算一遍。 */
let refreshEstimatesFlag = false;

async function runReprice() {
	if (running || !store || !priceBook) return { ok: false, reason: "busy" };
	running = true;
	try {
		priceBook.load?.();
		// 带上当前价格版本：价格表更新后，旧版本算出来的 estimate 也要按新价重算，
		// 否则只有「无价」的行会被救回来，老行永远停在旧价。
		const result = store.repriceUnpriced((row) => priceBook.apply(row), {
			priceVersion: priceBook.version ?? null,
			refreshEstimates: refreshEstimatesFlag,
		});
		rollupVersion += 1;
		post("repriced", { ...result, version: rollupVersion });
		return { ok: true, ...result };
	} catch (err) {
		post("error", { code: "REPRICE_FAILED", message: String(err?.message ?? err) });
		return { ok: false, reason: String(err?.message ?? err) };
	} finally {
		running = false;
	}
}

// ──────────────────────────────────────────── universal 引擎采集

/** universal 采集的累计快照（`{convs: {key: {in,out,cacheRead,cacheWrite,cost,msgs,at}}}`）。 */
let universalState = null;

function loadUniversalState() {
	if (universalState) return universalState;
	const path = statePath(cfg?.stateDir ?? "", UNIVERSAL_STATE_FILE);
	try {
		if (!existsSync(path)) universalState = { convs: {}, updatedAt: 0 };
		else {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			universalState = { ...parsed, convs: parsed?.convs && typeof parsed.convs === "object" ? parsed.convs : {} };
		}
	} catch {
		universalState = { convs: {}, updatedAt: 0 };
	}
	return universalState;
}

function saveUniversalState() {
	if (!cfg?.stateDir || !universalState) return;
	universalState.updatedAt = Date.now();
	try {
		writeFileSync(statePath(cfg.stateDir, UNIVERSAL_STATE_FILE), JSON.stringify(universalState));
	} catch {
		/* 快照只是加速器：写不进去下轮重新起基线，不影响账本 */
	}
}

/**
 * 从 universal 会话快照里捞增量用量。
 *
 * 为什么不能只靠 run 事件：宿主对 universal 引擎**只**发 run/turn 生命周期事件，
 * 不带 model/usage，于是插件只能落 token 全空的 incomplete 行（实测本机 agy 184 条全空）。
 * 这里按「本次累计 − 上次累计」算出差额，再摊回该会话的 live 行（保留真实的
 * 请求次数与耗时）；没有 live 行才补一条聚合行。
 * @returns {{ok:boolean, rows:number, claimed:number, convs:number}}
 */
function runUniversal(payload = {}) {
	if (!store) return { ok: false, reason: "no-store" };
	const root = payload.universalRoot ?? cfg?.universalRoot ?? null;
	if (!root) return { ok: false, reason: "no-root" };
	const engineFilter = Array.isArray(payload.engines) && payload.engines.length ? payload.engines : null;
	const state = loadUniversalState();
	// 未变文件不重新解析（见 scanUniversalConvs 的 known）
	const known = {};
	for (const snap of Object.values(state.convs)) {
		if (snap?.file && snap?.size && snap?.mtimeMs) known[snap.file] = { size: snap.size, mtimeMs: snap.mtimeMs };
	}
	const { convs, problems } = scanUniversalConvs({ root, engines: engineFilter ?? undefined, log, known });
	// 读不动/半截/超大文件不能静默：agy 是回合末整份重写 2MB+ JSON，采集很容易读到写一半的文件
	if (problems?.length) {
		const sample = problems.slice(0, 3).map((p) => `${p.reason}:${p.file}`).join(" · ");
		log("warn", `universal 扫描跳过 ${problems.length} 个文件（${sample}${problems.length > 3 ? " …" : ""}）`);
	}
	const agyConvDir = payload.agyConvDir ?? cfg?.agyConvDir ?? null;
	/** agy 的模型名要从它自己的 protobuf 库里读，同一会话只解一次 */
	const modelCache = new Map();
	let claimed = 0;
	let inserted = 0;
	for (const conv of convs) {
		// agy 回报给宿主的模型名恒为 "default"，真名只在它自己的 gen_metadata protobuf 里
		if (conv.engine === "agy" && conv.driverSessionId && agyConvDir) {
			if (!modelCache.has(conv.convId)) modelCache.set(conv.convId, readAgyModelName(agyConvDir, conv.driverSessionId));
			conv.model = modelCache.get(conv.convId) ?? null;
		}
		const key = `${conv.engine}:${conv.convId}`;
		const prev = state.convs[key] ?? null;
		// 首次接入一个老会话：会话文件里是**累计**用量，若这段历史已经留下了空壳 live 行
		// （真请求、真时间戳、只是没用量），就按零基线把这笔历史摊回去 —— 总比整段不记好。
		// 没有任何空壳时只记基线，绝不把几个月的累计砸成一条「今天」的聚合行。
		const zeroBaseline = prev ? null : { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0, msgs: 0, at: 0 };
		let baseline = prev;
		if (!prev) {
			const placeholders = store.countLivePlaceholders?.(conv.convId, { fromMs: 0, toMs: Date.now() }) ?? 0;
			baseline = placeholders > 0 ? zeroBaseline : null;
		}
		const { usage, snapshot } = diffUniversalConv(conv, baseline);
		if (!usage) {
			state.convs[key] = snapshot;
			continue;
		}
		// 摊回窗口：从**上一次快照时间**起（留 10 分钟余量，覆盖跨扫描的那一轮），
		// 不能固定往回 6 小时 —— 那会把新增量按旧请求的时间摊开，并且反复回填老行。
		const window = { fromMs: baseline?.at ? Math.max(0, baseline.at - 10 * 60_000) : 0, toMs: usage.ts + 10 * 60_000 };
		let placed = null;
		try {
			placed = store.applyUsageToLive(usage.convId, {
				...window,
				model: usage.model,
				provider: usage.provider,
				project: usage.project,
				inTok: usage.inTok,
				outTok: usage.outTok,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				costSdk: usage.costSdk,
				entryKey: usage.entryKey,
				price: (row) => priceBook?.apply?.(row) ?? null,
			});
		} catch (err) {
			log("warn", `摊回 live 行失败（${usage.convId}）：${String(err?.message ?? err)}`);
		}
		if (placed?.claimed) {
			// 写成功才推进快照：写失败就保留旧基线，下一轮重算这笔增量（宁可重试，不可丢账）
			state.convs[key] = snapshot;
			claimed += placed.claimed;
			rollupVersion += 1;
			const delta = Array.isArray(placed.delta) ? placed.delta : [];
			for (let j = 0; j < delta.length; j += ROLLUP_MSG_ROWS) {
				post("rollup", { version: rollupVersion, rows: delta.slice(j, j + ROLLUP_MSG_ROWS) });
			}
			continue;
		}
		// 没有 live 行（插件当时没跑 / 已被别的路径清掉）→ 补一条聚合行
		const row = priceRow(aggregateRowOf(usage));
		const result = store.insertBatch([row], { rollupVersion });
		rollupVersion += 1;
		inserted += result.rows ?? 0;
		state.convs[key] = snapshot;
		const delta = Array.isArray(result.delta) ? result.delta : [];
		for (let j = 0; j < delta.length; j += ROLLUP_MSG_ROWS) {
			post("rollup", { version: rollupVersion, rows: delta.slice(j, j + ROLLUP_MSG_ROWS) });
		}
	}
	// 清掉早就消失的会话快照（保留 60 天，避免文件被手动删后状态无限长）
	const cutoff = Date.now() - 60 * DAY_MS;
	for (const [key, snap] of Object.entries(state.convs)) {
		if (!snap || !snap.at) continue;
		if (snap.at < cutoff) delete state.convs[key];
	}
	saveUniversalState();
	if (claimed || inserted) {
		store.metaSet("last_universal_at", String(Date.now()));
		post("universalDone", { rows: inserted + claimed, claimed, inserted, convs: convs.length, version: rollupVersion });
	}
	return { ok: true, rows: inserted + claimed, claimed, inserted, convs: convs.length };
}

/**
 * 一次性修复（schema 升级后跑）：把「没报用量」的行从 `unpriced` 里分出来，再全量重算 rollup。
 * 放在 worker 里是因为它要扫全表；在主线程上跑等于把宿主事件循环按在地上。
 */
function runRepair(payload = {}) {
	if (!store) return { ok: false, reason: "no-store" };
	// 迁移/导入也在写 rollup：同一时刻只允许一个跑，否则等于白算一遍
	if (running) return { ok: false, reason: "busy" };
	running = true;
	phase = "recalc";
	try {
		const backfill = store.backfillNoUsage?.() ?? { updated: 0 };
		const rebuild = store.rebuildAllRollups({
			onProgress: (info) => post("progress", progressPayload({ phase: "recalc", ...info })),
		});
		rollupVersion += 1;
		store.metaSet("needs_rollup_rebuild", "0");
		post("repaired", { ...backfill, ...rebuild, version: rollupVersion });
		phase = "done";
		return { ok: true, ...backfill, ...rebuild };
	} catch (err) {
		phase = "error";
		post("error", { code: "REPAIR_FAILED", message: String(err?.message ?? err) });
		return { ok: false, reason: String(err?.message ?? err) };
	} finally {
		running = false;
	}
}

function stopRequested() {
	if (stopFlag === "cancel") return "cancel";
	if (stopFlag === "pause" || paused) return "pause";
	return false;
}

function priceRow(row) {
	if (!priceBook) return row;
	try {
		const patch = priceBook.apply(row);
		if (!patch) return row;
		return { ...row, ...patch };
	} catch {
		return row;
	}
}

/** 把一批行写库，并把 rollup delta 分片推回主线程。 */
function flushBatch(buffer) {
	if (!buffer.length) return 0;
	const rows = new Array(buffer.length);
	for (let i = 0; i < buffer.length; i++) rows[i] = priceRow(buffer[i]);
	const result = store.insertBatch(rows, { rollupVersion });
	rollupVersion += 1;
	const delta = Array.isArray(result.delta) ? result.delta : [];
	for (let i = 0; i < delta.length; i += ROLLUP_MSG_ROWS) {
		post("rollup", { version: rollupVersion, rows: delta.slice(i, i + ROLLUP_MSG_ROWS) });
	}
	post("batchDone", { rows: result.rows, skipped: result.skipped, updated: result.updated, delta: delta.length });
	return result.rows;
}

function progressPayload(extra = {}) {
	return {
		phase,
		filesTotal: extra.filesTotal ?? 0,
		filesDone: extra.filesDone ?? 0,
		rowsTotal: extra.rowsTotal ?? 0,
		rowsDone: extra.rowsDone ?? 0,
		bytesRead: extra.bytesRead ?? 0,
		etaMs: extra.etaMs ?? null,
		paused: paused || stopFlag === "pause",
		errors: errors.slice(0, 8),
	};
}

/** 一次导入：按 state 里的 size/mtime 跳过没变的文件，只读新增/变化的。 */
async function runImport() {
	if (running) return { ok: false, reason: "busy" };
	running = true;
	stopFlag = null;
	paused = false;
	phase = "scanning";
	errors = [];
	try {
		if (!cfg?.sessionsRoot) {
			phase = "error";
			post("error", { code: "NO_SESSIONS_ROOT", message: "没有可用的会话目录（sessionsRoot 为空）" });
			post("done", { rows: 0, stopped: true });
			return { ok: false, reason: "no-root" };
		}
		const sinceMs = Date.now() - cfg.days * DAY_MS;
		const scanned = scanSessionFiles({ root: cfg.sessionsRoot, sinceMs, maxFiles: cfg.maxFiles });
		const allFiles = scanned.files ?? [];
		const pending = [];
		for (const file of allFiles) {
			const known = state.files?.[file.rel];
			if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) continue;
			pending.push(file);
		}
		phase = "importing";
		let rowsTotal = 0;
		let filesDone = 0;
		let bytesRead = 0;
		const totalBytes = pending.reduce((sum, f) => sum + (f.size || 0), 0);
		const startedAt = Date.now();
		post("progress", progressPayload({ filesTotal: pending.length, filesDone: 0, rowsTotal: 0, bytesRead: 0, etaMs: null }));

		for await (const file of iterSessionRows({
			root: cfg.sessionsRoot,
			files: pending,
			chunkBytes: cfg.chunkBytes,
		})) {
			const stop = stopRequested();
			if (stop) {
				stopFlag = null;
				if (stop === "pause") paused = true;
				phase = stop === "pause" ? "paused" : "idle";
				break;
			}
			// 每个文件（包括不足一批的尾部）写库成功后，才更新内存和磁盘进度。
			for (let i = 0; i < file.rows.length; i += cfg.batchRows) {
				rowsTotal += flushBatch(file.rows.slice(i, i + cfg.batchRows));
			}
			filesDone += 1;
			bytesRead += file.bytesRead || 0;
			if (file.stats?.errors?.length) {
				for (const e of file.stats.errors.slice(0, 3)) {
					errors.push({ code: "PARSE", reason: String(e.reason ?? e), files: [file.rel] });
				}
			}
			state.files[file.rel] = {
				size: file.size,
				mtimeMs: file.mtimeMs,
				bytesRead: file.bytesRead ?? 0,
				rows: (state.files?.[file.rel]?.rows ?? 0) + (file.rows?.length ?? 0),
				at: Date.now(),
			};
			saveState(false);
			const elapsed = Date.now() - startedAt;
			const etaMs =
				totalBytes > 0 && bytesRead > 0
					? Math.round((elapsed / Math.max(1, bytesRead)) * Math.max(0, totalBytes - bytesRead))
					: null;
			post(
				"progress",
				progressPayload({ filesTotal: pending.length, filesDone, rowsTotal, rowsDone: filesDone, bytesRead, etaMs }),
			);
		}
		saveState(true);
		phase = errors.length ? "done" : "done";
		store.metaSet("last_ingest_at", String(Date.now()));
		post("progress", progressPayload({ filesTotal: pending.length, filesDone, rowsTotal, rowsDone: filesDone, bytesRead, etaMs: 0 }));
		post("done", { rows: rowsTotal, stopped: paused, skippedFiles: allFiles.length - pending.length });
		return { ok: true, rows: rowsTotal };
	} catch (err) {
		phase = "error";
		const message = String(err?.message ?? err);
		post("error", { code: "IMPORT_FAILED", message });
		post("done", { rows: 0, stopped: true, error: message });
		return { ok: false, reason: message };
	} finally {
		running = false;
		if (phase !== "paused") phase = phase === "error" ? "error" : "done";
	}
}

async function runMigrate(payload = {}) {
	if (running) return { ok: false, reason: "busy" };
	running = true;
	phase = "migrating";
	try {
		const legacyPath = payload.legacyLedgerPath ?? cfg?.legacyLedgerPath;
		if (!legacyPath) {
			post("error", { code: "NO_LEGACY_PATH", message: "没有 v2 账本路径" });
			return { ok: false, reason: "no-path" };
		}
		const result = await migrateLegacyV2({
			store,
			rollup: null,
			legacyPath,
			sessionsRoot: cfg?.sessionsRoot,
			home: undefined,
			// 实测：500 行/事务写库 5.85s，2000 行 3.37s（−42%），WAL 峰值 9.3→10.1MB（可接受）
			batchRows: Math.min(2000, Math.max(1, Number(cfg?.batchRows) || 2000)),
			countUnpriced: true,
			onProgress: (info) => post("progress", progressPayload({ rowsTotal: info.rows ?? 0, ...info })),
			applyPrices: priceRow,
			onComplete: (summary) => post("migrated", summary),
			log,
		});
		migrated = true;
		rollupVersion += 1;
		// 迁移会重建天桶，但 no_usage 的**历史标签**还得靠修复；标志还在就顺手跑掉
		needsRepairAfterMigrate = String(store.metaGet("needs_rollup_rebuild") ?? "") === "1";
		// 迁移后把整库天桶重算一遍，ala 主线程只需 reload
		post("done", {
			rows: result.rows ?? 0,
			skipped: result.skipped ?? 0,
			unpricedRows: result.unpricedRows ?? 0,
			migrated: true,
			stopped: false,
		});
		phase = "done";
		return result;
	} catch (err) {
		phase = "error";
		post("error", { code: "MIGRATE_FAILED", message: String(err?.message ?? err) });
		post("done", { rows: 0, stopped: true, error: String(err?.message ?? err) });
		return { ok: false, reason: String(err?.message ?? err) };
	} finally {
		running = false;
		if (needsRepairAfterMigrate) {
			needsRepairAfterMigrate = false;
			try {
				runRepair();
			} catch (err) {
				log("warn", `迁移后修复失败：${String(err?.message ?? err)}`);
			}
		}
	}
}

function runRecalc(payload = {}) {
	const day = String(payload.day ?? "").trim() || dayKeyOf(Date.now());
	phase = "recalc";
	try {
		const result = store.rebuildDayRollup(day);
		rollupVersion += 1;
		post("recalcDone", { day, ...result, version: rollupVersion });
		post("done", { rows: result.calls ?? 0, stopped: false, day, recalculated: true });
		phase = "done";
		return result;
	} catch (err) {
		phase = "error";
		post("error", { code: "RECALC_FAILED", message: String(err?.message ?? err) });
		return { ok: false, reason: String(err?.message ?? err) };
	}
}

parentPort?.on("message", (msg) => {
	const type = String(msg?.type ?? "");
	const payload = msg?.payload ?? {};
	switch (type) {
		case "init":
			try {
				init(payload);
			} catch (err) {
				post("error", { code: "INIT_FAILED", message: String(err?.message ?? err) });
			}
			break;
		case "start":
			void runImport();
			break;
		case "pause":
			stopFlag = "pause";
			paused = true;
			post("progress", progressPayload({}));
			break;
		case "resume":
			stopFlag = null;
			paused = false;
			if (!running) void runImport();
			break;
		case "cancel":
			stopFlag = "cancel";
			paused = false;
			post("progress", progressPayload({}));
			break;
		case "migrate":
			void runMigrate(payload);
			break;
		case "recalc":
			runRecalc(payload);
			break;
		case "universal":
			try {
				post("universalResult", runUniversal(payload));
			} catch (err) {
				post("error", { code: "UNIVERSAL_FAILED", message: String(err?.message ?? err) });
			}
			break;
		case "repair":
			try {
				post("repairResult", runRepair(payload));
			} catch (err) {
				post("error", { code: "REPAIR_FAILED", message: String(err?.message ?? err) });
			}
			break;
		case "reprice":
			// 价格表刷新走这里（msg.full=true）：连旧版本估算一起重算
			refreshEstimatesFlag = msg?.payload?.refreshEstimates === true;
			void runReprice();
			break;
		case "shutdown":
			try {
				saveState(true);
				store?.close();
			} catch {
				/* ignore */
			}
			store = null;
			parentPort?.close();
			break;
		case "ping":
			post("progress", progressPayload({}));
			break;
		default:
			post("error", { code: "UNKNOWN_MESSAGE", message: `未知消息类型：${type}` });
	}
});

// 监护人：worker 里未捕获异常必须回传，否则主线程只能靠超时察觉
process.on("uncaughtException", (err) => {
	post("error", { code: "UNCAUGHT", message: String(err?.stack ?? err) });
});
process.on("unhandledRejection", (err) => {
	post("error", { code: "UNHANDLED", message: String(err?.stack ?? err) });
});
