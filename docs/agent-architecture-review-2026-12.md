# 架构审查与改造蓝图（2026-12）

> 触发：用户要求全面审查 ZCode / deepseek-harness 源码，并参考 Claude Code、pi agent、orca 等，研究其架构与设计思路，用来改造本项目；同时前端整体重做视觉。
> 约束变更（2026-12-24）：旧约束（不上框架 / 不做计划模式 / 不做多 agent / 只借设计不借技术栈 / 标准库 + 原生前端）**全部解除**，唯一标准是**好用 + 美观**；可引入框架、可照搬开源代码（照搬前核对许可证）。
> 方法：11 路并行只读审查（ZCode×4、dsh×3、Claude Code 产物逆向、pi dist、orca/Wegent/agent-hud 扫描、本项目现状盘点）+ 隔离实例浏览器实测。各节为要点摘录，证据（文件:行号）见审查原文。

---

## 0. 结论速览

### 0.1 一句话判断
本项目的 agent 内核在**功能面**已对齐主流（回合状态机、SSE 补发与幂等投影、权限闸门、上下文压缩、记忆、技能、只读工具并行、子代理只读扇出）。差距集中在三块：
1. **前端的视觉与信息密度**——功能都在，但没有统一的设计语言（emoji 当图标、颜色各处写死、盒子套盒子）；
2. **工作台形态**——主流 agent 都有右侧栏：文件、终端、审查随手开一个标签页，不用离开对话；
3. **一批「状态判定竞态」类细 bug**——功能单测覆盖不到，只有在浏览器里真实使用才暴露。

### 0.2 许可证边界（照搬前的硬约束）
| 来源 | 许可证 | 可以做什么 |
|---|---|---|
| ZCode | Apache-2.0 | 可移植代码（含 TS→Python 重写）；保留版权 / 许可证 / NOTICE 并声明修改；品牌资产不搬 |
| deepseek-harness (dsh) | MIT | 可照搬（设计令牌、压缩阶梯、事件契约等），保留版权声明 |
| orca / pi | MIT | 可照搬（派生调色板、组件语法、会话树设计） |
| Lucide | ISC | 已照搬图标子集（`frontend/icons.js`，179 枚） |
| Claude Code | **专有** | 只借设计（工具注册表标志位、钩子事件语义、计划模式阶段），**不抄任何提示词 / 工具描述文本** |
| mai_portal / mai-portal-web / mai_agent | **无许可证（私有）** | 只借设计（近黑 CTA、蓝色只用于链接、右侧栏启动器），**不抄代码** |

### 0.3 本轮已落地（2026-12-24，均为工作区改动，尚未提交）
| 块 | 内容 | 落点 |
|---|---|---|
| 文件夹附件 | 改为 ZCode `local_ref` 同款**路径引用**（不打包上传；按名字在绑定工作区内解析，找不到再手动选目录） | `routes/workspace.py` `_handle_fs_resolve_folder`、`services/messages.py`、`app.js`、`tests/test_folder_reference.py`（15 测试） |
| F1 设计系统底座 | 令牌（近单色 + 单一强调蓝、四级文字、发丝线、按嵌套定的圆角、四级阴影）；浅色 / 深色 / 跟随系统；Lucide 雪碧图 | `frontend/theme.css`、`theme.js`、`icons.js` |
| F2 界面统一 | 侧栏 / 顶栏 / 阅读列 / 过程时间线 / 输入区 / 各浮窗与弹窗 / 登录 / 实验页；用户点名的**补充消息**与**数据库工作台**重做；JS 里 emoji 清零；用户菜单加主题切换 | `theme.css` 第 1–21 节、`app.js`、`session_list.js`、`live_trace.js`、`render_blocks.js`、`blocks.js`、`skills_view.js`、`image_editor.js`、`bubble_actions.js`、`databases.js` |
| F3 右侧栏 | 标签页 + 启动器（「新标签页」）；原生视图 **文件**（列目录 / 预览）、**终端**（常驻 bash，cd 与变量保持，25 秒超时整组杀掉）、**审查**（未提交改动 + 单文件 diff）；其余入口（文档 / 浏览器 / 数据库 / 记忆 / 附件 / 提交记录 / 任务清单 / 实验）统一进启动器 | `frontend/side_pane.js`、`backend/routes/sidepane.py`、`tests/test_sidepane.py`（14 测试） |
| F4 实测 bug | ① 新任务首条消息气泡与过程卡各画两份 + 误报「连接已恢复」；② 新任务发送前不显示将采用的默认项目；③ 记忆浮窗条目重叠（`.mp-row` 规则串台）；④ 浏览器截图 / profile 用相对 `data/…` 路径，从 `backend/` 启动时与清理逻辑对不上 | `turn_snapshot.js` `bootVerdict(ownPending)`、`app.js` `armOwnTurnGrace` / `loadDefaultWorkspace`、`theme.css` 作用域修正、`config.DATA_DIR` |

### 0.4 优先级路线（按「用户可感知的好用程度 × 风险」排序）
**P0 — 现在就值得做（低风险，接在本轮后面）**
- 把**文档栏 / 浏览器栏并入侧栏标签页**：现在三者互斥、轮流占右侧；并入后可以一边看文档一边看审查。
- 侧栏**宽度可拖拽**、终端**流式输出**（SSE）与 ANSI 颜色、文件预览**语法高亮**（复用已有的 highlight.js）。
- 工具行 / 权限卡补上**「为什么要确认」**的一行理由（ZCode `decisionReason`，§1.3）：现在用户只看到「高危」，不知道高危在哪。

**P1 — 内核（中风险，各成一节，见对应章节）**
- **统一 ToolSpec 注册表**：每个工具同时声明给模型的（schema / 描述 / 精简版描述）、给调度器的（`readOnly` / `destructive` / `concurrentSafe` / `sideEffectScope`）、给权限的（`permission`）三类元数据（§1.1、§4.1）。现在这三类信息散在 `tools.py` / `permissions.py` / `agent.py` 三处。
- **两级压缩**：先做 microcompact（旧工具结果占位化），再做阈值触发的摘要压缩；现在是单级（§2.5、§6.3）。
- **steer / follow-up 双车道语义**对齐 dsh：补充进当前回合 vs 排到下一回合，在输入框里就要看得出归属（§2.2、§6.2）。
- `read_file` 带**读取状态**（行号 + mtime，文件变了提示重读）；`apply_patch` 的锚定模糊匹配再放宽一档（§1.2）。
- 重试：按供应商的**业务码表**判断可重试性，而不是只看 HTTP 状态与网络错误（§9）。

**P2 — 平台（高风险，需要单独立项）**
- 只追加事件日志 + 派生投影的会话存储（§5.1）；会话树与 fork（§2.8、§7.3）。
- 钩子事件（PreToolUse / PostToolUse / Stop 等 33 个事件、退出码语义，§1.4）。
- 计划模式（五阶段，§13）。

**P3 — 不建议做**
- supervisor / swarm 式多 agent 全套（token ≈ 单 agent 15 倍，只在读侧扇出划算）、ACP / 远程会话、Cordis 式插件容器（§4.9 过度设计清单）。

### 0.5 本轮踩到并记下的坑（下次改动前先看）
- **CSS 命名要独占前缀**：`--side-w`（侧边栏宽度）、`.sp-*`（技能选择器）、`.mp-row`（模型 / 记忆浮窗共用）都被新样式撞过。侧栏一律 `spane-*` / `--pane-w`。
- **`ws-pick.title` 必须永远是路径**：别处把它当目录读；写成说明文字会让侧栏拿到一句话当路径。
- **`Handler._json()` 没有返回值**：不能用「返回错误响应」的写法传播失败，要么抛异常，要么返回 `(值, 是否已响应)`。
- **POST 立即返回 → `caught_up` 先于 `turn_start` 到达**：新任务开流时服务端必然报 `running=false`，前端判定必须区分「本页刚提交、还没起步」（`ownPending`）与「真的中断了」。
- **改前端后用 `python3 frontend/tools/bump_cache.py <stamp>` 统一刷新缓存版本号**，否则浏览器拿旧文件，验证结果是假的；图标子集的增补走 `node frontend/tools/gen-icons.mjs`（改脚本里的 WANT 名单后重新生成 `icons.js`）。
- **每个新界面模块都要过一遍真实数据 + 暗色**：工作台空态看着没问题，接上真实 SQLite 才发现偶数行行号底色是写死的浅色。

---

## 1. ZCode · 工具 / 权限 / 钩子 / 技能 / MCP / 子代理 / 插件

**许可证**：ZCode 为 **Apache-2.0**（`LICENSE:1-2`，版权 Z.AI）——可直接移植代码（含 TS→Python 重写），义务是保留版权/许可证/NOTICE 并声明修改。`superpowers-plugin`、`skill-creator-plugin` 为 MIT（各自保留声明）。品牌资产（图标、Figma 稿）不搬。

### 1.1 工具契约
- 一个工具 = 一个 `ToolEntry`（`core/tool/types.ts:419-545`），同时声明四类元数据：给模型的（`inputSchema`/`description`/`modelInstructions`）、给调度器的（`readOnly`/`destructive`/`concurrentSafe`/`sideEffectScope`）、给权限的（`permission`）、给执行器的（`timeout`/`cancellation`/`resultBudget`）。
- 执行管线固定顺序（`core/tool/executor/call-runner.ts:280-708`）：JSON 可解析 → schema 校验 → `validateInput` → `resolveInput` 归一化 → PreToolUse 钩子 → 权限 → handler → 输出校验 → 序列化/预算 → PostToolUse。
  - 不变量 1：`resolveInput` 刻意排在钩子**之前**——钩子、权限规则、确认窗、handler 读到同一份归一化输入，杜绝「批准 A 执行 B」。
  - 不变量 2：模型可见正文（`modelContent`）与结构化输出（`output`）分离。
- 结果信封带 `success / output / modelContent / display / error{type,message,code,detail} / durationMs / fileMutations / serialization{originalBytes,returnedBytes,truncated,budgetStrategy,artifactPath}`。
- 大结果：默认预算 100 000 字节；`truncate`（head/tail + 说明后缀）与 `artifact`（落盘 + `<persisted-output>` 外壳 + 前 2000 字符预览）两种策略，按工具语义选；落盘失败回退截断而不让工具失败。
- 校验失败：包成 `<tool_use_error>InputValidationError: ...`，按「缺参/多余参数/类型不符/其他」分类，每条带参数路径，最多 20 条；在钩子与权限之前返回，不弹确认窗。
- 工具描述写法（最可迁移的资产）：第一句「是什么 + 为什么优于替代」；每条规则都带失败后果；`modelInstructions` 拼成 `Usage:` 列表。例：
  - Grep：`Content search built on ripgrep. Prefer this over grep/rg via Bash — results integrate with the permission UI and file links.`
  - Edit：`You must Read the file in this conversation before editing, or the call will fail.` / `old_string must match the file exactly, including indentation, and be unique — the edit fails otherwise. Strip the Read line prefix (line number + tab) before matching.`
  - Agent：`Reach for this when ... answering would mean reading across several files — delegate it and you keep the conclusion, not the file dumps.` / `The agent's final report is not shown to the user — relay what matters.` / `Once you've delegated a search, don't also run it yourself.`
- 空输出统一写 `(X completed with no output)`（空输出曾被模型误读为「结果丢失」）。

### 1.2 最值得学的内置工具设计
- **Read**：`cat -n` 格式；同视图且文件未变时返回 `Wasted call — file unchanged since your last Read.`（省重复读的 token）；超 token 上限自动缩成部分视图并提示下一页 offset。
- **Edit**：精确匹配失败后按序尝试 7 种宽松策略（`core/tool/edit-matchers.ts:3-11`：引号归一、剥行号前缀、转义归一、Unicode 转义、行尾空白、缩进弹性、块锚点；`replace_all` 时禁止后三种）；写前校验 read-before-edit 与 mtime/size 变更；文件不存在时 Levenshtein ≤3 给「Did you mean」；成功后追加 `(file state is current in your context — no need to Read it back)`。
- **Bash**：非持久 shell；cwd 只在主会话、命令成功且落在工作区内时延续；默认超时 120s、上限 600s；输出内联上限 30 000 字节，超出落盘；**前台超时自动转后台**并在完成后重新唤起模型；前台 `sleep` 在 `validateInput` 阶段直接拒绝。
- **ToolSearch**：延迟工具的 schema 按需加载（返回 `tool_reference` 块）。
- **AskUserQuestion**：只在「真正属于用户且无法从代码或默认值解决」时提问；用户未回答时回传 `Continue using your best judgment; do not treat this as a rejection or invent a user preference`。
- 调度：`concurrentSafe` 决定并行分组；一组内普通失败不再跳过后续组（relaxed execution policy）。
- 坑：Edit/Write 后 Read 命中缓存返回存根但模型没看过新内容 → 只对 `sourceTool === "Read"` 的视图去重；cwd 判定因 symlink/`/private` 别名误报 → realpath 只用于判边界，写回用原写法；TodoWrite 在 schema 层拒绝多个 `in_progress` 连锁导致后续工具被跳过 → 改为只统计不拒绝。

### 1.3 权限系统
- 模式：`plan | build | edit | yolo | guarded | auto`。判定主序（`core/permission/service.ts:112-313`）：Plan 转换工具特判 → 需用户交互工具 → guarded 危险命令单次确认 → `alwaysAsk` → yolo/guarded 直通 → `disallowedTools` → 项目 deny → 项目 ask → Plan 闸门 → 项目 allow → 预批规则 → build/edit 分模式判定。
- 规则 `{toolName, ruleContent?}` 分 allow/deny/ask 三组；匹配语法：`prefix:*`（前缀 + 空格）、`*` 通配、精确。规则主体取自输入的 `command/url/file_path/path/pattern`。
- Bash AST 语义：遇命令替换、子 shell、循环、heredoc 等动态结构时只读判定回 `false`；只读放行按「命令 + safeFlags 参数表」数据驱动。
- **复合命令的不对称**：`allow` 要求每个需审批的子调用都被覆盖；`deny`/`ask` 任一命中即成立（`npm run:*` 不会放行 `npm run test && rm -rf /`）。
- 权限能力按输入动态解析：同一个 Bash，`ls` 是只读低风险，`rm` 是高风险。
- 「始终允许」规则由**工具侧生成**（`permission-suggestions.ts`），UI 只展示不从输入推导；项目级规则写 sessionStore，会话级只进内存；写盘失败即工具失败。
- Guarded = YOLO 基础策略 + 明确危险命令单次批准（不提供「始终允许」）。
- 坑：只读判定曾放行 `sed` 的 `e`/`w` 标志与 `uniq a b` 的第二位置参数（实为输出文件）→ 参数表加位置参数回调。

### 1.4 钩子（Hooks）
- 七事件：`SessionStart / UserPromptSubmit / PreToolUse / PermissionRequest / PostToolUse / PostToolUseFailure / Stop`；载荷 stdin 单行 JSON（camelCase + snake_case 双写）。
- 决策：`PreToolUse` 可阻断、可用 `updatedInput` 改写（改写后重做 schema 校验）；`PermissionRequest` 可 allow/deny/modify；`Stop` 的 block 表示「不要结束」（最多连续 3 次）；退出码 `0` 成功、`2` 阻断、其他非零可恢复失败；`onError: "deny"` 可让钩子自身失败等同阻断。
- 多钩子合并：deny > ask > allow；PreToolUse 的 allow 只能把 ask 降为 allow 且压不过 `alwaysAsk`。
- 钩子文本**不进 tool_result**，作为批次后的 `tool_hook_context` 附件（不占工具结果预算）；阻断原因写 `[command hidden]` 防凭据进上下文。
- 信任：工作区钩子默认不受信，信任键 = 工作区身份 + 声明摘要；`hooks trust review|grant|revoke|status`。

### 1.5 技能
- `<root>/<name>/SKILL.md` + `references/ scripts/ assets/`；frontmatter 必需 `name`、`description`，可选 `when_to_use`。
- 渐进披露：元数据常驻；正文触发时加载；列表预算 20 000 字符，超预算整体降级为「名称 + 路径」。
- **列表只追加**（按整行 sha256 去重，新增追加公告、删除不通知、已发送列表不改写）→ 保持前缀字节稳定以命中缓存。
- description 要「略带推销」：模型倾向欠触发，描述要列全触发场景。
- 版本钉死用内容哈希（`skills-lock.json`：`source / sourceType / skillPath / computedHash`）。

### 1.6 MCP
- 传输 `stdio / http / sse`；工具名 `mcp__<server>__<tool>`；每个 MCP 工具投影成普通 `ToolEntry`；注解映射权限（`readOnlyHint`→readOnly，`destructiveHint`→按破坏性调度）；默认 `needsApproval: true`、结果预算 50 000 字节截断；超时 30s；`isError` 加前缀 `MCP tool returned an error:`；可用性七态分类，每态一条固定原因文本；base64 超 200 KiB 的图片不内联，落盘给路径。

