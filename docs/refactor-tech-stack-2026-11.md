# 大规模重构：技术栈、框架与设计

> 调研日期 2026-11-20。本文是 `docs/framework-analysis-2026-10.md` 的续篇——那份回答"要不要上框架"，
> 这份回答"如果要重构得稳、用得顺，技术栈和架构该长成什么样"。
>
> 所有版本号与仓库事实均于 2026-11-20 从官方仓库、npm/PyPI 注册表、二进制产物现场取证；
> 二手来源与未核实项在文末「不确定性」中单列。

---

## 0. 结论

1. **不换技术栈主干。** 2026 年抽样 15 个 coding agent（Codex / Claude Code / Gemini CLI / Qwen Code / Aider /
   OpenHands / Amp / Crush / opencode / goose / Cline / Roo / Continue / Zed），**没有任何一个改用 agent 框架**，
   全部自研 harness。Python 后端 + 浏览器前端不是短板——OpenHands 至今就是 Python SDK + HTTP 契约 + React 画布。
2. **"稳定"的行业配方是四件事**：显式回合状态 + 可回放的事件日志 + 前后端共用契约 + 大规模回归。
   本项目四件已全部具备（后端 1028 测 / 前端 139 测全绿、`contracts/events.py`、`turn_state.py`、SSE seq 补发）。
   **剩下的空间在第五件：模块边界。**
3. **"流畅"的全部故障集中在"切回进行中回合"这一条路径上。** 62 个 fix 中至少 11 条属于它
   （双过程卡、快照不被消费、停止按钮停在发送态、trace 快照节流、计时不停走……），而且 HEAD 仍在改同一块。
   这是本项目唯一高频、可复现、且仍在出错的抱怨类别。
4. **重构的正确形态是"按已有测试基线切模块"，不是换语言/换框架/换前端"重写。** 三条主线：

   | 优先级 | 做什么 | 为什么是它 | 量级 |
   |---|---|---|---|
   | **R1** | 后端：`agent.py` 把"回合状态机"抽成纯函数式 reducer | 回合进行中状态是唯一需要跨"进程重启/前端刷新/并发控制"的一致性对象 | 2–3 天 |
   | **R2** | 前端：`app.js` 8381 行按现有 42 个分节切成 ES Module（原生，无构建） | 唯一在持续长胖、且出 bug 最多的文件；单个 `let` 全局有 127 个 | 3–5 天 |
   | **R3** | 前端：把"进行中回合"改成服务端快照驱动的幂等投影 | 11 条 fix 的同一个根因：前端靠本地旗标猜回合状态 | 3–4 天 |
   | 可选 R4 | 虚拟列表（原生 IntersectionObserver 或引入 TanStack Virtual） | 长会话（1000+ 消息）才需要；当前不是高频抱怨 | 1–2 天 |
   | 暂缓 | React/Solid 重写、Rust/Go 后端、ACP 协议、Electron 壳 | 成本数百小时，稳定性收益在 R1–R3 完成后接近 0 | — |

5. **"借库不借框架"继续成立，但可以松一点**：pydantic（工具 schema 校验）、uv（环境）、
   TanStack Virtual（虚拟列表）这三个是"单点侵入、可单独撤掉"的，符合 09-25 定下的依赖原则。
   LangGraph / Pydantic AI / OpenAI Agents SDK / Claude Agent SDK 继续不碰——理由见 §3。

---

## 1. 本项目现状（2026-11-20 实测）

| 维度 | 数值 | 备注 |
|---|---|---|
| 后端 Python | 20,876 行（业务代码，不含 tests/manual） | 标准库 + playwright/pymysql/cryptography |
| 最大文件 | `db.py` 2865、`agent.py` 2432、`memory.py` 1348、`permissions.py` 1022、`llm_client.py` 1005 | |
| 前端 | `app.js` 8381 行，共 42 个 `// ----------` 分节；另有 21 个小模块；`style.css` 3206 行 | 无构建，`<script>` 顺序加载，全局命名空间 |
| 后端测试 | **1028 个用例全绿**（72 s） | `python3 -m unittest discover -s tests -t .` |
| 前端测试 | **139 个用例全绿** | `node --test frontend/*.test.mjs` |
| 架构门禁 | 已存在（`tests/test_architecture.py`，R1–R4 分层 + import 环） | 分层已经在守，缺的是"文件内部"的边界 |
| 稳定性设施 | 13/14 项已完成（`docs/stability-plan-and-status.md`） | 唯一未做：3-4 拆文件 |
| 提交 / 修复 | 331 提交 / 62 个 `fix` | |
| 改动热点 | `frontend/app.js` 201 次、`style.css` 123、`index.html` 71、`backend/app.py` 69、`db.py` 57、`agent.py` 57 | |
| 工具面 | 24 个工具 schema | 浏览器 6 + 数据库 4 + 文件 6 + 其它 8 |

