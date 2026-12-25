# 豆沙包coding — 本地 Coding Agent

[![CI](https://github.com/zxh0305/coding-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/zxh0305/coding-agent/actions/workflows/ci.yml)

一个跑在本机的 AI 编程助手：你在网页里用自然语言提任务，它在指定的本地文件夹里读代码、改文件、跑命令，并把执行过程实时展示给你看。

后端运行时为 FastAPI/uvicorn（第一层传输改造后），回合编排基于 **LangGraph 状态图 + SqliteSaver 检查点**（进程崩溃/重启后进行中的回合自动续跑）；工具与提示词层保持自研。前端原生 HTML/CSS/JS（无构建步骤）。前后端分离，数据全部落在本机。

```
 浏览器 frontend/                     后端 backend/
┌──────────────────┐      ┌──────────────────────────────┐      ┌──────────────┐
│ 任务列表（多会话） │      │ FastAPI 运行时 (server/)      │      │   LLM API    │
│ 执行过程时间线     │◀───▶ │ LangGraph 回合编排(agent_graph)│◀────▶│ OpenAI 兼容  │
│ 上下文容量/模型/   │ SSE  │ 段方法 + 工具循环 (agent.py)   │      │ / Anthropic  │
│ 工作区切换        │      │ 权限闸门 · 压缩 · 记忆 · 技能   │      └──────────────┘
└──────────────────┘      └──────────────────────────────┘
                                         │
                                  workspace/  ← Agent 的工作区（可切换）
```

---

## 一、它能做什么

给 agent 一个自然语言任务，它会自己拆解、调用工具、验证结果：

| 任务示例 | 触发的完整循环 |
|---|---|
| `工作区里的 demo.py 有个 bug，2+3 应该等于 5，修复并验证` | 读代码 → `apply_patch` 改 → `run_bash` 跑验证 |
| `在工作区新建一个猜数字小游戏，写完自己玩一轮验证` | 自建项目并自测 |
| `帮我看 workspace 里哪个文件最长` | `grep` / `list_dir` 类侦察任务 |

输入框还支持**附件**：点 📎 或直接选择文件，图片（≤4MB）作为视觉输入发给模型，文本/代码文件（≤5MB）存入会话附件区、模型用 `read_attachment` 工具按需分页读取；历史任务里也会回放。附件按会话隔离存放在 `data/attachments/<会话id>/`（在 `data/` 下，不进 git、不污染工作区），会话删除时一并清理。

**界面构成**：左侧任务列表（多会话）、中间执行过程实时时间线、底部工具栏（上下文容量 / 权限模式 / 工作区 / 文档 / 模型切换）、右侧文档栏（agent 生成的 Markdown 汇报与方案，与主区并列、可拖拽调宽、可收起）。

左侧任务列表按项目文件夹分组：拖动文件夹行首的 ⠿ 抓手可以调整文件夹顺序，点文件夹名折叠/展开；顺序与折叠状态保存在本浏览器（localStorage），换设备回到默认的按名排序。同一文件夹内的任务行也能用行首的 ⠿ 拖动排序，但列表以最近更新为准，刷新后会恢复按时间排序（任务归属由工作区决定，拖动不改数据）。拖动排序需要鼠标；手机端隐藏抓手，仍可点击折叠/切换。

---

## 二、快速开始

```bash
python3 start.py
# 自动安装项目依赖，浏览器打开 http://127.0.0.1:8000
# 登录后，在「模型配置」填 API Key（可顺便改 Base URL / 模型名）→ 保存 → 直接对话
```

也可以继续用命令行版（与网页共用同一份 `.env` 配置）：

```bash
python3 backend/cli.py                    # 交互式多轮对话
python3 backend/cli.py "37*89+100 等于多少"  # 单次提问
```

配置方式二选一：网页「模型配置」面板（自动写回 `.env`），或手动编辑 `.env`（模板见 `.env.example`）。

---

## 三、系统架构

### 3.1 分层总览

```
┌─ 前端 frontend/ ─────────────────────────────────────────────┐
│  index.html   页面结构                                        │
│  app.js       fetch 命令接口 / EventSource 常驻事件流 / 渲染    │
│  style.css    样式（含文档栏、时间线、缩略导航条）              │
└──────────────────────────────────────────────────────────────┘
        │ POST 命令（提交输入）        ▲ SSE 事件流（过程事件）
        ▼                             │
┌─ 后端 backend/ ─────────────────────────────────────────────┐
│  server/        FastAPI/uvicorn 运行时（原生 async SSE +      │
│                 LegacyShim 适配层 + 热路径原生路由 + 流式 shim）│
│  routes/        API 路由 mixin（会话/聊天/权限/实验/记忆…）     │
│  agent_graph/   ★ LangGraph 回合编排（五节点图 + SqliteSaver   │
│                 检查点 + 崩溃续跑 + 双模式开关）                │
│  agent.py       ★ 回合循环段方法（图节点委托的唯一真相源）       │
│  events.py      每会话事件总线（seq + 环形缓冲 + 补发计划）      │
│  tools.py       工具注册表 + 统一执行器（错误兜成信封）          │
│  code_tools.py  ★ coding 工具集（读写 / patch / grep / bash）   │
│  doc_tools.py   文档工具（写会话文档，供右侧面板查看）           │
│  git_tools.py   Git 只读查询（供前端提交记录浮窗）              │
│  llm_client.py  LLM 客户端（OpenAI 兼容 + Anthropic 双协议）    │
│  permissions.py 最小权限闸门（allow / deny / ask 三态）         │
│  memory.py      持久记忆（索引 / 正文分离 + 轮末自动提取）       │
│  system_prompt.py  系统提示词（人格 + 工作守则 + 工具纪律）      │
│  db.py          SQLite 存储层                                 │
│  services/      会话服务层（回合 runner / 输入队列 / 压缩…）    │
│  contracts/     事件契约（前后端共同schema的唯一真相源）        │
│  logger.py      日志（按天切分 / 自动清理）                     │
│  ui.py          终端彩色输出（CLI 用）                         │
└──────────────────────────────────────────────────────────────┘
        │                             │
        ▼                             ▼
   data/agent_data.db            workspace/（Agent 的工作区）
```

### 3.2 一次任务的完整生命周期

1. **提交**：前端 `POST /api/sessions`（新任务）或 `POST /api/sessions/<id>/messages`（已有任务），**立即返回** `{session_id, nonce}`，不等待执行结果。
2. **排队**：回合在后台线程执行，同一会话一把锁——同一任务的多次提交**自然串行排队**，不同任务**并行**互不干扰。
3. **执行**：回合编排默认走 **LangGraph 状态图**（`agent_graph/`）——五节点图（prepare/request/digest/tools/wrap_up）委托 `agent.py` 的段方法推进轮次，事件边跑边产出（模型思考、工具调用、工具结果、回答分片、用量统计）；每条节点边界把循环游标写入 **SqliteSaver 检查点**，进程崩溃/重启后进行中的回合**自动从断点续跑**。设 `AGENT_ORCHESTRATION=legacy` 可回退到手写循环（保留一个版本周期的回退开关）。
4. **推送**：所有过程事件经 `events.py` 的每会话事件总线统一分配 `seq`、写入环形缓冲，再由常驻 SSE 连接 `GET /api/sessions/<id>/events` 推给前端。
5. **收尾**：回合结束发 `done` / `turn_end`；回答完整落盘 SQLite；视条件触发上下文压缩与记忆提取。

### 3.3 命令与事件解耦（关键设计）

**POST 只入队、立即返回；过程事件全部走常驻 SSE 通道**——这是整套实时体验的地基（图路径下事件同样按 yield 时序经 FIFO 队列实时转发，权限等待期间确认卡照常出现）：

- 前端用一条 `EventSource` 常驻连接，浏览器断线会自动重连并携带 `Last-Event-ID`；前端另在 `localStorage` 记每会话最近 `seq`，刷新后用 `?since=` 补发，**接上正在进行的回合**。
- 后端环形缓冲（500 条）补发缺口，缺口过大则发 `resync` 让前端全量刷新；每 15 秒发 `: ping` 心跳防代理掐连接。
- 回答分片（delta）按消息 `mid` 归并进同一气泡，不产生"多条回答"的视觉噪音。

### 3.4 运行时开关与回退

两轮大架构改造各留一个"一键回旧"的保险丝，默认走新路径：

| 环境变量 | 切换什么 | 默认 |
|---|---|---|
| `AGENT_ORCHESTRATION` | 回合编排：`langgraph`（状态图 + 检查点续跑）/ `legacy`（手写循环） | langgraph |
| `AGENT_TRANSPORT` | 传输层：FastAPI/uvicorn 主运行时 / 旧 ThreadingHTTPServer 环回代理 | fastapi |

两个 legacy 开关都是**验收后的观察期保险丝**：保留一个版本周期（30 天无回退使用）后按退出标准移除。

### 3.5 一轮工具调用期间，消息历史长什么样

问 `工作区里有哪些文件` 后，`agent.history` 依次变为：

```python
[
  {"role": "user",      "content": "工作区里有哪些文件"},
  {"role": "assistant", "content": None,
   "tool_calls": [{"id": "call_1", "type": "function",
                   "function": {"name": "list_dir",
                                "arguments": "{}"}}]},                              # ①
  {"role": "tool",      "tool_call_id": "call_1",
   "content": "{\"ok\": true, \"path\": \".\", \"result\": [{\"name\": \"demo.py\", \"type\": \"file\", \"bytes\": 88}]}"},   # ②
  {"role": "assistant", "content": "工作区里有一个 demo.py 文件（88 字节）。"}            # ③
]
```

① 模型不再输出文字，而是输出一段结构化的"调用请求"（`arguments` 是 **JSON 字符串**，不是 dict）。② 请求不会被自动执行——是本地 `execute_tool` 跑完，把结果作为 `role=tool` 消息塞回历史（`tool_call_id` 必须与请求配对）。③ 模型看到结果后产出最终回答，循环结束。

每轮请求都会把**从 system 开始的完整历史**发给 API——LLM 无状态，"记忆"完全靠客户端重发历史实现。唯一的例外是**上下文压缩**（见 5.6）。

---

## 四、工具系统

工具采用**三段式**：实现函数 → schema（给模型看的说明书）→ 注册表。`tools.py` 统一执行：把 schema 暴露给模型，执行时注入 `ToolContext`（工作区路径、本轮图片、看图后端），并把任何异常兜成 `{ok:false, error, hint}` 信封返回给模型，而不是让循环崩掉。

| 工具 | 作用 |
|---|---|
| `read_file` | 读取工作区内文件（带行号） |
| `write_file` | 新建文件或整文件覆盖 |
| `apply_patch` | 锚定原文的精确编辑（首选改代码方式） |
| `list_dir` | 列出目录一层内容 |
| `grep` | 正则搜索文件内容，返回文件 + 行号 + 原文 |
| `run_bash` | 执行 shell 命令（高危清单 + 可配超时，30s 默认 / 600s 上限） |
| `analyze_image` | 借支持视觉的模型"代为看图"，把描述返回给主模型 |
| `create_doc` | 生成 / 更新会话 Markdown 文档（右侧面板查看） |
| `todo_write` | 维护多步任务的待办清单（状态 pending / in_progress / done，前端渲染清单卡） |

**权限闸门**（`permissions.py`）在工具执行前介入，三态判定：

- `allow` 放行（模型无感）；
- `deny` 拒绝，原因以工具结果回填给模型（模型据此改道，绝不静默失败）；
- `ask` 暂停回合，经 SSE 弹确认卡片请用户决定。

判定次序 **deny > ask > allow**（最严者胜）。前端工具栏的四种模式映射到这套规则：**只读**（写文件与执行命令每步确认）、**受限**（`run_bash` 走白名单——查看/搜索/git 只读自动放行，名单外先确认）、**确认**（日常操作自动放行，删除/推送等高危先确认）、**完全访问**（全部放行）。规则来源两级：代码内置默认 + 用户规则（存 `settings` 表，按工作区隔离）。

> 安全坦白：这是「防误操作 + 强制人工确认」的闸门，**不是沙箱**。`run_bash` 拿到的是真实 shell，工作区只是 `cwd` 不是牢笼；真正要铁桶就上 Docker。

---

## 五、核心设计点

### 5.1 工具报错不抛异常

工具失败时把错误字符串作为**正常工具结果**返回给 LLM，模型看到 `{"error": ...}` 后能自己纠正参数重试。实测：`python` 不存在时模型会自己换 `python3`。

### 5.2 apply_patch 的"锚定原文"编辑协议

参照 Aider 的 SEARCH/REPLACE 思路：`search` 必须逐字符匹配且唯一。失败模式只有"找不到"和"多处匹配"两种，都能反馈给模型自纠。比整文件重写省 token，比 diff 格式抗幻觉。

### 5.3 工作区隔离与边界保护

- **越界保护**：路径 `resolve()` 消解 `../` 后校验必须仍在工作区内，`/etc/passwd`、`../../.env` 一律被拒。
- **按任务隔离**：每个任务可单独切换工作区（工具栏切换，或设为"新任务默认"）。解析链为「任务自选 → 用户默认 → 项目 `workspace/`」。
- **ToolContext 注入**：工作区路径不进全局环境变量，而是随 `ToolContext` 注入到每次工具调用——切换某任务的工作区不影响其他正在跑的任务，并发会话也不会串图片数据。

### 5.4 防死循环：提醒而非砍停

- **收尾轮**：`max_rounds`（默认 40）跑满后不再"强制砍停"，而是注入一条合成 user 指令（`_synthetic` 标记：发给模型保留、落库跳过、不发事件），以 `tools=None` 再请求一轮，回合以模型自己的真实总结收场（`done(stopped_reason="max_rounds")`）。
- **指纹提醒**：同一工具 + 相同参数连续 3 次注入"换做法"提醒；轮数接近上限时注入"收敛"提醒。每回合总预算 3 条。
- 哲学：防失控靠**模式检测 + 提醒让模型自纠**，不靠计数砍停。

### 5.5 多协议适配层

每个供应商可配 `api_format`：`openai`（`/chat/completions`）或 `anthropic`（`/v1/messages`）。适配器把 Anthropic 的请求 / 响应 / SSE **双向转换**成 OpenAI 消息格式，对外接口完全一致，`agent.py` 与前端零改动。

已处理的差异点：system 提示为顶层字段、工具参数用 `input_schema`（对象）而非 `arguments`（字符串）、`tool_use` / `tool_result` 是 content 块且工具结果挂在 user 消息上、user / assistant 必须交替（相邻合并）、`max_tokens` 必填、SSE 事件为 `message_start` / `content_block_delta` / `input_json_delta` / `message_delta`。要接 OpenAI Responses 等新协议，在 `create_client` 工厂加一个分支即可。

### 5.6 上下文压缩（两套视图，一个真相）

一轮回答完全结束后，若估算的 prompt tokens 超过窗口 80%，就把"除首条用户消息外的中段历史"交给同一个 LLM 压成一条中文摘要（必保：任务目标 / 已完成改动 / 关键文件路径 / 未完成事项 / 用户偏好），保留最近 6 条不总结。

- **数据库和前端时间线永远保留完整历史**——压缩只在 `_messages_for_model()` 构建的**模型视图**里生效：插入一条 `role=compact` 的边界标记，构建视图时遇边界就用摘要替代之前段落；首条用户消息逐字保留，连续压缩只认最后一条边界。
- 两个暗坑都有防护：① 切点必须落在完整对话回合之间（否则服务端 400），`_compact_split` 会左移到合法位置；② 压缩后 token 校准系数作废，退回粗略系数等下一轮重校准。
- 前端只收到 `compacted` 事件，渲染"以上已压缩"分隔卡片（点开可查摘要原文）。失败自动跳过、下轮重试。

### 5.7 上下文容量估算

没有本地分词器，用"服务商返回的真实 `prompt_tokens` ÷ 上次请求总字符数"校准出每字符 token 系数，再按 系统提示词 / 工具定义 / 用户消息 / 助手回复 / 工具结果 的字符占比分摊——是估算值，但量级和占比可信。缓存命中率直接用服务商返回的 `prompt_cache_hit_tokens / prompt_cache_miss_tokens`。

### 5.8 持久记忆

参照 ZCode 的记忆设计：每条记忆一个 md 文件（frontmatter + 正文一段话），索引文件 `MEMORY.md` 一行一条。注入时**只注入索引**，模型判断需要正文时自己用 `read_file` 打开——索引常驻 system 的开销可控，正文按需读取不占上下文。

轮末自动提取：后台 daemon 线程跑，每会话一把提取锁实现单飞（上次未完成则本次跳过）；全程静默，不发 SSE 事件、不写数据库，失败只进日志、下轮自然重试。

### 5.9 视觉能力与 analyze_image

管理面板里每个模型可勾选"视觉"（`provider_models.vision`）。主模型没勾视觉时：发给它的消息自动剥离图片、替换成文字提示（否则不支持视觉的服务商会直接报 400）；同时 `analyze_image` 工具借任意勾选了视觉的模型"代为看图"，把文字描述返回给主模型——**用工具补偿模型短板**。

### 5.10 流式链路（四层各有关卡）

| 层 | 关卡 |
|---|---|
| ① LLM | `stream:true` 时工具调用**分片**到达，须按 `index` 累积拼接 `arguments`；`stream_options: include_usage` 拿用量（不支持时自动降级重试）；`tool_choice` 必须与 `tools` 成对出现；瞬态错误（429 / 5xx / 连接失败）在请求发出前退避重试（优先 `Retry-After` 封顶 30s，否则 2s/4s），等待期间可被「停止」打断 |
| ② Agent | 核心循环重构为 `run()` 生成器，边跑边产出事件，usage 跨轮累计 |
| ③ 后端 | SSE 推送，刻意用 HTTP/1.0"关闭连接即结束"语义，免写 chunked 分块；`wbufsize=0` 保证每次 write 直达网络 |
| ④ 前端 | `EventSource` 常驻连接（自动重连 + `Last-Event-ID`）；`localStorage` 记每会话最近 seq，刷新后 `?since=` 补发；delta 按 `mid` 归并 |

### 5.11 稳定性防线（每条都有单测）

这些是"出问题时不静默、不挂死、不污染数据"的具体措施。共同取向：**宁可当场
报错，也不把半截结果当成完整结果存下来**。

| 防线 | 防的是什么 | 实现在哪 |
|---|---|---|
| **流终止判定** | 服务商把连接**干净关掉**（发 FIN 但不发 `[DONE]`）时，`for line in resp` 会正常结束——与"模型说完了"无从区分，半截回答会被当成完整回答**永久落库**。现在显式判定终止标记 / `finish_reason`：纯文本截断 → 保留内容 + 在回答里如实标注；**已攒出工具调用** → 直接抛错（绝不拿半截 JSON 参数去改文件/跑命令） | `llm_client._classify_stream_end` + `agent._tail_answer` |
| **超时杀进程组** | `subprocess.run(timeout=)` 只杀直接子进程（`sh`），复合命令 fork 出的孙进程会被 init 收养后继续跑。实测 `sleep 300 & sleep 300` 超时后两个 sleep 全部存活——被掐掉的 `npm install`/dev server 会一直吃 CPU、占端口。现在 `start_new_session` 自成进程组 + 超时 `killpg` 整组，并**返回已产生的部分输出**供模型判断 | `executor._kill_process_group` |
| **装配注入完备性** | 注入点漏赋值会留下恒为 `None` 的占位，直到请求走到那行才 500（真实事故：`GET /api/sessions` 每次 500，前端任务栏整条空掉）。现在装配完成即刻校验服务的每一个注入点，**坏启动而不是坏用户页面** | `app._assert_hooks_installed` + `busref.assert_installed` |
| **权限待确认收敛** | `open_requests → wait_all → apply_decisions` 中间异常会留下残留条目；残留的规则键占住 `claimed` 集合，使该规则**从此不再弹确认卡**并被强制按拒绝处理。现在 `try/finally` 无条件收敛 | `permissions.close_pending` |
| **会话删除清干净内存态** | 以 `sid` 为键的内存 dict 只增不减，长期建/删会话会无界增长。现在删除时逐项 `pop`（含此前漏掉的锁表与模型指纹），且不误伤其它会话 | `routes/sessions._delete_session_cleanup` |
| **回合收尾单一真相** | "回合结束"有两个来源（`turn_end` 事件、断线后 `caught_up.running=false` 的判定），此前各写一份收尾逻辑，异常路径漏了"推进排队队列"→ 排队消息永久卡死，且新消息会**插队**到积压消息前面。现在两条路径走同一份动作清单 | `queue_state.endRound` + `app.applyRoundEndActions` |
| **排队消息持久化** | 刷新/关标签页会让排队中的消息**静默消失**（用户以为发了）。现在按会话存 `localStorage`，切回时恢复并提示 | `app.persistQueue/restoreQueue` |

前端因此形成与后端一致的"纯逻辑 + 单测"三层：`blocks.js`（数据→结构）、
`render_blocks.js`（结构→DOM）、`queue_state.js`（状态→动作）。**回合编排第一次
有了不依赖浏览器的手动点击就能跑的单测**——这正是那类"刷新后状态不对"的 bug
反复出现的原因。

### 5.12 其他

- **assistant 的工具调用消息必须原样回填历史**——否则出现"没有请求却冒出工具结果"的悬空消息，服务端直接 400。
- **`run_bash` 高危命令黑名单 + 权限闸门三态判定**——rm -rf / sudo / git push 等先弹确认，不靠模型自觉。
- **前端一律用 `textContent` 渲染**——不拼 `innerHTML`，天然防 XSS。
- **发给模型前剥离 `_` 前缀内部字段**——部分服务商会拒绝未知字段。

---

## 六、数据存储

全部落盘在 **`data/agent_data.db`**（SQLite 单文件，标准库 `sqlite3`）：

| 表 | 存什么 |
|---|---|
| `sessions` | 任务列表：标题、创建/更新时间、归属用户、各自的工作区 |
| `messages` | 消息历史：**稳定身份 `mid`（uuid4）+ 显示序 `ord` + 正文**。每轮只增量写入新消息；压缩后额外含 `role=compact` 边界标记（原文不删）。单条超 64KB 时正文外置到 `data/artifacts/<会话>/<mid>.json`，行内只留 head/tail 摘要 |
| `message_usage` | 消息级统计（prompt/completion/cached tokens + 完整 `_stats` JSON），与正文分离存储 |
| `providers` | 模型供应商：名称 / Base URL / API Key / 启用状态 / 默认上下文窗口 |
| `provider_models` | 供应商下的模型：模型名 / 上下文窗口 / 启用状态 / 是否视觉 |
| `settings` | 键值设置（全局默认模型 `active_model`、权限规则等） |

- **schema 升级**用 `PRAGMA user_version` + 有序迁移列表（`db.MIGRATIONS`），启动时只补执行未到达版本。
- **会话恢复按窗口加载**：压缩边界之前的消息不进内存，内存占用与当前窗口成正比。
- **显示序 `ord` 留 1024 间隔**、压缩边界取两侧中点，实现零重写；间隔耗尽时自动整会话重编号兜底，并推 `history_renumbered` 让前端重拉时间线。
- 首次启动把 `.env` 里的 LLM_* 配置导入为"默认"供应商；此后网页「管理模型」的改动写入数据库（"默认"供应商的 Base URL/Key 改动会同步回 `.env`，保证命令行版一致）。
- API Key 以明文存本机库中，接口回显一律打码；`data/` 整体已加入 `.gitignore`。

---

## 七、HTTP API

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/sessions` | POST | **提交输入并创建任务**：立即返回 `{session_id, nonce}`，回合后台串行执行 |
| `/api/sessions/<id>/messages` | POST | **提交输入**（任务已存在时用） |
| `/api/sessions/<id>/events` | GET | **常驻事件流（SSE）**：回合过程事件的唯一出口，带 `seq`；支持 `Last-Event-ID` / `?since=` 补发，缺口过大发 `resync` |
| `/api/sessions` | GET / DELETE | 任务列表；`?session_id=` 删除任务 |
| `/api/sessions/<id>/messages` | GET | 历史消息（分页回放，默认最近 100 条；`?before_ord=&limit=` 向上翻页） |
| `/api/sessions/<id>/artifact` | GET | `?path=` 读取外置归档消息原文（realpath 白名单校验） |
| `/api/sessions/<id>/docs` | GET | 会话文档列表；带 `?name=` 读单个 md 原文（仅 .md，realpath 白名单校验） |
| `/api/context` | GET | `?session_id=` 上下文容量（token 数 + 构成占比 + 缓存命中率；窗口分母按该任务的模型） |
| `/api/models` | GET | 可用模型列表（供工具栏切换；带 `?session_id=` 时 `active` 返回该任务的模型） |
| `/api/active-model` | POST | 切换模型：带 `session_id` 只改该任务；不带改**全局默认**（新任务的初始模型） |
| `/api/providers` | GET | 供应商列表（含模型，Key 打码） |
| `/api/providers/save` `/delete` | POST | 新建/更新供应商；删除（"默认"不可删） |
| `/api/providers/models/save` `/delete` | POST | 供应商下的模型增改/删除 |
| `/api/providers/test` | POST | **测试链接**：发一次真实 ping，返回延迟或错误 |
| `/api/config` | GET / POST | 读取 / 修改配置（POST 写回 `.env`，留空字段保持不变） |
| `/api/workspace` | GET / POST | 查看/切换工作区（按任务隔离） |
| `/api/fs/dirs` | GET | 列出某目录的子目录，供选文件夹弹窗逐级浏览 |
| `/api/tools` | GET | 已注册工具的 schema |
| `/api/reset` | POST | 清空服务端对话历史 |

**几个值得注意的后端设计**：配置变更后按需重建 Agent 但**保留对话历史**；同一任务回合按会话锁串行（并发提交自然排队，不同任务并行）；命令与事件解耦（见 3.3）；未配置 Key 时返回 400 加友好提示，而不是让服务崩掉。

---

## 八、日志

终端输出之外，所有事件完整写入 **`data/logs/agent.log`**（Web 版和 CLI 版共用）：每次提问、每轮发给 LLM 的完整 payload、LLM 原始返回、工具调用、错误堆栈。

- **按天切分**：每天零点归档为 `data/logs/agent.log.2026-09-19`，当天日志始终在 `agent.log`；
- **自动清理**：默认保留最近 14 天（`.env` 里 `LOG_KEEP_DAYS` 可调）；
- **可调项**：`LOG_DIR` 换文件夹、`LOG_LEVEL=INFO` 关掉 payload 全量记录。

实时追看：`tail -f data/logs/agent.log`。日志包含对话内容，别原样贴到公开场合。

---

## 九、安全边界（务必了解）

- 路径越界（`../..`）会被拦截；`sudo`、`rm -rf`、`curl | sh`、`find -delete`、工作区外的 `mv/tee` 等高危命令会先弹确认卡（匹配前会剥掉 `env`/`nice`/`xargs`/`bash -c` 等透明包装）；bash 默认 30 秒超时，模型可传 `timeout` 放宽到 600 秒。
- **但这是防护，不是沙箱**——前端可把工作区切到任意本地文件夹（含重要数据的目录请三思）。
- 重要数据先备份；无人值守场景请上 Docker 隔离。
- **Web 服务默认绑 `0.0.0.0`**（方便局域网访问，启动时会打印局域网地址），并附带 `share.sh` 一键 Cloudflare 公网隧道。带着这套能力（能读写你磁盘、跑任意 shell、持有你的模型 Key）暴露到公网，只有一层简单登录挡着——**请只在可信任的网络里用，公网场景务必自行加反向代理与 HTTPS**。
- API Key 明文存于本机数据库，接口回显打码，`data/` 不进 git。

---

## 十、目录结构

```
coding-agent/
├── backend/          # 后端源码平铺，tests/ 与 manual/ 分类收纳
│   ├── app.py        # legacy 装配入口（API mixin 装配 + 服务钩子）
│   ├── server/       # ★ FastAPI/uvicorn 主运行时（原生 async SSE、LegacyShim 适配、热路径原生路由、流式 shim）
│   ├── routes/       # API 路由 mixin（sessions/chat/permissions/experiments/memory…）
│   ├── agent_graph/  # ★ LangGraph 回合编排（五节点图 + SqliteSaver 检查点 + 崩溃续跑 + 双模式开关）
│   ├── agent.py      # ★ 回合循环段方法（图节点委托的唯一真相源）
│   ├── cli.py        # 命令行版入口
│   ├── code_tools.py # ★ coding 工具集：工作区 + 读写/patch/grep/bash
│   ├── browser_tools.py # 可操作 Chromium 窗口：接管/交回/页面读取/按键/视觉分析（可选依赖 playwright）
│   ├── attachment_tools.py # 会话附件：按需分页读取用户上传的文本/代码
│   ├── archive_tools.py # 历史会话归档/恢复
│   ├── doc_tools.py  # 文档工具：写会话 Markdown（右侧面板查看）
│   ├── git_tools.py  # Git 只读查询（前端提交记录浮窗）
│   ├── llm_client.py # LLM 客户端（OpenAI 兼容 + Anthropic）+ .env 读写
│   ├── tools.py      # 工具注册与统一执行器
│   ├── services/     # 会话服务层（回合 runner / 输入队列 / 模型解析 / 消息组包…）
│   ├── contracts/    # 事件契约（EVENTS 表：事件名→必填/可选字段）
│   ├── db.py         # SQLite 存储层（data/agent_data.db，超大正文外置）
│   ├── events.py     # 每会话事件总线（SSE 常驻事件流 + 断线补发）
│   ├── memory.py     # 持久记忆（<workspace>/.agent-memory/，索引/正文分离）
│   ├── system_prompt.py # ★ 系统提示词（末尾 import 拼接记忆契约）
│   ├── permissions.py   # 最小权限闸门（allow/deny/ask 三态规则 + 四种模式）
│   ├── logger.py     # 日志配置（data/logs/，按天切分，自动清理）
│   ├── ui.py         # 终端彩色输出（CLI 用）
│   ├── tests/        # 单元测试（仓库根：.venv/bin/python -m pytest backend/tests/）
│   └── manual/       # 真机手测脚本 + 迁移演练 + 冒烟脚本（node backend/manual/smoke_*.js）
├── frontend/
│   ├── index.html    # 页面结构：任务列表 + 对话区 + 文档栏 + 各种浮窗
│   ├── app.js        # 前端逻辑：fetch API、EventSource、渲染、交互
│   ├── blocks.js / render_blocks.js # 回合块状态机与渲染（实时/回放两条路径）
│   ├── md.js         # Markdown 渲染引擎（vendor marked/DOMPurify/hljs，白名单消毒）
│   ├── mode.js       # 权限模式切换
│   ├── *.test.mjs    # 前端单元测试（node --test，Node 原生 runner，零依赖）
│   └── vendor/       # 第三方库本地副本（marked、DOMPurify、highlight.js）
├── web/              # React 19 实验前端（构建产物挂 /v2，未达 100% 对等不替代 frontend/）
├── data/             # 全部运行时数据（不进 git）
│   ├── agent_data.db # SQLite 数据库：任务、消息历史、供应商与模型配置
│   ├── checkpoints/  # LangGraph SqliteSaver 检查点（崩溃续跑游标）
│   ├── artifacts/    # 超大消息正文的外置 JSON
│   ├── attachments/  # 会话附件（按会话 id 隔离）
│   ├── browser-profiles/ # 内置浏览器的独立 profile（带登录态）
│   ├── docs/         # agent 生成的会话文档
│   ├── logs/         # 运行日志（按天切分）
│   └── backups/      # 手工备份
├── workspace/        # Agent 的默认工作区（每个任务可单独切换）
├── docs/             # 调研笔记（coding agent 选型报告等）
├── share.sh          # 一键启停：后端 + Cloudflare 公网隧道
├── .env              # 你的私密配置（不进 git）
├── .env.example      # 配置模板
└── .gitignore
```

---

## 十一、常见问题

**报 `SSL: CERTIFICATE_VERIFY_FAILED ... self-signed certificate in certificate chain`？**

不是网络被劫持。python.org 官方安装版 Python 不读 macOS 钥匙串，自带的可信根证书库是空的；信任库为空时 OpenSSL 会把证书链尾部的正常根证书（如 DigiCert Global Root G2）也误报成 "self-signed certificate in chain"。修复任选其一：

- 项目内：`.env` 加一行 `SSL_CERT_FILE=/etc/ssl/cert.pem`（项目会把它读入环境变量）
- 全局：运行 `/Applications/Python 3.12/Install Certificates.command`（需管理员权限）

验证方法：`curl -sI https://api.deepseek.com` 走的是系统证书库，若 curl 通而 Python 不通，基本就是这个问题。

---

## 十二、开发

```bash
# 后端单元测试（pytest，仓库根直跑；含双模式对拍/检查点续跑/热路径 legacy diff）
.venv/bin/python -m pytest backend/tests/

# 前端单元测试（Node 原生 runner，零依赖；CI 同款命令，glob 自动纳入新文件）
node --test frontend/*.test.mjs

# 冒烟脚本：进行中回合 trace 的两条渲染路径（需 Node，不发请求）
node backend/manual/smoke_running_trace.js
node backend/manual/smoke_trace_takeover.js

# 真机手测脚本（临时库，可重复跑）
cd backend/manual
```

要扩展本项目，常见的三个入手点：

- **加工具**：在 `code_tools.py` 照抄三段式（实现 → schema → 注册表）。
- **改 agent 行为**：改 `backend/system_prompt.py`（人格与工作守则集中于此）；
  改**回合推进逻辑**则改 `agent.py` 的段方法——legacy 与 LangGraph 图两条路径共用同一份实现。
- **接新协议**：在 `llm_client.py` 的 `create_client` 工厂加一个适配器分支。

---

## 智序独立实验模式（第一阶段）

新增文件产物驱动的固定订单实验：两个可独立配置模型的成员，按 A→B/C→D 依赖串行执行，
每节点隔离历史与文件权限，运行时检查及独立最终验收分开，导出完整请求、工具、产物版本和真实用量。
登录后可从“实验”入口查看历史、配置并启动、停止实验及预览下载产物；命令行入口同时保留。
使用、历史归属关联、接口与结果口径见 [实验模式说明](backend/experiments/README.md)。现有聊天和数据库结构保持原样。


### 浏览器交互

浏览器工具会在运行后端的电脑上打开真实 Chromium 窗口。侧栏提供地址导航、刷新、接管、交回 Agent 和结束浏览器，不再展示截图列表。手动登录后，同一会话的工具使用相同页面和登录状态；新会话使用独立资料目录，不再自动复制系统 Chrome 资料。

手动接管会让后续 Agent 浏览器操作等待，已开始的操作先结束；点“交回 Agent”继续，停止任务可退出等待。窗口跨回合保留，显式结束或无人接管且空闲约30分钟后回收。关闭侧栏仅隐藏控制栏。

当前交付是本机独立窗口，尚非 ZCode 的桌面内嵌页面。远程访问时窗口位于部署电脑，不会出现在访问者设备；无桌面环境的服务器不支持此窗口模式。截图工具仅保留为模型视觉分析手段，不作为用户操作界面。

此批验证：后端882项、前端105项通过。隔离账号的真实窗口联调覆盖手动输入、Agent 共用页面、接管/交回、跨线程调用、页面刷新、关闭重开后的存储和手机布局；已回归补充当前任务与引用提问。

### 项目数据库与 SQL 工作台

先选项目，再点击顶部“数据库”，无需发送消息。支持 SQLite 与 MySQL，多连接列表中绿色表示实际连接可用、灰色表示断开，闪电按钮可连接/断开。每个连接由当前应用用户与项目隔离；修改配置会关闭旧连接，15分钟空闲自动释放。状态定期检查，服务重启后重新建立连接，不把历史成功记录当成在线状态。

左侧数据库/表目录支持搜索和分页；右侧查看字段、分页数据与完整单元格。SQL 编辑器可执行增删改、建表和其他单条语句，不按SQL类型设置应用级白名单，由MySQL账号权限或SQLite文件权限决定。修改立即提交，返回影响行数；表结构操作可能由数据库隐式提交，不能承诺统一回滚。连接丢失时不自动重试写入，先核对实际结果。多条 SQL 可保存为常用内容，选中其中一条再执行；支持 Ctrl/Cmd+Enter。

常用 SQL 可命名保存、选择、更新与删除，服务端保存在 data/database-snippets.json，刷新、退出或重新登录后仍可读取。当前编辑草稿与选中的连接额外保存在当前浏览器，加载SQL不会自动执行。

项目启动器自动安装MySQL驱动。连接密码存放在 data/database-connections.json，文件权限0600，不返回浏览器或模型；常用SQL文件同样0600。它们不是加密保险库。SQLite不自动创建新文件。结果上限200行、执行超时等资源预算仍保留。

Agent保留只读的database_query工具，并新增经权限确认、串行执行的database_execute；命令行示例：

```bash
.venv/bin/python backend/database_cli.py query --user 你的用户名 --workspace /项目绝对路径 --connection 连接ID --sql 'SELECT * FROM notes LIMIT 20'
.venv/bin/python backend/database_cli.py execute --user 你的用户名 --workspace /项目绝对路径 --connection 连接ID --sql "UPDATE notes SET title='updated' WHERE id=1"
```

Windows使用 `.venv\Scripts\python.exe`。CLI信任当前操作系统账号，不是公网身份认证入口；可用 `--file query.sql` 替代 `--sql`。MySQL需支持MAX_EXECUTION_TIME；不宣称兼容所有MariaDB版本。

### 克隆后运行（包含 MySQL 支持）

不依赖开发者电脑中的 MySQL 客户端、Homebrew 或全局 Python 包。需要 Python 3.11+，首次安装需要访问包源：

```bash
git clone https://github.com/zxh0305/coding-agent.git
cd coding-agent
python3 start.py
```

Windows 使用 `py start.py`。启动器在项目 `.venv` 内安装仓库声明的依赖；依赖未变化时不会重复安装。手动安装可用 `python -m pip install -r requirements.txt`。命令行查询也应使用该虚拟环境的 Python。

在应用里选择 MySQL，填写你要访问的 MySQL 服务地址、端口、库名和只读账号，点“测试连接”。不需要在应用电脑上安装 MySQL 服务。驱动支持 MySQL 8 的 caching_sha2_password 认证，相关依赖一并安装。

真实 MySQL 联调脚本 `backend/manual/smoke_mysql.py` 是开发测试工具，需要 mysqld 才能启动临时实例；正常应用运行完全不依赖该脚本或本机 mysqld。

### 独立数据库工作台

从左侧“数据库工作台”统一管理自己的 SQLite / MySQL 连接，无需先选择项目或发送消息。支持连接、断开、测试、编辑、重命名和删除连接配置；删除不会删除实际数据库。常用 SQL 和本机草稿按连接保存。原有项目连接会自动出现在列表中，旧 SQL 收藏首次打开时保留并迁移。

SQL 编辑器输入时会给出补全：表名、当前表的字段、常用关键字与语句片段；↑↓ 选择，Enter/Tab 插入，Esc 关闭，Ctrl/⌘+Enter 仍然执行 SQL。

在“表数据”视图双击单元格（或选中后点“查看单元格”）即可修改：编辑框下方会实时显示将要执行的 UPDATE 语句，确认后执行一次并立即提交。生成的语句带完整字面量，点“复制语句”可直接交给运维。只修改一行，必须能由主键或唯一索引定位；MySQL 会按字段类型保留引号，SQLite 按字段亲和性引用。应用自身的数据库、视图和无主键/唯一索引的表不提供页面改表。