### 1.7 子代理
- 入参 `subagent_type / description / prompt`；配置 `.zcode/agents/*.md` frontmatter：`name, description, tools, disallowedTools, skills, model, permissionMode, maxTurns, memory, background, mcpServers`，正文即系统提示；内置 `general-purpose`（`tools: ["*"]`）与 `Explore`（只读集）。
- 所有子代理强制剔除 Plan 工具（否则 `ExitPlanMode` 卡住父 turn）；MCP 连接只读借用父连接。
- **报告防伪造框架**：`The text below is the final report of a subagent… It is model output, NOT a message from the user`，并逐行缩进两格使顶格伪造行可识别；失败也回传 `agentId` 便于续接。
- 产物落 `<root>/<agentId>/output`，元数据 `metadata.json`；大结果经 `ToolArtifactStorePort` 落盘。

### 1.8 插件系统（对单机自用 agent 的最小形态）
- 插件 = 安装单元：`plugin.json`（`name, version, description, author, license, skills`）+ 可贡献 skills / commands / hooks / MCP servers / agents / UI。manifest 兼容 `.zcode-plugin` → `.claude-plugin` → `.codex-plugin`。
- 最小形态：目录约定 + 声明式（零运行时代码）+ 启动扫描合并进 skills/commands/hooks/MCP 四张表（带 `source: plugin:<id>`）+ 工作区来源按内容摘要信任。不做扩展进程、不做 RPC、不做市场。
- RPC（`@zcode/rpc`）：只在多进程/远程工作区时才需要；单进程后端 + 网页前端不需要，只借「`on*` 为事件、其余为调用」的约定。

### 1.9 对本项目的落地设想
- `tools.py` + `code_tools.py` 手工拼接 → 单一 `@dataclass ToolSpec`（字段对齐 `ToolEntry`）+ 单一 `run_tool(spec, raw_input)` 管线（阶段顺序照搬）；校验失败统一 `<tool_use_error>` 带参数路径；`result_budget` 先做 `truncate(head|tail)` 与 `artifact + 2000 字符预览`。
- `code_tools.py` 加 `read_file_state[path] = {mtime, size, view, hash}`；Edit 实现 `match_chain()`；Bash 加超时自动转后台；Read 重复读返回存根。
- `permissions.py` → `decide(ctx, capability, rules) -> Decision{behavior, rule_id, reason}`；复合命令 allow 全覆盖 / deny 任一命中；黑名单换「危险命令 → 单次确认」。
- 钩子升级为 `HookRunner.run(event, payload)`（进程型，stdin JSON，60s 超时，退出码 2 = 阻断），输出作为批次后系统提醒而非拼进 tool_result。
- `skills.py` 输出 `SkillMeta{...content_hash}`，系统提示只放列表，新增用追加式提醒。
- `mcp.py`：标准库 `subprocess` 起 stdio JSON-RPC 2.0，工具名 `mcp__{server}__{tool}`，默认 `needs_approval=True`，50 000 字节截断。
- 子代理报告在拼回父上下文前加框架并缩进。
- `plugins.py`（约 150 行）：`load_plugins(roots)` + `merge_into(registry)`。

---

## 2. ZCode · agent 核心循环（回合状态机 / 输入路由 / 工具轮 / 历史 / 压缩 / 提醒 / 子代理 / fork）

> 注：ZCode 根目录 `DESIGN.md` 是 **UI 设计系统**（677 行），`CONTEXT.md` 是插件商店词汇表；循环的权威规格在 `apps/zcode-cli/docs/design/v2/loop/`（turn-steering.md、tool-calling-loop.md、model-anomaly-fallbacks.md、meta-user-context.md）。路径前缀 `C/` = `apps/zcode-cli/packages/core/src/`。

### 2.1 回合状态机
- 显式 `TurnMachine` 10 个 phase（`C/agent/turn-state.ts:27-38`），转移表 `:233-266`，非法转移抛 `InvalidTurnPhase`：
  `idle → processing_input → awaiting_model_response ⇄ streaming → scheduling_tools → [awaiting_permission] → executing_tools → aggregating_results → (续跑回 awaiting_model_response | completing → idle)`；任意等待态可取消/出错 → error → idle。
- 真正驱动循环的是 `runRegularTurnLoop`（`C/runtime/methods/turn-loop.ts:72`）：每轮依次取通知、刷 MCP、收集输入附件、microcompact、auto compact、模型步；`TurnMachine` 只做簿记。每 session 一个 `AgentRuntime`；`activeTurn` + `activeTurnStartReservation` 两槽位保证同时只有一轮。
- **恢复不做「续跑进行中的回合」，而是把历史修成合法**（`C/runtime/methods/resume.ts:81`）：未完成的工具调用补成错误结果 `[Tool execution was interrupted before resume]`（`C/agent/session-history-hydrator.ts:79,448-449`），保证 tool_use 与 tool_result 配对；排队未注入的 steer 输入直接丢弃。
- 取消不改写已完成的事实：被取消工具只换给模型的文字，`error.message` 不变（`C/runtime/methods/interrupt-marker.ts:18-23`）。
- 流恢复：10 次预算 + 瞬时错误码白名单，从最近一个已提交的 tool result 锚点重开（`C/runtime/methods/streaming-recovery.ts:14,24-40`）。
- 坑：「已工作 N 秒却没有终态」——内层 try 之前的 await 拒绝直接穿出 → 阶段标记 + 单一落库主链（`C/runtime/methods/turn.ts:220-223,383-386`）；Hook 上下文只写内存，冷恢复后丢失导致缓存失效。

### 2.2 用户输入路由（steer / queue 双车道）
- 准入在 runtime 内一步完成（查忙、建 reservation、入队），防跨层 await 窗口产生第二条 turn（`C/runtime/methods/prompt-admission.ts:16-20`）。
- 忙时路由（`:53-105`）：无附件且可 steer 且 delivery 允许 → `steerTurn` 进 `activeTurn.pendingInputs`；否则 → `enqueueDeferredInput` 作为下一项；**带附件一律排队**。
- guide 只在两个边界注入：完整工具批次之后，或纯文本回复之后（且已有 pending 时本轮不结束、继续下一次请求）；**永远不插在 tool_use 与 tool_result 之间**。停止或无法 inline 时 guide 原地降级为 queue。
- 命令队列 6 种 mode，生产代码全部传 `next`（实际单优先级 FIFO）；同批 task-notification 合并成一轮；`branchGeneration` 让 rewind 之后的迟到通知被丢弃。
- slash 与自然语言：只有没被标成「已解析文本」的输入才走 `/compact`、`/rewind`、`/fork` 解析。
- 队列事实只来自事件（Queued/Drained/Rejected/Discarded），前端只做乐观展示。
- 坑：只检查数组队首会让先入队的普通消息永久挡住后面的 guide；每次迭代都取通知会让 Stop hook 续跑、流重试这类重发请求被重复插入。

### 2.3 工具调用轮
- 并行判定（`C/tool/scheduler.ts:85-103`）：destructive 不并行；`concurrentSafe` 显式则依它；否则只读可并行；否则 `sideEffectScope === "none"` 可并行。拓扑分层、同层成组、并发上限 10。
- **流式提前执行**：只读、并发安全、无副作用、免审批的工具，在 tool_call 块闭合时就开始跑（`C/runtime/methods/streaming-tool-coordinator.ts:399-422`）。
- **结算不变量**（`C/runtime/methods/tool-result-settlement.ts:127-130`）：工具调用已进入历史，整批真实结果必须在任何异步收尾之前**同步**进入两份模型历史。
- 断流时已接受的 tool call 用合成结果闭合：未执行标 `not_executed`，结果未提交标 `unknown_execution_state`。
- `tool_part_order`：同一 callID 可能多条 part，只取最后新建的，再按 `blockIndex` 排序，使冷恢复与 live 投影一致。畸形 tool call（空名）保留，交给 registry miss 自然闭合，不截断 turn。
- relaxed policy：某组普通失败不再跳过后续组，只有 `stopTurnAfterResult` 才取消后续并生成取消结果闭合历史。

### 2.4 消息历史模型
- 条目 = `MessageEntry | AttachmentEntry`（`C/agent/message-history.ts:121-150`）；附件是「结构化内部上下文，请求时才投影」，带 `source`。usage 挂在 assistant 条目上（不发给 provider），冷恢复时作上下文估算锚点。
- 再水化降级（`C/agent/file-part-hydration.ts`）：`local_ref` 附件只恢复已发给模型的路径说明不重读；文本附件用 preview；其余变 `[Attached <mime>: <label>]`；图片/PDF 优先从 durable artifact 重建。
- read-file-state 记内容哈希/mtime/size/revision，resume 不读磁盘补全；支撑 Edit/Write 前「已读」检查、Read 的 `file_unchanged`、压缩后文件补回。「技能是否加载过」也从历史推导。
- 坑：冷恢复只读 output 摘要丢了 Read 产生的真实媒体、`isError` 固定 false；并行完整 Read 后按 part 顺序重放留下范围视图 → 加 `snapshotIndex`。

### 2.5 压缩（两级）
- 阈值 = 窗口 − 输出预留 − 13K 缓冲；输出预留 = min(最大输出, max(21K, 窗口的 8%))（`C/compact/policy.ts:6-14,67-93`）。token 计数优先用 provider usage（最近已提交 assistant 的 usage + 其后本地增量），无则字符数 / 3。
- **microcompact 先行**（`C/compact/microcompact.ts:12-29`）：阈值 = auto 阈值的 90% 或 idle 60 分钟；只把旧工具结果换成 `[Old tool result content cleared]`，保留最近 5 组，媒体不清，不改原始 transcript（无损）。
- full compact：按「assistant 起始的轮」分组，至少保留最近 1 组原文；压缩后附件顺序固定（文件恢复 → 后台任务状态 → plan 文件 → plan 提醒 → 工具公告 → agent 与 skill 列表 → 环境 → 模型 → 输出风格 → SessionStart 上下文）；文件恢复重读最近 5 个文件、单文件 5K、总量 50K token。
- 失败处理：连续失败 3 次熔断；摘要为空重试；prompt-too-long 时丢弃更旧轮次重试；**rapid-refill 熔断**：压缩后不到 3 个工具轮又满、连续 3 次则报错终止（`turn-loop-state.ts:26-27,197-210`）。
- 坑：预留固定 21K + 摘要封顶 20K → 大窗口模型到 96 万才压缩、摘要被截断；模型常先说一句再调工具，接受这句话会用一句话替换整段历史 → 带工具调用的回复必须含 `<summary>`。重复循环检测阈值（压缩比 0.08 等）是在 GLM-5.x 上调定的。

### 2.6 system-reminder 机制
- 一张描述符表管理全部提醒（`C/system-reminder/source.ts:18-64,71-78`）：32 个持久化 source + 10 个每请求 source，各声明 channel / lifecycle / isMeta / 是否给 provider。
- 只在「带新输入的请求前」收集一次；重发同一份输入的请求（Stop hook 续跑、流重试、降级、续写）不收集。
- 持久化 raw notice，不预包 `<system-reminder>`；投影成 system 还是 user 由请求时按 provider 决定；嵌套标签会被转义。
- 提醒种类：todo 节奏、静默提醒（60 秒没有面向用户的输出）、token 预算倒数、plan 模式与退出、git 快照与环境、skill/agent 列表增量。
- **决策从历史推导，不靠内存标记**（`turn-loop.ts:334-335`：只看内存标记时冷恢复后标记丢失，计划模式退出提醒不会发出）；公告按类型对历史去重、只追加，前缀稳定。

### 2.7 子代理与后台任务
- `Agent({run_in_background:true})` 立即返回 `async_launched`；child 是独立 session + 独立 runtime，不绑定父 turn 的取消信号。
- 回传不塞回原 tool call：终态发 `<task-notification>`（task-id、status、summary、result、usage，单条上限 120K 字符）进父命令队列；父空闲时开一轮，忙时回合内插入。parked 状态：首轮返回后不结束，仍有后台工作时 parked。
- 执行结果与资源回收分离（`close` 的 promise 登记在 agentId 名下）；崩溃对账：新进程 registry 为空，后台启动的 agent 一律视为遗留，给模型发中断提醒；进程退出后内存任务必须诚实标 `lost`。
- 无进展提醒只报告不杀：15 分钟首发，之后翻倍，上限 4 小时。

### 2.8 session fork
- 「纯同步规划，单事务提交」：先构建 bundle，再 `commitForkBundle`，child/消息/part/verifier/模型选型/执行状态/prompt 快照一次落地（`C/runtime/session-fork-commit/module.ts:129,134-158`）；一次性预分配完整 id 重映射表，`strictLocalReferences` 下任何引用落在子转录之外直接抛错。
- fork 点是稳定落盘边界（进行中只保留已提交的用户输入）；快照与消息同事务 → 子会话首个请求能复用父会话的前缀缓存；fork 不继承运行态。

### 2.9 off-peak（本地闲时队列的对应物）
- 排队在服务端；完成条件（无主轮、无后台工作、无未消费通知、无待处理输入、无换票等待）**全部由事实推导，不靠计时器**；用户消息被接纳即「接管」；派发失败分 transient（30 秒起、15 分钟封顶退避）与 permanent（直接 failed）。

### 2.10 对本项目的落地设想
- `TurnPhase` 枚举 + 纯函数 `can_transition`；单槽 `active_turn` 持久化；启动时 `repair_incomplete()` 给无结果的 tool_call 补中断文字（本项目已有 crash_tail，可对照补齐「合成结果闭合」）。
- `admit(input, attachments, delivery) -> started|steered|queued|rejected` 同步完成；`PendingInput{id, delivery, branch_generation}`；SSE 推 `turn.steer.*` 事件。
- 工具声明 `concurrent_safe / read_only / side_effect_scope`；`settle(results)` 先同步写历史再落盘；为 Read/Grep 做 `on_tool_call_closed` 提前执行。
- 两级压缩：`microcompact()` 纯函数在前、`compact()` 摘要在后；加 rapid-refill 熔断；摘要提示词要求带 `<summary>`。
- `REMINDERS: dict[source, Descriptor]` 单一事实表；每条提醒先写库再进内存。
- 后台任务表存 SQLite，启动时把 running 行标 `lost` 并生成提醒；通知去重键 `(branch_generation, task_id)`。
- `fork(session_id, before_entry_seq)`：一个 SQLite 事务内 `INSERT … SELECT` + id 重映射。

---

## 3. orca / Wegent / agent-hud-open / dsh-plugins / ai-agent-book（广度扫描）

### 3.1 许可证速查
| 项目 | 许可证 | 能否直接搬 |
|---|---|---|
| orca | MIT（© Lovecast Inc.） | 可，保留版权与许可声明 |
| Wegent | Apache-2.0（© Weibo） | 可 |
| agent-hud-open | Apache-2.0 | 可 |
| dsh-plugins | 无 LICENSE，`private: true` | 疑为用户自己的本地插件，不当第三方代码引用 |
| ai-agent-book | Apache-2.0（© Bojie Li） | 可 |

### 3.2 orca（「Next-gen IDE for parallel agentic development」，Electron）
- UI 栈：React 19 + Tailwind v4 + shadcn `new-york-v4`（Radix，baseColor neutral）+ zustand + `@tanstack/react-virtual` + lucide-react + tw-animate-css + sonner + cmdk + `@floating-ui/dom` + `@pierre/diffs` + TipTap 3 + react-markdown/shiki/katex。
- 审美：**单色、安静**——中性灰承担全部界面，颜色只留给状态（`docs/STYLEGUIDE.md:5`）；字体 Geist，正文 14 / 侧栏 13 / 子文本 12 / 元信息 11；圆角只有一个源，海拔只有三级；状态色很少（working 黄、question 橙、unread 蓝）。流式文字用 `color` 过渡 + `@starting-style` 淡入，刻意不用 opacity（每个词一个合成层吃显存）。
- **派生色板**（最值得偷）：只定义一对画布/前景 + 十几个百分比，`color-mix` 派生正文/强/弱/提示/用户气泡/代码块/输入框/选区；暗色只改比例（`src/renderer/src/assets/main.css:340-362, 1141-1268`）：
  ```css
  --background: #fff; --foreground: #0a0a0a; --chat-content-max-width: 46rem;
  --chat-canvas-mix: 0%; --chat-foreground-mix: 88%; --chat-strong-mix: 98%;
  --chat-faint-mix: 100%; --chat-user-mix: 4%; --chat-user-border-mix: 7%; --chat-code-mix: 2%;
  --chat-foreground: color-mix(in srgb, var(--chat-source-foreground) var(--chat-foreground-mix), var(--chat-canvas));
  --chat-user-surface: color-mix(in srgb, var(--chat-source-foreground) var(--chat-user-mix), var(--chat-canvas));
  ```
  字号阶梯是比例，随「文字大小」设置整体缩放：`--text-sm: var(--chat-font-size, 0.875rem); --spacing: calc(var(--chat-ui-size) / 3.5)`。