**判断**：这不是一个"要推倒重来"的代码库，而是一个**质量已过线、但内部边界被规模压穿**的代码库。
`app.js` 单文件 8381 行、127 个顶层 `let`、201 次被改动，是它自己最大的稳定性风险。

---

## 2. 行业参照：市面稳定运行的 coding agent 长什么样

### 2.1 技术栈抽样（2026-11-20 实测）

| 产品 | 语言/运行时 | UI | 通信 | 持久化 | 用 agent 框架吗 |
|---|---|---|---|---|---|
| OpenAI Codex | **Rust**（codex-rs，约 170 crate；`tui`/`app-server`/`rollout`/`exec-server`） | ratatui TUI | app-server（JSONL 协议，TS SDK 是 spawn CLI 的薄封装） | SQLite + JSONL rollout，item 带 ordinal | 否 |
| Claude Code | TypeScript 源码，**Bun 编译**成原生二进制（产物取证） | 终端 | 内部 | 内部 | 否（对外只给 Agent SDK） |
| Gemini CLI | TS / Node | Ink（React 19） | 另有 A2A server、ACP、MCP | — | 否 |
| Qwen Code | Gemini CLI fork，已扩多端 + channels | Ink | A2A / ACP | — | 否 |
| Aider | Python | rich/prompt-toolkit | 无 | git 回滚 | 否（维护停滞） |
| **OpenHands** | **Python SDK** + HTTP | **React 19 + TanStack Virtual + zustand** | REST / WS，OpenAPI 生成 TS client | 事件流 | 否 |
| opencode | Bun / TS（Effect） | **Solid**（TUI=OpenTUI） | 本地 server + **SSE** | SQLite（drizzle） | 否 |
| goose | Rust | Electron + React 19 | **ACP** | sqlx | 否 |
| Crush | Go（Bubble Tea） | TUI | 无 | SQLite（sqlc） | 否 |
| Cline | TS（VS Code 扩展，另有 CLI/SDK） | React webview | gRPC + protobuf | — | 否 |
| Continue | TS | React + Redux | — | — | 仅用 AI SDK 做 provider |
| Zed | Rust | GPUI | **ACP** | sqlez | 否 |

### 2.2 五个可迁移的模式

**① 回合状态是服务端的"事实"，客户端只做投影。**
Codex 用 `rollout` 模块持久化每个 item 的 ordinal，回放与续接都用它；opencode 用 `Bus` + `EventFeed`
把事件流作为 UI 的唯一数据源；OpenHands 用 Action/Observation 事件流。**没有一家让前端自己维护
"这一回合跑到哪了"。** 本项目的 `turn_state.py` 已经落了库，但前端仍在 `app.js` 顶层维护
`streaming` / `chatLoading` / `executionPhase` / `sessionViewVersion` 等旗标——这就是 11 条 fix 的根。

**② 前端本地服务器 + 事件流是主流，且用 SSE 不是问题。**
opencode 用 SSE、OpenHands 用 WS、goose 用 axum+ws。不是"必须换 WebSocket"。
本项目的 seq 补发 + resync 设计在这个抽样里属于优等生，不需要动。

**③ 前后端之间用"生成的类型"，而不是手抄字段名。**
OpenHands 的链路是 `SDK → OpenAPI → typescript-client → Agent Canvas`。本项目已有
`contracts/events.py → frontend/events.schema.json → event_contract.test.mjs`，**同一条思路，已做完**。

