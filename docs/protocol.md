# 事件协议（protocol.md）——命令接口 + 常驻 SSE 事件流

本文是前后端事件契约的单一来源。改动事件结构（新增/修改/删除事件、载荷字
段）必须同步更新本文、`frontend/blocks.js` 的消费逻辑与 `tests/test_sse.py`
（后者是本协议的可执行规范）。

## 1. 总览

前端**不**借 POST 响应流接收执行过程：`POST /api/sessions[...]` 只入队、立
即返回 `{session_id, nonce}`；回合由后台 worker 按会话锁串行执行，全部过程
事件经 `events.SessionEvents.publish()` 进【每会话一条】的事件总线，由
`GET /api/sessions/<sid>/events?since=<seq>` 接出的常驻 SSE 连接消费。

这是整套实时体验的地基：断线自动重连（浏览器 EventSource 自带 Last-Event-ID）、
刷新接上正在进行的回合、多标签页共用同一真相，全部建立在下述 seq/补发规则上。

## 2. 两套身份，绝不混用

| 身份 | 是什么的身份 | 生命周期 | 用途 |
|---|---|---|---|
| `seq` | 事件在会话内的流水号 | 单调递增；持久化到 `sessions.last_seq`（重启不归零） | SSE `id:` 行；断线重连游标；客户端去重闸门 |
| `mid` | 消息（存储层的一条） | 落库时分配的 uuid4 | 历史回放、delta 归并、补发去重 |
| `nonce` | 一次提交的随机数 | 仅本次提交 | turn_start 去重：前端自己画的气泡与服务端事件对齐 |
| `user_mid` | 本回合用户消息的 mid | 落库即定 | `turn_end.user_mid` 是补发去重的锚（见 §5） |

delta 归并规则：`answer_delta` 带 `mid` → 归并进同一气泡；`reasoning_delta`
**绝不带 mid**——带了就会把思考流冒充成回答正文（真实踩过）。

## 3. 三类流内容，只有第一类进缓冲

1. **业务事件**：只能经 `publish()` 进（统一分配 seq、写环形缓冲、分发订阅
   队列）。这是唯一写入路径，任何旁路直拼 SSE 帧都会破坏"重连不丢不重"。
2. **心跳** `: ping`（注释行，每 15 秒）：仅写在网络连接上防代理掐空闲连接。
   不分配 seq、不进缓冲、不进订阅队列——对重连者没有回放价值。
3. **连接态事件** `resync` / `caught_up`：只对当前这条连接的补发阶段有意义。
   不进缓冲、直写、**不带 `id:` 行**（不污染浏览器自动维护的 Last-Event-ID）。

## 4. 事件目录

### 4.1 回合生命周期（worker 线程发出）

| type | 载荷 | 时机与要点 |
|---|---|---|
| `turn_start` | `{nonce, input, atts, started_at}` | 回合开始。前端据此画用户气泡；补发场景与本地气泡靠 nonce 去重；started_at 是回合真起点——补发/刷新后的页面没有本地计时起点，靠它接上"已工作 N 秒" |
| `round` | `{round}` / `{round, wrap_up: true}` | 每轮开始；wrap_up=true 表示收尾轮（禁工具） |
| `done` | `{answer, elapsed_s, usage, cache_hit_rate, context, context_tokens, stopped?}` | 最终回答，循环结束信号之一；`stopped: true` = 用户手动停止 |
| `turn_end` | `{user_mid}` | 回合彻底收尾（落盘之后）。**user_mid 是补发去重键**；`user_mid: null` = 提交时已失效的回合。前端把 turn_end 当回合结束的唯一信号 |
| `error` | `{message, retryable}` | LLM 失败。retryable=true 时前端给"重试"按钮；错误同时落库为 assistant 消息（回放可见） |

### 4.2 回答与思考

| type | 载荷 | 要点 |
|---|---|---|
| `answer_delta` | `{mid, text}` | 回答增量；按 mid 归并进同一气泡 |
| `reasoning_delta` | `{text}` | 思考增量；**不带 mid**（§2）；同时触发 trace 节流快照落库 |

### 4.3 工具执行

