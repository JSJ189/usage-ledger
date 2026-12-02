# CHANGELOG

## 3.2.0（2026-12-02）

接上 universal 引擎（agy / claude / codex / opencode / dsh）的用量，并把成本第四态补全。

### universal 引擎不再记成空账

宿主的 universal 引擎路径**只向插件发** `run_start` / `turn_start` / `turn_first_token` / `turn_end` / `run_end`（`dist/server/universal/universal-session.js`），从不发带 `model` / `usageCost` 的 `message`（那是 pi 引擎独有的路径）。所以此前 agy 的调用全落成 token 全空的 `incomplete` 行 —— 本机实测当天 184 条、金额 $0。

现在插件读 `<dataDir>/universal-sessions/<engine>/<hash>/<conversation>.json` 的累计 `stats.tokens`，按「本次 − 上次」算增量，再**摊回该会话已经落下的 live 行**：

- 请求次数、时间戳、TTFT / E2E 全部保留原值（宿主报的 turn 才是真次数）；
- token / 成本按行数均摊、余数给最后一行（总量精确，单行是估计）；
- 没有 live 行（插件当时没跑）才补一条 `origin=backfill` 的聚合行。
- 首次接入老会话时，若这段历史已经留下空壳 live 行（真请求、真时间、只是没用量），按零基线把这笔累计用量摊回去；连空壳都没有就只记基线，绝不把几个月的累计砸成一条「今天」的聚合行。

触发时机：`run_end` / `turn_end` 后 2s（防抖）、导入批次结束后、以及每 2 分钟的兜底轮询。未变文件按 `size + mtimeMs` 跳过（agy 单会话 JSON 有 2MB+）。

### agy 的真实模型名

agy 回报给宿主的模型名恒为 `"default"`。插件从 agy 自己的 `~/.gemini/antigravity-cli/conversations/<driverSessionId>.db` 里读 `gen_metadata` 的 protobuf，取最近的模型名字符串（实测本机是 `gemini-4-neon`）。**这是按字符串扫的启发式**：agy 升级换了编码就退回 `agy/default`，不会把错名字写进账本。

### 成本第四态 `no_usage`

`cost_source` 从三态（`sdk` / `estimate` / `unpriced`）补成四态，新增 `no_usage` = 「有调用、但没报用量」：

- 本机 321,294 行里 91,271 行标成 `unpriced` 的**全部**是 token 全 0 —— 那是网关没回填用量，不是缺价；
- 现在 token 全 0 一律进 `no_usage`，KPI 分开报「N 次缺价」和「N 次没报用量」，`unpriced` 只留给「真有 token 但价格表里没有」；
- rollup 两表新增 `no_usage` 列；schema v3 → v4 走**就地 `ALTER TABLE`**（27ms，不重建库、不搬 300MB 数据），随后由 worker 跑一次修复：回填 `no_usage` 标签 + 全量重算天/小时桶（实测 69 天 / 32 万行 4.3s，主线程无感）。

### 一轮异构审查后的修正（Qwen3.8-Flash-Next，9 条 finding 逐条回读）

- **摊回窗口改从上次快照起**（原来固定往回 6 小时）：固定窗口会把新增量按旧请求的时间摊开，还会反复回填已经认领过的老行。现在下界取 `上次快照时间 − 10min`。
- **首轮补历史**：首次接一个老会话时，若这段历史已经留下空壳 live 行（真请求、真时间戳、只是没用量），按零基线把累计用量摊回去；连空壳都没有就只记基线 —— 不把几个月的累计砸成一条「今天」的聚合行。
- **幂等补口**：摊回时把该笔 `entryKey` 写到末行。此前 COMMIT 成功但状态文件没落盘时，重放会绕过唯一索引把同一笔 token 记两次。
- **跳过项不再静默**：`scanUniversalConvs` 返回 `problems[]`（半截 JSON / 超 64MB / 读失败），worker 打一条 warn。agy 是回合末整份重写 2MB+ JSON，读到半截文件是常态。
- **`costSdk` 按 1e-9 精度均摊**：原来用 `Math.floor`，`0.0021` 摊 3 行会变成 0/0/0.0021，明细页单条成本失真（总额不受影响）。
- **状态不再谎报成功**：只有真的摊到用量才把 `incomplete` 改成 `ok`；`dropLivePlaceholders` 的 SQL 补上「四项 token 全 0」，注释与实现对齐。
- **`repair` 与迁移互斥**：升级后首次启动若同时迁移，全量重算不再跑两遍。
- **价格行缺字段**（有 `input` 没 `output`）：这类行现在是 `unpriced`（缺价），不是 `no_usage`（没报用量）——上一版正好在这一步把第四态又搞反了。
- `origin` 不自造新值：聚合行沿用既有词汇 `backfill`（`prepareRow` 的归一规则）。

