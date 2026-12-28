# 豆沙包coding — 可自进化的本地 Coding Agent

[![CI](https://github.com/zxh0305/coding-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/zxh0305/coding-agent/actions/workflows/ci.yml)

一个运行在本地、**越用越好用**的 AI 编程与研发工作台。  
它不仅能在你的本地项目里读代码、改文件、跑命令、查数据库、控沙箱浏览器，还内置了 **会话级意图守卫** 与 **Agent 自进化闭环**——能在使用过程中自己发现慢点、Bug 与体验摩擦，在隔离分支里自动修复、过单测，经你一键合并后热重启生效。

---

## 一、整体架构

系统采用前后端分离、本地优先（Local-First）架构，数据、记忆、检查点与自进化沙箱全部落在本机，不依赖外部云端状态：

```mermaid
flowchart TB
    subgraph UI["Web 交互与工作台 (frontend/)"]
        Chat["多会话对话 · 实时时间线 · 插话/排队"]
        Twins["右侧停靠检查器<br/>同屏 ｜ 意图守卫 3.0 ｜ 本会话体检"]
        Workbench["右侧多维工作台<br/>文件/Diff · 数据库工作台 · 沙箱浏览器 · 终端 · 文档"]
        Studio["自进化中心 Studio<br/>多图提报 · 规则管理 · 批量合并与回滚"]
    end

    subgraph Runtime["FastAPI 运行时与编排层 (backend/)"]
        Orchestrator["LangGraph 状态图编排 + SqliteSaver 断点续跑"]
        Guard["意图守卫 3.0（三阶段旁路）<br/>0ms 安全阀 + 15s 周期/日志巡检 + 收官验收"]
        Evo["自进化引擎<br/>0-Token 探针 · AI 深度诊断 · L1/L2 热规则"]
        Models["多模型路由与自动兜底<br/>OpenAI / Anthropic 双协议 · 视觉能力适配"]
    end

    subgraph Tools["工具与隔离执行层"]
        Code["代码与终端工具 + 权限闸门"]
        DBTools["数据库引擎<br/>MySQL / SQLite / PostgreSQL + SSH 隧道"]
        Browser["Playwright 无头沙箱浏览器"]
        Scratch["隔离临时区 (.scratch/)"]
    end

    subgraph Storage["本地持久化与双分支沙箱"]
        SQLite[("SQLite 本地库<br/>会话 · 轨迹 · 记忆 · 规则 · 进化记录")]
        MainRepo["主分支工作区 main (:8000)<br/>日常生产使用"]
        EvolveWT["隔离 git worktree (evolve/next)<br/>自主修码 + 单测门禁"]
    end

    UI <-->|"HTTP + 常驻 SSE"| Runtime
    Runtime --> Tools
    Runtime <--> SQLite
    Code --> MainRepo
    Evo -->|"L3 隔离修复"| EvolveWT
    EvolveWT -->|"批量合并 & 一键回滚"| MainRepo
```

---

## 二、五大核心创新设计

### 1. Agent 自进化系统（Self-Evolution Center）
普通 Coding Agent 用完即止，遇到 Bug 或低效策略只能人工反复救火。本系统内置了一套**「双层漏斗发现 → 分级热生效/隔离修码 → 批量发布与回滚」**的自进化闭环：

```mermaid
flowchart LR
    subgraph Detect["双层发现漏斗"]
        P1["第一层 · 0-Token 实时探针<br/>回合异常 / 慢耗时 / 超长输出<br/>5 分钟增量日志扫描 · 前端报错捕获"]
        P2["手动瞬态抓取<br/>常驻多图提报 (⌘V/拖图/截屏)<br/>页面元素吸管 + 前端操作轨迹"]
        P3["第二层 · AI 深度诊断<br/>一键手动 / 每日自动复盘<br/>挖掘策略绕弯 · 隐性返工 · 工具缺陷"]
    end

    subgraph Classify["分级演进策略"]
        L12["L1 行为规则 / L2 参数阈值<br/>0 重启热生效 · 规则管理与防膨胀合并"]
        L3["L3 源码修复<br/>隔离 worktree (evolve/next)<br/>多模态读图 + 自主改码 + 单测门禁"]
    end

    subgraph Release["安全发布列车"]
        Merge["活跃会话保护检查<br/>选中/全部一键合并到 main<br/>自动重启 :8000 + 健康探活通知"]
        Rollback["发布历史与一键批次回滚<br/>git revert 毫秒级还原"]
    end

    P1 --> Classify
    P2 --> Classify
    P3 --> Classify
    L3 --> Merge --> Rollback
```

- **会话隔离展示，底层指纹去重**：右侧悬浮胶囊「本会话体检」严格按当前会话展示耗时、Token 与异常；底层按根因指纹跨会话去重，修好一次所有受影响会话同步变绿。
- **前端问题秒级定位**：底部常驻提报框支持随时 `⌘+V` 贴图 / 拖图 / 截屏（最多 4 张）+ **页面元素吸管**（自动抓 CSS 选择器、样式、HTML 与操作面包屑），并把真实截图以多模态形式直接喂给后台修复 Agent。
- **规则防膨胀**：内置「生效规则管理」面板，可随时启停/编辑/删除已生效的 L1/L2 规则，并支持 **AI 一键精简合并**，避免规则过多导致系统提示词稀释。
- **不中断日常工作**：源码修复全部在同级隔离目录（`../coding-agent-evolve/`，`evolve/next` 分支）中完成并通过前后端单测门禁，绝不污染正在运行的主服务；合并重启前自动检测活跃对话，避免误杀正在输出的任务。

---

### 2. 全生命周期「意图守卫 3.0」（Intent & Drift Guard）
针对长任务里 Agent 容易“理解偏差、执行跑偏、结果漏项”的痛点，设计了**「开始识别 → 过程定时监督 → 结束结果验收」**零阻塞旁路意图守卫：

- **三阶段全生命周期闭环**：
  - **开始（意图定调）**：提问后 1~2 秒由大模型提炼核心意图、任务类型、硬约束与预期执行路径，第一时间对齐方向；
  - **过程（15s 定时 + 日志监督）**：0ms 硬规则安全阀（只读禁写、连续重复、原地打转）+ 默认 **15s 周期巡检**（支持 `15s/30s/60s` 切换，带脏检查防空转不烧 Token）+ 连续报错抢跑；融合 `tool_call` 与 `tool_result` 执行日志、耗时及滚动进展摘要，实时汇报**「此刻在做 + 核心重点」**，并展示巡检心跳与可展开时间线；
  - **结束（结果验收）**：回合结束自动触发收官复盘，产出**结果验收卡**（目标达成度、每条硬约束的 `○/●/✓/✕` 通过态、关键结论与待确认遗留项）。
- **防偏航人机控制台**：
  - **原地修正意图 & Pin 硬约束**：随时改写目标或增删硬约束（如「只读不改源码」「只查测试库」），修改内容实时回喂给大模型评估基准；
  - **可编辑纠偏 & 放行**：偏航时支持微调纠偏话术一键插话（同步重置守卫基准），或点击「允许本次」放行，也可随时点「立即分析」手动触发巡检；
  - **联动自进化**：同一会话累计纠偏 ≥ 2 次时，支持一键**「沉淀为 L1 规则」**，0 重启长期生效。

---

### 3. 数据库工作台 2.0 × Agent 深度联动
把独立数据库客户端的能力直接融入 Coding Agent，实现**「人能点、Agent 也能查、对话还能建连接」**：

```mermaid
flowchart LR
    User["自然语言对话<br/>『查一下 geo 生产库白名单』<br/>『帮我把这个 PG 连上保存』"] --> AgentDB["Agent 数据库工具集<br/>列表 / 查表结构 / 只读查询 / 创建连接"]
    WB["数据库工作台 UI<br/>多库切换 · 表结构 · 历史记录 · 常用 SQL"] <--> Engine["统一连接与安全引擎<br/>MySQL · SQLite · PostgreSQL + SSH 跳板机"]
    AgentDB <--> Engine
    Engine --> AISQL["AI 写 SQL 引擎<br/>5 分钟单查询 Schema 缓存<br/>多模型自动兜底 · EXPLAIN 两轮自愈"]
    Engine --> Safety["安全隔离<br/>生产库默认只读(ro) · 凭据零回显"]
```

- **全协议与跳板机支持**：原生支持 MySQL、SQLite、PostgreSQL 以及内置 Paramiko **SSH 隧道**，一套界面直连内网/跳板机业务库。
- **AI 写 SQL 极速且高可用**：单连接批量拉取 Schema + 5 分钟缓存（实测 92 张表 SSH PostgreSQL 热响应 ~1s），支持全局多模型自动容灾兜底、执行前 `EXPLAIN` 两轮自愈，以及历史 SQL 自动生成人性化中文标题。
- **对话直接操作工作台**：在对话中可以直接让 Agent 列出已连接数据库、按权限查表分析，甚至直接把连接信息交给 Agent 自动测试并保存到工作台（生产库默认强制只读、密码零回显）。

---

### 4. 回合中丝滑追问（插话 Steer × 排队 Queue）
长任务执行过程中，随时可以无缝介入，不再需要干等或强行中断：

- **双模式即时切换**：仅在运行中显示模式条，支持切换默认回车行为为 **「排队（本轮后）」** 或 **「插话（下个安全边界）」**，并用 `⌥+Enter` 临时切换另一种模式。
- **随时提升与调整**：已排队的指令展示在输入框上方托盘中，支持编辑、调整顺序、移除，以及一键 **「立即插话」** 提升到当前回合的下一个安全边界纠偏。

---

### 5. 工程级可靠性与隔离体验
- **LangGraph 状态图 + SqliteSaver 检查点**：每个节点边界持久化回合游标，服务重启或异常崩溃后，进行中的回合可从断点自动续跑。
- **无头沙箱浏览器**：Agent 与用户共享项目工作区级别的隔离浏览器登录态，内置沙箱执行页面验证，不触碰本机真实浏览器。
- **临时产物沙箱隔离（`.scratch/`）**：一次性的测试脚本、数据抽检与中间文件一律落入隔离数据区 `.scratch/`，绝不污染你的项目源码与 Git 仓库。
- **层级化文件夹附件浏览器**：支持拖拽整文件夹作为上下文，聊天记录与附件浮窗均支持树形折叠浏览、代码/Markdown 预览，并记忆展开与滚动状态。

---

## 三、快速开始

### 启动 Web 工作台

```bash
# 方式一：首次一键安装依赖并启动（默认 http://127.0.0.1:8000）
python3 start.py

# 方式二：日常启停 / 重启（推荐）
./share.sh start
./share.sh restart
./share.sh status
```

打开浏览器访问 `http://127.0.0.1:8000`：
1. 注册/登录本地账号；
2. 点击左下角设置 → **模型配置**，填入供应商 Base URL、API Key 与模型名（支持 OpenAI 兼容与 Anthropic 协议，可勾选视觉能力）；
3. 开始对话，或从左侧打开 **数据库工作台**、从右侧悬浮胶囊打开 **意图守卫 / 自进化中心**。

### 命令行版（CLI）

```bash
python3 backend/cli.py                   # 交互式多轮对话
python3 backend/cli.py "分析当前仓库结构"  # 单次执行
```

---

## 四、目录导览

```text
coding-agent/
├── frontend/                   # 原生 HTML/CSS/JS 前端（零构建步骤）
│   ├── app.js                  # 主对话、SSE 实时时间线、工作区与附件浏览器
│   ├── intent_guard.js         # 意图守卫 3.0（三阶段识别/定时监督/结果验收）
│   ├── evolution.js            # 自进化体检浮窗、多图提报、元素吸管与 Studio 弹窗
│   ├── databases.js            # 数据库工作台 2.0（含 SSH 隧道与 AI 写 SQL）
│   ├── browser_view.js         # 沙箱浏览器面板
│   └── theme.css               # 浅色/深色/多主题设计系统
├── backend/
│   ├── server/                 # FastAPI/uvicorn 运行时与热路径原生路由
│   ├── agent_graph/            # LangGraph 状态图编排与 SqliteSaver 检查点
│   ├── agent.py                # 回合循环核心与段方法
│   ├── routes/                 # 会话、工作区、数据库、自进化等 API 路由
│   ├── services/               # 意图守卫、自进化探针/诊断/隔离 Worker/发布回滚、数据库引擎
│   ├── db.py                   # SQLite 本地存储与版本迁移
│   └── tests/                  # 后端自动化测试套件
├── start.py                    # 一键启动脚本
└── share.sh                    # 服务启停与重启脚本
```

---

## 五、运行测试

```bash
# 后端测试
.venv/bin/python -m pytest -q backend/tests/

# 前端测试
node --test frontend/*.test.mjs
```