- **聊天组件语法**（`src/renderer/src/components/native-chat/`）：用户气泡 `max-w-[80%] rounded-xl border px-3.5 py-2.5`；助手消息无气泡、动作区悬停才显形；思考行是全宽可折叠按钮「Thought for {{duration}}」，展开体限高 `max-h-80` 单独滚动；工具行高 `min-h-6.5`、图标槽固定 `size-3.5`、输出懒挂载；运行头进行中时对最新一句 `animate-pulse`，结束后变灰打勾，默认折叠 `line-clamp-2`；状态行 `tabular-nums` 显示「Worked for…」。
- **工具调用即句子**：动词表 + 阶段选择，把调用渲染成「Reading src/a.py」而不是 `tool_use(id=…)`（`src/shared/native-chat/tools/native-chat-tool-line-label.ts:22-76`）。
- 回执式契约：提示词投递四态 `journaled / handed-to-terminal / not-delivered / unconfirmed`，「少报会重发，多报会丢」。
- 并行会话呈现：crew 快照（managedBy / managing / talkingWith），worker 状态 working/completed/failed/stopped/unverifiable，「失联不等于退出」；worker chip 叠在 transcript 末尾，审批栈叠在输入框上方。
- **可直接搬的 UI 资产**（仅 CSS，无构建依赖）：`main.css` 的 token 与派生段；`native-chat/appearance/native-chat-appearance.css`（比例字号/阅读宽度/容器查询/滚动渐隐）；`native-chat/markdown/native-chat-markdown.css`（112 行：标题 1.2857/1.1428/1.0714em、表格 0.9285em、行内代码、词淡入）；`src/shared/styles/scrollbar-sleek.css`（76 行）。
- 不该学：button.tsx 约 50 个 variant；6233 行单一 CSS 文件。
- 架构棘轮：`config/scripts/static-analysis/ratchet-baseline/ratchet-baseline.mjs`（288 行零依赖）——条目型（只许收缩的集合）与计数型（逐文件计数只许下降）两种棘轮；普通运行时新增和过期都判失败，`--prune` 只删不加；可翻成约 150 行标准库 Python。

### 3.3 Wegent（Weibo 开源，「AI 原生操作系统」，Rust 约 90 crate）
- **知识即工具，不塞上下文**：用户选源后只渲染一段稳定提示词（`<selected_knowledge_sources>` 列来源元数据 + `<selected_knowledge_guidance>` 写证据纪律，`backend-rs/execution-knowledge/src/knowledge_prompt.rs:47-89`）；检索靠 MCP 工具（search/list_knowledge_bases/list_documents/read_document_content），search 带结构化 `search_hints`。
- 钩子事件契约带 `schema_version / event_id / sequence`；执行契约极简：`AgentEngine`、`EventSink` 两个 trait + 五态 `ExecutionOutcome`。
- 前端聊天纯逻辑抽在 `packages/chat-core`（message-blocks、conversation-queue）供 Web 与桌面共用。

### 3.4 agent-hud-open（Rust + Tauri，跟随 27 个 agent 的 HUD）
- agent 只描述、引擎来执行：每个客户端一份描述符，行为全是可选段（sources/transcript/account/hooks/requests/replies）。
- 变化即事件（LogGrew/HookFact/RequestOpened…），每 3 秒只 stat 不读；单一状态机 running/waiting/idle/unverified，静默 2 分钟降级、30 分钟放弃。
- 用量辉光阈值：绿 <70%、黄 70% 起、红 90% 起；成本标「≈」并声明「不是账单」。
- 各 agent 本地状态文件位置（Claude `~/.claude/projects/*.jsonl` + `sessions/<pid>.json`；Codex `~/.codex/sessions/rollout-*.jsonl`；OpenCode SQLite；Pi `~/.pi/agent/sessions`）——本项目若想被 HUD 类工具观测，可提供同类 JSONL 导出。

### 3.5 dsh-plugins / ai-agent-book
- skill-pin-dock：输入框下方一排常用技能，点击只把 `/技能名` 放进草稿不发送，右键取消固定，按工作目录共享，最多 8 个。
- ai-agent-book：纯 Python coding agent（16 工具注册表 `chapter5/coding-agent/tool_registry.py`；纯 Python 正则 grep 338 行、持久 shell 会话 433 行可直接搬）；系统提示里的自我提醒（各工具调用次数达 3 次就提示换思路）；上下文压缩六策略实测，`context_aware_summary` 最省（40,157 token / 7 轮无溢出）；轨迹校验器 340 行。

### 3.6 对本项目的启示
- 前端：重写 token 层为派生色板（`:root` 与 `.dark` 各一份，暗色只改比例，`color-mix` 原生支持无需构建）；字号阶梯由一个变量派生；正文最大宽 46rem；消息区照 orca 组件语法；Markdown 抄 `native-chat-markdown.css`；动效只留流式词淡入 + 运行头脉冲。
- `style.css` 现状：`:root` 仅在 7–81 行，块外 **119 处硬编码色值、暗色规则 0 条**。
- 多 agent 可观测的最小模型：每会话一行状态（id/agent/title/state/activity/progressNote/pendingQuestion/summary≤280），后端只推增量，前端有变化才重绘；worker chip 叠在消息区末尾，待审批卡叠在输入框上方。
- 知识接入采用「来源清单 + 证据纪律 + 检索工具化」而非切片塞上下文。

---

## 4. deepseek-harness · 工具与能力面 / 安全 / 钩子 / 子代理 / 工作流 / 插件

**许可证**：dsh 根许可证 **MIT**（`LICENSE:1`，Copyright 2026 DeepSeek），vendor 的 cordis 也是 MIT——可直接搬代码/文本；随包依赖（ripgrep 二进制、node-pty 等）各自许可证另核。仓库处于开发者预览。

### 4.1 工具契约
- `ToolDefinition`：模型可见 `name/description/parameters` + 宿主侧 `output{schema, render}`、`execute`、`timeoutMs`、`isConcurrencySafe`、`presentCall/presentResult`；宿主字段不进模型请求（`docs/subsystems/tools.zh.md:11`）。
- `execute` 只返回规范 JSON，`output.render` 再投影成模型可见文本；参数不合法抛 `INVALID_ARGS`，返回值不合法抛 `INVALID_TOOL_OUTPUT`。
- 流水线：`tools/pre-execute` → 单调 guard → `tools/execute` 环绕 → 函数体 → `tools/post-execute` → `finalizeContent` → `tools/result`（`docs/tool-execution-pipeline.zh.md:8`）。
  - 前置决策 `allow | deny | cancel | ask`；guard **只能拒绝、没有 allow**（监听器顺序不能把拒绝翻回允许）。
  - 后置决策 `accept（可替换 content 或 value）| block（转 isError 并带纠正反馈）`，都可附 `additionalContexts`。
  - 参数在 pre-execute 不可改写（`tool/call` 已落日志）；校验失败与未知工具都变成 isError 结果、轮次继续。
- 描述文本范本：`bash`（`packages/shell/tool-bash/src/index.ts:90-99`）`Execute a bash command (bash -c) and return its stdout/stderr. Each call runs in a fresh shell; pass workdir instead of using cd. … Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. … An unset variable expands to an empty string, so guard variables in such paths with ${VAR:?}`；`read_image`：大图自动缩小，不要为了看图去装图片库；`ask_user_question`：`selected` 为空且无 `custom` = 用户跳过，不带该回答继续、不要再次提问、不视为许可。
- 过大结果：spill（超 `maxInlineTokens` 替换为首尾内容 + spill 地址，保存失败则保留原结果）；`read` 默认 2000 行 / 50KiB / 单行 2000 字符，页脚 `Use offset=N to continue.`；`glob` ≤100 条抽样、`grep` ≤250 条，超出报完整列表保存位置。
- 坑：Landlock 信息性行被当成 runner 失败、ripgrep 无匹配的退出码 1 被误报 `SANDBOX_UNAVAILABLE`（postmortem 0004）。

### 4.2 shell（做得好不好的关键）
- 默认 `bash` 每次调用都是新的 `bash -c`，cwd 靠 `workdir` 参数；持久 shell 是**另一个工具**。三层：`tool-bash` → `ctx.shell` → `ctx.subprocess`（进程组、收集器、spill、凭据清洗）。
- 默认：超时 120s、上限 600s、每流内存 64,000 字节、spill 64MiB、宽限 3s。环境覆盖 `NO_COLOR=1`、`TERM=dumb`、`PAGER=cat`；父环境按 `/KEY|PASSWORD|SECRET|TOKEN/i` 清洗。
- 结果字段**正交**：`exitCode / signal / timedOut / aborted` 各自独立（命令捕获 SIGTERM 后退出码为 0 也会报超时）；非零退出不是错误。
- **前台命令 = 一个被等待的 job**：等待超时就地转后台，返回 `[still running after Nms; moved to background job <id>]`，之后 `job_output` 从同一游标续读。
- 终止阶梯：先 SIGTERM 给脱离的进程组，宽限期后 SIGKILL（Linux 可用 systemd scope，Windows Job Object）。
- 坑：持久 shell 超时杀不掉单个子进程只能整个重置；回显/历史扩展/PS2 污染输出；模型会忘记 cwd 与 REPL 状态；官方明确拒绝「给 bash 加持久模式」。

### 4.3 fs / PTC / LSP
- fs seam 给每个路径返回新鲜度令牌 `FsVersion`；写守卫 `createIfAbsent | replaceIfVersion`；`editText` 在变更锁内完成匹配、陈旧检查与原子替换。「先读后编辑」是可选插件（base 组合禁用）。`edit` 默认唯一匹配且要求 `old_string ≠ new_string`。`grep`/`glob` 直接 spawn ripgrep 不经 shell。
- PTC（Programmatic Tool Calling，源自 Cloudflare Code Mode）：模型针对生成的 SDK 写程序，`await tools.name(args)` 调工具，只有 print/return 的内容回到上下文。代价：SDK 提示词体量与原 schema 相当（「不做无条件节省的声明」）、审批等待计入时间预算、绑定值可能耗尽内存、「日常的单次调用作为原生调用已经是最优的」→ opt-in。
- LSP 收敛成一个 `lsp` 工具（`goToDefinition / findReferences / goToImplementation / hover`），每次 `didOpen → 请求 → didClose`。坑：harness 被 SIGKILL 后语言服务器成孤儿。

### 4.4 安全：三个独立旋钮（沙箱 × 审批 × guard）
- 权限预设捆绑沙箱模式与审批策略：`read-only + ask`、`workspace-write + ask`（默认）、`danger-full-access + never`。
- 审批结果是封闭联合 `allowed-once | rejected | cancelled | unavailable`，除 `allowed-once` 一律拒绝；每次请求落 `approval/asked` 与 `approval/decided` 审计对；请求不带工具参数只带 `callId`。
- 沙箱只管文件效果不管网络：Linux `bwrap` → Landlock、macOS Seatbelt、Windows ACL 受限令牌；**没有可用 runner 就报 `SANDBOX_UNAVAILABLE`，不会无约束运行**；强制完整度报告 `full | partial`。
- 提权 = 模型可用的参数 `sandbox_permissions` + `justification`，必须经审批；被拒时输出带 `[sandbox: file access denied under <mode> mode]` 并告诉模型不要换方式重试。
- guard 只管循环卫生：重复相同调用在第 3、5、8 次时提醒（纯建议不阻断）；工具级超时策略。
- hooks：原生 waterfall 插件 + 外部命令钩子桥（兼容 Claude Code `hooks.json` 与 Codex：`SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop / SubagentStart/Stop`）；`PostToolUse` 阻断转为带反馈的 isError；`updatedInput` 只解析不生效。
- 向用户提问是服务化的：`ask_user_question` 函数体只 `await ctx.userQuestions.ask({...signal})`；`timed` 模式超时返回 `{pending: true, callId}`，迟到的回答变成一条新的 user 消息；工具自己不挂起循环，只是 await 一个 Promise。
- SAFETY.zh.md 官方声明未经安全审计；Seatbelt 依赖已弃用的 `sandbox-exec`。

### 4.5 子代理 + team
- 统一入口 `startActivation`：进程内 `spawn`（全新上下文）/ `fork`（继承父日志中已完成轮次的前缀）；外部后端 ACP、DSH SDK、Codex、Claude Code 一次性执行。
- 容量：每棵树 `maxActiveSubagents` 默认 8，耗尽即拒绝 `ACTIVATION_LIMIT_REACHED` **不排队**（避免父代理等自己占的名额）；`maxDepth` 默认 1；不支持的选项报 `UNSUPPORTED_CAPABILITY` 不静默降级。
- `subagent` 工具立即返回子代理名；运行时自动递送完成通知；配套 `list_agents / send_message / wait_agent / interrupt_agent`；子会话持久可续聊，支持 `outputSchema`。
- team = 共享任务板（任务 DAG 存根会话，`revision` 为 CAS 值，`blockedBy` 无环）；任务变更不唤醒任何 agent。
- 坑：工具可见性不等于授权（`toolFilter` 不是安全边界）；冷恢复不继承 `outputSchema`。

### 4.6 jobs / workflow / schedule
- jobs 注册表：每个 job 一个有界输出环（运行中 256KiB，结算后 16KiB），每 owner 最多 10 个；模型用消耗式游标读、观察者按绝对偏移读；结算 `completed | killed | failed` 后 `agent.inject()` 发完成通知。**轮次结束不代表后台任务都停了**。
- workflow = 模型写的 JS 编排脚本，在 PTC 沙箱跑，纯内存不可恢复；`ralph` = 每轮换全新子代理的循环。
- schedule：宿主级持久任务，`after / at / every / daily / weekly / cron / rrule`；停机后只追赶最新一次；回执只确认收件箱已写入。

### 4.7 skill / MCP / ACP / 远程
- skill 提供方注册表，按 rank 决定同名优先级（项目 `.dsh/skills`(100) → `.agents/skills`(200) → 自定义 → 用户 → bundled(600)）；两级披露：目录作为 `<system-reminder>` 注入（只含 name 与 description，上限 500 字符），`skill({name})` 才加载正文；目录变化时发替换目录；注册表不缓存正文。
- MCP：每服务器一个连接插件，工具适配成普通工具走完整流水线，公开名带服务器前缀；不支持 prompts/elicitation/tasks/订阅。
- ACP（Agent Client Protocol，stdio JSON-RPC）：面向编辑器/CLI 驱动 agent——对网页自用 agent 价值低。ssh 的可借鉴抽象：「文件系统与进程共享同一个执行世界」。

### 4.8 Cordis 插件机制 → 单机最小等价物（约 80 行）
- 插件三形态（函数 / 带 `apply` 的对象 / `Service` 子类）；`inject` 声明依赖，缺服务时 PENDING；加载顺序由依赖决定；fiber 状态机 `PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED`；所有注册都是可逆 effect；依赖在加载后持续跟踪（提供方卸载，消费方随之卸载）。
- 最小等价：`Plugin` 协议（`name`、`requires`、`apply(ctx)`）+ `Registry`（`services` 字典、`register_tool(def, owner)`、`activate()/deactivate()`）+ `plugins doctor` 列出 pending 插件。不做 HMR、isolate、YAML 树。

### 4.9 过度设计清单（对单机自用 agent 是纯负担）
完整 Cordis 插件树/HMR/profile-bundle-patch 分层；typert/gateway/remote-access/各 controller；ACP；ssh 运行时/e2b/Windows ACL/pwsh；PTC 运行时；持久 PTY + 6 个 terminal 工具；team 任务 DAG/workflow 引擎/ralph/goal；session-query 系列；plugin market/manager；live share/OTel/i18n。

### 4.10 对本项目的落地设想（按优先级）
1. shell：超时转后台 + job 游标、尾部保留 + spill、`{exit_code, signal, timed_out, aborted, stdout{text,truncated,spill_path}}` 正交字段、`Popen(start_new_session=True)` + `os.killpg` + SIGTERM→3s→SIGKILL、环境覆盖与凭据清洗。
2. 类型化前/后置工具钩子 + 封闭审批枚举 `allowed-once|rejected|cancelled|unavailable`；规则层（allow/deny/ask）→ 单调 guard → ApprovalService；`ask_user_question` 复用同一服务。
3. JobRegistry（字典 + 环形 deque + threading.Event），供 run_bash 后台/子代理/浏览器长任务共用，配 `job_output/job_list/job_kill`。
4. 子代理：`max_active=4`、`max_depth=1`、`output_schema`、立即返回名字 + `wait_agent(timeout_ms)` + `list_agents`。
5. 文件版本令牌：`read_file` 返回 `version`（mtime+size），写/改可选校验。
6. `lsp` 单工具（4 操作）。
7. MCP stdio 客户端（`mcp__<server>__<tool>`，超时后走同一权限闸门）。
8. 最小插件注册表。
9. macOS 上为 run_bash 加可选 `sandbox-exec` 文件写限制；Docker 作为第二执行器（只需实现 `resolve/execute`）。
10. 重复调用提醒（3/5/8 次）；skill 加 `.agents/skills` 兼容根与 rank。

---