### 探针复核（3.2.0，账本副本）

- 就地升级：打开 23ms，`schema_version=3→4`，明细 321,378 行原样保留。
- 全量重算：69 天 / 321,378 行 4.3s；`rollup_day Σcalls === 明细`。
- 口径一致：today / 7d / 30d / 90d / all 的 KPI 全部等于同窗口 SQL 明细数。
- agy 补录：184 条 live 空壳摊回真实用量（in 14,605 / out 222,798 / cacheRead 26.1M），当天成本 $7.29 → $14.59（此前 agy 完全没算钱），`unpriced` 归零。
- 就地升级 + worker 修复链路（`probe-repair.mjs`，真插件真 worker）：activate 47ms → 5.2s 修复完成，明细 321,683 行不变，`needs_rollup_rebuild` 清零，`overview(30d).cost.noUsageCalls` 0 → 89,981、`unpricedCalls` 10,434 → 0。
- 单测 295 条全绿（新增 16 条 universal / 四态用例）。


## 3.1.3（2026-11-30）

第三轮审查（性能替补实测）后的修复。

- **翻页把窗口上界贴到游标**：`c.ts <= 窗口上界` 与行值游标同时存在时，SQLite 只能把游标当残余过滤，越翻越慢（实测第 1200 页 12–45ms）。现在有游标时上界取 `min(窗口上界, 游标 ts)` —— 语义不变（翻页只往更旧走），索引可定位。实测 90 天 1000 行/页 × 200 页总耗时 839ms、单页最差 8.3ms。
- **迁移批量 500 → 2000 行/事务**：写库 5.85s → 3.37s（−42%），WAL 峰值 9.3 → 10.1MB；`wal_autocheckpoint` 保持 2000（提到 20000 只省 0.5s，却把 WAL 顶到 79.6MB）。
- **价格表惰性加载**：`activate` 尾部不再 `JSON.parse(987KB)`，首次真解析时才读盘；激活耗时 67ms → 28ms。
- 重载页从 400 行降到 120、预置页 200，迁移后那串 20–55ms 尖峰消失。

### 探针复核（3.1.3）

- `maxStall`：177ms（3.1.0）→ 90 → **77ms**，仅剩导出路径一次。
- overview 首帧：today 26 / 24h 3 / 7d 4 / 30d 14 / 90d 14 / all 12 ms。
- 口径一致性：`KPI(30d) = 明细 total = 54,524`、`KPI(90d) = 166,080`。
- CSV 实导：表头 20 列 === 数据行 20 列，时间列 `timeLocal`（本地时区）。

### 已知未修

- 导出仍有单次 77ms 尖峰（today 约 4000 行）：分页 100 行已让出事件循环，剩余在一个 tick 内的 `recordOut` + 字符串拼接；要彻底解决得把导出也搬进 worker。

## 3.1.2（2026-11-30）

第二轮审查（口径与边界、UI/视觉）后的修复。

### 口径与边界

- **恢复窗口上界**：上一轮为提速删掉了 `c.ts <= ?`，翻页会滑出窗口把 total 撑大 —— 回归已修，keyset 仍走 `ix_calls_ts_id`。
- **越过 45 天保留期强制降级天桶对齐**：小时桶只留 45 天，此前窗口越过它仍按小时对齐，KPI 会把跨界那天的整日桶算进来（实测差 225 行）。现在 overview / records / export 同一判据，探针新增 90 天断言：`KPI(90d).calls = 165,964 = 明细 total`。
- **`unpriced` 拆成两种**：只读核对本机 73,721 行 unpriced **全部**是 token 全 0 —— 那是「网关没报用量」，不是「没有公开价」。KPI 成本现在分开报 `缺价` 与 `没报用量`。
- **价格版本化重算**：价格表刷新后连「旧版本算出来的估算」一起重算（`price_version` 比较），老行不再停在旧价。
- **CSV**：`
` 转义、防公式注入（`=`/`+`/`-`/`@` 前置 `'`）、时间改本地时区（列头 `timeLocal`）、成本 6 位小数。
- **重建单日**改用本地日历推进，夏令时那天不再漏/多一小时。

### UI / 视觉（实测驱动）