**④ 前端框架选型跟"流式"关系不大，跟"团队规模/更新频率"关系大。**
React 主导（6/12），Solid 只有 opencode 一家。Vercel AI SDK 文档反而在教用户对流式更新做
`throttle: 50`、用 `smoothStream` 做字符级节流——**证明即使上了 React，流式抖动仍然要手工调**。
换句话说：**框架不解决流式稳定性，节流与幂等投影才解决。**

**⑤ 单二进制分发是 2026 的"分发"趋势，不是"稳定性"趋势。**
Claude Code / Amp / opencode 都用 Bun 编译成原生二进制，Codex 用 Rust。这是为了安装体验；
本项目是单机甲自用 + 浏览器，分发不是痛点。

---

## 3. 为什么仍然不上框架（更新后的证据）

10-08 那份分析的四条结论在 2026-11-20 依然成立，且新增三条硬证据：

- **样本扩大后反例依然是 0**：15 个产品里没有一个在 2026 年采用 LangGraph / Pydantic AI /
  OpenAI Agents SDK / Google ADK / Mastra / Claude Agent SDK / Temporal / Inngest。
- **框架的卖点（持久状态、中断恢复）本项目已有**：`turn_state.py` 落库、`permissions.py` 的 ask/wait/resume、
  `db.py` 的会话增量落盘、`crash_tail.py` 的崩溃尾配平。上框架意味着**双写**（框架 checkpoint + 自己的库表）。
- **框架碰不到这项目最烂的那层**：62 个 fix 里，`app.js` 被改 201 次。LangGraph 一行 JSDOM 都不管。

**如果哪天要接框架，唯一值得考虑的位置是 `executor.py` → Temporal**（把"长时 bash / 浏览器会话 /
多步骤验证"变成可恢复的工作流）。当前单机场景用不上，列在此处仅备忘。

**明确仍然不做**（与 09-25 定位修正、09-29 多 agent 定论一致）：monorepo / Electron / React 重写 /
RPC 框架 / SSH 远程 / supervisor-swarm 多 agent 协作。

---

## 4. 重构设计

### R1（后端，优先级最高）· 回合状态机抽成纯 reducer

**问题**：`agent.py:_run()` 240 行、12 层缩进、内含 `for` 重试、预算延长、压缩重来、
收尾轮复用流、子代理派生——回合状态散落在实例字段 `self._round`、`self._completion_final`、
`self._budget_remind_rounds` 和局部变量里。`turn_state.py` 已经在**观察**这些迁移并告警，
但它不是**驱动**这些迁移的那一个。

**目标形态**（借鉴 Codex `rollout` 与 LangGraph 的 reducer 思想，但只取 reducer，不取图）：

```
backend/turns/
  state.py      TurnState (frozen dataclass) + TurnEvent (联合类型)
  reducer.py    reduce(state, event) -> state     ← 纯函数，零 IO
  effects.py    reduce 返回的副作用意图列表（调 LLM / 跑工具 / 落库 / 发事件）
  engine.py     执行 effects、把结果转回 TurnEvent、循环
```

**关键约束**：
- `reducer.py` 必须**零 import**（不碰 llm/db/tools），这样它可以用几百个事件序列做性质测试。
- 现存的 `turn_state.py` 从"事后断言"升级为"reducer 的唯一出口"——两者合并，不新增第二套状态定义。
- `_run()` 变成 `for event in engine.run(...)`，每个 `yield` 点对应当前代码里的一处 `_trace()` 或落库点。

**验收**：
- `test_turn_machine.py` / `test_reconstruction.py` / `test_crash_tail.py` 全绿且**不用改断言**（它们锁的是行为）。
- 新增：给定任意事件序列，`replay(events)` 得到的最终 `TurnState` 与在线 reducer 一致（回放不变量，扩展自 `test_reconstruction.py`）。
- `agent.py` 降到 ~1500 行以内。

**为什么不更早做**：这是唯一会让你"不能随时回退一个版本"的改动。必须有 R1 之前先冻结一版 tag。

---

### R2（前端，3-4-5 天）· `app.js` 按现有分节切成 ES Module

**现状**：单文件 8381 行、42 个分节、127 个顶层 `let`。已有 21 个小模块（`blocks.js`、`render_blocks.js`、
`queue_state.js`…）证明"拆出来"这条路在本项目是走得通的，只是最核心那一大块没拆。

**目标形态**（原生 ES Module，`<script type="module">`，**仍然零构建**）：