## 5. dsh · 平台层（存储 / 传输 / Web 客户端 / 聊天 UX / 设计系统 / 评测）

**许可证**：MIT（apps 与 `packages/client/` 70 个包全为 MIT）——令牌、图标、CSS 可直接搬，保留版权声明即可。品牌资产（FishLogo、鲸鱼动图）不搬。

### 5.1 会话存储：只追加事件日志 + 派生投影
- `Session` 是类型化 `SessionEvent` 的只追加日志，是唯一事实源；模型可见历史由日志派生、从不单独存储。事件 `{type, seq, time, data, ignorable?}`，`seq = log.length` 连续；不认识的事件类型若未标 `ignorable` 必须拒绝重建。消息面事件必须带 `surfaceOp: 'append' | {op:'replace', startSeq, endSeq}`——**压缩靠 replace 遮蔽旧节点，日志本身不改写**。
- 出厂后端是每会话一个 JSONL（批写 zstd 帧）；SQLite 只做 FTS5 搜索索引与非会话 KV。每进程单写者 + `flock`；`flush` 是唯一持久化屏障；检查点策略在三处强制刷盘（模型请求前、顶层工具体执行前、每个 `agent/pre-step`），失败即拒绝执行。
- 崩溃恢复：不截断中断回合，只丢弃未确认的撕裂尾，由恢复方追加 `interruptedTurnClosers`（缺失的工具错误结果、`step/end`、`turn/end{interrupted}`）；未拿到结果的调用记 `TOOL_OUTCOME_UNKNOWN`，提示模型只重试只读或幂等操作。没有「续跑半个回合」。
- 查询（session-query）：按 id/cwd/时间/父会话过滤；全文搜索游标绑定语料 generation，过期报 `STALE_CURSOR`。分支：`fork(source, boundary?)` 深拷贝前缀成独立新会话，边界落在开放回合内会被拒绝。
- 落地设想：`events(session_id, seq, type, time, data)` 主键 `(session_id, seq)`；回退编辑不 `DELETE` 而追加 `truncate` 标记事件；todo/标题/统计做成投影表。

### 5.2 事件传输
- 三分法：**Commands**（一元调用：prompt/cancel/updateQueue/rename/create/fork/selectModel）、**Cold reads**（只读持久化不激活 Agent）、**Live control transport**（流式 follow/control/events）。
- follow 协议：**先订阅再读快照**（不丢事件）；首帧 `snapshot{header, cursor, records, hasMore, projections, assistantStream}`；服务端 `nextExpectedSeq` 去重并检测跳号。
- 客户端断线续传：逐条去重、部分重叠报错、缺口触发 `page(throughSeq)` 修复；重试上限 500ms→1s→2s→4s→8s→10s，抖动 50%–100%。分页下限 50 条消息且跨 2 个 `turn/start`，上限 500。
- 背压：Host 端无界 Deque，无每订阅者流控；保护在物理层（2 秒 Ping、两周期无活动断开）；上行 256KB inbox。客户端结构更新走 microtask、流式块按 rAF 合并。

### 5.3 Web 客户端架构
- React 18 + Vite 6 + Cordis 插件 + 类型化 Slot 组合 + CSS Modules + clsx，**明令不用 Tailwind 或组件库**。状态：自研 React-free 快照 store（`defineStore/createSnapshotStore`），无 Redux/Zustand。
- 分层单向：Host 状态 → 传输 → 客户端模型 → UI 适配 → Conversation 呈现 → Slots → React。红线：业务数据只在对象层不进 store（store 只放选择/草稿/面板宽度）；呈现组件只收派生 props。
- 约 70 个 `ui-*` 包，每个是 Cordis 插件，通过 Slot 拼装；包之间禁止运行时互相 import。业务功能注册 `ConversationNodeDefinition`（`match(event)` + `update` 把 Match 折进 State，可按 seq 确定性重放）。
- **流式 Markdown 增量解析**：除尾部两个块外全部冻结为缓存元素，每个 chunk 只重解析尾部；未闭合代码围栏按已完成行推进并从保存的语法状态续高亮；超 1000 个 UTF-16 单元的长行不着色。动效：运行中的行用 `TextShimmer` 扫光；`AnimatedRows` 200ms 滑动、100ms 淡入淡出。
- 长会话：**聊天正文不虚拟化**（transcript fully mounted），靠整回合折叠 + 进程分组折叠 + 展开组高度上限 + 输出卡默认 16 行折叠控制 DOM；虚拟化只用在回合导航轨与 Trajectory 表。滚动所有权：跟随时关闭 scroll anchoring；「加载更早」用语义锚点补偿。

### 5.4 聊天 UX 清单（每项附「为什么好用」）
- **输入区**：引用是原子 chip、斜杠命令是行首原子 chip（引用不会被半个字符改坏）；回车发送、Shift+Enter 换行；草稿跨会话与刷新保留；附件加入即后台 FIFO 上传（并发 2）、Send 等回执；拖入/粘贴文件夹变成 `@path` chip；`/` 与 `@` 弹分组菜单、Tab 选定、命令永不静默降级为普通 prompt；模型选择器窄宽度下自动缩为图标；触屏输入字号 ≥16px 防 iOS 缩放。
- **渲染**：用户气泡淡蓝底 R20、`10px 16px`；GFM + KaTeX、丢弃原始 HTML、链接白名单；文件链接支持 `#L24-L30`；diff 按行比较，终端输出解析 ANSI；工具行一行一调用（图标/标题/参数摘要），嵌套子调用成树，每种工具注册专属视图；**diff 卡折叠前保留 9 行，悬停时 +N 绿 −N 红**；非零退出码显示带红点的中性胶囊；回合结束有「改动文件」卡。
- **Reasoning 折叠**：24px 折叠行，只显示首行摘要；流式中摘要取「最近完成的段落首行」，尾部渐变 mask 表示进行中——思考不抢视线但始终告诉你它在想什么。
- **进程分组**：可见性由外到内 整回合 → 进程组 → 单行，内层不能越过关闭的外层；组标题用类别计数（`read=1, commands=1`）；四档 Work details（Compact/Standard/Detailed/Verbose）；回复永远不被折叠。
- **权限请求**：审批卡接管 composer——Enter 允许一次，Esc 拒绝，「Always allow」是高亮主按钮但必须显式点击（键盘零摩擦且不误授永久权限）。
- **队列与打断**：QueueDock 每行可 Edit/Remove/Steer；忙碌时回车按设置走 Queue 或 Steer；Send 与 Stop 共用一个座位；连按两次 Esc 停止当前回合且保留队列；本地回显立即出现、权威记录到达后原子替换。
- **错误**：对限流/超时空输入框出现「Continue generating」；崩溃中断显示「进程在回合中退出」；ConnectionIndicator 显示断线/重试/已恢复。
- **上下文用量**：composer 下方环形图 + 百分比，点开看分解；回合用量行只在记账完整时出现；统计 compact/detailed 两档。
- **会话列表**：按 Workspace 分组，可折叠为 56px 轨道；归档、置顶；New Session 悬停显示将绑定的工作区；搜索走 FTS5。
- 其他：Todo dock 悬浮在 composer 上方；计划在右侧栏审阅；后台任务在头部一个控件（跳动时长 + 可展开输出）；子代理树显示活动/token/时长；提问卡有倒计时聚焦即暂停；右侧回合导航轨；选中文字弹引用操作；消息可点赞点踩。

### 5.5 视觉设计系统（可直接搬：`packages/client/ui-theme/src/styles/` 9 个 CSS 文件 959 行）
```css
--dsh-font-family-text-default: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif;
--dsw-font-family-code-default: 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei';
--ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1);  --ds-transition-duration: 0.2s;  /* fast 0.1s, slow 0.3s */
--dsw-radius-xs: 4px; --dsw-radius-sm: 8px; --dsw-radius-md: 12px; --dsw-radius-lg: 16px; --dsw-radius-xl: 20px; --dsw-radius-panel: 28px;
--dsw-alias-bg-base: rgb(255,255,255) → rgb(21,21,23);          /* 亮 → 暗 */
--dsw-alias-bg-layer-1: rgb(255,255,255) → rgb(35,35,36);
--dsw-alias-label-primary: rgb(15,17,21) → rgb(249,250,251);
--dsw-alias-label-secondary: rgb(97,102,107) → rgb(207,211,214);
--dsw-alias-label-tertiary: rgb(129,133,140) → rgb(173,178,184);
--dsw-alias-border-l2: rgba(0,0,0,.1) → rgba(255,255,255,.12);
--dsw-alias-interactive-bg-hover: rgba(38,49,72,.06) → rgba(255,255,255,.08);
--dsw-alias-link: rgb(65,118,230) → rgb(122,170,255);
--dsw-alias-markdown-code-block: rgb(249,250,251) → rgb(27,27,28);
--dsw-specific-bubble: rgb(237,243,254) → rgb(44,44,46);
--dsw-specific-sidebar-fill: rgb(249,250,251) → rgb(27,27,28);
--dsw-menu-surface-fill: rgba(252,253,254,.7) → rgba(48,49,54,.64);
--dsw-menu-backdrop-filter: blur(40px) saturate(150%);
--dsw-elevation-stroke: 0 0 0 0.5px var(--dsw-elevation-stroke-color);
--dsw-elevation-soft: var(--dsw-elevation-stroke), 0 4px 16px 0 rgba(0,0,0,.03), 0 0 24px 0 rgba(0,0,0,.03);
/* 字号阶：24/32 600 · 20/28 500 · 16/24 · 14/22 · 13/20 · 12/18 · 11/14 */
```
- 规则：近单色的偏蓝中性灰 + 一个 DeepSeek 蓝点缀；**主按钮是近黑而不是蓝**，蓝只用于链接、info 与焦点环。圆角按组件高度分六档（H<20 R4；20–28 R8；32–40 R12；气泡/卡片 R20；composer/对话框 R28；菜单外 R16 内 R12；嵌套圆角 = 外圆角 − 内缩）。全局 `corner-shape: superellipse(1.5)`。平面分隔线统一 **0.5px 发丝线**；浮层 `border: 0`，描边画在 `box-shadow` 第一层再叠两层极淡柔光；菜单半透明 + 40px 模糊；模态遮罩不模糊。图标自有 SVG 雪碧图（Regular 笔画 1、Medium 1.3，16 单位视框）。动效 0.1/0.2/0.3s + `TextShimmer` 1.5s `steps(48)` 延迟 .3s；悬停样式一律包在 `@media (hover: hover)`；滚动条 5px 指针不在时透明；2px 焦点环仅键盘导航时显示。
- 精致感六来源：四级文字灰阶严格分层（次级信息一律 13px）；0.5px 发丝线 + 几乎看不见的柔光，层次靠光不靠框；大圆角 + superellipse；半透明模糊菜单；全局只有一个强调色；图标笔画与字号联动缩放。
- 可复用资产：`packages/client/ui-primitives/src/`（约 120 个纯 React 原子：Button/Switch/SegmentedControl/Menu/Tooltip/Modal/Toast/DisclosureRow/TextShimmer/AnimatedRows/StateDot/HoverCard/UserMessageBubble/CodeBlock/DiffBlock/TerminalBlock/JsonTree/MarkdownText——CSS Modules 与 SVG 可搬）、`ui-theme/src/styles/`（令牌表）、`docs/web-styling.md`、`docs/ui-radius.md`、`docs/ui-design-review-cases.md`。
- ZCode 的设计系统（`ZCode/DESIGN.md`）同向：「calm, dense, operational rather than decorative」；`text-ui-*` 字号阶由 `--ui-font-size`（默认 14）派生：xl +4 / lg +2 / base / caption −1 / sm −2 / xs −4；Markdown h1 xl、h2 lg、h3–h6 base 以字重区分；4px 间距网格；圆角按嵌套层级 xl → lg → md → sm（对话框 2xl、菜单 lg、菜单项 md、主输入壳 2xl、胶囊才用 full）；图标默认 16px；控制高 24/28/32/36；海拔只有 Base（无阴影，靠底色对比）/ Surface（细边）/ Overlay（shadow-md）/ Attention（shadow-lg）四层；动效「fast and low-drama」；品牌色稀疏；「When in doubt, prefer quieter UI and stronger information hierarchy」。

### 5.6 可观测与评测
- 没有模型质量评测；`benchmarks/` 是**性能预算门禁**（长会话用例：240 回合会话要求打开 900ms、最慢分页 700ms，1.25 倍余量）。
- 质量三层：逐文件 100% 覆盖率门禁；录制会话 JSONL + `workspace.expected/` 整树比对快照；浏览器快照（Chromium + WebKit）。原则：「验证世界，不信自述」「测真实入口」，任何模型可见或人可见的改动都必须带一个录制会话场景。
- test-support：`llm-replay`（从录制 JSONL 回放模型流，`replay.override.json` 模拟失败/挂起/取消）、`llm-mock-server`（可脚本化故障：reset/stall/畸形 chunk/限流/5xx）、`agent-loop-testkit`、`tool-testkit`、jsdom `client-runtime`。
- CI 五类 job（static/coverage/lint+重复代码/benchmarks/snapshots）；doc-sync 门禁校验类型等价、配置目录、翻译配对。
- 可直接提升本项目质量的六件事：①录制会话回放快照（golden JSONL + 文件系统整树断言）；②可脚本化假模型服务器专测 SSE 断流/畸形块/429/529/慢响应下的 resync 与重试；③行为测试断言 SQLite 与文件系统终态而非 agent 自述；④三个性能预算（打开 240 回合会话、加载最旧一页、流式首字可见）；⑤Playwright 截图视觉回归（正好保护前端重做）；⑥重复代码检测 + 文档/配置新鲜度校验。
- 会话内终端：值得做但排在视觉重做之后（每会话一个终端、输出快照恢复、独立于 agent 工具权限）。
- 安全底线（若哪天绑局域网）：浏览器令牌换签名 cookie + Host/Origin 校验防 DNS rebinding。凭据查找顺序：存储文件 > 启动环境 > 项目 `.env` > 家目录 `.env`。

---

## 6. dsh · agent 生命周期与上下文工程（源码二读，新发现）

> 既有 `docs/dsh-architecture-report.md` 读的是 v0.2.0-rc.2 的 asar 产物，已覆盖：Cordis Fiber 与 YAML 插件树、append-only 日志与 surfaceOp、torn-tail/fsync/checkpoint-policy、工具调度有序屏障、isError 信封、crash-tail 合成结果、审批 fail-closed、压缩切点配平与 pruner、output-retention 与 spill。本节只记**新增**。

### 6.1 生命周期
- 进程内 Phase 只有 `idle | maintenance | running`；step = 一次模型请求 + 它调用的工具；turn = 0..n 个 step。主循环（`packages/core/agent-loop/src/agent.ts:327-433`）：写 `turn/start` → 每轮 preStep（认领输入、解析工具、装配提示词、过 `agent/pre-step`，被 reject 则回合 `blocked` 结束）→ `step/start`/执行/`step/end` → 回合该结束且队列空时先跑 `agent/turn-stopping` 再判一次队列 → `turn/end{reason}`；队列里还有东西就换新 AbortController 再开一回合。
- `TurnEndReason` 七种：completed、aborted(cause)、blocked、error、**max-tokens（粘性）**、interrupted 与 forked（只在恢复/分叉时合成）。
- 一次模型尝试的落盘：成功写 `assistant/message`（内嵌紧凑定时流与 usage）；失败/重试/取消写 `assistant/attempt`，**不进模型历史**。
- 崩溃恢复职责切分（`agent-loop/src/index.ts:797-799`）：`Semantic crash repair is the agent layer's job: persistence hands back the physically valid log; an interrupted final turn receives synthetic closers (missing tool errors, step/end, turn/end) that are appended through the same handle as an ordinary batch.`
- 必须可重建：seq 连续且全是 JSON；每个 step 内 tool-call 与 result 配平；inbox 由 `agent/inbox/spliced` 折叠。明确不重建：goal 的 armed 标志（任何 session-start 边沿都 disarm）；plan 模式的 pending 选择。

### 6.2 输入路由：双队列 inbox
- `next-turn` 与 `next-step` 双队列；三入口：`followup`（进 next-turn 并唤醒，每条独占一个回合）、`steer`（进 next-step 并唤醒）、`inject`（进 next-step 但不唤醒）。
- 认领规则：回合边界认领「全部 next-step 加恰好一条 next-turn」；step 之间只认领 next-step。**没有硬打断**：steer 不中断进行中的 step，只在下一个 step 边界进入。
- 取消：`cancel(cause,{keepInbox})` 中止当前活动并默认清空队列；cause 取 user | parent | hook | disposed。唤醒闩锁：idle 时的 wake 一定开回合，消灭取消与入队的竞态。
- 坑：`cancel()` 默认清队列，用户「停止后紧接着输入」会被丢弃，需 `keepInbox`。
- 落地：protocol.md 加 steer 通道与「排队中 / 已注入」两种气泡状态；停止按钮语义（保留队列还是丢弃）写进契约。