- **图表视口跟随容器宽度**（`ResizeObserver` + 1:1 像素）：此前固定 `viewBox 760`，420px 面板下 10px 轴字实测被缩到 4–6px。
- **选中分段不再白字压 accent**：13 个主题都没定义 `--accent-contrast`，亮色主题下实测 2.28:1 → 改成 accent 色调底 + accent 前景 + 下划线。
- **语义徽章改「中性底 + 语义色小圆点」**：色块文字在亮色主题实测最低 1.47:1。
- **小字统一改用 `--text-dim`**：`--text-faint` 在 13 个主题里 12 个不到 4.5:1（最低 2.97），而它承担了几乎所有 10.5–12px 说明文字。
- **表格首列粘住 + 模型名截断**：3 张表最小宽度 684/1212/812px，420px 下溢出且滚到最右首列完全离开视野。
- **`banner.stale` 复活**：`noteFailure` 必写 `lastError`，`showError` 恒真 → 刷新失败时用「统计不可用」盖住完好数据；现在有旧数据就只出软提示。
- **明细加载有反馈**：加载中显示「加载中…」，不再只剩 28px 表头和「已取回 0 条」。
- tooltip 收窄（`max-width: min(240px, 100% - 16px)`），420px 下不再溢出图表。

### 已知未修（第三轮）

- 迁移期仍有 93ms 单次尖峰（已确认不是导出、不是读老账本；怀疑主线程 SQLite 打开/DDL 与 worker 写事务叠加）。
- 导出 today 窗口 64ms（分页已从 200 行降到 100 行）。

## 3.1.1（2026-11-30）

第一轮「性能 / UI / 数据口径」三路审查后的修复。每条都有实测数字。

### 数字终于对得上

- **KPI 与明细表口径统一**：KPI 走整桶相加、明细走逐条 `ts`，窗口没对齐时首尾桶被整桶计入（实测 30 天 calls +0.9%、成本 +4.8%，自定义窗口可差 5 倍）。现在窗口在 `resolveRange` 里统一对齐到小时/天桶边界，三处（KPI、图表、明细/CSV）覆盖同一闭区间。探针新增断言：**KPI(30d).calls === 明细 total**，实测 55,048 === 55,048。
- **没有输出 token 时速度给 `—`**，不再报 `0 tok·s⁻¹`（KPI 与按模型两处都改）；排行榜失败率改与 KPI 同分母（排除取消/未收全），不再出现「每行失败率都高于总失败率」。

### 性能（实测）

- **翻页从「跳过」改成「定位」**：游标 `(ts,id) < (?,?)` 行值比较 + 新索引 `ix_calls_ts_id`，90 天 20 万行分页从数十秒级降到 **905ms**；有游标时不再重复加窗口上界条件。
- **激活时不再一次读完 45 天小时桶**：同步只载最近 2 天，其余分页合并（页间 `setImmediate`），迁移后的重建同样分页 + 按代数合并重复请求（worker 连发 `migrated`/`done`/`done{migrated}` 曾导致连做三遍）。
- **价格表自动刷新挪到导入空闲之后**：`fetchPriceSources` 在主线程 JSON.parse 三个源，CPU profile 实测 **197ms**，原本正好落在迁移期间。现在延迟 15s 起、导入进行中 30s 重试。
- **90d/all 首帧从 63ms 降到 16ms**：迁移后天桶分页预置 + 价格状态预热 + 时区信息缓存（`Intl.resolvedOptions` 实测 8ms/次）+ 按 `rollup.version` 记忆化聚合。
- `maxBuckets` 720 → 240（与图表 `MAX_POINTS` 一致，多算的都会被降采样丢掉）。

### UI / 显示

- KPI 卡片的悬停说明以前写进 `kpi.*.title`，但骨架没有这个节点，`patch()` 查不到就静默丢弃 —— 现在挂在卡片节点上，真的能看见。
- 首次加载失败时图表永远停在骨架：`renderCharts` 的签名补上 `phase`。
- 明细页「列」面板点自己关不掉：外部点击守卫排除 `toggle-cols`。
- 点刷新后明细不更新、明细页无限滚动永不触发（`records.sentinel` 原来挂在图表视图里）都已修。
- 错误码补 `no-store` 文案；导入阶段补 `migrating / migrated / recalc` 翻译。
- 时长进位修正（119.6s 不再写成「1m60s」）、`>1T` 计数补单位、金额不再把 `$30.95` 显示成 `$31`。

### 已知未修（下一轮）