| type | 载荷 | 要点 |
|---|---|---|
| `tool_call` | `{name, arguments}` | 模型请求调用；arguments 是 JSON 字符串原文 |
| `tool_result` | `{name, result}` | 执行结果信封 JSON 串（`{ok, result\|error, hint?, schema?}`） |
| `permission_request` | 闸门载荷 | ask 暂停时发；用户在 `POST /api/sessions/<sid>/permission/<pid>` 回答 |
| `todo_update` | `{todos}` | 清单变化；同时持久化（sessions.todos） |
| `doc_created` | `{name}` | create_doc 成功后（文档栏刷新） |
| `browser_shot` | `{url, note, shot}` | browser_screenshot 后（shot 是截图读取接口的相对 URL） |
| `usage` | `{prompt_tokens, completion_tokens, ...}` | 每轮真实用量；进容量缓存 `_ctx[sid]` |
| `subagent` | `{kind, parent, index, task, ...}` | 子代理过程事件（见下方契约）；按 `parent` 归并进对应 spawn_subagent 工具卡的嵌套折叠卡 |

**子代理（spawn_subagent）契约**：子代理是父回合内部同步跑的只读侦察员。
父回合时间线仍只见一对 `tool_call` / `tool_result`（结果信封
`{ok:true, results:[{task, ok:true, report, rounds?, usage?} | {task, ok:false, error, hint?}]}`，
`tasks` 数组 1~3 个子任务，多任务并行执行、按提交顺序回填，单任务失败只折损
自己的条目；参数级失败为 `{ok:false, error, hint?}`）。子代理的【过程】以
独立的 `subagent` 事件外发（嵌套 trace）：

- 载荷：`{type:"subagent", kind, parent, index, task}`，`kind` ∈
  `round`（`{round}`）/ `tool_call`（`{name, arguments}`）/
  `tool_result`（`{name, result}`）/ `done`（终态：`{rounds, report_head?}` 或
  `{rounds, error}`）。`parent` 是子任务身份（归并键），`index` 是批内序号
  （展示用），`task` 是子任务描述前 120 字（卡标题用）。
- **收窄集合**：delta 流（answer_delta / reasoning_delta）不外发——多任务
  并行 × 十几轮的 delta 会刷穿环形缓冲挤掉 turn_start，让补发退化；子代理的
  正文/思考对父时间线没有展示价值。回放侧的嵌套过程来自 session_traces 的
  `sub_*` 条目（随最终回答落库），与实时路径同构。
- 前端归并规则：事件落在对应 spawn_subagent 的 `tool_call` 与 `tool_result`
  之间（spawn 独占串行组，不存在跨 spawn 交错），按 `parent` 挂进该工具卡
  的嵌套折叠卡；不参与平铺的 tool_call/tool_result 配对（子代理的 read_file
  与父回合同名，混配会串）。旧前端不认识此 type，忽略即可（无副作用）。

### 4.4 压缩与历史

| type | 载荷 | 要点 |
|---|---|---|
| `compacted` | `{summary, prompt_tokens, context}` | 自动压缩（turn_end 前后）或 `/compact` 手动触发；前端插分隔卡 + 刷容量徽章 |
| `history_truncated` | `{}` | 回退编辑后；前端全量重拉时间线 |
| `history_renumbered` | `{}` | ord 间隔耗尽触发整会话重编号（罕见兜底）；分页游标失效须重拉 |

### 4.5 会话级（跨会话可见）

| type | 载荷 | 要点 |
|---|---|---|
| `session_title` | `{session_id, title}` | 自动起标题完成；列表刷新 |
| `session_deleted` | `{}` | 本会话被删除；本页所有订阅者收尾 |
| `api_retry` | `{error, attempt, max_attempts, wait}` | LLM 瞬态错误退避重试中；前端显示"正在重试(n/m)"徽标 |

### 4.6 连接态（不进缓冲，无 `id:` 行）

| type | 载荷 | 要点 |
|---|---|---|
| `caught_up` | `{running, started_at, user_mid, mid_turn_start}` | 补发完成。`running: false` 而前端仍挂在生成中 → 回合死于断线间，提示重发。`user_mid` 是服务端**当前**进行中回合的输入 mid（无则在跑字段为 null）：前端据此识别"我正在渲染的这轮"是否就是服务端那一轮。`mid_turn_start`：补发起点落在回合中段（看不到 `turn_start`）时为 true——此时客户端**不能**据此断言"该回合已结束"，否则会把还在跑的回合掐掉 |
| `resync` | `{current_seq}` | 补不齐（§5）：客户端全量刷新后以 current_seq 为锚重连 |

## 5. 补发规则（replay_plan）

客户端带 `?since=<已见最大 seq>`（浏览器自动重连带 Last-Event-ID，前端另在
localStorage 记每会话最近 seq）。服务端按客户端状态推导，三态：

- `("live", [])` 无缺口，直接续实时流；
- `("replay", xs)` 先按 seq 升序补发 xs 再续实时流；
- `("resync", [])` 补不齐 → 发 resync，客户端全量刷新后重连。