### 6.3 上下文工程
- 附件存储：内容寻址（`<sha256前缀>/<sha256>`），引用是只读硬链接。**非图片文件（含 PDF）永不内联**：请求装配时每个 `FileBlock` 替换成一行确定性 handle 文本（名字、字节数、sha256 前缀、只读路径 +「需要时再读、改前先拷贝、委派时带上此路径」）。
- 图片：准入时归一化一次；超预算抛 `IMAGE_OFFLOAD_REQUIRED`，再由 `image/offload` 事件把最旧的若干张永久换成占位文本。
- **文件夹**：不是附件对象，而是 `@dir/` mention 作为普通提示词文本，尾斜杠标记目录，配套固定提示（`packages/context/file-reference/src/index.ts:17`）。
- 动态段：系统提示词分 section 与 context 两类，**context 不进 system，而是作为 `source:runtime-context` 的 user 消息进入历史，每步原地替换上一份快照**（system 前缀逐字节稳定，KV cache 不被每步变化的 cwd/时间打掉）；本机路径与 URL 排在 order 10000 以后。
- **压缩阶梯（由廉到贵）**：① spill（工具结果超 `maxInlineTokens` 12500 即时落盘，回传头尾 + 完整路径 + 检索提示；`read` 豁免）→ ② pruner（触发后无模型调用地裁旧工具结果）→ ③ 图片 offload → ④ 摘要。摘要提示固定 8 节，前导提醒要求「直接续作、不要复述、不要承认 checkpoint」；摘要调用复用会话暖前缀；切模型前按目标模型容量先压缩。
- token 估算：4 字符/token（对 CJK 偏低）；只有当最近一次成功调用的规范请求信封完全一致时才复用 provider usage 作锚点。
- 落地：中文估算按 CJK 码位约 1 token/字单独计价，并用真实 `prompt_tokens / 估算值` 做指数平滑校准；时间/cwd/待确认权限放进一条可替换的 user 消息；把「60k 截断 + artifacts 外置」改成工具返回时即按预算留头尾 + 路径 + 提示，压缩时先裁旧工具结果再摘要。

### 6.4 结构化任务状态
- todo：`todo_write` 整表替换；子代理各有一份。
- goal：每会话至多一个，四相 active/paused/blocked/complete + 进程内 armed/disarmed；更新带 `{id, revision}` CAS；`goal-round-driver` 在 idle 且 armed 时排入 `<goal_round>` 提示，耗尽记 `round-limit`；恢复或分叉后绝不自动续跑。权限：create/edit/pause/resume 要求当前回合含直接人类消息；complete/blocked 可在自主轮里做；blocked 要求同一条件连续 3 轮。
- **plan 就是计划模式**：状态是一个整值事件 `plan/mode`；进入时加一段 `plan:policy` 提示和 `exit_plan_mode` 工具，退出需用户 Approve 或 Keep planning；只靠文本约束（「Guidance, not enforcement」）；工具目录在各模式保持不变以稳住缓存。goal 与 plan 的区别：plan 是「先设计后执行」的协作态（无轮次与完成判定），goal 是「跨多轮自主推进」的目标态（有轮次上限与阻塞策略）。
- deliverables：不约束「必须交付什么」只记录交付了什么；`present` 工具声明最终文件；`workspace-changes` 在回合首尾各打一次 git 快照（私有索引 + 临时对象目录，不污染仓库）。
- 落地：计划模式 = 会话级布尔 + 提示段 + `exit_plan_mode` 工具 + 前端评审卡；goal 表（objective/phase/rounds/cap/blocker/revision）+ 循环外的 goal-round 驱动；回合结束事件附「本轮改动文件与行数」。

### 6.5 预设与提示词
- `ctx.systemPrompt` 是注册表：收 section / variable / tool schema / context 四类贡献，按 order 升序拼接，空段丢弃，未知变量直接抛错。一等段落位置集中分配：identity −1000、persona 前缀 0、plan 策略 500、工具指引 1000–3000、tools SDK 5000、文件链接指引 9000、结构化输出 9900、本机路径与 URL 10000 起。
- preset = 一个 agent 的插件子树，会话选一个；standard / ptc / cordis / minimal 的切换就是换 preset（minimal = `complete: true` + `includeRuntimeContext: false`）。没有内置「编码/研究/对话」三种 persona，只有「同一 persona + 不同工具集与技能」。
- 每个 README 强制写 Model Experience（token 与 KV cache 影响）。
- 落地：系统提示词改为有序段表；模式定义为「工具白名单、技能集、可选 persona 覆盖」的 preset 字典。

### 6.6 事件契约与防御模式
- 三个事件域：session 事件（durable，进日志）、`agent/*`（进行中的协调，只在进程内）、能力事件（策略挂到 seam）。分派四种：emit、serial、waterfall（必须调 `next()`）、parallel。版本化规则：加可选字段/加事件类型/必填改可选算 same-version；加必填/改类型/删改名才需 version-bump。
- protocol.md 可取之处：瞬时事件与 durable 事实分两张表；事件演进规则成文；每个事件有 owner。
- 防御性模式（`docs/defensive-patterns/`，全部适用本项目）：正交结果独立上报（timedOut/signal/exitCode 各自独立，勿用单一 ok 兼任）；公共契约两侧一致；异步态当同步态；**禁用 microtask/setTimeout 决定对错**（时序承载正确性）；一值多义（unknown/empty/absent 三分）；共享状态无 owner；dispose 未达静默；不可信输出继承环境（净化 env、私有目录、随机名、独占创建）；投影是唯一读路径；流式块按帧合并发布、禁止逐块全量重算；状态经注入、组件不见 ctx、key 表身份禁用 index、渲染期不建组件（等于重挂载丢焦点）——核心是流式更新时不重建 DOM 树。postmortem 0003：HTTP 200 不等于应用就绪；0004：进程归因需要独立证据的合取。
- 循环级拦截点只有三个：`agent/pre-step`（拒/改写/声明新请求序列）、`agent/request-error`（返回 retry）、`agent/turn-stopping`——压缩、重试、图片降级、hooks、goal、plan、重复提醒都挂在这三点上。seam 必须三角色齐备（Service Definition / Provider / Consumer）。
- 落地：Python 后端加三处钩子注册表 `pre_round` / `on_llm_error` / `on_turn_closing`；把这些防御条目转成 review checklist。

### 6.7 DeepSeek 协议硬约束
- 官方根 `https://api.deepseek.com/anthropic`（Messages 兼容）；effort 以 `output_config.effort` 发送；**历史回合的 reasoning 内容原样回传**（不论那回合是否调过工具）；历史工具参数不是 JSON 对象时发 `{}` 保住 call id；工具增减用 `tool_addition`/`tool_removal` 系统块 + `defer_loading`；`systemPromptUpdate: in-history` 的模型把变化后的 system **追加**在缓存历史之后而不改写首条；思考模式下 `temperature` 被忽略；Files 上传失败回退 base64 会改变图片表示打断缓存。
- 落地：每条 assistant 消息持久化 `reasoning_content` 与签名并在下一请求回传；回合内工具 schema 不变；状态码与错误体关键字映射到本地失败码枚举。
- `experimental/persistence`：实验事件只能写 `plugin:<owner>/<record>` 并标 `ignorable: true`；新功能先写 `x:` 前缀事件，定型后再转正。

---

## 7. pi agent（@earendil-works/pi-* 1.3.0，dist 逆向 + docs/CHANGELOG）

**许可证**：七个包全为 MIT——可直接搬代码或移植设计。

### 7.1 agent-core 循环
- 10 种事件：`agent_start/agent_end/turn_start/turn_end/message_start/update/end/tool_execution_start/update/end`。一个 turn = 一次模型请求 + 其工具执行。
- **steering 与 follow-up 的精确语义**：steer 在「当前 assistant 回合的全部工具结果入上下文之后」插入（先 push toolResults，再 drain steering，下一轮迭代才追加），顺序恒为 `assistant(toolCalls) → toolResult… → steer(user) → 下一次请求`，不跳过工具调用也不中止当前轮；follow-up 只在「无工具调用且无 steering」时轮询；队列模式 `all | one-at-a-time`（默认后者）。中止当前轮只能 abort，coding-agent 层会把排队消息退回编辑器。
- 错误即数据：`StreamFn` 不得抛，失败编码为 `stopReason: error|aborted`；工具抛错变成 isError 结果回给模型；`stopReason=length` 且含工具调用时全部判失败不执行。取消：未开始的工具直接回 `Operation aborted`。
- 工具：先串行预检（参数校验 + `beforeToolCall`），再并发执行；批内任一工具标 sequential，整批串行。
- 流式期间部分消息原地替换（start 时 push partial，结束时换成 final），UI 只需一套 start/update/end 协议。
- 三个缝：`finishTurn` 返回 `{continue|end|undefined}`、`prepareRequest`、`prepareNextTurn`。

### 7.2 pi-ai 统一抽象
- 4 种 role + 4 种内容块，签名作为不透明字段随块保存；`AssistantMessage` 自带 `api/provider/model`（回放时据此判断思考块是否仍有效）；`Usage` 含 `cacheRead/cacheWrite/reasoning` 与 cost。
- Provider = 身份 + auth + 模型目录 + api 实现；api 是线路协议、多家共享（deepseek 适配器只有 14 行）；差异靠 **compat 标志**（按 baseUrl 自动探测、按模型覆盖）。
- 请求前 `transformMessages`：换模型丢 thinking、跳过 error/aborted 消息、给孤儿 toolCall 合成结果。重试两层（HTTP 层按状态码；agent 层按错误文本正则分类，额度类不重试）。溢出三态识别：报错、静默接受、length 且 0 输出。
- 缓存断点规则：加在最后一条 user/system 的最后一块；用占位工具保住前缀。
- 坑：换模型时旧 thinking 被当文本回放，新模型把推理写进正文；流在 `message_stop` 前断开须显式报错。

### 7.3 会话模型（树）——pi 最有名的设计
- JSONL，首行 header；每条 entry `{type,id,parentId,timestamp}`；**只追加 + 一个 leaf 指针，分支只是移动 leaf**（`The session is append-only: use appendXXX() to add entries, branch() to change the leaf pointer. Entries cannot be modified or deleted.`）。
- entry 12 类：`message / model_change / thinking_level_change / usage / compaction / context_edit / branch_summary / custom / custom_message / label / session_info`。
- 恢复上下文 = 从 leaf 回溯到根 → 取最新 compaction → 保留 `[compaction, firstKeptEntryId 起的非 system 条目, compaction 之后全部]` → 再应用 `context_edit`。compaction 条目存 `summary + firstKeptEntryId + tokensBefore`，原文不删。**context_edit 对早先条目做只追加的「省略/替换」，只影响未来上下文**。branch_summary 在切分支时把被弃路径的摘要挂到新分支。
```
{"type":"compaction","id":"k9","parentId":"c3","summary":"…","firstKeptEntryId":"c3","tokensBefore":50000}
{"type":"message","id":"d4","parentId":"c3",…}          ← 另一分支：同一个 parent，不复制、不删除
{"type":"context_edit","id":"e5","parentId":"d4","targetId":"b2","replacement":null}
```
- 落地设想：SQLite 改为 `entries(id, parent_id, type, ts, payload)` + `meta.leaf_id`；压缩写成 compaction 行；截断式回退编辑变成移动 leaf → 低成本获得分支、fork、分支摘要。

### 7.4 工具与扩展
- 内置 8 个工具；`read` 截断附续读提示 `[Showing lines ${start}-${end} of ${total}. Use offset=${nextOffset} to continue.]`；`edit` 用 `edits[{oldText,newText}]`（须唯一且不重叠），精确失败后走 NFKC + 智能引号/破折号/空白归一化的模糊匹配，保留 BOM/CRLF，同文件写操作排队；`bash` 输出保留尾部 2000 行或 50KB、全文落临时文件，非零退出是 isError 不抛，杀整个进程组；结果分层 `content`（给模型）/`details`（给 UI）/`structuredContent`（给程序）。
- 扩展 = 默认导出 `factory(pi)` 的模块，约 40 种事件，`turn_end` 与 `agent_before_settle` 是可续跑边界；`registerTool` 五档 exposure + 动态激活；技能启动只把 name/description/location 放进 `<available_skills>`，正文由模型按需 read；提示词模板 `$1 $@ ${1:-def}`。
- code mode：模型写 JS 在 QuickJS(wasm) 里跑，`tools.<name>()` 调工具；嵌套调用仍过权限钩子；请求从约 5,300 降到 3,300 token。代价：可观测性、worker 杀不干净、调试难。**对本项目优先级低**（收益主要来自 MCP/工具数量爆炸）；平价替代 = 工具结果结构化 + 过滤参数 + schema 渐进披露。
- dsh 只用 pi-ai 这一层（自己的循环与会话不动），缝在三处：stream 事件转换、消息词表转换、replay 状态保存。orca 用 `pi --mode rpc`（JSONL 按 LF 分帧）驱动，`prompt` 带 `streamingBehavior: steer|followUp`；`agent_end` 只是里程碑，以 `agent_settled` + `get_state` 判空闲。

### 7.5 CHANGELOG 演进教训（289 个版本、50 次 Breaking）
被推翻重做的设计：`queueMessage` 拆成 steer/followUp；hooks + customTools + commands 三套合并成 extensions；会话从线性 → 树 → 「SessionManager 为唯一真相 + context_edit」；累积 partial 改 delta（JSON/RPC 输出二次方增长）；任意 `*.md` 技能改成 `SKILL.md` 目录约定；默认 prompt 去掉当前日期（缓存意识）；压缩健壮性（截断的摘要不落盘、在工具执行后下次响应前压缩、摘要序列化时去掉 thinking）。**贯穿主题：凡是「两套相似机制」最后都合并成一个；凡是「静默失败」最后都改成显式报错。**
- 哲学：「不加功能，加缝」；单一真相 + 投影；先定义事件协议，UI 与集成方自然跟上。

---

## 8. 本项目现状地图（2026-12-24 基线 HEAD 4e6ec41 + 未提交的文件夹引用改动）

- 规模：后端 21,891 行（db.py 2865、agent.py 2675、memory.py 1350、llm_client.py 1158、permissions.py 1033）；前端 app.js 7293 行 / 42 个分节 / 93 个顶层 `let`，style.css 3218 行，index.html 645 行 / 267 个 id。测试：后端 1110 个用例（72 文件，`cd backend && python3 -m unittest discover -s tests -t .`），前端 207 个（18 文件，`node --test frontend/*.test.mjs`），CI 另跑 `frontend/app_boot_smoke.py` 真机冒烟。
- 路由：`routes/dispatch.py` 三条 if/elif 链（GET/POST/DELETE），约 76 个 URL 模式，`Handler` 由 11 个 mixin 多继承；唯一 SSE 端点 `routes/sessions.py:323-429`（先 subscribe 再按 `replay_plan` 补发，缺口 `resync`，结束 `caught_up`，15s 心跳，并发上限 256）。
- 回合：`services/turn.py:52-408` 是执行体；每会话一个消费者线程（`routes/sessions.py:45-112`）；`submission_queue` 表 + revision 做认领/编辑/排序；steer 回合内最多 20 条、单条 8KB；max_rounds 默认 40，软限可续 20 轮最多 2 次硬顶 80；流瞬断 ≤2 次（1s/2s 退避）、HTTP 429/5xx 3 次、400 溢出反应式压缩 ≤2 次、max_tokens 截断续推 ≤2 次；thinking 实为「工具轮恒开、收尾轮关」（提交标题写 adaptive 名不副实）。
- `turn_state.py` 8 态只告警不拦截；**`turn_decide.py` 的三个决策函数没有被 `agent.py` import**，与 `_run()` 的 if/else 是两份手抄。
- 工具：24 个；注册在 `tools.py` 分 9 处拼接（`:142,151,158,233,431,437,444,452,535`），只读表同样逐处 update；子代理白名单 5 个；信封 `{ok, error?, hint?, error_code?, outcome?}`；截断闸三层（工具级上限 → 超 16k 落盘留预览 → 60k 硬截）；`DockerExecutor` 仍是 `NotImplementedError`。
- 上下文：压缩触发线 估算 > 窗口×0.8；分级（先清较早工具结果留最近 8 条，至少省 2000 字符才做 → 仍超才摘要）；摘要 6 节；连续失败 3 次熔断；文件重注入 5 文件/单 12k/合 48k；两套视图一个真相。
- 权限：四模式 `readonly/restricted/confirm/yolo`，deny > ask > allow；`BUILTIN_RULES` 14 条高危 ask；restricted 白名单；ask/wait/resume。
- 事件：契约表 `contracts/events.py:36-113` 只声明 15 种，实际发布约 30 种（permission_request、usage、todo_update、doc_created、message_committed、history_truncated、turn_changes、turn_phase、turn_inputs_changed、queue_changed、session_deleted、session_title、browser_state、browser_shot、check_update 未入契约；子代理实际发 `type:"subagent"`+`kind`）；前端 `applyEvent` 处理 28 种。
- 存储：`user_version` 38，有序 `MIGRATIONS`；表：users、auth_tokens、sessions、messages、providers、provider_models、message_usage、settings、session_traces、session_turns、submission_receipts、submission_queue、turn_checks、turn_assessments、turn_input_gates、turn_inputs；超 64KB 正文外置 `data/artifacts/<sid>/<mid>.json`。
- **MCP 未实现**（代码零命中，只在 docs 里）。
- 前端渲染：实时 `EventSource → onSSEEvent → bootBuffer/caught_up/finishBoot → applyEvent → appendTrace / renderBlock / streamBuffer(rAF)`；回放 `GET /messages → blocksFromHistory → renderer`；切回进行中回合 = 先 `loadHistoryPage` 再 `TurnSnapshot.attach`（`GET /turn` → 画 running_trace → `openEvents`，`lastSeq` 闸门去重）。
- 视觉现状：`style.css` 约 60 个语义色变量，**无圆角/间距/字号/字体令牌**（圆角约 22 种裸值：8px 57 处、6px 37 处、7px 19 处、999px 19 处），变量外 233 处 hex + 27 处 rgba，**无暗色模式**；图标基本是 emoji 与 Unicode 字符（app.js 103 处、live_trace.js 36 处、render_blocks.js 16 处；工具图标表在 `live_trace.js:63-69`），只有 `databases.js` 用内联 SVG。
- 既有计划状态：R3（服务端回合快照）完成；R2 拆了 13 批但仍是经典脚本；R1 只做了 `turn_decide.py` 未接入 `_run()`；R4 未做。ISSUE-013..020 清单不在仓库里（只在 5 条提交标题里）。
- 诚实问题清单：`turn_decide.py` 与 `_run()` 两份决策树；事件契约三处手抄且滞后；`app._bridge_roots_for` 与 `Agent._bridge_roots` 各写一份；`streaming/chatLoading/connectionState/sessionViewVersion/activeTurnMid/myNonce/lastSeq/bootBuffer/finishingBoot` 共同决定一个按钮的状态；**`browser_tools.py:144,319`、`routes/sessions.py:609`、`services/browser.py:26` 用相对路径 `"data/…"`**（磁盘上同时存在 `data/browser-profiles` 与 `backend/data/browser-profiles`，从 backend/ 启动会分叉）；文档漂移（`state.py` 自称零依赖却 import agent；`memory-v2-design.md` 写「尚未动代码」）。
- **本次浏览器实测新发现**：新任务发第一条消息时**用户气泡画了两遍、trace 也画了两遍**（实时态 `userBubbles: 2, traces: 2`），并误报 toast「连接已恢复；中断的回合没有生成回答，可重新发送」——回合实际在正常运行。根因方向：会话创建后开流 + `GET /turn` 快照接管，与本地乐观渲染并存未去重（R3-5 `bootVerdict` 误判）。