- 迁移期间仍有 34–69ms 主线程尖峰（SQLite 写事务与主线程读争用，未定位到具体语句）。
- CSV 导出单页 88ms（200 行 `recordOut` + 序列化）。
- `unpriced` 与「用了但没报 token」仍混在同一个计数里；reprice 未回填的行没有重试队列。
- 图表 SVG 固定 `viewBox` 760，窄屏（<600px）坐标轴字被缩到 5px 左右。

## 3.1.0（2026-11-30）

跟着宿主 0.126 改名与数据目录迁移，并把速度统计从「全部模型一个数」拆到每个模型一行。

### 新增

- **按模型的速度**：各模型 token 表新增 `tok·s⁻¹` 列。口径是 `Σ 输出 token ÷ Σ 生成耗时`（加权，不是每次调用速率的简单平均），鼠标悬停给分子、分母与调用次数。顶栏那个全局吞吐仍在。

### 跟随宿主更新（0.123 起 `pi-web-ui` 包名改为 `keel-agent`）

- 数据目录从 `~/.pi-web` 改为 `~/.keel`（宿主启动时自己 rename 迁移）。插件优先用 `host.dataDir`；拿不到时按 `~/.keel` → `~/.pi-web` 顺序探测，不再写死旧路径。旧账本 `<dataDir>/ledger.jsonl` 照旧只读迁移。
- 文案与文档里的 #pi-web-ui# 改成 keel（原 pi-web-ui）；安装命令示例改为 `keel install owner/repo`（`pi-web-ui install` 仍可用，别名没变）。
- 分段控件选中态改用宿主的 `--accent-contrast`，不再写死白字，亮色主题下对比度正常。

## 3.0.0（2026-11-12）

一次架构级重写：读路径改为「预聚合 rollup + SQLite」，导入移到 worker 线程，客户端重写为差分渲染 + URL 状态。

### 修掉的致命问题（都有实测数字）

- **7 天/30 天切换像卡死**：计价热路径每条记录都调 `host.getSettings()`，宿主实现是 2 次 `readFileSync`（42.3µs/次）。7 天 2.1 秒、30 天 15.1 秒、全部 18.9 秒，全部同步压在宿主事件循环上。
  现在：设置只在激活/设置变更时读一次，之后走内存快照；读路径只查内存 rollup → **30 天 overview ≤50ms**。
- **点「全部」直接崩**：`metrics.summarize` 里 `Math.max(...149005 条)` 抛 `RangeError: Maximum call stack size exceeded`，整个看板掉进单一错误态。
  现在：所有聚合改成对 rollup 行（≤几千行）循环，且分位只从直方图合并求值。
- **首次导入卡死半天，连 pi-web-ui 都用不了**：每条记录一次 `appendFileSync`（15 万条实测 **47.6 秒**纯同步 IO）+ 每轮整文件 `readFile`（单文件最大 73.6MB）+ 每轮重写 309KB 状态文件。
  现在：解析与写库都在 `worker_threads` 里，流式 `createReadStream` + 单事务 2000 行；主线程单次阻塞 **≤16ms**（10ms 心跳实测）。
- **「一直在回填」永不结束**：续批判据是 `remaining > 0`，而活跃会话文件永远在增长 → 每 10 秒（`host.schedule` 被 clamp）续批一次、上限 500 轮 ≈ 83 分钟，5 分钟定时器再拉起。
  现在：自调度 `setTimeout` 链 + 只看「本批是否有净新增/还有 changed 文件」+ 指数退避（100ms → 2s → 10s → 60s → 300s），可暂停/继续/取消。
- **关掉浏览器就不记账**：manifest 只有 `preload: true`，而宿主 boot 期只激活 `alwaysOn` 插件。
  现在：`"alwaysOn": true`。
- **账本写进了宿主全局目录**：`host.dataDir` 是 `~/.pi-web` 而不是插件目录，v2 把 134MB 的 `ledger.jsonl` 直接丢在根里。
  现在：`<dataDir>/plugin-data/usage-ledger/ledger.sqlite`，旧文件原样保留（迁移只读，不删）。
- **每次启动都让账本变大**：`load()` 合并重复行时还会 `appendFileSync`（实测启动一次 +1,687 行 / +1.76MB）。
  现在：迁移一次性搬进 SQLite，之后靠唯一索引幂等，启动不再写任何东西。

### 数据层