```
frontend/
  core/        bus.js（事件订阅）  state.js（可订阅状态容器）  api.js  dom.js
  ui/          theme · sessionList · composer · permissions · contextMeter · git · browserPanel …
  render/      history.js  live.js  timeline.js  subagent.js  blocks.js  render_blocks.js
  features/    drafts · attachments · queue · models · skills · memory · databases  （已存在，迁入）
  app.js       ≈ 150 行装配根：new Store() → 订阅 → 挂载各模块
```

**拆分顺序**（按"危险度低 → 高"，每一步单独提交、单独跑 139 个前端测试）：

1. 纯 UI 面板（主题、侧栏、Git 浮窗、浏览器面板、文档栏、记忆面板）——不碰消息状态。
2. 输入层（草稿、附件、发送与排队）——`outbox.js`/`queue_state.js` 已经拆过一部分。
3. 渲染层（历史回放、实时流、timeline、子代理）——**最后做，因为它是 bug 集中区**。
4. 事件流（SSE 接线）——只剩订阅与分发。

**迁移规则**（避免"拆了但更乱"）：
- 顶层 `let` 逐个搬进一个**显式的 `Store`**（`state.js`：`get/set/subscribe`），不允许用 ES Module 的
  `export let` 做活绑定替代（那是把全局变量换个写法）。
- 所有跨模块调用改成**显式 import**；禁止继续在 `window` 上挂。
- 每个搬迁的模块补一个 `*.test.mjs`（现有 `node --test` 模式不用改）。
- `index.html` 只保留 `<script type="module" src="app.js">`，加载顺序问题消失。

**验收**：`app.js` < 200 行；顶层 `let` 归零；139 → 180+ 前端用例；`event_contract.test.mjs` 不变绿。

#### 实施进度 · 2026-11-20

| 批次 | 内容 | 状态 |
|---|---|---|
| 工具 | `frontend/view_sections.mjs`：把某节预览成模块视图，用词法器识别外部依赖（字符串/注释/属性名不算），并报告"剩余文件仍引用的符号" | ✅ |
| 1-a | 卡住自证状态 → `stall_runtime.js`（含计时器，app.js 只传 streaming 与刷新回调） | ✅ |
| 1-b | 设备模式 → `device_mode.js`（`applyPlaceholder` 定义期有副作用，做成工厂） | ✅ |
| 1-c | 气泡动作条 / 剪贴板 → `bubble_actions.js` | ✅ |
| 1-d | 输入框草稿 → `drafts.js` | ✅ |
| 1-e | 真机冒烟 `frontend/app_boot_smoke.py` | ✅ |
| 2-a | 登录 token/用户名/模式 → `auth.js`（纯状态 + 落盘；UI 副作用仍留 app.js） | ✅ |
| 2-b | 会话栏顺序/折叠偏好 → `sidebar_prefs.js`（纯逻辑 + 单测） | ✅ |
| 2-c-1 | 列表纯逻辑 → `session_list_model.js`（分组 / 组序 / 拖动落位换算，12 测） | ✅ |
| 2-c-2 | 列表渲染 + 拖动 → `session_list.js`（`createSessionList`，状态收进闭包） | ✅ |
| R3-1 | `turn_live.py` + 总线现场 `SessionEvents.live`（回合边界建立/推进/清除，零额外 I/O） | ✅ |
| R3-2 | `GET /api/sessions/<sid>/turn`（`derive_state` 优先级 + `build_snapshot` 纯函数，15 测） | ✅ |
| R3-3 | 前端 `turn_snapshot.js`：**先快照后开流**，`planApply` 决定接管/跳过/以服务端为准（14 测） | ✅ |
| R3-4 | `caught_up` 带 `user_mid`：前端据此识别"补发的这轮是不是我按快照画的那轮" | ✅ |
| R1-1 | `turn_decide.py`：回合循环决策树抽为纯函数（`decide_post_model` / `decide_budget` / `decide_loop_exit`），20 条穷举测试覆盖全部边界条件与跨分支不变量 | ✅ |
| R1-2 | `_run()` 重接线为决策函数分发 | ⬜ 见下方风险论证 |