---

## 9. ZCode · 模型/供应商层与 token 工程

**许可证**：Apache-2.0。可逐行移植的：`packages/model-option-map/`（零依赖 CEL 引擎）、重试与分类纯函数（`retry-policy.ts`、`runner-retry.ts`、`failure-provider-business-codes.ts`）、`C/compact/` 策略常量。依赖 Vercel AI SDK 的适配层只借设计。

### 9.1 供应商抽象
- 两层：`packages/provider` 纯声明式配置（无 HTTP）；`adapters/src/model/`（66 文件 1.5 万行）执行层。能力声明在 `properties`（contextWindow、输入输出模态、supportsToolCall/JsonSchemaOutput/NativeWebSearch/MidConversationSystem）；**能力查询就是请求前校验**（不支持时在网络 IO 前 fail）。
- 规则按层叠加（模型正则 → model+api → provider 站点 → 模板 → 精确 → 个人覆盖）。
- `model-option-map`：受限 CEL（867 行零依赖）。每个模型声明 `reasoningLevel.map` 与 `maxOutputTokens.map` 两条表达式，按档位求值得到 JSON Merge Patch，打在已序列化的 raw body 上——**新模型接入只改配置，运行时不按模型名分支**。例：Anthropic `thinking.type=adaptive` + `output_config.effort`；chat-completions 兜底同时写 `thinking.type`、`enable_thinking`、`reasoning_effort`、`reasoning.effort`。
- 横切关注点全部做成 fetch 中间件栈（代理/CA → 端点路由 → 请求安全 → 业务错误识别 → option map → 协议兼容）；SDK 自带重试关闭（`maxRetries: 0`），由自己统一拥有重试循环。
- 坑：`thinking.type=enabled` 不带 `budget_tokens` 被 OpenRouter 返回 400 → 改 `adaptive` + effort。

### 9.2 重试与容错
- 分类链（`failure-classifier.ts:84-339`）：不重试 = 本地配置错、取消、InvalidModelRequest、TLS、401/403；重试 = 流空闲超时、timeout、429、529、≥500、proxy/network；400/422 不重试除非识别为上下文超窗。
- **业务码表**（与 HTTP 状态解耦；业务码可藏在 HTTP 200 的 SSE error frame 里）：可重试 1120/1230/1234/1302/1303/1305/1312/2007；终止型 1113/1261（超窗）/1304/1308–1311/1313 及 `insufficient_quota` 等 13 个配额码。
- 退避：重试 10 次、基数 2s、倍率 2、上限 60s；**Retry-After ≤5 分钟时优先采用且只向后加抖动** `[0, min(20%, 5s)]`（向后抖动防同一批请求同时醒来再次撞限流——2026-10 的 1302 风暴）；本地退避用 half-jitter；**准入冷却**：等待取 `max(本地退避, 同 provider/model 的剩余冷却)`（封顶 5 分钟）。
- 流式恢复三层：前奏缓冲（`start/text_start/…` 先暂存不向上 yield，断了直接丢弃重放）→ 已提交可见输出后绝不重放 → core 层从「最近已提交的工具结果」锚点重开（最多 10 次）。流空闲超时 600s，每重试一次 +30s；空补全（无文字/工具/usage）单独重试 1 次。没有通用 fallback 模型链。
- 落地：给 GLM 建业务码表（1302/1303/1305 重试；1304/1308/1310 直接报「额度用尽，重置时间 X」）；`{(provider, model): cooldown_until}`；流前奏缓冲到首个非空 delta 再 yield；空闲超时递增。

### 9.3 缓存工程
- system 拆三条消息：cli 前缀（不带标记）/ stable body（`ephemeral`）/ dynamic system（带标记，以 `\n\n` 开头）。消息侧**只有一个断点**，放在最新一条非 system 消息上（先清旧的）；compact 请求用 `skipCacheWrite` 把断点前移一格。
- 命中率 = `sum(cacheRead) / sum(inputTokens)` 按 token 加权，只统计 `main_turn`（排除压缩、标题、子代理），生产包 ≥0.78 才显示；供应商没返回就不编造。
- 坑：在 OpenAI 兼容协议上给相邻 user 补换行会改写上一次请求的最后一块导致读不到缓存——**永不在 OpenAI 兼容路径做补白类改写**；AI SDK v6 的 Anthropic `inputTokens` 已含缓存读写，再叠一次会放大上下文估算。
- 落地：用量表加 `cache_read/cache_write` 列；输入框旁显示命中率。

### 9.4 思考/推理
- 无按难度自适应逻辑；`reasoningLevel` 有序枚举由用户选；**辅助调用（标题、压缩）统一最低档 + 输出上限 5000**；「自适应」交给供应商（`thinking.type=adaptive` + `output_config.effort`）。
- 每请求输出上限 = `min(基线, 窗口 − 当前用量 − 1000)`（preflight 防超窗）。
- 回放：Anthropic 带签名/redacted 块跨模型或跨 provider 组时删除，尾部思考块删除；签名被拒（400）时剥离被拒块立即重试一次不占预算，成功后标 `signedReasoningReset`（否则每个请求都先 400 再修一次）。
- 落地：把「供应商级回传开关」改成按块判定（消息上记 `provider_id/model_id`）；标题/摘要类调用强制低档位。

### 9.5 token 账目 / 压缩 / 动态上下文
- 估算公式同本项目 `ceil((CJK×2 + 其他) / 3)`，但主路径用「provider 锚点 + 本地增量」；估算值显式标注 `tokenMethod:"estimated"` 与置信度。上下文来源分解 7 类。core 固定 `cost: 0`（套餐制），额度走供应商配额接口，刷新策略「缓存优先、访问时校正；1 分钟 freshness window；失败退避 30/60/120/300s；不轮询」。
- 压缩：阈值 = `窗口 − min(输出上限 32K, max(21K, 8% 窗口)) − 13K`（128K/64K → 94K；200K/128K → 166K；1M/128K → 907K）；无 80% 告警线；连续失败 3 次熔断；rapid-refill 熔断（压缩后不到 3 个工具轮又触发、连续 3 次则阻止）；「prompt too long」重试最多 3 次，解析 `X tokens > Y` 差值丢最旧若干组，解析不出丢 20%；文件读态补回最多 5 文件/单 5000 token/总 50000 token，重读磁盘当前内容；**microcompact（默认关闭）**：闲置 >60 分钟或用量 ≥ `min(90% 阈值, 阈值 − 2000)` 时把更早的可压缩工具结果替换成 `[Old tool result content cleared]`，保留最近 5 组，跳过错误与含媒体结果，节省不到 256 token 整体回滚；摘要 prompt 先 `<analysis>` 再 `<summary>` 共 9 段，安全约束逐字保留。
- 动态上下文：注入顺序 system stable → system dynamic → meta_user stable → meta_user dynamic；`dynamic-sections.ts` 里的段落其实是常量（行为约束、上下文管理、收尾、记忆规则）；**真正每回合会变的内容都不进 system，而是增量公告**（环境变化只追加 `# Environment update` 差异行；指令文件按 sha256 增量公告；skill 列表增量追加；token 倒数做成每请求附件）；工具说明不镜像进 system。
- 落地：把日期、cwd、git 快照移出 system，改为首次全量、之后只追加差异行。

### 9.6 其他
- 子代理模型选择：Submission override → Profile → 父模型；父模型是 GLM-5.4/5.3 且在 Coding Plan 上时子代理默认用 `GLM-5.3-Flash`（降档）；归因头只能由调用上下文生成。
- off-peak：HTTP 429 或业务码 3105 表示排队，等待 `min(Retry-After, 5min)`，排队不占普通重试预算（独立 retry reason）；「短钳制 × 无限探测」；关闭自动补号。
- 流式动画：DOM 里文本从第一帧起就是完整的，只有透明度在变；浮现时钟 `lag = clamp(max(6 × e, 1.5 × gap), 80, 250)`、`interval = min(40, available / count)`，淡入 300ms 固定；只有纯追加且单帧增量 ≤600 字符才做动画（前三代实现维护一份逐渐变长的 `visibleText` 导致高度逐帧变化被撤回）。
- 错误体系：`ModelErrorCode`(14) / `ModelRetryReason`(10) / `ModelFailureReason`(17) 三维分开；归因 source = network | provider | runtime；cause 链投影最多 12 层；用户可见文案 = 业务码 → i18n id + 一个动作（重新登录、刷新配额、切换模型、稍后重试、升级）。坑：请求发出前的本地凭据错误没有 HTTP 状态曾被归到「unknown」。

---

## 10. ZCode · 前端架构 / 交互 / 视觉系统 / 工程治理

**许可证**：第一方 UI 代码、CSS、token 按根 LICENSE 为 Apache-2.0（`packages/ui` 等只标 `private: true`，不发 npm 但不改变许可）；`components/ui` 派生自 shadcn（MIT）、`ai-elements` 来自 Vercel AI Elements（Apache-2.0）、design-resources 来自 Open Design（Apache-2.0，craft 规则源自 refero_skill MIT）——搬时叠加署名。ZCode/Z.AI 商标不可用作产品名。

### 10.1 架构
- React 19 + Zustand 5 + Tailwind v4 + shadcn（`radix-mira` 风格，baseColor neutral）+ Vite 8；`web` 与 `desktop` 两个壳挂同一个 `@zcode/ui` 的 `Root`，靠依赖注入区分传输（desktop 走 MessagePort，web 走 ws relay——数据层零感知）。
- 流式节流三层：CLI flush 窗口合并（桌面 30ms、远控 150ms）→ Host 侧后台会话 1500ms 合并（只合并 `text_delta/reasoning_delta/tool_input_delta`，结构化事件先 flush 再立即投递）→ 渲染层 memo 比较器。
- 虚拟化：`@tanstack/react-virtual`，虚拟单元是「一整轮」，overscan 2；配套按 turnId 的持久测高缓存（上限 4000）与吸底状态机。
- 乐观更新刻意没有：「UI 可对点击做短暂 pending/disabled 反馈，但不能只改本地数组」。
- 契约 = zod schema 即契约（`packages/shared/src/zcode-protocol-v4/` 约 1.26 万行，只放 schema 类型 + 纯函数），前后端共同 import、运行时双边校验。

### 10.2 会话控制（命令通道与事件通道分离）
- 命令信封：`commandId`（uuid v7，重试不变）、`clientId`、`sessionId`、`baseRevision`（改写类命令必须带，做 CAS）、`baseLogEpoch`。ACK 状态 `accepted | rejected | stale | duplicate | noop | failed`，附 `reasonCode` 与 `revisionAtDecision`；「accepted 不承诺跨 CLI 进程存活；最终收口以权威数据为准」。
- 事件通道：握手协商 `deliveryProfile`，订阅带水位 `base: {logEpoch, seq}`，ACK 回 `snapshot` 或 `resume`；帧带 `subscriptionId` 与区间 `[fromSeq, toSeq]`。
- **delta 操作集封闭**：只有 `row.appended/upserted/removed/delta` 与 `state.updated`（键级整体替换，绝不深合并）。「没有 row.inserted、没有字段级 JSON patch——表达不了的结构变化一律发 snapshot resync，刻意压缩客户端错误面」；合并规则保证「coalesce 与逐条投递等价」。
- 两条铁律：「ACK 回答命令是否被接纳，projection 回答产品状态现在是什么。UI 最终必须以后者收敛」；relay 与 Main「只做鉴权、配对、心跳、frame 透传，不拥有 conversation 状态」。
- 重连：渲染层持久账本记录已提交命令，「只保存恢复线索，绝不据此自动重放」（TTL 24h）；重连后按 commandId 对账，结果可为 `unknown` 时不做破坏性清理。
- 对 SSE 单通道网页 agent 的借鉴：即使只有一条 SSE，也把「命令被接纳」与「状态变化」当两种消息；事件带 `seq` 与 `epoch`；命令带 `commandId` 重试复用、服务端幂等表；delta 操作集保持封闭；流式文本在服务端按 30–150ms 窗口拼接后再发；刷新后命令结果未知时显示「结果未知」横幅让人决定，不自动重发。

### 10.3 交互清单（关键项）
- 输入：Lexical 编辑器，Enter 发送、Shift+Enter 换行，默认 3 行自动增高；`/` 命令面板、`@` 文件/技能/命令/子代理/会话面板，引用是原子 token；忙碌时发送默认入队，Cmd/Ctrl+Enter 单次反转（队列→立即 / 引导→排队），按修饰键自动弹提示气泡。
- 思考块：默认折叠，触发器显示 `Thinking · <流式内容>` 单行原位更新（换行时纵向翻滚 300ms、停留 500ms），完成后 `Thought · N seconds`——不占空间又让人知道在想什么。
- 正文流式：DOM 文本首帧即完整，只改透明度；中日文按字、拉丁文按词；跳过代码块——高度恒定，不扰动虚拟滚动，复制/搜索始终完整。
- 工具行：统一 `ToolLayout`（图标 + 类别 + 主文本 + 次文本 + 状态，可折叠），约 60 个按工具分的 renderer——一行看懂在干什么，点开才见详情。子代理永远单行摘要，头像带配置色，完成后左下叠对勾，点击在右侧打开只读 tab。Diff 用 `@pierre/diffs`（`diffIndicators: "bars"`，大 diff 走 worker）。
- 权限卡：上下键移动、1/2/3 数字直接选、Enter 确认、Esc 取消（手不离键盘即可审批）。提问卡：Enter 只前进到下一题，最后一题必须点提交或 Cmd+Enter。
- 错误横幅在输入框上方独立成块，带重试/重连/打开模型设置/关闭。上下文用量 14px 圆环，悬停展开（缓存命中率 ≥78% 才显示）。吸底：距底 ≤48px 视为在底，用户上滚即脱钩，流式不拉回。
- 命令面板 Cmd+K：空搜索显示最近变更、最近任务、分组命令；`>` 命令、`#` 任务。26 条快捷键全部可改绑、有冲突检测、IME 组合中不触发。
- 用户气泡：`rounded-xl rounded-tr-xs border border-border bg-surface px-4 py-3`——右上角带一个小缺角的安静面块。