- 存储：`node:sqlite`（Node 内建，零原生依赖）；`journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=5000`。
- 表：`calls`（明细，索引 `ts` / `model_id,ts` / `status,ts`）、`refs`（模型/供应商/项目/会话文件字典）、`rollup_hour` / `rollup_day`（只存可合并量）、`meta`。
- 分位：对数直方图（8 bins/octave，1ms–4h）存 BLOB，读取时跨桶合并求值，误差 ≤3%，UI 标 `≈`；不做「存算好的 p95」。
- 幂等：`entry_key` 唯一索引 + `ON CONFLICT DO UPDATE`；同一会话重复导入不重复计账。
- 口径写死：`calls` 不含 `aborted`/`incomplete`；`successRate` 分母排除这两类；`in_tok` 是非缓存输入；`cost` 四态（sdk / estimate / unpriced / 未采集），缺价单独成桶并标「≥ 下限」。
- `cost.total = 0` 一律按「网关未回填」处理走估算（实测本机 150,714 行里 92.5% 是 0，把 0 当真值会让成本整体显示成 $0）。

### 导入子系统

- `worker_threads` 隔离；字节游标 + 半行保留；单批 ≤500 行 / ≤8MB / ≤60ms。
- 状态机 `idle → scanning → importing ⇄ paused → done`，进度（文件数/行数/ETA）1-2 秒可见。
- 接口全部立即返回（`/api/v3/import/start|pause|resume|cancel`），停止粒度到「批」。
- v2 账本自动迁移（后台、幂等、保留原文件）。

### 客户端

- 首屏只发 2 个请求（`overview` + `import/status`），一次查询驱动 KPI/图/TopN。
- 差分渲染（`data-k` 键 + `patch()`），不再整页 `innerHTML`；刷新不丢滚动与焦点。
- 四态齐备：骨架 / ready / stale-while-error（保留旧图 + banner）/ 按 `code` 分支的错误文案。
- 请求带 `AbortSignal.timeout(8000)` + 请求代数守卫（旧响应不会覆盖新状态）。
- 范围：今日/24h/7d/30d/90d/全部/自定义；粒度 `auto|5m|1h|1d`（自动保证 ≤720 点）。
- 图表：crosshair + shared tooltip（含桶区间与口径）+ 图例可点隐藏系列 + KPI sparkline。
- 表格：keyset 分页 / 本地排序（明示「仅当前页」）+ 列显隐持久化；时间统一本地时区。
- 状态进 URL：`#ul?range=30d&gran=1h&model=all&status=all&view=chart`（只写非默认值）。
- 导出走服务端流式 CSV（取消 5000 行上限，附口径脚注）。
- a11y：分段控件 `role="tablist"`、KPI `aria-live`、表格 `role="table"`。

### 破坏性变更 / 升级说明

- 接口从 `/api/summary|series|records|meta` 换成 `/api/v3/overview|records|record|meta|import/*|export`；**v2 前端接口不再提供**（客户端同一版本一起换）。
- 数据位置：`~/.pi-web/ledger.jsonl` → `~/.pi-web/plugin-data/usage-ledger/ledger.sqlite`。首次启动自动迁移，旧文件保留可回滚。
- 设置项：保留 `sessionsDir` / `backfillDays` / `backfillOnStart` / `priceOverrides`，新增 `autoImport`。
- 需要 Node ≥ 22.5（`node:sqlite`）。不满足时看板降级为 `ok:false, code:"no-sqlite"`，不崩、不写坏数据。
- 卸载插件会删除 `plugin-data/usage-ledger/`（宿主行为），**卸载前请先导出**。

## 2.1.1

- `scripts/verify-real-sessions.mjs` 判定口径修正：参考值是历史快照，滚动窗口的正偏差不再判失败；只拦「少算 / 覆盖不全 / truncated」，需要旧行为加 `--strict`

## 2.1.0 — 补价格表回退、缓存命中率、速度口径

修三个用户可见问题：内网网关（LiteLLM / cliproxyapi 这类）不回填价格导致成本全显示 `$0.0000`；缓存字段落库了但没算命中率；`tok·s⁻¹` 是「每次调用的算术均值」而不是总体吞吐。

### 新增

