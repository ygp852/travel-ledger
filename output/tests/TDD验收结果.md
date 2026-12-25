# TDD 验收结果 · 旅行多人语音记账（Travel Ledger）

> 对照契约：[TDD验收契约.md](./TDD验收契约.md)
> 复核方式：零记忆只读子 Agent 上线前独立实证复核（抓出 3 项 P1 真 Bug：确认卡重解析状态未刷新、编辑 `mixed` 账单将仅加项成员并入余数均分、非项目根目录启动静态资源 404；均已修复并回归通过）
> 预览运行态：`http://127.0.0.1:3100`（PID 记录于 `/tmp/travel-ledger-preview.pid`，临时测试库与 3199 端口测试进程已清理）

| 验收 ID | 分级 | 状态 | 对应 Commit | 实际验证动作与真实证据 |
|---|---|---|---|---|
| `SMOKE-01` | L1 | `pass` | `a59934d` | `npm run build`（`tsc --noEmit && vite build && tsc -p tsconfig.server.json`）exit 0；非根目录 `/tmp` 与项目目录启服均满足 `NO_PROXY=127.0.0.1,localhost curl -sf /api/health` 返回 `200 {"status":"ok","db":"ready"}`，首页 `/` 与 `/assets/*.js` 均 HTTP 200，Playwright 0 console error |
| `SMOKE-02` | L1 | `pass` | `a59934d` | `npm run test:unit`（Vitest）8/8 通过（148ms），0 skipped；覆盖 18 币种小数位（含 `JPY/KRW/VND` 0 位）、BigInt Half-Up 折算、6 模式分摊、正/负 1 分尾差调平与最小现金流净额守恒 |
| `FLOW-01` | L1 | `pass` | `a59934d` | Playwright 双上下文 E2E 通过：建房生成 24 位随机令牌 → 无痕朋友上下文进房输口令 `2026` → 整卡认领「王明」→ 强刷保留身份 → 顶部切回「林屿」；截图 `output/tests/visual/l2-create.png`、`l2-pin.png`、`l2-claim.png` |
| `FLOW-02` | L1 | `pass` | `a59934d` | Playwright E2E 通过：验证确认卡展示原文、标黄「参考汇率」、改字「重新解析」实时更新表单（`¥432.00 → ¥412.80`）与 `mixed` 混合定向加项入账；叠加手动记账覆盖汇率与 5 笔混合多币种账单强刷持久保留；截图 `output/tests/visual/l1-confirm.png`、`l1-ledger.png` |
| `FLOW-03` | L1 | `pass` | `a59934d` | Playwright E2E 通过：按 `(occurred_on DESC, created_at DESC)` 倒序展示原币/本位币与操作快照；分类/成员筛选精确；历史账单编辑保存重算；删除二次确认弹窗取消不删、确认后物理删除并实时重算 |
| `FLOW-04` | L1 | `pass` | `a59934d` | Playwright E2E 通过：「我个人实际花销」精确等于手算 `¥1,255.28`（不含垫付、含自付黑胶）；切「全队共同花销」默认排除纯个人消费为 `¥4,214.74`，勾选「含个人独享消费」变为 `¥4,430.74`；环图与按日柱图首帧完整渲染；截图 `output/tests/visual/l1-analytics.png` |
| `FLOW-05` | L1 | `pass` | `a59934d` | Playwright E2E 通过：登机牌抵扣清账单展示 3 笔建议转账（`≤ 4-1`），一键复制发微信群成功；标记已结清写入独立 `settlements` 表后剩 2 笔且分析页总额 `¥1,255.28` 纹丝不动；二次确认撤销还款后恢复 3 笔；截图 `output/tests/visual/l1-settle.png` |
| `FLOW-06` | L2 | `pass` | `a59934d` | Playwright E2E 通过：行程设置抽屉新增成员「张伟（大伟）」、设 `JPY` 房间自定义汇率 `0.05`；新记 `1000 JPY` 自动命中 `0.05` 得 `¥50.00`，历史 `8600 JPY` 账单仍锁 `¥412.80` 不回溯；截图 `output/tests/visual/l2-settings.png` |
| `FLOW-07` | L2 | `pass` | `a59934d` | Playwright E2E 通过：① 口述还款触发「确认记为还款」卡并直入独立还款表不污染图表；② `context.setOffline(true)` 断网提交自动存入本地草稿箱（`地下餐厅抹茶冰`），恢复联网点「一键重发」复用幂等键成功落库 |
| `RISK-01` | L2 | `pass` | `a59934d` | `npm run test:integration` 通过（232ms）：未认证直闯 `/meta` `/ledger` 返回 `403 { pinRequired: true }` 零数据泄露、无房返回 `404`；同 IP 连错 5 次锁 60 秒返回 `429`；改口令为 `8899` 递增 `pin_version`，旧设备 Cookie 立即 `403` 而操作端免自踢 |
| `RISK-02` | L2 | `pass` | `a59934d` | `npm run test:integration` 通过（48ms）：篡改客户端 `baseAmountMinor=1` 被服务端忽略并重算为 `10000`、`100.00 CNY / 3` 尾差归付款人；非法金额 `0/-100/超千万`、本位币改汇率、自转自还款、不等额差 1 分均被 HTTP `400` 拦截 |
| `RISK-03` | L2 | `pass` | `a59934d` | `npm run test:integration` 通过（39ms）：并发双写入均原子落库；同房重复 `clientRequestId` 提交消费与还款返回 `200 duplicate:true` 不双记；过期 `version=1` 编辑返回 `409 Conflict` 绝不静默覆盖 |
| `RISK-04` | L2 | `pass` | `a59934d` | `npm run test:integration` 通过（39ms）：重名外号被 `400` 拦截；删除关联账单成员被拒绝并返回关联笔数；删除无账务关联但曾任记录人的成员后，历史账单 `createdByName` 快照完整保留 |
| `RISK-05` | L2 | `pass` | `a59934d` | `npm run test:integration` + Playwright 通过：501 字超长拦截返回 `400`；超出每日限流返回 `429`；无 `LLM_API_KEY` 返回 `503 fallbackManual:true`，前端保留输入原文并展示「一键转手动记账」；全仓日志脱敏零明文 Key |
| `RISK-06` | L2 | `pass` | `a59934d` | `npm run test:integration` + Playwright 通过：AI 漏金额/付款人/分摊与多币种未提币种时服务端确定性补齐 `needsReviewFields` 标黄且不自动落库；兜底汇率显式展示「参考汇率」警示；改房间汇率不追溯历史账单 |
| `RISK-07` | L2 | `pass` | `a59934d` | `npm run test:integration` 通过（43ms）：结清 500 CNY 后删除原消费账单，原还款记录保留不丢，清账单自动翻转为反向应收 `¥500.00` 且全员净额和恒为 `0` |
| `RISK-08` | L2 | `blocked` | `a59934d` | 本机环境尚未注入真实 `LLM_API_KEY`（`npm run test:benchmark` 已验证输出 `[BLOCKED]`，遵守契约**严禁拿 Mock 冒充**）；已配齐 15 句固定语料 `tests/fixtures/voice_benchmark_15.json` 与执行脚本，解锁命令：`LLM_API_KEY=sk-xxx npm run test:benchmark` |
| `DESIGN-01` | L1 | `pass` | `a59934d` | 真实运行成品 `390×844` 实拍并肉眼逐张审图：`l1-ledger.png`、`l1-confirm.png`、`l1-analytics.png`、`l1-settle.png`；锁定风格 A 航空登机牌、登机牌撕口签名、环图与柱图首帧清晰、列表 ≤ 3 层、6px 分类色点、`tabular-nums` 对齐、0 溢出与 0 控制台报错 |
| `DESIGN-02` | L2 | `pass` | `a59934d` | 实拍 `l2-create.png`、`l2-pin.png`、`l2-claim.png`、`l2-settings.png` 与 22 条真实中文多币种数据 `l2-bulk-22.png` 并肉眼扫查：整卡认领无原生 Radio、无刺眼系统蓝、无英文枚举裸露、22 条流水滚动无溢出且 0 异常 5xx |