### 10.4 视觉系统（可直接照抄的数值）
- 字号 token：`--ui-font-size` 默认 14px，`xl +4 / lg +2 / base / caption −1 / sm −2 / xs −4`，全局唯一缩放入口。正文行高 1.75 + `tracking-wide`。
- 暗色核心色板（`.theme-zai-dark`）：背景 `#161616`、窗口底 `#2b2b2b`、品牌 `#ffffff`、边框 `rgba(255,255,255,.1)`、边框 hover `.15`、hover `.05`、selected `.1`、header/panel `#202020`、sidebar `#161616`、surface `rgba(255,255,255,.05)`、用户气泡 `rgba(255,255,255,.08)`、card/popover/input `#2b2b2b`；语义色 成功 `#46bf72`、警告 `#ff8a30`、危险 `#ff5c5c`。亮色：背景 `#f8f8f8`、侧栏 `#f0f0f0`、面板 `#fff`、边框 `rgba(13,13,13,.1)`、主色 `#000`。
- **三层文字**：`--color-foreground` / `-subtle`（70% / 60% 混合）/ `-subtlest`（40% / 30%）——「先用文字层级制造密度，再考虑加边框和颜色」。等宽栈显式加入各平台 CJK 字体避免中文落宋体。
- 圆角按「嵌套层级」：第一个圆角容器从 xl 起，向下 lg → md → sm；对话框 2xl；菜单壳 lg、菜单项 md；full 只用于刻意的胶囊和圆；主输入壳是少数被批准的 2xl 例外。
- 阴影四级：基础无阴影、Surface 靠边框、Overlay shadow-md、Attention shadow-lg 仅 toast。`--shadow-status-panel: 0 4px 20px rgb(0 0 0 / 8%)`；`--shadow-composer-soft: 0 1px 3px rgb(0 0 0 / 4%), 0 6px 18px rgb(0 0 0 / 4%)`。
- 图标：Lucide，`strokeWidth 1.5`，尺寸基线 16，按钮高度 20/24/28/32；次级图标用不透明描边绘制再整体混合（60%/40%/30%）。按钮 28px 高、只过渡颜色。滚动条全局细且用边框色。非纯黑非纯白的底色。
- 动效：「fast and low-drama」「clarify state change, not decorate」；toast 200ms `cubic-bezier(.77,0,.175,1)`；折叠入场 180ms、草稿瀑布 260ms `cubic-bezier(.22,1,.36,1)`；全部包在 `prefers-reduced-motion` 里；思考中的文字用渐变扫光。
- 最能提升精致感（按性价比）：全局字号由一个变量推导的阶梯；三级文字透明度替代到处加边框；边框用 10% 半透明前景色而非固定灰（亮暗自动成立）；圆角按嵌套递减；图标统一 1.5 线宽；按钮 28px 高 + `transition-colors`；滚动条全局细；非纯黑非纯白底色。

### 10.5 design-plugin 的审美准则（Open Design / refero）
- 硬规则：不用 emoji 当图标/头像/占位/装饰；只声称做过的事；每轮最多 3 个只问会实质改变结果的问题，永远不问审美配色字体。
- **反 AI 味七宗罪**：Tailwind 默认靛蓝 `#6366f1` 作强调色；紫蓝双色渐变 hero；emoji 当 UI 元素；显示字体写死 Inter/Roboto/system-ui；圆角卡片加彩色左边框；编造的指标；占位文案。
- 配色：中性色 70–90%，唯一强调色 5–10%，每屏最多 2 处可见使用（链接和焦点环也算），语义色 0–5%。字体：最多 2 个字族、3 个字重（400/510/590），全大写 `letter-spacing ≥ .06em`，32px 以上标题负字距。动效只用于「让变化和去向清楚、让等待可忍受」；默认 150ms，50–100ms 即时反馈，200–300ms 进入。
- `~80% 成熟模式 + ~20% 独特选择`：「如果仅凭品类就能预测你的外观，重来。」

### 10.6 工程治理
- `architecture-policy.yaml`：271 个模块按 `managed` 标记渐进纳管；全局阈值 文件 ≤800 行、契约 ≤300 行、公开方法 ≤12、禁止环、禁止深层导入；存量违规进 baseline，新违规阻断，CI 不得自动刷基线；新增文件必须落在 managed 模块内；`architecture:adopt` 让「登记模块比绕过规则更便宜」。
- `formal-proof`：产品行为状态空间枚举器（「产品上下文 × 用户动作 × 目标对象 × 系统阶段 → guard → effect → 下一产品上下文」），输出可转 E2E 的 trace。
- 项目自我批判（`docs/ZCode 项目架构分析与改进建议.md`）五个根因：状态多副本（模型选择有 6 个来源、69 个文件持有）、事件状态机隐式（36 处字符串比较无转移表）、竞态防护手工分散（64 处手工取消旗）、CI 门禁空心化、错误吞噬（约 720 个 catch 多为 warn + 默认值）。
- 对单人项目的借鉴：先做「新文件强制」而非全量迁移；每个状态只留一个 owner；契约用 schema 定义并两边运行时校验；状态机写成显式转移表（哪怕一张 dict）；把最复杂的 3–5 个流程做成状态空间枚举拿输出当测试用例；`max-lines` 硬阈值比口头约定有效。

### 10.7 前端落地顺序（ZCode 审查给的建议）
①换图标（Lucide，1.5 线宽，14/16px）→ ②建 token 层（`:root` 与 `[data-theme="dark"]`）→ ③统一控件（按钮 28px、输入壳 2xl、菜单 lg + 菜单项 md、全局细滚动条、三层文字色）→ ④工具卡重做（ToolLayout：图标 + 类别 + 主文本 + 状态）→ ⑤流式体验（首帧完整只改透明度、思考块折叠成「思考 · 最新一行」、吸底状态机 48px）→ ⑥后端按需（SSE 加 seq/epoch、命令 commandId 与 ack、断线后 snapshot）。

---

## 11. MAI Agent（个人本地一体化版）——对照式研究

**性质**：不是「个人工具」，而是企业平台 MAI 3.0（中台、License、积分、客服、行业应用）用环境变量裁剪出的个人模式。后端约 47 万行 Python（约 260 张表、991 处路由装饰器、约 110 个 Blueprint），前端 232 个 `.vue` + 185 个 `.ts`（约 32 万行）。**私有项目（无 LICENSE），只借鉴设计不复制代码。**

- **agent 循环：没有自研循环**，整体外包给 Claude Agent SDK（拉起 `claude` CLI 子进程；备选 deep_agent 的 checkpointer 只接 MySQL，SQLite 个人版用不了）。系统提示词只保留身份、启动顺序与安全兜底——「领域步骤、工具参数…由 `get_demand_context_mcp` / `get_scene_guide` 动态提供」。子 Agent 强制前台。
- **工具面**：SDK 内置放行 `Skill/Read/Grep/Glob/Write/Edit/Bash/TodoWrite`（团队模式加 `Agent`）；进程内 MCP 约 133 个挂 `mcp__utils__` 下（注册表是 `job/comm/mcp/builtin_mcp.yaml`）；**按需加载**：个人模式只预加载 9 个核心工具 + 按关键词命中的领域工具 + 两个元工具 `discover_tools`、`invoke_tool`，单轮工具数从 114 降到约 22（`config/personal_tool_loader.py`）。
- **权限闸门（PreToolUse hooks）**：模式映射 `full_auto→dontAsk`、`dialogue→acceptEdits`、`analysis→plan`；路径白名单 fail-closed + 危险命令正则黑名单；数据库工具限定本需求范围；**上下文初始化闸门**（写文件、Todo、委派之前必须先调 context 工具）；另有文档写门禁、包安装门禁、视觉读取改道。
- **持久化任务系统**：状态机 `0 待执行 → 10/11 执行中/分析中 → 20 完成 | 90 用户中断 | 99 异常`，另有 `15 待人工确认`、`16 待AI续跑`；每条 demand 一个线程、同会话串行、全局上限 10；跨进程文件租约按 pid 判活；重试默认 3 次保留首次错误根因；超时 36000s、最大 3000 轮；每 3 秒查一次中断。**启动恢复**：以同会话最大完成 id 为分界点，之后的重排为 0、之前的历史僵尸置 99，配合文件租约避免误重置仍在运行的任务。
- **流式**：独立 websockets 服务（端口 9099）；节流「首字立即发，之后每 200ms 一次共 5 次，再降到每 1s」；流式行用负数 `action_id`（thinking=-1、text=-2）表示，落库后被替换；前端用负数 id 或 60 字符开头指纹判定替换。
- 其他可取：供应商配置带 `protocol` 字段 + 内置 Anthropic↔OpenAI 协议桥；会话记忆链式 resume 时跳过中断/失败的前驱；提示词前缀指纹用于核对缓存命中；用量统计含 `cache_hit_pct`；运行中补充状态机 pending/claimed/delivered；SDK 热启动池按会话复用 client；场景手册渐进披露；定时自动化任务；会话产出登记。
- 明显更弱：循环不可控（压缩、截断、并行策略都改不了，硬依赖 `claude` CLI，锁 0.2.189 而装的是 0.2.124）；企业残留靠开关和 monkeypatch 维持；安全问题（WS 绑 `0.0.0.0`、Key 明文存 JSON 且接口原样返回、`secret_key` 未配置时随机）；`AIChatAssistant.vue` 10408 行、`workspace.vue` 6020 行。
- 弯路：四个入口、API 前缀中间件定义三次会叠两层；MySQL 优先的 schema 用正则转 SQLite；启动期 monkeypatch；热池闭包捕错 demand_id；登录校验把 DB 异常误报成 401。
- 设计令牌：Arco 风格蓝色系，主色 `#165dff`，rem 以 14px 为基准，圆角 2/4/8；暗色类 `dark-theme`（`--app-bg-primary: #1d2333` 等），localStorage 键 `dev-design-theme`，支持 `?theme=` 首帧。

---

## 12. mai-portal-web（麦芽AI 前端，Vue 3 + Element Plus）——私有仓库，只借设计

- 规模：256 个 `.vue`、217 个 `.ts`、18 个 `.scss`，约 2.1 万次提交、33 位贡献者；成熟 To B 产品。路由集中式配置，每个顶级模块套 `Layout` 懒加载；12 个 Pinia store（setup 语法）；Axios 层鉴权头同时发 `token` 与 `Authorization`、401 分四种情境、**仅幂等读请求断网时挂起并恢复后自动重发（上限 30 条、5 分钟过期），写请求立即 reject 防重复提交**；通知去重；超时 3 分钟（等 AI 产出）。
- **视觉取向（Linear/Vercel 一脉的克制风，与本次重做方向一致）**：纯白底 + 中性灰层级 + **近黑 CTA（`.el-button--primary { bg: #111827 }`）+ 品牌蓝只用于链接、选中态、开关、分页高亮**，深色下 primary 反转为白底黑字；焦点环是灰色而非蓝色；卡片无边框无阴影；输入卡 `border-radius: 16px` + 极淡大模糊阴影，focus-within 只换边框与灰环；发送按钮三态（灰/黑/转圈）全靠明暗反转；侧栏 240px（折叠 70px），菜单项高 32px、圆角 6px，**激活态仅灰底加粗不着色**；弹性曲线 `cubic-bezier(0.16,1,0.3,1)` 是它的动效签名；全局滚动条 5px；Message 只给图标上色；注释里把偏蓝紫的 `#f7f8fd` 主动改成中性 `#f7f7f7`。暗色：`--app-bg-primary: #191919`、`--app-bg-secondary: #141414`、`--app-text-primary: #e5e5e5`、`--app-border-color: #383838`。
- **把 agent 执行过程当成一等界面**：思考 / todos / 工具调用 / 结果四层，配数值状态机（`0 待执行 → 10/11/12 执行中 → 15 待确认 / 16 待 AI 续跑 → 20 完成 / 90 终止 / 99 异常`）与全程可见的「终止」按钮；头部文案随状态切换（正在排队 / 分析中 / 执行中 / 已完成 + 耗时）。
- **把「等待」设计出来**：六点跳动动画（`scale(0→1)` 1.4s 错相 -.32s…+.48s）、等待脉冲、耗时计时、交互卡截止时间不足 5 分钟变警告色、超时变危险色并出现「我知道了」。
- **流式渲染的工程深度**：`StreamPatchReceiver`（按 `stream_id + sequence + offset` 拼接，丢帧或乱序时只请求一次快照重同步，50ms 合帧后 emit，有单测）；`requestAnimationFrame` 逐帧打字，积压越多步长越大，完成后尾部 48 字一次收尾；新内容与已打内容前缀不连续时保留公共前缀而非清空重打；打字期间恒走 Markdown 不在纯文本/Markdown 间翻转避免抖动；编辑 diff 只给加减号上色、整行用 9% 透明底，避免整段红绿。
- 结果展示：产物文件卡默认 4 个可展开，点击定位右侧面板；操作条含复制、查看轨迹、复制需求 ID、转为文档编辑；用户气泡可折叠（`mask-image` 渐隐）可编辑重发并明确警告「产物将回退」；最后一条 AI 消息下方是可多选的「下一步建议」，选中即回填输入框；对话骨架屏 shimmer。
- 可移植的小件：`AgentThinkingBlock.vue`（33 行，`expanded` 默认 `undefined` 实现受控/非受控两用，原生 `<button aria-expanded>`）、`AgentActionList.vue`（50 行，`<details>` + `aria-live="polite"`）、`ContextUsageRing`（弧长封顶 100% 而文字显示真实百分比）、`AppIcon`（名字归一化 + 兜底图标，未知图标只警告不崩）、`NetworkStatusBar`（`role="alert"` 常驻条）。
- 最该避免：巨型文件（`AIChatAssistant.vue` 10749 行）；令牌漂移与三套调色板并存（Arco/Tailwind/Element）；**全局 `outline: none !important` 连 `button/a` 的 `:focus-visible` 也抹掉**（牺牲键盘可见性换「干净」）；约 3082 处 `any`、476 处 `!important`；无格式化/样式 lint/提交钩子/`test` 脚本；README 与现状不符。

---

## 13. Claude Code 2.1.327 逆向（sdk-tools.d.ts + Agent SDK 类型 + 二进制内嵌源码）

> **许可界线**：Claude Code 为 **Anthropic 专有许可**。可借鉴的是**设计**（工具注册表标志位、权限决策的结构化原因、设置分层、钩子事件与退出码语义、渐进披露、延迟加载、送达回执）与文案的**写法**（结构、约束前置、正反例）；**提示词与工具描述的原文、类型定义原文、二进制内代码不可复制进产品**，本项目的提示词须用自己的话重写。本节全部为中文转述。