- **价格表回退（A）**：新建 `lib/prices.mjs`。SDK 没有回填成本（`cost.total = 0`）时，按三个公开源估算：models.dev（已是每 1M）、LiteLLM（每 token ×1e6）、OpenRouter（字符串每 token ×1e6）。三源失败互不影响，失败只记 `sources[].ok=false`。
  - 缓存：`<host.dataDir>/prices.json`，TTL 7 天；读缓存不联网；`POST /api/prices/refresh` 强制刷新；刷新失败保留旧快照。
  - 计价口径：`promptTokens = input + cacheRead + cacheWrite`，`estimateUsd = (input*pIn + output*pOut + cacheRead*pCacheRead + cacheWrite*pCacheWrite) / 1e6`。缺 `cacheRead` / `cacheWrite` 价一律按 `input` 计，并在 `priceNote` 里标 `cacheRead≈input`；**绝不把缺价当 0**。
  - 记录字段：`costUsd`（生效成本：SDK `>0` 优先，否则估算）、`costSource`（`sdk` / `estimate` / `null`）、`costEstimateUsd`（估算值永远保留）、`priceId`、`priceNote`。
  - 汇总：`summary.cost = {amount, sdkAmount, estimatedAmount, estimateShare, pricedCalls, unpricedCalls, …}`，`amount = sdkAmount + estimatedAmount`；看板同时显示「其中估算」占比。
  - 模型解析（`resolvePrice(model, hints)`，纯函数）：用户覆盖 `priceOverrides` → 官方厂商行（`qwen*`→alibaba-cn/alibaba，`gemini*`→google，`grok*`→xai，`mimo*`→xiaomi，`deepseek*`→deepseek/alibaba*；匹配前先剥 `provider/` 前缀与 `-high` / `-next` / `-1017` 这类变体后缀）→ 多来源中位数 → `null`（显示 `--`）。候选**全部可枚举**：`GET /api/prices?model=xxx`。
- **缓存命中率（B）**：记录级 `cacheReadTokens / promptTokens`（分母 0 → `null`）。汇总主口径是加权 `ΣcacheRead / ΣpromptTokens`，另给 `cacheHitRateMean` 与 `cacheHitSamples`。展示：指标卡新增「缓存命中率」（带样本数）、按模型表新增「命中率」列、记录表缓存列改成 `读/写 · 命中%`、CSV 新增「缓存命中率」列。**没有缓存字段的老会话排除出样本，不算 0%**。
- **速度口径（C）**：`lib/metrics.mjs` 新增 `throughput(records) → {weighted, mean, samples}`；指标卡与按模型表的 `tok·s⁻¹` 主值改成 `weighted`（总输出 ÷ 总耗时），算术均值（2.0 的旧口径）以 `tokPerSecMean` 保留，只放在 tooltip。记录表每行仍是「本条 output ÷ 耗时」，不变。
- **看板**：新增「价格表」面板（每个模型命中的价格行、四项价、候选数、失败源、「刷新价格表」按钮，并给出 `priceOverrides` 写法）。
- **设置项**：恢复 `priceOverrides`（JSON，USD / 每 1M token，可选）。
- **接口**：新增 `GET /api/prices?model=`、`POST /api/prices/refresh`；`/api/meta` 与 `/api/summary` 带价格表状态。

### 工程

- 单测 201 → 265 条（新增：三源归一单位、候选枚举顺序、6 个已知候选命中、中位数回退、覆盖优先、缺缓存价按 input 计、SDK 优先于估算、两者都无 → `null`、命中率分母 0 → `null`、加权 vs 均值不同值、老会话排除样本、缓存读写与 TTL、刷新失败保留旧快照、插件接线与两个新接口）。
- 测试全部离线：价格数据用 `tests/fixtures/prices/*.json`（按真实源形状裁剪），`host.fetch` 一律打桩。
- `callsChart`（含 `yGoodTop`）与 `tests/unit/usage-ledger-chart-baseline.test.ts` 未改动；权限仍为 `["ui","http","fs:read"]`（价格抓取走 `host.fetch`，不需要 `net`）。

## 2.0.3

- 权限收敛：去掉未使用的 `storage`（账本与状态都写在插件自己的数据目录），现为 `["ui","http","fs:read"]`
- 升级提示：`fs:read` 是新权限，首次启用需在设置里授权一次，未授权时插件以「仅实时」降级运行

## 2.0.2

- 记录明细支持「导出筛选结果 CSV」（纯前端生成，带 BOM，上限 5000 行，超限提示缩小范围）
- 新增「显示设置」列开关（本地记忆）、每页 20/50/100/200 条切换
- 表格列可隐藏，至少保留一列；明细行 colspan 跟随可见列

## 2.0.1 — 修复回填去重把几万次真实调用合并掉（P0）

### 修复