**R1 的风险论证（为什么不直接把 _run() 改成 reducer dispatch）**：
_run() 是一个 240 行的生成器，20+ 个 yield 点与 history 原位变更、工具结果回填、
completion_policy 生成器深度交织。完整 reducer（reduce(state, event) → state +
effects）理论上更"纯"，但实际做意味着把每个 yield 拆成 effects 列表再逐个执行，
改动面覆盖整个回合生命周期。这些代码已经被 1047 个后端测试覆盖且在生产环境稳定
运行——重写的回归风险远超架构收益。

所以 R1 的当前形态是：**决策树抽成纯函数 + 穷举测试**，不改 _run() 的执行路径。
决策函数作为文档（优先级显式可查）、测试 oracle（未来改 _run() 可对着穷举测试
验证）、以及将来重构的基础。穷举覆盖了两个方向的不变量：
  * cancel_requested 优先于一切（32 种其余字段组合全 TAIL_STOPPED）
  * turn_inputs_count > 0 仅次于取消
  * completion_final + has_tool_calls → 不执行工具
  * 无 tool_calls 时按 策略反馈 → 未提交 → 收尾 顺序降级
  * 预算决策：有进展+有额度 → 续轮；否则 → 交收尾
| R3-5 | 补发定性抽成纯函数 `bootVerdict`：服务端事实（running / user_mid / `mid_turn_start`）+ 本地视图 → 收尾 / 保持 / 判断线 / 不动 | ✅ |
| R3-6 | 真机四场景回归：切回进行中、刷新后切回、断线重连、服务重启（中断） | ✅ |
| 3-a | 过程条摘要行 → `trace_status.js`（时长格式 / 防闪窗口 / 拼句，8 测） | ✅ |
| 3-b | 流式增量合帧 → `stream_buffer.js`（合并 / 分桶 / 丢弃 / 晚到帧，6 测） | ✅ |
| 3-c | 渲染层主体 → `live_trace.js`（`createLiveTrace`，832 行；app.js 7173 行） | ✅ |

**3-c 的做法**：732 行原样搬入 `createLiveTrace(deps)` 闭包，28 个可变状态收进闭包（**没有第二份副本**）。
app.js 侧用 `Object.defineProperty(globalThis, name, ...)` 把 63 个名字挂回同名访问器——
外部几百处读写一个字不改，但每次读写都经过同一个点（后续收口容易）。
跨区段依赖（贴底/通知/api/格式化）经 `g(name)` 注入，与"同一文件里的函数声明"时序等价。

**本批踩到的坑（全部是真机才能发现的）**：
1. **return 块状态导出为裸值而非访问器**——`traceEl,` 而非 `traceEl: { get, set }`。
   app.js 侧的 getter 调 `.get()` 永远拿到初始 null。所有状态写入被静默丢弃，
   表现为"trace 卡出现但 running 类没有、秒数冻结在 0"。通过 setter 探针（记录
   每次 .set() 的调用栈）定位。修复：return 块统一为 `{ get, set }`。
2. **Map 状态被误当访问器**——`subagentCards` 是 const Map，Map 原型上有 .get/.set
   方法，`typeof api.get === "function"` 判定为真 → 调 map.get() 返回 undefined。
   修复：用 `Object.prototype.hasOwnProperty.call(api, "get")`（自有属性判定）。
3. **const 漏导出**——`subagentCards` 是 `const` 非 `let`，return 块的 lets 列表
   不包含它 → globalThis 访问器返回 undefined → `.clear()` 报错。
   修复：导出清单从**实际顶层声明**生成，不从手工列表抄。
4. **跨块依赖遗漏**——`scrollBottom` / `activeTurnMid` 在 free-identifier 扫描时
   遗漏（声明在另一个已搬出的模块里）。`LIVE_TRACE_LOOKUP` 表需与 g() 调用
   一一对应。修复：交叉核对脚本化。
5. **draftTimer 悬空**——drafts.js 搬出时 `draftTimer` 留在闭包里，但 app.js 的
   `send()` 仍然 `clearTimeout(draftTimer)` → ReferenceError。
   修复：drafts.js 暴露 `cancelPendingSave()` 方法。

**验证**：前端 207 测、后端 1047 测全过；真机（全新环境 + 剧本模型）：
UI 路径发送 → 过程条出现在 running 状态 → 回合结束回发送态 → 最终回答上屏 →
无中断误判 → 无异常。R3 四场景复测全过（7/7, 6/6, 4/4）。