- **规模**：`sdk-tools.d.ts` 44 个输入 schema + 43 个输出 schema；二进制注册表共 102 项（动态 schema 的 Skill/SendMessage/Wait/ToolSearch/Monitor 等不在 d.ts）。`Task` 只是 `Agent` 的别名；没有 MultiEdit（`Edit` 用 `replace_all`）。
- **工具对象的元数据（设计工具注册表时直接可借的维度）**：`isReadOnly()` / `isConcurrencySafe()` / `shouldDefer`（延迟加载：默认只在上下文放名字，经 ToolSearch 取 schema）/ `requiresUserInteraction()` / `backgrounding: never|self` / `maxResultSizeChars`（各工具 256～300000，超出落盘）/ `isolationWorld`、`enablesCodeExecution` / `suppressesAlwaysAllowRule`、`ignoresWholeToolAllowRule`（禁止「总是允许」）/ `searchHint`、`whenToUse` / `ruleContentField`、`getPath()`（权限规则里的路径字段）/ `toAutoClassifierInput`。
- **两套描述**：每个工具有很短的 `description()`（如「Launch a new agent」）与长文 `prompt(...)`，且各有 **lean / full 两版**按模型切换；prompt 按运行时能力动态组装（可用代理、工具、权限上下文、查询来源）。文案结构固定：一句用途 → 硬约束前置（会导致调用失败的条件）→ 何时用 / 何时不用 → 正反例。工具间引用一律用变量注入工具名，避免改名或禁用后文案失真。
- 关键参数注释（转述）：Bash 的 `description` 要用主动语态说「这条命令做什么」，不复述命令文本与路径，禁止用「complex/risk」这类词；Agent **默认后台运行**，仅当「下一步动作依赖其结果且期间无事可做」才前台；`effort` 仅在用户/CLAUDE.md/技能明确要求时才设；Read 的 offset/limit「仅当文件太大一次读不完时才给」；Glob/Grep 的 path「省略即默认目录，不要传 "undefined"/"null"」；Grep `head_limit` 默认 250、传 0 不限（慎用）；AskUserQuestion 每题 2–4 个互斥选项、不设「Other」（自动提供）。
- **权限**：六种模式 `default / acceptEdits / bypassPermissions / plan / dontAsk / auto`（auto = 分类器裁决）；plan = 只读工具放行、其余 ask 或拒。规则语法：精确 `Bash(npm run test)`、前缀通配 `Bash(git *)`、仅工具名 `Read`、路径 `Edit(src/**)`（**作用于所有写文件工具**）、`Read(path)`；MCP 可按服务器粒度 `mcp__server`、`mcp__server__*`。**每个决策带 `decisionReason`**（rule / mode / subcommandResults / permissionPromptTool / hook / asyncAgent / sandboxOverride / workingDir / safetyCheck / classifier / other）并附人话原因（如「Read-only command is allowed」）。「熔断器」表定义哪些拒绝**穿透 bypassPermissions**（dangerousRemoval、isolatePeerMachines、restrictedMode、outsideReadsBlocked、claudeSettingsFile…），各带 `bypassImmune / waivableInBypass / classifierRouted / autoModeDeny / hostPersonOnly` 标志。
- **Bash 安全判定三层**：①命令归一化——剥离 `timeout/time/nice/stdbuf/nohup/command/builtin/noglob` 包装、剥离安全的 `NAME=value` 前缀、去注释，取首个词匹配；②透传命令表——`env/sudo/doas/pkexec/watch/ionice/setsid/taskset/strace/ltrace/flock/script/unshare/nsenter/sandbox-exec/exec/command` 各列明会「吃掉一个参数」的选项以找到真正执行的命令；③解释器内联代码检测——`python -c`、`node -e/--eval/-p`、`perl -e`、`ruby -e`、`php -r`、`bash/sh/zsh -c`、`lua -e`、`deno eval`、`osascript -e` 等命中即视为任意代码执行；流水线按子命令分别求值，任一不通过则整体 ask/deny。
- **设置分层**：`~/.claude/settings.json`（user）→ `.claude/settings.json`（project，提交）→ `.claude/settings.local.json`（local，gitignore）→ `--settings`（flag）→ managed/policy；宿主注入的 managedSettings **只允许收紧**（会放宽管理员锁定的 permissive 数组被静默丢弃）。沙箱设置里只对用户可写文件放宽的键（`strictAllowlist`、`filesystem.disabled`）只从 user/managed/CLI 层生效，project/local 层被忽略；SDK `sandbox.failIfUnavailable` 默认 true（依赖缺失即报错而不是静默不沙箱）。
- **钩子**：33 个事件（PreToolUse、PostToolUse、PostToolUseFailure、PostToolBatch、Notification、UserPromptSubmit、UserPromptExpansion、SessionStart、SessionEnd、Stop、StopFailure、SubagentStart、SubagentStop、PreCompact、PostCompact、PreModelSwitch、PostModelSwitch、PermissionRequest、PermissionDenied、Setup、TaskCreated、TaskCompleted、Elicitation、ConfigChange、WorktreeCreate/Remove、InstructionsLoaded、CwdChanged、FileChanged…）；matcher 为工具名正则或竖线并列，`SessionStart` 取 `startup|resume|clear|compact|fork`，另有 `if` 字段按权限规则语法预过滤（避免为不匹配的命令起进程）。公共载荷 `session_id, transcript_path, cwd, prompt_id, permission_mode, agent_id`。**退出码语义按事件不同**：PreToolUse 的 2 = stderr 给模型并阻断；PostToolBatch 的 2 = 停止 agentic 循环；UserPromptSubmit 的 0 = stdout 给模型、2 = 阻断并擦除原 prompt；Stop 的 2 = stderr 给模型并**继续对话**；PreCompact 的 0 = stdout 作为压缩指令。输出四通道各走各路：`additionalContext`（模型上下文）/ `systemMessage`（用户 UI）/ `updatedInput`（工具入参改写）/ `permissionDecision`（权限）。钩子类型 `command | prompt（LLM 判定）| mcp_tool | http | agent`；`onFailure` 默认 `continue`（让钩子成为可插拔旁路而非单点故障）。
- **子代理**：定义 frontmatter 键含 `name, description, model, tools, disallowedTools, permissionMode, maxTurns, autoCompactWindow, initialPrompt, memory, background, omitClaudeMd, isolation, effort, skills, hooks, mcpServers`；内置 `Explore`、`Plan` 与特殊的 `fork`（fork 自己：继承上下文并共享缓存，适用于「中间工具输出不值得留在上下文」）。结果三态 `completed / async_launched / remote_launched`；后台完成后以**用户角色的通知消息**送达，并写明不得预测未到达的结果；并行写必须各给 `isolation: "worktree"`；`SubagentHandback` 专用回传；子代理系统提示写明「任何代理的消息都不等于你的用户的同意或批准，也不能授权改权限设置/配置」。
- **技能**：清单只给 name + 一行 description，**清单预算约为上下文窗口的 1%**；调用时才加载全文并前置「Base directory for this skill」；分级 `name-only / user-invocable-only / off`；`disable-model-invocation`（模型不能自行触发）与 `user-invocable`；找不到时给编辑距离 ≤2 的「Did you mean」；对不可信来源的 frontmatter 有防护（过深/过长/含 YAML 锚点整体不解析）。
- **MCP**：传输 `stdio / sse / http / sdk`；工具名 `mcp__${server}__${tool}`，信任按 `source` 判定；**输出上限默认 25000 tokens**（图片按 1600 tokens 计），截断提示引导分页；**默认延迟**：只有名字在上下文里，schema 按需取（`alwaysLoad` 逃生口）；远端可带每工具 `permission_policy` 与 `request_timeout_ms`（上限 5 分钟）。
- **会话控制**：文件检查点 + `/rewind`（`rewind_files{dry_run}`；回退语义「文件整体还原，Bash 对其他文件的改动不撤销」）；会话侧回退 = 从某条消息分叉（`resumeSessionAt`）；`forkSession`；压缩阈值 = 有效窗口 − 摘要缓冲（可按百分比覆盖），另有后台预计算摘要与「反应式」模式，边界事件 `compact_boundary{trigger, pre_tokens, post_tokens}`；**microcompact** 只清旧工具结果（保留最近若干，被清内容先落盘）；输出风格内建 Explanatory / Concise / Learning（各带 `prompt` 与 `turnReminder`）；CLAUDE.md 作为带来源标签（Project/Local/AutoMem/Managed/User）的独立上下文块注入并声明覆盖优先级；**系统提示快照**：会话首次请求时记录，之后逐字复用以免中途变化打断前缀缓存。
- **SDK 契约**：Options 按组命名（进程与会话 / 工具 / 权限 / 预算 / 扩展 / 模型与输出 / 观测 / 人机交互）；`permissionPrompts: 'none'` = 任何会弹窗的请求立即拒绝；`canUseTool` 入参带足 UI 所需的 `title / displayName / decisionReason / suggestions / defaultToNo（危险操作默认焦点在「拒绝」）/ suppressAlwaysAllowRule`，返回 `{behavior:'allow', updatedInput?, updatedPermissions?} | {behavior:'deny', message, interrupt?}`；结果消息带 `permission_denials[]` 与 `terminal_reason`（max_turns / budget_exhausted / blocking_limit / stop_hook_prevented / completed…）；`taskBudget` 让模型知道剩余预算以收尾。
- **行为纪律（18 条，中文转述，值得逐条对照本项目的 system_prompt.py）**：①行动前权衡可逆性与影响半径——本地可逆动作放手做，难回退/影响共享系统/有破坏性的先确认；②一次批准不等于永久批准，授权只覆盖被请求的范围；③遇障碍不得用破坏性捷径绕过安全检查（如 `--no-verify`）；④不擅自扩大范围（不加任务没要求的功能/重构/抽象；三行相似代码好过过早抽象；不为不可能发生的场景加兜底，只在系统边界校验）；⑤默认不写注释，只在「为什么」不显然时写，且不引用当前任务/修复；⑥汇报时区分「已核实」与「假定」；⑦前端改动要在浏览器里真用过才能报完成，测不了就明说；⑧要求的范围就是交付物——不悄悄缩小/扩大，完成才报告完成，被阻塞的部分做完其余并明说；⑨阻塞式提问只留给「任何假设下继续都不安全或做错就白做」的情形；用户重申即视为其决定；⑩有足够信息就行动，给推荐而不是穷举；⑪只在错误会改变用户的代码/结论/决定时才自我更正；⑫专用工具优先于 Bash，无依赖的调用并行发；⑬任务一完成就标记，不攒批；⑭被拒绝的调用说明用户不同意——调整而不是原样重试；钩子输出当作用户反馈；⑮除非用户要求不用 emoji；回复简短、引用 `file_path:line_number`；⑯子代理用于并行独立查询或保护主上下文，但不得过度使用、不得重复子代理已在做的工作；⑰用户输入 `/<skill>` 时才调用，只用清单里列出的技能不猜；⑱后台结果未到达不得捏造。
- **计划模式五阶段**：进入即「不得做任何修改（计划文件除外）、不得跑非只读工具」且此约束优先于其它指令；Phase 1 仅用 Explore 子代理并行理解（数量取够用的最少，通常 1 个）；Phase 2 启动 Plan 代理做设计（把 Phase 1 的文件名与代码路径痕迹作为背景全量交底）；Phase 3 读关键文件并用 AskUserQuestion 澄清；Phase 4 把计划写入计划文件并含「如何端到端验证」一节；Phase 5 调 ExitPlanMode。回合只能以 AskUserQuestion 或 ExitPlanMode 结束；只有主会话能进出计划模式。
- **orca 的宿主契约面**：orca 把各 CLI 当 PTY 内的交互式 TUI 驱动，每个代理声明检测命令、启动命令、提示注入方式（argv `--` 分隔防参数吞提示、`--prefill` 防就绪竞态）、草稿旗标、就绪信号，每个特例带原因注释；统一四档权限 `ask / accept-edits / auto / full-access` 由适配器翻译成各 CLI 参数；**每次启动返回回执**（实际模式、偏好模式、降级原因、提示送达状态），「降级绝不静默」；送达状态四态 `journaled / handed-to-terminal / not-delivered / unconfirmed`（「少报会重发，多报会丢」）；能力用版本化字符串协商（`agent.launch.v2` 等），老客户端有明确定义的降级行为。启示：自研 agent 应反过来提供原生无头协议，免掉 PTY 猜测。

---

## 14. mai_portal 后端（Flask，AI 产研平台）——公司私有仓库，只借设计

- 规模：6270 个 tracked 文件，Python 约 83.9 万行（测试约 31.5 万），98 次注册蓝图。进程角色 `MAI_PROCESS_ROLE = all / api / worker`（worker 独立进程承载全部 Job、调度、WS 与沙箱控制器，并在回环开受令牌保护的内部控制面）。配置优先级：环境变量 > `.env` > 数据库配置表（5 秒 TTL）> 代码默认。鉴权失败返回 HTTP 200 + body `code=401`；**数据库异常返回 500 而不是 401，避免把用户误踢回登录页**。
- **MCP 三种形态并存**：真正的 MCP server 只有 3 个（官方 SDK 的 FastMCP，stdio）；主体是 123 个进程内 `@tool`（不走 JSON-RPC）；外部 MCP 由 loader 从数据库表构造客户端。没有自研 JSON-RPC，也没有 Spring AI 对接。
- **与运行时无关的工具层（最可直接复用）**：`@dataclass AgentTool{name, description, input_schema, handler, annotations}`；handler 签名固定 `(args: dict)`，返回 MCP 形状 `{"content":[{"type":"text","text":...}], "is_error":True}`；`tool_result_error` **只认显式失败标志**（`is_error`/`isError`/`success is False`），避免把普通文本误判为错误；schema 归一化 + LRU 缓存；调用前 jsonschema 校验、自动补 default、生成中文可执行提示（「缺少必填参数 'x'（类型；描述）」）。注册表 `builtin_mcp.yaml`（能力域、优先级、开关），`importlib` 按 mtime 热加载；同名工具保留高优先级域，总数上限 200。
- 安全：`mcp_path_guard`——**一律 `os.path.realpath`（normpath 挡不住软链）、fail-closed、根目录由调用方显式给出**（起因是安全审计 P0：工具参数由模型可控 = 以服务端身份任意读写文件并外传）。
- 技能：`ai_skills/{local|official|partner}/{技能ID}/v{版本}/`（`SKILL.md` + `skill.json` + references/scripts/templates），多版本目录并存；系统提示只写「已加载技能」的调用名表；agent 可在会话内创建技能并自动生成下一版本号。
- 编排：双底座 `AGENT_RUNTIME ∈ {claude_sdk, deep_agent}` 部署后冻结。四层权限护栏（内置工具白名单、allowed/disallowed、PreToolUse 守卫按角色作用域拒绝且**禁止模型指定子 agent 的 model/isolation/background**、业务门禁）。`_checked_responses` 把空响应或非 `end_turn` 的终止标成 `[MODEL_RESPONSE_INVALID]` 由上层重试。Deep 侧标配四个中间件：**输出截断守卫**（响应被截断或非法时整轮丢弃、带纠正指令重试一次，被丢弃轮次的 usage 累加到下一轮）、token 刷新（403 重取凭据最多 3 次）、内置工具策略（既从 `request.tools` 移除禁用工具，也拦截模型伪造的调用）、工具状态归一（异常与非零退出都标 error）。
- **上下文预算工程（最有含金量）**：`ToolPresentation`——被授权的工具按组折叠，≥4 个才折叠，模型先调 `discover_tools(group)` 下一轮才可见；`ResultWindow`——读取类工具 >16K 字符的大结果只保留头尾，正文存入有界归档（8MB），模型用 `result_read(result_ref, offset)` 分页取回而不必重跑工具；`duplicate_result`——与历史回执完全相同的大段结果替换成一句引用；`analysis` 模式只暴露只读工具。身份用 contextvars 逐 turn 绑定（demand_id/user_id 只来自当前 turn，不取自环境变量或模型入参；清除时必须带本轮 demand_id 防止摘掉下一轮身份）；`context_init_gate_hooks` 在写文件/执行/委派之前强制先调上下文工具。
- **后台终端（对 coding agent 最直接可用）**：每条命令一个 job；stdout/stderr 分别落盘为有界日志（16MB、保留 7 天）带脱敏；限额每轮累计 32 条、同时 4 条、超时 ≤600 秒；Windows 用 Job Object 纳管后代进程整树回收；配套 `terminal_status`（描述写明「运行中不等于成功」）、`terminal_output`（按字节偏移分页，`wait_seconds` 最长 30 秒，描述写明「eof 不代表进程结束」）、`terminal_stop`；命令结束后完成通知连同退出码与日志摘要注入模型。
- 沙箱：控制面与执行面解耦——Portal 进程保留 LLM 调用、落库与权限校验，容器只做文件/Bash/构建，**密钥零入容器**。
- 流式：独立 websockets 服务（9099）；delta 先进内存、节流后推，完整块落库后再推一次校准快照并清缓冲；断线重连时补推所有待回复交互并重置游标使下一次推送为全量；客户端可主动发 `demand_stream_sync`。SSE 只用于语音/升级进度。
- 任务：需求状态机 `0 / 10 / 11 / 15 待用户确认 / 16 待AI续跑 / 20 / 90 / 99`；数据库层 CAS 领取（仅 `status in (0,16)` 时更新并 `retry_count+1`，超上限转 99）；每会话串行只取队头；跨进程文件租约内容为 pid + 进程创建时间（防 pid 复用误判）；重试默认 3 次，凭据类失败单独指数退避（30s/1m/5m/10m/30m 封顶）写进任务 JSON。文档**写时复制版本化**（编辑前新建一行带 `parent_version_id`，完成后再切当前版本指针）。
- 桌面壳是 Go/Wails v2（不是 AGENTS.md 写的 Electron）：只管单实例、托盘、窗口与 Python 子进程；启动时生成随机 bridge token 写进子进程环境；Python 侧 `/desktop/bridge/<method>` 只允许回环 + 常量时间比较 token，注入 JS shim 让前端零改动。自动更新是独立 updater 进程（等互斥量 → 静默安装 → 重启 → 写 state.json 上报），下载带 SHA256 校验。升级链路 `upgrade_agent`：步骤化状态机把状态写进 state.json、靠「取消文件存在」取消、**能自举**（旧引导层跑完第 1–4 步后启动新包 runner 从第 5 步继续）。迁移执行器：新库执行最大版本终态基线再跑增量，存量库只跑大于当前版本的脚本；单脚本单事务，失败回滚不标记并停止后续。
- 可观测：`DailyFileHandler` 按天切分、多进程按 pid 分文件、`TraceContextFilter` 自动附带 request_id/demand_id/session_code；HTTP 入口统一 `X-Mai-Request-Id`；按 `MODEL_PRICING_JSON` 估成本（缓存读默认输入价 0.1、缓存写 1.25）；每 5 秒采样上下文占用推前端。
- 最该避免：平行重复的层（两套数据层、139 个同名模型、7 个 `login_required`、三套迁移目录）；巨型文件（`unified_demand_job.py` 7095 行、`document_routes.py` 11205 行、`path_allowlist_hooks.py` 用 2749 行正则做安全边界而自家设计文档承认是短板）；配置来源过多互相覆盖；模块名与实际不符（`sys_mcp` 不是 MCP server）；**对 AI 协作开发的约束靠文档禁令而非工具**（应上 pre-commit 钩子与 CI 门禁）。