- **P0｜回填去重键改成唯一身份 `sessionFile + entry.id`**。2.0.0 用 `ts + model + provider` 给回填记录去重，同一毫秒内的多次调用（并行 / 子代理）被折叠成一条：实测 7 天窗口里 43,470 次真实调用（48,867 行 assistant，entry id 全唯一）被合并成 10,607 条，最严重的一毫秒有 16 次调用共用同一个键，token 与成本只有真值的 1/3——调用数 10,633 vs 43,470，金额 $187.81 vs $349.78。现在回填记录只认 `sessionFile + entry.id`；没有 `id` 的老行按出现顺序合成稳定序号，**绝不**退化成内容键。
- **P0｜live ↔ 回填改成严格 1:1 贪心配对**。候选条件：同 `model` + 同 `provider` + `|Δts| ≤ 3000ms`，取 ts 最接近的一条；每条 live 最多认领一条回填，每条回填也最多被认领一次（`paired` 标记），**严禁 1→N 合并**。配不上就各自保留（live 标只算实时、回填 TTFT 为 `null`），不互相吞掉。合并口径：token / 成本 / 停止原因取回填，`ttftMs` 与 `durationMs` 取 live（live 没有耗时才用 SDK 的 `message.durationMs`）。
- **P1｜覆盖率显式暴露**。回填 summary 新增 `coverage{imported, eligible, remaining}`：底栏 tooltip 与看板顶部写「已导入 X/M 个会话文件」，`truncated`（批次没扫完）时用 `host.schedule` 隔 2 秒自动续批，UI 标「导入中…」并给「停止导入」按钮（`POST /api/backfill/stop`）。`truncated` 现在看**进度**而不是只看批次数，扫完就自动转 false。
- **P1｜数字自证**。`scripts/verify-real-sessions.mjs` 内置人工独立复算参考值（7 天：43,470 次 / 5,454,922,553 tokens / $349.7777 / grok-4.7 4,240 次），跑完打印各项偏差（%），偏差 > 2% 以非 0 退出，并区分「文件覆盖不足」与「去重误合并」。

### 升级须知（需重建账本）

- **2.0.0 的历史账本已被污染**（回填记录被错误合并，token / 成本不可信，无法就地修复）。2.0.1 首次激活时**自动重建一次**：丢弃 `source: backfill` 的记录、把「回填 + live」混合记录退回纯 live、清空 `backfill-state.json` 里的文件 offset，然后重新回填会话（会话目录只读，原始数据不丢）。
- **不需要**手动删 `ledger.jsonl`；迁移只在 `backfill-state.json` 里没有 `ledgerSchema: 2` 时跑一次。重建期间底栏与看板会显示「导入中… X/M」，扫完即恢复正常。
- 旧 live 记录的 TTFT 保留；它们会与重新回填的记录按 1:1 配对重新补齐 token 与成本。

### 工程

- 单测 167 → 196 条（新增：同毫秒 16 次调用不合并、`sessionFile` 进身份键、1 条回填 vs 3 条同毫秒 live、3 条回填 vs 1 条 live、配对窗口与贪心取最近、配对后重启仍一条、账本重建、覆盖率与续批、客户端覆盖率渲染）。
- `callsChart`（含 `yGoodTop`）与 `tests/unit/usage-ledger-chart-baseline.test.ts` 未改动；权限仍为 `["ui", "storage", "http", "fs:read"]`。

## 2.0.0 — 记录 pi-web-ui 自己的模型调用（破坏性）

### 破坏性变更

- **数据源换了**：不再读本机代理的 SQLite 用量账本，改为记录 **pi-web-ui 自己的每次模型调用**。
  - 实时：`host.onRunEvent` 的运行轨迹事件（`turn_start` / `turn_first_token` / `message` / `turn_end` / `run_end`），TTFT 只从这里来。
  - 历史：`~/.pi/agent/sessions/**/*.jsonl` 的 assistant 行（token、真实成本、单次耗时），增量回填。
  - 两路按 `sessionId+entryId` / `ts+model+provider` 合并，同一次调用不会翻倍。
- **删除**：`usage.db` 发现链（设置项 / 环境变量 / 端口 / 已知位置 / 搜索根）、`node:sqlite` 只读连接、五维分组、事件明细里的代理字段。
- **删除**：三源价目表（models.dev / LiteLLM / OpenRouter）、全部 `net` 抓取代码与 `netAllowlist`；成本改用 SDK 记录的 `usage.cost.total`，**不再估算**。
- **权限变化**：`["ui", "http", "net", "storage"]` → `["ui", "storage", "http", "fs:read"]`。
  - 去掉 `net`：插件不再联网。
  - 加 `fs:read`：读会话 JSONL 拿 token 与真实成本（`UiMessage` 不带 token）。registry 风险等级由 LOW 升为 **MEDIUM，安装时需人工确认**；插件对该目录只读。
  - 保留 `http`：看板自己的数据路由（`host.route`）需要它。