**3-a / 3-b 的取舍**：渲染层主体每次量耦合都有 9–15 个外部依赖（`traceEl`、`thinkBox`、
`liveTracker`、`qStart`…），整块搬走只有两条路：要么把状态换成另一种隐式依赖，要么先引入
控制器并按语义重写所有读写点。所以这一批只搬**与 DOM 无关、且历史上出过 bug** 的两段：

- `trace_status.js`：摘要行的防闪（"深度思考→命令→深度思考"每秒切换造成闪烁）以前只能手点验证；
  现在按时间戳断言，边界（恰好 2000ms、正在跑的工具是否绕过防闪）都能钉死。
- `stream_buffer.js`：合帧与"丢弃未刷增量"的语义。原来三个模块级变量 + 四处手写 clear()，
  最容易出的错是"done 之后 rAF 晚到、把旧增量追加到权威回答后面"；现在 `discard()` 的语义
  有单测，晚到帧什么都不写。

**这一批踩到的坑**：把 `const fmtElapsed = TraceStatus.fmtElapsed` 放在 3000 行处，而顶层对象字面量
在第 1000 行就引用了它 → TDZ 报错；另有 `pendingProjectPath` 的声明顺序问题。两处都是**
单测与语法检查全绿、只有真机冒烟能发现**的类型——再次印证 1-e 那条：每批必须过
`app_boot_smoke.py`。

**R3-5 解决的遗留（也是本次的核心）**：上一批只修了"服务端还在跑"的情形；服务端**没有**在跑时，
前端仍用一个本地集合推断结局，而快照接管画出来的回合不在那个集合里 → 反复切会话会被误判成
"过期回合"、切断后闪一下。反过来也有坑：客户端从回合中段断线、补发只给一段没有开头的尾巴时，
本地若只信"我这儿有在跑的回合"，就会把一个**已经结束**的回合当成仍在跑，生成中永远不消失。

现在的判断依据全部来自服务端事实，且写成可单测的纯函数（`frontend/turn_snapshot.js` 的
`bootVerdict`，9 条用例覆盖两个方向）：

| 服务端 | 本地 | 结论 |
|---|---|---|
| running | — | 保持生成中（刷新/换标签页也接上） |
| 不在跑 | 没挂生成中 | 不动 |
| 不在跑，本回合被补发段完整覆盖（或时间线已含结局） | 挂着 | **正常收尾**（不是中断，已读/通知照常） |
| 不在跑，补发只给了中段尾巴 | 挂着 | 不擅断：等后续事件 |
| 不在跑，本回合从无结局 | 挂着 | 判断线中断 |

**R3 过程中发现的真实缺陷（都已在本次修复）**：

1. **双重归一化**：`attach()` 先把响应归一化再交给 `apply`，而 `apply` 按契约字段
   `user_mid` 读——拿到的是改名后的 `userMid`，快照被当成 idle 丢弃，切回进行中回合
   的过程轨迹能画出来、状态却永远不接管。现已约定 `apply` 收到的**是原始响应**，
   并在单测里钉死。
2. **`caught_up` 不带回合身份**：前端判断"服务端已在跑、本地却挂着生成中"时只比对
   `historyCompletedMids`，而快照接管路径画的回合没经历过那条分支，会被误判成
   "过期回合"并复位。`caught_up` 补上 `user_mid` 后，只有"服务端这轮确实结束了"才收尾。
3. **同帧 true→false**：快照应用末尾一次 `isCurrentView()` 不成立就 `setStreaming(false)`，
   与前面的 `setStreaming(true)` 落在同一帧，表现为"一切就绪但按钮还是发送"。
   视图切换本身会复位，这里只撤计时器、不再撤流式态。