推导要点（完整推导见 `events.py replay_plan` docstring）：

1. `position > current_seq`（服务重启后 seq 落后）→ resync；
2. 缓冲最老 seq > position+1（中间事件被挤掉）→ resync；缓冲为空且
   position == current_seq 视为没漏；
3. **回合进行中且 turn_start 仍在缓冲**：从 `min(position+1, turn_start)`
   补起——刷新页面接上正在输出的回合时，连回合开头一起补。**多补无害少补
   致命**：客户端有 seq 闸门会跳过已应用的事件，但缺 turn_start 就画不出
   用户气泡和过程时间线；
4. 全新观看者（position 为 None）：只补正在进行的回合；更早的"过去"由
   分页接口负责；
5. 超长回合把 turn_start 挤出缓冲：从最老 seq 尽力补尾巴，**绝不 resync**
   ——resync 后重连 turn_start 依然不在缓冲，会无限循环；丢回合开头的展示
   （done 仍带完整回答）比死循环轻。

## 6. 客户端消费契约

1. **seq 闸门**：应用事件前检查 `seq > lastSeq`（本页已应用的最大值）——
   补发段会故意整段重发与本页重叠的事件，不跳过会重复应用（turn_start 重
   复应用 = trace 被清空重建、秒数闪跳回 0）。
2. **turn_end 是回合结束的唯一信号**：worker 线程无声死掉时，所有订阅页
   会永远挂在"生成中"——任何把回合结束绑定在其他事件上的写法都是错的。
3. **刷新恢复**：localStorage 记每会话最近 seq；打开页面先拉历史分页接口
   （mid/ord 世界），再以 `?since=seq` 补发接活区。
4. **trace 快照**：进行中回合的执行过程按 user_mid 节流落库（session_traces
   表），历史接口发现回合仍在跑时带回 running_trace，切会话/刷新据此补画
   折叠条；正式轨迹在收尾时按 answer_mid 落库、临时快照行删除。

## 6.1 进行中回合快照：`GET /api/sessions/<sid>/turn`

切回/刷新一个**仍在跑**的会话时，前端先拿这份自洽快照一次画全，再开 `events`
接流（`after=last_seq` 由浏览器 `Last-Event-ID` 自动续接）。顺序不可颠倒：先开流
再补状态，中间那段窗口里界面只能靠本地旗标猜——停止按钮停在发送态、过程卡不
展开、计时从 0 重数都出在这里。

```json
{
  "state": "running",          // idle | running | waiting | stopping | done | error | interrupted
  "running": true,             // state ∈ {running, waiting, stopping}
  "user_mid": "…",             // 本轮输入消息 mid（running 时非空）
  "started_at": 1795173304.39, // 回合起点（秒）
  "elapsed_s": 31.2,
  "round_no": 2,
  "progress_at": 1795173335.1, // 最近一次进展（首个模型事件 / 最近工具）
  "idle_s": 0.4,               // 以 progress_at 计的静默秒数（卡住自证用它，不是"已工作 N 秒"）
  "last_tool": {"name": "run_bash", "at": 1795173335.1},
  "pending_permission": {"id": "…", "tool": "run_bash", "input": {}, "reason": "…"} | null,
  "running_trace": [ … ],      // 仅 running：已累积的过程轨迹（与历史接口同结构）
  "checks": [ … ]              // 仅 running：本轮检查
}
```

口径：
- **状态优先级**：`stopping`（已请求停止）> `waiting`（待确认权限数 > 0）> `running`；
  不在跑时看 `session_turns`：`done`/`error`/`interrupted` 只在**未读**时返回，已读回到 `idle`。
- **库里写着 running 但总线不在跑**（刚重启的边缘窗口）→ 报 `interrupted`，绝不谎报运行中。
- 实现：`backend/turn_live.py`（纯函数，`TurnLive` / `derive_state` / `build_snapshot`）
  + `events.SessionEvents.live`（由 `turn_start` 建立、其余事件 `advance()`、`turn_end` 清除）。
  前端对应 `frontend/turn_snapshot.js`（`normalize` / `planApply` / `attach`）。

## 7. 演进规则

- 新增事件：先在本文目录登记（type、载荷、时机），再实现 publish 与前端
  消费，最后在 `tests/test_sse.py` 补行为断言。
- 载荷字段只增不改语义：旧前端可能还活着（EventSource 常驻连接跨服务重启）。
- seq/补发/心跳三块的语义变更属于破坏性变更：必须同步 replay_plan、
  HTTP 层写帧逻辑与本文，且补 test_sse 用例。