- **设置项**：删 `dbPath` / `autoDiscover` / `searchRoots` / `cacheTtlSec` / `priceOverrides`；加 `sessionsDir` / `backfillDays` / `backfillOnStart`。
- **HTTP 接口**：`/api/events` → `/api/records`（分页 + 模型/状态筛选）；新增 `/api/meta`、`POST /api/backfill`、`POST /api/grant`；删除 `/api/prices`、`/api/prices/refresh`。

### 新能力

- **按模型汇总表**：每个模型一行（调用数、成功率、TTFT p50/p90、平均延迟、`tok·s⁻¹`、token 明细、成本、占比），点行 = 只看该模型。
- **实时 TTFT**：`turn_first_token.durationMs`，并与回填记录合并；看板显示 TTFT 样本数与覆盖率，明确「历史条目没有 TTFT」。
- **增量回填**：按文件 `{mtime, size, offset}` 只读新增字节；`backfillDays` 默认 30；单次 ≤200 文件、单文件 >100MB 跳过、逐文件让出事件循环；崩溃遗留半行不消费。
- **降级路径**：没有 `fs:read` 或用户拒绝授权 → 只采实时（token/成本显示 `--`），底栏写「仅实时」，看板给「授权并导入历史」按钮（`host.fs.requestAccess` 成功后自动回填）。
- **自维护账本**：`<host.dataDir>/ledger.jsonl`，append-only + 自动压实，崩溃最多丢最后一行。

### 工程

- 新增模块：`lib/ledger.mjs`（存储与去重）、`lib/sessions.mjs`（会话回填）、`lib/metrics.mjs`（聚合）、`lib/live.mjs`（实时采集）。
- 删除：`lib/prices.mjs`、`scripts/verify-real-db.mjs`、`tests/fixtures/cliproxy-prices/*`。
- 测试：单测从 162 条增至 166 条，全部离线（会话 fixture + `host.fs` 替身，不碰真实会话目录）。
- `scripts/check-manifest.mjs` 加严：不再允许残留代理账本 / 价目表代码，必需文件与权限再核对。

## 1.0.0 — 首个对外版本

从 pi-web-ui 内置插件（0.2.2）抽成独立开源仓库，对外发布。

### 新能力

- **跨平台账本发现链**：设置项 `dbPath` → 环境变量 `CLIPROXY_USAGE_DB` → pi 代理配置 `baseUrl` 端口 → 已知安装位置 → 搜索根（只 readdir 两层）。每一步都写 `info` 日志。
- **结构化空态**：都找不到时返回 `{ ok:false, code:"db-not-found", candidates:[...], hint }`；看板展示已尝试的候选路径，底栏显示 `--`，不抛错、不静默显示 0 数据。
- **设置项 `autoDiscover`**：可关闭自动发现（只认 `dbPath` 与环境变量）。

### 保留能力

- 只读 `node:sqlite`（`readOnly` + `PRAGMA query_only`），绝不写账本。
- 五维分组（model / provider / executor / endpoint / client），窗口 today / 7d / 30d。
- 指标：请求数、失败率（`failed ∪ canceled`）、TTFT p50/p90（仅 `ttft_ms > 0`）、时延、tok/s、token 用量。
- 三源价目表（models.dev / LiteLLM / OpenRouter）：effort 后缀剥离、provider 映射、tiers、多源分歧标记、未知价 `null` 语义、`priceOverrides` 手工覆盖。
- 4 个 GET 路由 + 1 个 POST（`/api/prices/refresh`）、缓存 TTL 与 30 秒失败冷却、底栏预热、后台任务心跳。
- 事件明细不下发敏感列（api_key / IP / request_id / failure_body / 邮箱）。

### 工程

- 独立仓库：`vitest` + `jsdom` 单测（不依赖宿主仓库）；`tests/support/mock-host.mjs` 是最小宿主替身。
- `scripts/check-manifest.mjs`：manifest 字段、权限白名单、图标、版本一致性、价格原文体积自检。
- `registry/plugin.json`：提交到 `xing-shuyin/pi-web-ui-plugins` 的元数据卡。
- 权限仍为 `["ui", "http", "net", "storage"]`（无 `fs`、无 `dom`），按 registry 规则属于 LOW 风险，可自动合并。