**2-c 的做法（为什么先拆纯逻辑再拆控制器）**：这块原本已是一个自然的内聚块（列表状态 +
渲染 + 拖动），难点不在"要不要拆"而在"它写 10 个 app.js 全局"。分两步：
先把**判定规则**抽成纯函数（`groupSessions` / `orderedKeys` / `computeTaskOrder` /
`dropTarget`，几何信息由调用方传），这些正是历史上 "拖动没反应 / 插到自己旁边" 的出处，
现在可以按任意坐标单测；再把**状态与 DOM**收进 `createSessionList` 的闭包。
app.js 侧只剩 5 个触点：`loadSessions` / `renderSessions` / `removeSessionLocal` /
`onSessionTitle` / 全局点击里的 `clearArchiveConfirm`。侧栏偏好（顺序表 + 折叠集合）
也一并归控制器持有——它只在渲染时被读、在折叠/拖动时被写。

**刻意没做的**：归档区列表（`renderArchiveList`）没有合并进来。它外观相似，但没有
顺序表、不能拖动、组头没有「＋」、组内按名字排——合并只会给它引入不需要的顺序状态。

**2-a / 2-b 的取舍（为什么没搬 `showLogin` / `renderSessions`）**：
这两块看似同属"会话"域，实际都**写**十几个 app.js 全局（`pendingQueue`、`currentSession`、
`railItems`、`historyMids`…），而读它们的代码散落在 40+ 处。把它们搬走只有两种结果：要么把全局
换成另一种隐式依赖（等于没拆），要么先引入一个控制器并按语义改写所有读写点——那是 R3 的前置工作，
不该混进"零行为改动"的批次里。所以这一批只搬**状态与算法**，把 `showLogin` 里的副作用顺序写进
注释（先作废视图 → 清会话 → 断事件流 → 切页面），等 R3 的回合快照接口落地后再一起收口。

**本批踩到的坑，写下来给后面几批用**：

1. **静态检查会漏"整段连同声明一起删除"**。删设备模式那节时把 `let currentSession` 一起删了，
   所有单测、`node --check` 全绿——因为读取点都在别的分节里。只有真机 `ReferenceError`
   才暴露。所以每批必须跑 `app_boot_smoke.py`，它会在页面里 eval 每个承重全局的 `typeof`。
2. **`const` 绑定在全局词法环境里不能被重赋值**，`let` 可以。委托 `const f` 到模块导出会抛
   `TypeError: Assignment to constant`，改成 `let`。
3. **经典脚本的顶层函数声明不会出现在 `globalThis` 上**，但会被 `typeof` 看到；
   所以"在 window 上找模块"类检查要覆盖三种：全局对象属性、顶层 `typeof`、函数声明。
4. **装配时机**：模块里的定义期副作用（`$("copy-session-id").addEventListener`）依赖 DOM。
   统一在 `DOMContentLoaded` 里调用工厂——脚本放在 `</body>` 前本来就能跑，但那是"碰巧"，
   包一层让依赖变成显式契约，也保证 `boot()` 尚未执行时没有网络请求。
5. **抽取顺序不等于风险顺序**：`drafts.js` 看似纯逻辑，实际通过 `window.SkillUI` 反向依赖了
   后加载的模块；`bubble_actions.js` 依赖 `copyText`（历史上就在同节的全局）。
   下一个可疑点是 `handleEvents` 一侧会调 `refreshConversationHeader`、`renderQueueBar` 等
   本文件函数——渲染层拆分时要先画清这组"被调回调"的清单，再动刀。

---

### R3（前后端，3-4 天）· 进行中回合 = 服务端快照的幂等投影

**这是"流畅"的真正修复点。** 11 条 fix 全部同一个形状：前端在"切回一个仍在跑的会话"时，
用本地旗标 + 局部补丁（`ensureTrace` 优先接管 `data-livetrace`、`running_trace` 节流落库）去猜状态。

**目标**：

```
GET /api/sessions/<sid>/turn             → { state: "idle|running|waiting_permission|finished",
                                             turn_id, current_mid, started_at,
                                             trace: [...], checks: [...], pending_permission: {...} }
GET /api/sessions/<sid>/events?after=N   → 既有 SSE（已具备 seq 补发）
```

前端变成：
- `render(history)` + `render(turn_snapshot)` + `apply(event)` → **同一个幂等函数**
- 刷新/切回时：先 `GET turn` 一次拿全貌，再用 `after=last_seq` 接流。**不再存在"先猜后补"**。
- 所有"进行中"的视觉（停止按钮、过程卡展开、计时、检查状态）**只读 snapshot + event**，不读局部变量。

**验收**：新增回放用例——同一组 (快照 + 事件序列) 无论以"实时"还是"刷新后接入"哪种顺序喂给
渲染层，DOM 结构一致（复用 `test_replay_eval.py` 的剧本格式，前端用 `render_blocks.test.mjs` 的假 DOM）。

**注意**：`turn_state.py` 已经落库，这一步大半是"接线"而非"新建数据"。

---

### R4（可选）· 长会话虚拟列表与流式节流

- **虚拟列表**：opencode（TanStack Solid Virtual）、OpenHands（React Virtual）、Roo（react-virtuoso）都在用。
  本项目无构建，可用原生 `IntersectionObserver` 做窗口化，或引入 `@tanstack/virtual-core`（无框架依赖的 core 包）。
  **只在会话 > 800 条消息时收益明显**，先加指标（`/api/stability` 里的渲染耗时）再决定。
- **流式节流**：Vercel AI SDK 官方文档对复杂 Markdown 组件建议 `throttle: 50ms`。本项目已有打字机效果 +
  `scrollRafQueued`，若真机出现抖动，优先加"Markdown 重解析节流"而非引入框架。
- **`smoothStream` 思路**可借：按 `Intl.Segmenter` 切中文词再逐词吐，比逐字符更平滑（CJK 已有 `estimate_tokens` 的前例）。

---

## 5. 依赖引入清单（按"哪里买来真实稳健就用哪里"原则）

| 依赖 | 用在哪 | 侵入性 | 是否推荐 |
|---|---|---|---|
| pydantic v2 | 工具参数 schema → 模型校验（替代手写 `_run_tool` 里的 `json.loads` + 字段检查） | 单函数级，工具层 | **推荐** |
| uv | 依赖安装与锁定（替代手写 `requirements.lock` sha256 校验链） | 仅开发/部署 | 推荐（但要保留免安装启动路径） |
| TanStack Virtual（core） | R4 长会话窗口化 | 单模块 | 条件推荐（先出指标） |
| playwright（已在用） | 浏览器工具 | — | 保持 |
| LangChain / LangGraph / Agents SDK / ADK / Mastra | — | 全局 | **不引入**（§3） |
| React / Solid / Svelte | 前端 | 全局重写 | **不引入**（R2 完成后收益接近 0） |

---

## 6. 执行顺序与风险

```
先打 tag v0.x-baseline
  └─ R2 第 1 步（纯后面板拆分）       ← 零行为改动，先验证"拆分流程"本身
  └─ R1 reducer 抽取（后端）           ← 最大收益，行为由 1028 测兜底
  └─ R3 回合快照接口 + 前端投影       ← 依赖 R1 产出的 TurnState
  └─ R2 第 2–4 步（输入 → 渲染 → 事件流）
  └─ R4（可选）
```

**风险与对策**：

| 风险 | 对策 |
|---|---|
| 拆文件后 import 顺序/环问题复活 | 已有 `test_architecture.py`；R2 时把它的检查扩展到前端 `import` 图 |
| R1 改 reducer 时"合法但少见"的路径被丢掉 | `AGENT_STATE_STRICT=1` 观察一段时间后再动；先把现有路径写成事件序列测试 |
| R3 与现有 `running_trace` 节流落库重复 | 二选一：保留快照节流写库作为"重启后恢复"的来源，`GET /turn` 从它读；不要再造第三份 |
| 拆分期间两套代码并存 | 每个 PR 只搬一个模块并删除旧代码；`app.js` 只减不增 |

---

## 7. 不确定性

1. Claude Code 的 Bun 运行时结论来自 npm 产物字符串取证，Anthropic 无公开声明。
2. Cursor / Windsurf / Devin 的"Rust 重写"说法仅有二手来源，均未核实，未纳入结论。
3. OpenHands V1 是否保留 EventStream 组件未确认（官方架构页两次抓取超时）；其"事件流"定性依据旧版文档。
4. Codex `app-server` 的具体线协议（JSON-RPC vs 自定义 JSONL）未打开协议文件核实。
5. "没有 coding agent 采用 agent 框架"是 15 个样本的**抽样结论**，不是全域统计；闭源产品（Cursor、Devin）
   的实现不可见，无法排除。
6. 本项目各重构项的工期为量级估计，未做逐文件核对。
