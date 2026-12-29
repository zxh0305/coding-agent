"""
数据持久层（SQLite，标准库 sqlite3，零依赖）
=============================================

早期版本把对话存在服务进程的内存 dict 里，重启即丢；现在统一落盘到 data/ 目录的
agent_data.db（SQLite 单文件数据库，可直接用任何 SQLite 工具打开查看）：

  users            登录用户：用户名 / 密码哈希（PBKDF2，不存明文）
  auth_tokens      登录令牌：随机 token -> 用户，重启不失效
  sessions         任务（会话）：标题、创建/更新时间、归属用户、各自的工作区
  messages         消息历史：稳定身份 mid + 显示序 ord + 消息正文（增量落盘，
                   超大正文外置到 artifacts/ 文件（与库文件同目录，即
                   data/artifacts/），行内只留 head/tail 摘要）
  message_usage    消息级统计（token 用量等）：与 messages.content 分离存储
  providers        模型供应商：名称 / Base URL / API 格式 / API Key / 启用状态 / 默认窗口
  provider_models  供应商下的模型：模型名 / 上下文窗口 / 启用 / 是否支持视觉
  settings         键值设置（当前激活的模型等）

消息存储的三条设计原则（对写放大 / 行大小 / 恢复内存三者的处理）：
  1. 稳定身份 + 增量落盘：每条消息有跨轮不变的 mid（uuid4），save_messages 按
     「内容指纹」跳过已落盘的消息，每轮只写新增——不再是 DELETE 全表重写；
  2. 大内容外置：单条序列化超过 MAX_INLINE_BYTES 的消息，正文写进
     artifacts/<session_id>/<mid>.json 文件，行内只留摘要（head/tail），
     单行大小有上限，长会话不会把库文件撑出巨型行；
  3. 按窗口加载：get_messages 支持 since_ord/before_ord/limit，会话恢复只把
     压缩边界（及锚点消息）之后的消息读进内存，内存占用与当前窗口成正比。

schema 演进用 PRAGMA user_version + 有序迁移列表 MIGRATIONS 管理（见 init_db），
替代早期散落各处的幂等 ALTER TABLE。

首库自动播种：providers 表为空时，把 .env 里的 LLM_* 配置导入为"默认"供应商。
关于 API Key：以明文存在本机数据库里（学习项目的务实选择），接口回显一律打码。
用户体系：登录只做身份区分与会话隔离（任务列表按用户过滤），供应商/模型
仍是全局共享——所有登录用户共用服务端配置的 LLM Key；工作区按任务隔离
（每个任务可有自己的工作区，切换互不影响）。
"""

import hashlib
import hmac
import json
import logging
import os
import secrets
import shutil
import sqlite3
import threading
import time
import uuid
from pathlib import Path

log = logging.getLogger("db")

# 运行时数据统一收在 data/ 下：库文件本体，artifacts/（_artifacts_dir 跟随本路径
# 所在目录，库内存的相对路径以它为根）、logs/（logger 同址）、backups/。
DB_PATH = Path(__file__).resolve().parent.parent / "data" / "agent_data.db"

# ---------------------------------------------------------------------------
# 存储常量
# ---------------------------------------------------------------------------

# 单条消息允许内联进 messages.content 的最大字节数。超过它就把完整 JSON 外置到
# artifacts 文件、行内只留 head/tail 摘要。64KB 的量级依据：SQLite 单页默认 4KB，
# 64KB 的行要跨 16+ 页读写，且"每轮重写整表"时代最大的性能杀手正是这种巨型行；
# 而正常一轮工具输出 / 回答远小于它，几乎不会触发外置。
MAX_INLINE_BYTES = 65536

# ord 的相邻间隔。ord 是"显示顺序"而不是物理行号：压缩会往历史中段插入边界
# 消息，若 ord 连续编号（0,1,2,…），插入点之后的每条消息都得全体 +1 重写，
# 增量落盘就名存实亡。预留间隔后，边界只需取两侧 ord 的中点即可获得唯一且
# 单调的序号——已有消息一个都不用动。（间隔会被中点操作逐渐吃掉，但压缩只
# 会插在"上一条边界之后"的活区里，同一对消息之间至多插入一次，实际耗不尽。）
ORD_GAP = 1024


def _conn() -> sqlite3.Connection:
    # data/ 目录惰性创建：目录缺失时 sqlite3.connect 无法建库文件
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    # WAL：写不阻塞读。每轮回答结束会把新增消息增量落盘（save_messages），
    # 默认 journal 模式下这期间其他请求的读写都要排队；WAL 让它们互不等待。
    conn.execute("PRAGMA journal_mode = WAL")
    # WAL 推荐档位：断电最多丢最后一次写入，库文件本身不会损坏
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


# ---------------------------------------------------------------------------
# schema 迁移（PRAGMA user_version + 有序迁移列表）
# ---------------------------------------------------------------------------
#
# 早期版本的升级方式是 init_db 里散落一堆 try/except 幂等 ALTER，缺点是：
# 无版本号、无顺序保证、每条升级都要靠"报错就跳过"来兜底。现在收编为有序
# 迁移列表——启动时读 PRAGMA user_version，只执行编号大于它的项，执行完写回
# 最大编号。幂等性双保险：user_version 记账之外，每条迁移还有"已应用探针"
# （列是否存在），即便版本号丢失（比如手工拷过库文件）重放也不会坏数据。

# 基础 DDL：全新库直接建最终形态（老库已存在的表 IF NOT EXISTS 全部跳过，
# 由迁移负责把老表搬到新形态）。注意 messages 的 (session_id, ord) 索引不在这里：
# 老库的 messages 还没有 ord 列，建索引会直接报错——索引归迁移 6 管。
_BASE_DDL = """
CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created REAL
);
CREATE TABLE IF NOT EXISTS auth_tokens(
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created REAL
);
CREATE TABLE IF NOT EXISTS sessions(
    id TEXT PRIMARY KEY,
    title TEXT DEFAULT '',
    user_id INTEGER,
    created REAL,
    updated REAL,
    workspace TEXT,
    provider_id TEXT,
    model TEXT
);
CREATE TABLE IF NOT EXISTS messages(
    mid TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY(session_id, mid)
);
CREATE TABLE IF NOT EXISTS providers(
    id TEXT PRIMARY KEY,
    name TEXT,
    base_url TEXT,
    api_format TEXT DEFAULT 'openai',
    api_key TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1,
    context_window INTEGER DEFAULT 128000,
    reasoning_replay INTEGER DEFAULT 0,
    created REAL
);
CREATE TABLE IF NOT EXISTS provider_models(
    provider_id TEXT NOT NULL,
    name TEXT NOT NULL,
    context_window INTEGER DEFAULT 262144,
    enabled INTEGER DEFAULT 1,
    vision INTEGER DEFAULT 0,
    PRIMARY KEY (provider_id, name)
);
CREATE TABLE IF NOT EXISTS message_usage(
    session_id TEXT NOT NULL,
    mid TEXT NOT NULL,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    cached_tokens INTEGER,
    stats_json TEXT,
    kind TEXT DEFAULT 'turn',
    PRIMARY KEY(session_id, mid)
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
"""

# messages 表的最终形态（迁移 6 的建新表语句，与 _BASE_DDL 保持一致）
_MESSAGES_DDL = """
CREATE TABLE messages(
    mid TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY(session_id, mid)
)
"""

# 有序迁移列表：(版本号, SQL)。SQL 为 None 表示该步是过程式迁移（见 _MIGRATION_FN）。
MIGRATIONS: list[tuple[int, str | None]] = [
    (1, "ALTER TABLE providers ADD COLUMN api_format TEXT DEFAULT 'openai'"),
    (2, "ALTER TABLE sessions ADD COLUMN user_id INTEGER"),
    (3, "ALTER TABLE provider_models ADD COLUMN vision INTEGER DEFAULT 0"),
    (4, "ALTER TABLE sessions ADD COLUMN workspace TEXT"),
    (5, "ALTER TABLE providers ADD COLUMN context_window INTEGER DEFAULT 128000"),
    # 6：messages 表重建（seq/idx 旧主键 → mid/ord 稳定身份），SQLite 不支持
    #    ALTER 改主键，必须"建新表 → 复制 → 改名"，见 _migrate_messages
    (6, None),
    # 7：_stats 拆出 messages.content，进独立表（token 三列可查询，其余字段
    #    进 stats_json 无损保留——前端回放要渲染耗时/缓存命中率/停止标记）
    (7, "CREATE TABLE IF NOT EXISTS message_usage(\n"
        "    session_id TEXT NOT NULL,\n"
        "    mid TEXT NOT NULL,\n"
        "    prompt_tokens INTEGER,\n"
        "    completion_tokens INTEGER,\n"
        "    cached_tokens INTEGER,\n"
        "    stats_json TEXT,\n"
        "    PRIMARY KEY(session_id, mid)\n"
        ")"),
    # 8：常驻事件流（SSE）的事件流水号 last_seq。每条业务事件发布后 +1 落库，
    #    重启后新事件从它继续、绝不归零——否则重启前后的事件会撞号，客户端
    #    的 seq 去重闸门会把新事件误判为"已应用过"而丢弃。注意 seq 是【事件】
    #    的流水号，与消息的 mid（稳定身份）是两套体系，互不通用。
    (8, "ALTER TABLE sessions ADD COLUMN last_seq INTEGER DEFAULT 0"),
    # 9：执行过程轨迹（每轮提问的思考/工具调用记录）。前端实时过程只存在于
    #    SSE 事件流里，切换会话/刷新即失；落库后随历史消息带回，用户可回看
    #    "当时每一步做了什么、改了哪些文件"。键 = (session_id, 最终回答 mid)。
    (9, "CREATE TABLE IF NOT EXISTS session_traces(\n"
        "    session_id TEXT NOT NULL,\n"
        "    mid TEXT NOT NULL,\n"
        "    trace_json TEXT NOT NULL,\n"
        "    PRIMARY KEY(session_id, mid)\n"
        ")"),
    # 10~14：REAL 时间戳的人类可读镜像列 *_txt（生成列，要求 SQLite ≥ 3.31）。
    #    动机：直接用 DataGrip 等工具查库时能并排看到 'YYYY-MM-DD HH:MM:SS'，
    #    原始 REAL 列原样保留（排序、精度、代码读写都不受影响）。用 GENERATED
    #    ALWAYS AS VIRTUAL 而非普通 TEXT 列：读取时实时计算——旧数据无需回填、
    #    今后所有 INSERT/UPDATE（尤其 sessions.updated 每轮活跃都在变）都不用
    #    记得同步赋值，不存在"新写入点忘了维护"的问题。
    #    时区固定 '+8 hours'（东八区）而非 'localtime'：后者依赖运行环境时区，
    #    属非确定性表达式，SQLite 明确禁止用于生成列（建列能过、查询即报错）。
    #    库与使用方都在东八区，固定偏移反而保证任何机器上打开都是同一显示。
    (10, "ALTER TABLE users ADD COLUMN created_txt TEXT "
         "GENERATED ALWAYS AS (datetime(created, 'unixepoch', '+8 hours')) VIRTUAL"),
    (11, "ALTER TABLE auth_tokens ADD COLUMN created_txt TEXT "
         "GENERATED ALWAYS AS (datetime(created, 'unixepoch', '+8 hours')) VIRTUAL"),
    (12, "ALTER TABLE sessions ADD COLUMN created_txt TEXT "
         "GENERATED ALWAYS AS (datetime(created, 'unixepoch', '+8 hours')) VIRTUAL"),
    (13, "ALTER TABLE sessions ADD COLUMN updated_txt TEXT "
         "GENERATED ALWAYS AS (datetime(updated, 'unixepoch', '+8 hours')) VIRTUAL"),
    (14, "ALTER TABLE providers ADD COLUMN created_txt TEXT "
         "GENERATED ALWAYS AS (datetime(created, 'unixepoch', '+8 hours')) VIRTUAL"),
    # 15~16：会话级模型选择。动机：激活模型原本只存在 settings 的全局单例里，
    #    切一次模型等于改了所有会话——而工作区、权限模式、附件都是会话私有的，
    #    模型跟着会话走才符合直觉（同一个会话可以继续用老模型，新会话用新的）。
    #    两列同 NULL 表示"该会话没单独选过"→ 跟随全局默认（settings.active_model），
    #    因此老会话行为逐字节不变。拆成两条迁移与 10~14 同理：一条 ALTER 一列。
    (15, "ALTER TABLE sessions ADD COLUMN provider_id TEXT"),
    (16, "ALTER TABLE sessions ADD COLUMN model TEXT"),
    # 17~18：会话归档。archived=1 的会话从任务栏列表消失，进"归档区"；只有
    # 归档态的会话才允许删除（删除入口也只出现在归档区），未归档直接删返回 409。
    (17, "ALTER TABLE sessions ADD COLUMN archived INTEGER DEFAULT 0"),
    (18, "ALTER TABLE sessions ADD COLUMN archived_at REAL"),
    # 19：会话级任务清单（todo_write）。原来只存 ToolContext 内存，重启/切会话
    #    即丢，前端回放也看不到；现在随会话持久化（JSON 文本），右上角清单
    #    浮窗据此在任意时刻都能显示当前会话的清单与完成状态。
    (19, "ALTER TABLE sessions ADD COLUMN todos TEXT"),
    # 20：标题是否由用户手动改过。动机：新增\"首轮结束后 AI 总结标题\"——总结
    #     结果要写回 title，但绝不能覆盖用户自己起的名字。置 1 的两个入口：
    #     重命名接口（用户亲手动过）、以及将来的其它人工改名路径；AI 总结前
    #     先查此标记，为 1 就彻底不动标题。默认 0 = 自动生成的标题可被覆盖。
    (20, "ALTER TABLE sessions ADD COLUMN title_manual INTEGER DEFAULT 0"),
    # 21~23：模型用量页面的数据基础。message_usage 原本只认 (session_id, mid)，
    #    没记"这条回答是谁花的"——会话中途切过模型就无从归组。三列分工：
    #    provider_id/model 由 agent 落 _stats 时带上（同一条消息归属固定）；
    #    created 是落库时刻（老数据为 NULL，只出现在"全部"口径里）。
    (21, "ALTER TABLE message_usage ADD COLUMN provider_id TEXT"),
    (22, "ALTER TABLE message_usage ADD COLUMN model TEXT"),
    (23, "ALTER TABLE message_usage ADD COLUMN created REAL"),
    # 24：供应商级 reasoning 回传开关。思考模型（如 DeepSeek thinking 系列）的
    #    OpenAI 兼容协议要求：带 tools 的请求必须把历史 assistant 消息的
    #    reasoning_content 原样带回，缺失直接 400；不支持该协议的服务商
    #    （GLM/OpenAI 等）则要求不出现该字段。按供应商勾选，默认关。
    (24, "ALTER TABLE providers ADD COLUMN reasoning_replay INTEGER DEFAULT 0"),
    # 25：用量归账（message_usage.kind）。主回合之外还有三类"隐藏消耗"此前
    #     不落账：只读侦察子代理（成本大头）、上下文压缩总结、（将来的）标题/
    #     记忆提取——用量页因此永远比账单少一截。独立行归账：mid 用合成前缀
    #     （如 subagent:<uuid>），message_usage 对 messages 无外键、孤儿行无害
    #     （get_messages 按 mid 关联自然忽略）。老数据 kind 为 NULL，聚合一律
    #     COALESCE(kind,'turn')。
    (25, "ALTER TABLE message_usage ADD COLUMN kind TEXT DEFAULT 'turn'"),
    # 26：记忆 v2 布局（纯文件系统迁移，无 schema 改动）。
    #     data/memory/<路径哈希>/ → data/memory/projects/<项目身份>/
    #     旧身份是工作区绝对路径哈希——改个目录名 74 条记忆当场失忆。
    #     走 procedural 分支（_migrate_memory_layout），与迁移 6 同形。
    (26, None),
    # 27：回合状态机（session_turns）。动机：回合的生命周期此前只存在于内存
    #     （bus.running / _running_agents / _turn_status），进程退出后前端列表
    #     要么显示"运行中"（其实是死的），要么什么都不显示——用户无从判断
    #     "上一轮是跑完了还是被打断了"。落库后：
    #       * 启动时把残留的 running 一律改判 interrupted（进程死了，跑着的
    #         回合不可能还在跑）；
    #       * 列表/历史接口据此展示"◐ 上次被中断"与已跑轮数；
    #       * 结果徽标（绿/红点）的 seen 标记也随行持久化，重启后不再凭空消失。
    #     主键 = (session_id, user_mid)：回合身份就是它的用户消息，不另造 id。
    #     与 message_usage 一样不设外键——孤儿行无害，删会话时一并清。
    (27, "CREATE TABLE IF NOT EXISTS session_turns(\n"
         "    session_id TEXT NOT NULL,\n"
         "    user_mid TEXT NOT NULL,\n"
         "    state TEXT NOT NULL,\n"
         "    started REAL NOT NULL,\n"
         "    ended REAL,\n"
         "    rounds INTEGER DEFAULT 0,\n"
         "    error TEXT,\n"
         "    seen INTEGER DEFAULT 0,\n"
         "    PRIMARY KEY(session_id, user_mid)\n"
         ")"),
    # 状态索引：列表按会话查"最近一条"，历史接口按 session_id 过滤。
    (28, "CREATE INDEX IF NOT EXISTS idx_session_turns_session "
         "ON session_turns(session_id, started)"),
    (29, "CREATE TABLE IF NOT EXISTS submission_receipts("
         "user_id INTEGER NOT NULL, nonce TEXT NOT NULL, digest TEXT NOT NULL, "
         "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, "
         "mid TEXT NOT NULL, workspace TEXT NOT NULL, payload TEXT, worker TEXT, "
         "PRIMARY KEY(user_id, nonce))"),
    (30, "CREATE TABLE IF NOT EXISTS turn_checks("
         "check_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,"
         "user_mid TEXT NOT NULL, check_key TEXT NOT NULL, attempt INTEGER NOT NULL,"
         "status TEXT NOT NULL, started REAL NOT NULL, ended REAL, detail_json TEXT NOT NULL,"
         "output_ref TEXT)"),
    (31, "CREATE INDEX IF NOT EXISTS idx_turn_checks_turn ON turn_checks(session_id,user_mid,started)"),
    (32, "CREATE TABLE IF NOT EXISTS turn_assessments("
         "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,"
         "user_mid TEXT NOT NULL, phase TEXT NOT NULL, assessment TEXT,"
         "reason TEXT NOT NULL DEFAULT '', repair_attempts INTEGER NOT NULL DEFAULT 0,"
         "PRIMARY KEY(session_id,user_mid))"),
    (33, "CREATE TABLE IF NOT EXISTS submission_queue("
         "user_id INTEGER NOT NULL,nonce TEXT NOT NULL,session_id TEXT NOT NULL,"
         "mid TEXT NOT NULL,position INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1,"
         "state TEXT NOT NULL DEFAULT 'queued',payload TEXT,preview_json TEXT,reason TEXT NOT NULL DEFAULT '',"
         "PRIMARY KEY(user_id,nonce),FOREIGN KEY(user_id,nonce) "
         "REFERENCES submission_receipts(user_id,nonce) ON DELETE CASCADE)"),
    (34, "INSERT OR IGNORE INTO submission_queue(user_id,nonce,session_id,mid,position,payload) "
         "SELECT user_id,nonce,session_id,mid,rowid*1024,payload FROM submission_receipts "
         "WHERE worker IS NULL AND payload IS NOT NULL"),
    (35, "CREATE INDEX IF NOT EXISTS idx_submission_queue_session "
         "ON submission_queue(session_id,state,position)"),
    (36, "CREATE TABLE IF NOT EXISTS turn_input_gates("
         "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,"
         "user_mid TEXT NOT NULL,workspace TEXT,state TEXT NOT NULL DEFAULT 'open',PRIMARY KEY(session_id,user_mid))"),
    (37, "CREATE TABLE IF NOT EXISTS turn_inputs("
         "id TEXT PRIMARY KEY,session_id TEXT NOT NULL,user_mid TEXT NOT NULL,user_id INTEGER NOT NULL,"
         "nonce TEXT NOT NULL,digest TEXT NOT NULL,text TEXT NOT NULL,refs_json TEXT NOT NULL,"
         "state TEXT NOT NULL DEFAULT 'accepted',created REAL NOT NULL,"
         "UNIQUE(user_id,nonce),FOREIGN KEY(session_id,user_mid) REFERENCES turn_input_gates(session_id,user_mid) ON DELETE CASCADE)"),
    (38, "CREATE INDEX IF NOT EXISTS idx_turn_inputs_target ON turn_inputs(session_id,user_mid,state,created)"),
    (39, "CREATE TABLE IF NOT EXISTS evolution_items("
         "id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL UNIQUE,category TEXT NOT NULL,"
         "level TEXT NOT NULL DEFAULT 'L3',status TEXT NOT NULL DEFAULT 'pending',"
         "title TEXT NOT NULL,metric TEXT NOT NULL DEFAULT '',summary TEXT NOT NULL DEFAULT '',"
         "evidence TEXT NOT NULL DEFAULT '',element_json TEXT,shots_json TEXT NOT NULL DEFAULT '[]',"
         "diff_text TEXT NOT NULL DEFAULT '',gate_json TEXT,commit_hash TEXT,"
         "source TEXT NOT NULL DEFAULT 'probe',hit_count INTEGER NOT NULL DEFAULT 1,"
         "created_at REAL NOT NULL,updated_at REAL NOT NULL)"),
    (40, "CREATE TABLE IF NOT EXISTS evolution_item_sessions("
         "item_id TEXT NOT NULL REFERENCES evolution_items(id) ON DELETE CASCADE,"
         "session_id TEXT NOT NULL,hit_count INTEGER NOT NULL DEFAULT 1,"
         "first_seen REAL NOT NULL,last_seen REAL NOT NULL,"
         "PRIMARY KEY(item_id,session_id))"),
    (41, "CREATE TABLE IF NOT EXISTS evolution_releases("
         "id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'active',"
         "commits_json TEXT NOT NULL DEFAULT '[]',item_ids_json TEXT NOT NULL DEFAULT '[]',"
         "titles_json TEXT NOT NULL DEFAULT '[]',created_at REAL NOT NULL,reverted_at REAL)"),
    (42, "CREATE TABLE IF NOT EXISTS evolution_rules("
         "id TEXT PRIMARY KEY,item_id TEXT,level TEXT NOT NULL,"
         "rule_key TEXT NOT NULL UNIQUE,rule_value TEXT NOT NULL,"
         "enabled INTEGER NOT NULL DEFAULT 1,created_at REAL NOT NULL,updated_at REAL NOT NULL)"),
    (43, "ALTER TABLE turn_inputs ADD COLUMN content_json TEXT"),
]

SCHEMA_VERSION = MIGRATIONS[-1][0]


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    # 必须用 table_xinfo 而非 table_info：后者不列出 VIRTUAL 生成列（迁移 10~14
    # 的 *_txt 列会因此被探针判为"未应用"，重放 ALTER 直接报 duplicate column）。
    return {r["name"] for r in conn.execute(f"PRAGMA table_xinfo({table})")}


def _migration_applied(conn: sqlite3.Connection, version: int) -> bool:
    """单条迁移的"已应用"探针：给老库对账用（列已在 = 当年那条散落 ALTER 补过）。
    user_version 是主判据，这里是防御——版本号丢失时重放也不会二次破坏。"""
    if version in (1,):        # providers.api_format
        return "api_format" in _table_columns(conn, "providers")
    if version == 2:           # sessions.user_id
        return "user_id" in _table_columns(conn, "sessions")
    if version == 3:           # provider_models.vision
        return "vision" in _table_columns(conn, "provider_models")
    if version == 4:           # sessions.workspace
        return "workspace" in _table_columns(conn, "sessions")
    if version == 5:           # providers.context_window
        return "context_window" in _table_columns(conn, "providers")
    if version == 6:           # messages 已是 mid/ord 新形态
        return "mid" in _table_columns(conn, "messages")
    if version == 7:
        return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                                 "AND name='message_usage'").fetchone())
    if version == 8:           # sessions.last_seq
        return "last_seq" in _table_columns(conn, "sessions")
    if version == 9:           # session_traces 表
        return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                                 "AND name='session_traces'").fetchone())
    if version in (10, 11, 12, 13, 14):   # *_txt 生成列（users/auth_tokens/sessions/providers）
        table = {10: "users", 11: "auth_tokens", 12: "sessions",
                 13: "sessions", 14: "providers"}[version]
        col = "updated_txt" if version == 13 else "created_txt"
        return col in _table_columns(conn, table)
    if version == 15:          # sessions.provider_id
        return "provider_id" in _table_columns(conn, "sessions")
    if version == 16:          # sessions.model
        return "model" in _table_columns(conn, "sessions")
    if version == 17:          # sessions.archived（归档标记）
        return "archived" in _table_columns(conn, "sessions")
    if version == 18:          # sessions.archived_at（归档时间）
        return "archived_at" in _table_columns(conn, "sessions")
    if version == 19:          # sessions.todos（会话级任务清单 JSON）
        return "todos" in _table_columns(conn, "sessions")
    if version == 20:          # sessions.title_manual（标题是否被用户手动改过）
        return "title_manual" in _table_columns(conn, "sessions")
    if version in (21, 22, 23):   # message_usage.provider_id / model / created
        col = {21: "provider_id", 22: "model", 23: "created"}[version]
        return col in _table_columns(conn, "message_usage")
    if version == 24:          # providers.reasoning_replay（思考模型回传开关）
        return "reasoning_replay" in _table_columns(conn, "providers")
    if version == 25:          # message_usage.kind（用量归账：turn/subagent/compact…）
        return "kind" in _table_columns(conn, "message_usage")
    if version == 27:          # session_turns 表（回合状态机）
        return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                                 "AND name='session_turns'").fetchone())
    # 28（索引）不写探针：CREATE INDEX IF NOT EXISTS 编写幂等，重放无害
    if version == 26:
        # 记忆 v2 布局：探针 = 数据区里 projects/ 是否已存在。
        # 数据区不存在（全新安装 / 测试临时库）视为"无需迁移"——返回 True 让
        # 迁移整体跳过，这样重定向 DB_PATH 的测试不会凭空造出记忆目录。
        import memory
        root = memory._memory_root()
        if not root.is_dir():
            return True
        return (root / memory.PROJECTS_SUBDIR).is_dir()
    return False


def save_todos(sid: str, todos: list) -> None:
    """整体替换会话的任务清单（todo_write 成功后由 agent 事件链路调用）。

    todos 是已校验的 [{content, status}] 数组，原样 JSON 序列化；空数组也照存
    （表示清单被清空，前端据此隐藏入口）。
    """
    with _conn() as conn:
        conn.execute("UPDATE sessions SET todos=? WHERE id=?",
                     (json.dumps(todos, ensure_ascii=False), sid))


def get_todos(sid: str) -> list:
    """读会话的任务清单；从未写过（NULL）或 JSON 损坏都返回 []。"""
    with _conn() as conn:
        row = conn.execute("SELECT todos FROM sessions WHERE id=?", (sid,)).fetchone()
    if not row or not row["todos"]:
        return []
    try:
        todos = json.loads(row["todos"])
        return todos if isinstance(todos, list) else []
    except (json.JSONDecodeError, TypeError):
        return []


def _migrate_messages(conn: sqlite3.Connection) -> None:
    """迁移 6：messages 从 (seq 自增主键, idx 位置) 重建为 (mid 稳定身份, ord 显示序)。

    为什么身份不能用 idx 位置充当：上下文压缩会往历史中段插入 role=compact
    边界消息，插入点之后所有消息的位置整体后移——拿位置当身份，同一轮增量写
    会把"第 5 条"写进原来"第 5 条"的行里，内容全部错位；身份必须与位置分离。

    旧数据的 mid 现生成（uuid4）、ord = 旧 idx * ORD_GAP：乘间隔而非原样照搬，
    是为了给未来的压缩边界留出"取中点"的空隙（连续编号 0,1,2 之间插不进任何
    整数）。全程一个事务：复制到一半失败时整体回滚，不会留下半新半旧的表。
    """
    cols = _table_columns(conn, "messages")
    if not cols:
        conn.execute(_MESSAGES_DDL)  # 理论到不了这里（_BASE_DDL 已建），防御
    elif "mid" in cols:
        pass  # 已是新形态（全新库由 _BASE_DDL 直接建好），只补索引即可
    else:
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("ALTER TABLE messages RENAME TO messages_legacy")
            conn.execute(_MESSAGES_DDL)
            rows = conn.execute(
                "SELECT session_id, idx, role, content FROM messages_legacy "
                "ORDER BY session_id, idx").fetchall()
            for r in rows:
                conn.execute(
                    "INSERT INTO messages(mid, session_id, ord, role, content) VALUES(?,?,?,?,?)",
                    (uuid.uuid4().hex, r["session_id"], int(r["idx"]) * ORD_GAP,
                     r["role"], r["content"]),
                )
            conn.execute("DROP TABLE messages_legacy")
            conn.execute("COMMIT")
            log.info("messages 表迁移完成：%d 行旧数据已搬到 mid/ord 新形态", len(rows))
        except Exception:
            conn.execute("ROLLBACK")
            raise


def _run_procedural_migration(conn: sqlite3.Connection, version: int) -> None:
    """SQL 表达不了的迁移（procedural）分发 + 结果日志。

    为什么要有这一层：此前 init_db 里是裸的 `if sql is None: _migrate_messages(conn)`
    ——没有日志、没有结果传递。迁移 26 会搬几十个真实记忆文件，走那个分支会
    【零输出】，出问题无从察觉。

    失败语义按迁移的性质分：
      * 6（messages 重建）：失败必须上抛——库不可用，不能带病启动；
      * 26（记忆文件布局）：失败只记日志并吞掉——记忆是资产但不是依赖，
        它的迁移失败不该阻止整个服务启动（启动后仍能正常对话，只是记忆
        还在旧布局、下次启动重试）。

    返回值：True = 成功（可记账）；False = 失败但可容忍（**不可记账**，
    下次启动必须重试）。未知版本返回 True（跳过不等于待重试）。
    """
    if version == 6:
        _migrate_messages(conn)
        return True
    if version == 26:
        try:
            from memory import migrate_memory_layout
            report = migrate_memory_layout()
        except Exception as e:      # noqa: BLE001 —— 记忆迁移不该拖垮启动
            log.exception("记忆布局迁移失败（本次忽略，下次启动会重试）：%s", e)
            return False            # 不记账 → user_version 停在 25 → 下次重跑
        if report.get("skipped"):
            log.info("记忆布局迁移跳过：%s", report.get("reason"))
        else:
            log.info("记忆布局迁移完成：%d 个项目目录 / %d 个文件，个人层 %d 桶，"
                     "冲突 %d，备份 %s",
                     report.get("moved_dirs", 0), report.get("moved_files", 0),
                     report.get("users", 0), len(report.get("collisions") or []),
                     report.get("backup"))
            _last_memory_migration_report.clear()
            _last_memory_migration_report.update(report)
        return True
    log.warning("未知的 procedural 迁移版本 v%d，已跳过", version)
    return True


# 最近一次记忆迁移的对账报告（供启动时打印；进程内只留最后一次）
_last_memory_migration_report: dict = {}


def memory_migration_report() -> dict:
    """取最近一次记忆迁移报告（无则空 dict）。app 启动后可据此打一行提示。"""
    return dict(_last_memory_migration_report)


def init_db() -> None:
    """建表 + 迁移 + 首次播种。每次服务启动时调用，幂等。"""
    with _conn() as conn:
        conn.executescript(_BASE_DDL)
        current = conn.execute("PRAGMA user_version").fetchone()[0]
        # failed_non_fatal：本次有哪些"可失败"的迁移没成功（目前只有 26）。
        # 它们不能被版本号"记账为已完成"，否则【永远不会重试】——而
        # _run_procedural_migration 的注释明写"下次启动重试"，版本号却无条件
        # 写成 SCHEMA_VERSION，两者矛盾：迁移 26 失败一次就被永久跳过，
        # 记忆文件永远停在旧布局（且用户看不到任何提示）。
        failed_non_fatal: set[int] = set()
        for version, sql in MIGRATIONS:
            if version <= current or _migration_applied(conn, version):
                continue  # 已执行过（版本记账）或老库当年已补过列（探针对账）
            if sql is None:
                if not _run_procedural_migration(conn, version):
                    failed_non_fatal.add(version)
            else:
                conn.execute(sql)
                log.info("schema 迁移 v%d 已执行", version)
        # 版本号取"最大的成功编号"：失败的非致命迁移不进账，下次启动会重跑。
        # 其余（6 等致命迁移会直接上抛，走不到这里）照旧。
        ver_to_write = SCHEMA_VERSION
        if failed_non_fatal:
            ver_to_write = min(v for v in failed_non_fatal) - 1
            log.warning("迁移 %s 未成功，版本号停在 v%d，下次启动会重试",
                        sorted(failed_non_fatal), ver_to_write)
        conn.execute(f"PRAGMA user_version = {ver_to_write}")
        # (session_id, ord) 是 get_messages / 分页 / 窗口恢复的全部查询路径。
        # 放在迁移之后统一建：全新库的 messages 直接是最终形态（迁移 6 被跳过），
        # 老库迁移完也必有 ord 列；不能放进 _BASE_DDL——老库还没有 ord 列时会报错。
        conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_ord ON messages(session_id, ord)")
        # 播种：没有供应商时，把 .env 的配置导入为"默认"供应商
        if not conn.execute("SELECT 1 FROM providers LIMIT 1").fetchone():
            base_url = os.environ.get("LLM_BASE_URL", "https://open.bigmodel.cn/api/paas/v4/")
            api_key = os.environ.get("LLM_API_KEY", "")
            model = os.environ.get("LLM_MODEL", "glm-4-flash")
            window = int(os.environ.get("CONTEXT_WINDOW", "262144"))
            conn.execute(
                "INSERT INTO providers(id, name, base_url, api_key, enabled, created) VALUES(?,?,?,?,1,?)",
                ("default", "默认", base_url, api_key, time.time()),
            )
            conn.execute(
                "INSERT INTO provider_models(provider_id, name, context_window, enabled) VALUES(?,?,?,1)",
                ("default", model, window),
            )
        # 播种：没有激活模型设置时，指向默认供应商的第一个模型
        if not conn.execute("SELECT 1 FROM settings WHERE key='active_model'").fetchone():
            row = conn.execute("SELECT name FROM provider_models WHERE provider_id='default' LIMIT 1").fetchone()
            model = row["name"] if row else ""
            conn.execute(
                "INSERT INTO settings(key, value) VALUES('active_model', ?)",
                (json.dumps({"provider_id": "default", "model": model}, ensure_ascii=False),),
            )
    # 测试通过换 DB_PATH + init_db 隔离用例：换库后旧缓存必须作废，
    # 否则上一用例的聚合结果会串进当前用例（仅测试受影响，但缓存以库为键之外
    # 没有更细的标识，随 init_db 全清最稳）。
    _usage_cache.clear()


# ---------------------------------------------------------------------------
# 用户与登录令牌
# ---------------------------------------------------------------------------

_PBKDF2_ROUNDS = 120_000


def hash_password(password: str) -> str:
    """PBKDF2-HMAC-SHA256，随机盐，格式：pbkdf2$轮数$盐hex$哈希hex。"""
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _PBKDF2_ROUNDS)
    return f"pbkdf2${_PBKDF2_ROUNDS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, rounds, salt_hex, hash_hex = stored.split("$")
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                     bytes.fromhex(salt_hex), int(rounds))
        return hmac.compare_digest(digest.hex(), hash_hex)
    except (ValueError, TypeError):
        return False


def count_users() -> int:
    with _conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]


def all_user_ids() -> list[int]:
    """全部用户 id（升序）。个人记忆层按 user_id 分桶，迁移建桶要用它——
    users 表此前只有 count / 按名查，没有枚举接口。"""
    with _conn() as conn:
        return [r["id"] for r in conn.execute("SELECT id FROM users ORDER BY id")]


def create_user(username: str, password: str) -> dict:
    """注册新用户，返回 {"id", "username"}；用户名已存在时抛 ValueError。"""
    with _conn() as conn:
        if conn.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
            raise ValueError(f"用户名 {username} 已被占用")
        cur = conn.execute("INSERT INTO users(username, password_hash, created) VALUES(?,?,?)",
                           (username, hash_password(password), time.time()))
        return {"id": cur.lastrowid, "username": username}


def get_user_by_name(username: str) -> dict | None:
    with _conn() as conn:
        row = conn.execute("SELECT id, username, password_hash FROM users WHERE username=?",
                           (username,)).fetchone()
    return {"id": row["id"], "username": row["username"],
            "password_hash": row["password_hash"]} if row else None


def create_token(user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    with _conn() as conn:
        conn.execute("INSERT INTO auth_tokens(token, user_id, created) VALUES(?,?,?)",
                     (token, user_id, time.time()))
    return token


def user_for_token(token: str) -> dict | None:
    with _conn() as conn:
        row = conn.execute(
            "SELECT u.id, u.username FROM auth_tokens t JOIN users u ON u.id = t.user_id "
            "WHERE t.token=?", (token,)).fetchone()
    return {"id": row["id"], "username": row["username"]} if row else None


def delete_token(token: str) -> None:
    with _conn() as conn:
        conn.execute("DELETE FROM auth_tokens WHERE token=?", (token,))


def claim_orphan_sessions(user_id: int) -> int:
    """把没有归属（user_id IS NULL）的旧任务划给该用户，返回划转数量。

    只在"第一个用户注册"时调用：升级前数据库里的任务都是机主本人的，
    让第一个注册账号（通常就是机主）接手，旧对话不至于凭空消失。
    """
    with _conn() as conn:
        cur = conn.execute("UPDATE sessions SET user_id=? WHERE user_id IS NULL", (user_id,))
        return cur.rowcount


# ---------------------------------------------------------------------------
# 任务（会话）与消息
# ---------------------------------------------------------------------------

def create_session(sid: str, user_id: int, title: str = "", *, workspace: str | None = None) -> None:
    now = time.time()
    with _conn() as conn:
        conn.execute("INSERT OR IGNORE INTO sessions(id, title, user_id, created, updated, workspace) "
                     "VALUES(?,?,?,?,?,?)", (sid, title, user_id, now, now, workspace))


def session_owner(sid: str) -> int | None:
    with _conn() as conn:
        row = conn.execute("SELECT user_id FROM sessions WHERE id=?", (sid,)).fetchone()
    return row["user_id"] if row else None


def session_owner_workspace(sid: str) -> tuple[int | None, str | None]:
    """返回会话的 (user_id, workspace)，供沙箱浏览器按「用户+工作区」共享登录态使用。"""
    with _conn() as conn:
        row = conn.execute("SELECT user_id, workspace FROM sessions WHERE id=?", (sid,)).fetchone()
    if not row:
        return None, None
    return row["user_id"], row["workspace"]


def set_session_title(sid: str, title: str, manual: bool = False) -> None:
    """写标题。manual=True 表示【用户亲自改名】：同时置 title_manual=1，此后
    首轮结束的 AI 标题总结不再动它（AI 总结只覆盖自动生成的标题）。

    默认 False —— 首轮提交时的占位标题、以及 AI 总结回写都走这条路，
    刻意不碰 title_manual：标记一旦被置 1 就再也回不去了。
    """
    with _conn() as conn:
        if manual:
            conn.execute("UPDATE sessions SET title=?, title_manual=1 WHERE id=?",
                         (title, sid))
        else:
            conn.execute("UPDATE sessions SET title=? WHERE id=?", (title, sid))


def session_title_manual(sid: str) -> bool:
    """该会话的标题是否由用户手动改过（AI 总结据此决定要不要跳过）。"""
    with _conn() as conn:
        row = conn.execute("SELECT title_manual FROM sessions WHERE id=?",
                           (sid,)).fetchone()
    return bool(row and row["title_manual"])


def session_title_contains(sid: str, title: str) -> bool:
    """当前标题是否就是 title（AI 标题总结的幂等闸门）。

    与 session_title_manual 分开两次查询是刻意的：这里读的是"最新已落库的
    标题"，与写回同一个连接序列，顺序确定——不会出现"查到旧标题→写回→覆盖
    用户刚改的名"这种竞态窗口里的误判（手动标记的复查紧跟其后）。
    """
    with _conn() as conn:
        row = conn.execute("SELECT title FROM sessions WHERE id=?", (sid,)).fetchone()
    return bool(row and (row["title"] or "") == title)


def get_session_workspace(sid: str) -> str | None:
    """任务自选的工作区（用户在"选择工作区"弹窗里为该任务指定过才有值）。"""
    with _conn() as conn:
        row = conn.execute("SELECT workspace FROM sessions WHERE id=?", (sid,)).fetchone()
    return row["workspace"] if row else None


def set_session_workspace(sid: str, path: str) -> None:
    with _conn() as conn:
        conn.execute("UPDATE sessions SET workspace=? WHERE id=?", (path, sid))


def get_session_model(sid: str) -> dict | None:
    """任务自选的模型 {provider_id, model}；没单独选过返回 None（= 跟随全局默认）。

    注意 None 与"有值但失效"是两回事：前者静默用全局默认，后者由调用方
    （app._resolve_active）逐级回退，都不在这里写库——用户的显式选择要留着，
    供应商暂时禁用/改名不代表该丢弃它。
    """
    with _conn() as conn:
        row = conn.execute("SELECT provider_id, model FROM sessions WHERE id=?",
                           (sid,)).fetchone()
    if not row or not row["model"]:
        return None
    return {"provider_id": row["provider_id"] or "", "model": row["model"]}


def set_session_model(sid: str, provider_id: str, model: str) -> None:
    with _conn() as conn:
        conn.execute("UPDATE sessions SET provider_id=?, model=? WHERE id=?",
                     (provider_id, model, sid))


def truncate_from(sid: str, mid: str) -> dict:
    """回退编辑（ZCode editUserQuery 的 rewind 语义，V1 不带文件回卷）：
    删除某条用户消息【及其后】的全部消息，返回 {"removed": 行数, "ord": 切点}。

    约束与附带清理：
    * mid 必须是本会话存在的 role=user 消息——回退点是"某一轮的开始"；
    * 目标若在最后一条压缩边界【之前】→ ValueError：那段已被摘要吸收，
      删掉原文会让摘要引用凭空消失的内容（ZCode 对此走 fork，V1 直接拒绝）；
    * message_usage / session_traces 的同 mid 行一并删除；被删消息里外置到
      artifacts 的归档文件同样清掉（校验规则与 read_artifact 一致，best-effort）。

    调用方（app 层）负责：会话锁内调用、确认无运行中回合、同步内存里的
    agent.history/saved、向事件流广播 history_truncated。
    """
    with _conn() as conn:
        row = conn.execute("SELECT ord, role FROM messages WHERE session_id=? AND mid=?",
                           (sid, mid)).fetchone()
        if row is None:
            raise ValueError("消息不存在或已不在任务中")
        if row["role"] != "user":
            raise ValueError("只能回退到自己发出的消息")
        target_ord = row["ord"]
        boundary = conn.execute(
            "SELECT MAX(ord) FROM messages WHERE session_id=? AND role='compact'",
            (sid,)).fetchone()[0]
        if boundary is not None and boundary >= target_ord:
            raise ValueError("该消息已被压缩进摘要，无法回退；请从最新的一轮开始")
        doomed = conn.execute(
            "SELECT mid, content FROM messages WHERE session_id=? AND ord>=?",
            (sid, target_ord)).fetchall()
        mids = [r["mid"] for r in doomed]
        base = _artifacts_dir().resolve()
        for r in doomed:  # 外置归档文件随行清理（路径校验与 read_artifact 同规则）
            try:
                blob = json.loads(r["content"])
                rel = blob.get("path") if isinstance(blob, dict) and blob.get("_artifact") else None
                if rel:
                    p = (base / rel).resolve()
                    if base in p.parents and p.suffix == ".json":
                        p.unlink(missing_ok=True)
            except (json.JSONDecodeError, OSError):
                continue
        # 【分批删】不能把所有 mid 拼进一条 IN：SQLite 的变量上限是 32766
        # （实测第 32767 个即抛 "too many SQL variables"）。长会话回退编辑
        # 会一次删除该点之后的全部消息，条数轻易越界——而这里是回退编辑的
        # 唯一删除路径，越界即整次回退失败（且此前已删的行不回滚，留下半截）。
        #
        # 分批大小取 900：远低于上限，又足以让常规会话一次删完（绝大多数
        # 回退只删几十条，根本不进第二趟循环）。
        _BATCH = 900
        # 整体放进一个事务：三张表 + 多批之间要么全成、要么全不成。否则中途
        # 失败会留下"messages 删了、message_usage 还在"的不一致。
        with conn:  # sqlite3 连接作为上下文管理器：异常回滚、正常提交
            for i in range(0, len(mids), _BATCH):
                chunk = mids[i:i + _BATCH]
                q = ",".join("?" * len(chunk))
                for table in ("messages", "message_usage", "session_traces"):
                    conn.execute(
                        f"DELETE FROM {table} WHERE session_id=? AND mid IN ({q})",
                        (sid, *chunk))
                # 回合状态按主键 user_mid 删（回退到某轮起点 = 该轮及之后的
                # 回合状态也一起作废；回退后重发会拿到新的 user_mid 重新开账）
                for table in ("turn_checks", "turn_assessments", "turn_input_gates"):
                    conn.execute(f"DELETE FROM {table} WHERE session_id=? AND user_mid IN ({q})",
                                 (sid, *chunk))
                conn.execute(
                    f"DELETE FROM session_turns WHERE session_id=? AND user_mid IN ({q})",
                    (sid, *chunk))
    _usage_cache_invalidate()  # 删了 usage 行，聚合缓存一并作废
    return {"removed": len(mids), "ord": target_ord}


def touch_session(sid: str) -> None:
    with _conn() as conn:
        conn.execute("UPDATE sessions SET updated=? WHERE id=?", (time.time(), sid))


def get_last_seq(sid: str) -> int:
    """会话事件流（SSE）的最新 seq。会话不存在返回 0（等价于"从头开始"）。"""
    with _conn() as conn:
        row = conn.execute("SELECT last_seq FROM sessions WHERE id=?", (sid,)).fetchone()
    return int(row["last_seq"]) if row and row["last_seq"] is not None else 0


def set_last_seq(sid: str, seq: int) -> None:
    """记录会话事件流的最新 seq（每条事件发布后调用一次）。
    WAL + synchronous=NORMAL 下一行 UPDATE 是微秒级，流式 delta 的间隔
    （几十毫秒）里绰绰有余，换来"客户端见过的 seq 重启后绝不回退"的强保证。
    标量 MAX 保证只前进：乱序到达的旧值不会把计数器拉回去。"""
    with _conn() as conn:
        conn.execute("UPDATE sessions SET last_seq=MAX(COALESCE(last_seq,0),?) WHERE id=?",
                     (int(seq), sid))


# ---------------------------------------------------------------------------
# 执行过程轨迹（session_traces）：每轮提问的轮次/工具调用记录，随历史回放
# ---------------------------------------------------------------------------

def set_trace(sid: str, mid: str, trace_json: str) -> None:
    """保存一轮提问的执行过程轨迹（键 = 最终回答消息的 mid，重复写幂等覆盖）。"""
    with _conn() as conn:
        conn.execute("INSERT INTO session_traces(session_id, mid, trace_json) VALUES(?,?,?) "
                     "ON CONFLICT(session_id, mid) DO UPDATE SET trace_json=excluded.trace_json",
                     (sid, mid, trace_json))


# 同一 (session_id, mid) 行里除轨迹数组外还可能带的对象字段（如
# {"changes": {...}} 这样的回合增量）。两个写入方——收尾轨迹（answer_mid）
# 与回合改动（user_mid）——各占一个键，merge_trace_field 只改自己的键，
# 不碰对方的；否则后写的整体覆盖会清掉先写的。
_EXTRA_TRACE_KEYS = ("changes",)


def merge_trace_field(sid: str, mid: str, key: str, value) -> None:
    """给 (sid, mid) 的轨迹行写入/替换一个附加字段，保留轨迹数组与其它附加键。

    行的存储形状：轨迹本身是 JSON 数组（历史回放直接吃）；有附加字段时
    整体变成 {"trace": [...], "<key>": ...}——get_trace 负责拆回来。
    """
    if key not in _EXTRA_TRACE_KEYS:
        raise ValueError(f"不支持的轨迹附加键：{key}")
    with _conn() as conn:
        row = conn.execute("SELECT trace_json FROM session_traces "
                           "WHERE session_id=? AND mid=?", (sid, mid)).fetchone()
        obj: dict = {}
        if row is not None:
            try:
                cur = json.loads(row["trace_json"])
            except (ValueError, TypeError):
                cur = []
            obj = cur if isinstance(cur, dict) else {"trace": cur}
        obj[key] = value
        conn.execute("INSERT INTO session_traces(session_id, mid, trace_json) VALUES(?,?,?) "
                     "ON CONFLICT(session_id, mid) DO UPDATE SET trace_json=excluded.trace_json",
                     (sid, mid, json.dumps(obj, ensure_ascii=False)))


def get_traces(sid: str, mids: list[str]) -> dict:
    """批量取本页消息的轨迹，返回 {mid: [entry, ...]}；没有轨迹的 mid 不在结果里。"""
    if not mids:
        return {}
    marks = ",".join("?" * len(mids))
    with _conn() as conn:
        rows = conn.execute(f"SELECT mid, trace_json FROM session_traces "
                            f"WHERE session_id=? AND mid IN ({marks})", (sid, *mids)).fetchall()
    out = {}
    for r in rows:
        try:
            val = json.loads(r["trace_json"])
        except (ValueError, TypeError):
            continue  # 损坏的行当没有轨迹，不影响其余
        # 带附加字段的行是 {"trace": [...], "changes": {...}}；只取轨迹数组，
        # 附加字段由 get_trace_extras 单独取（历史接口把 changes 挂在用户消息上）。
        # 只有附加字段、没有轨迹的行走这里要跳过：前端按"mid 在不在结果里"
        # 决定画不画「执行过程」折叠条，返回空数组会画出一张空的折叠条。
        if isinstance(val, dict):
            if not val.get("trace"):
                continue
            out[r["mid"]] = val["trace"]
        else:
            out[r["mid"]] = val
    return out


def get_trace_extras(sid: str, mids: list[str]) -> dict:
    """批量取轨迹行里的附加字段，返回 {mid: {"changes": {...}, ...}}。

    与 get_traces 分开：轨迹数组挂在回答消息上回放，changes 要挂在【同一回合
    的用户消息】旁的改动画布上，前端按 user_mid 认领。
    """
    if not mids:
        return {}
    marks = ",".join("?" * len(mids))
    with _conn() as conn:
        rows = conn.execute(f"SELECT mid, trace_json FROM session_traces "
                            f"WHERE session_id=? AND mid IN ({marks})", (sid, *mids)).fetchall()
    out = {}
    for r in rows:
        try:
            val = json.loads(r["trace_json"])
        except (ValueError, TypeError):
            continue
        if not isinstance(val, dict):
            continue
        extra = {k: val[k] for k in _EXTRA_TRACE_KEYS if k in val}
        if extra:
            out[r["mid"]] = extra
    return out


def get_trace(sid: str, mid: str) -> list | None:
    """取单条轨迹（进行中回合的快照用）；不存在返回 None。"""
    with _conn() as conn:
        row = conn.execute("SELECT trace_json FROM session_traces "
                           "WHERE session_id=? AND mid=?", (sid, mid)).fetchone()
    if row is None:
        return None
    try:
        val = json.loads(row["trace_json"])
    except (ValueError, TypeError):
        return None
    return val.get("trace", []) if isinstance(val, dict) else val


def delete_trace(sid: str, mid: str) -> None:
    """删除一条轨迹（进行中回合的临时快照在转正后清掉，避免残留孤儿行）。"""
    with _conn() as conn:
        conn.execute("DELETE FROM session_traces WHERE session_id=? AND mid=?", (sid, mid))


# ---------------------------------------------------------------------------
# 回合状态机（session_turns）：进程重启后仍能说清"上一轮跑完了没有"
#
# 状态取值与迁移语义（见 MIGRATIONS 的 27 条）：
#   running     回合进行中（进程活着时唯一可信的"在跑"证据）
#   done        正常结束
#   error       回合出错收场
#   interrupted 【只在启动时写入】进程退出时还挂在 running 的回合
#
# 不存心跳：单进程 + 会话锁下，服务活着 state 就是真的；服务死了，
# 所有 running 一律改判 interrupted——这才是"中断"的定义。
# ---------------------------------------------------------------------------

TURN_STATES = ("running", "done", "error", "interrupted")


def unclaimed_submissions():
    with _conn() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT * FROM submission_receipts WHERE worker IS NULL ORDER BY rowid")]


def submission_receipt(uid, nonce):
    with _conn() as conn:
        row = conn.execute("SELECT * FROM submission_receipts WHERE user_id=? AND nonce=?",
                           (uid, nonce)).fetchone()
    return dict(row) if row else None


def submission_status(uid, nonce):
    with _conn() as conn:
        row = conn.execute(
            "SELECT r.session_id, r.mid, t.state FROM submission_receipts r "
            "LEFT JOIN session_turns t ON t.session_id=r.session_id AND t.user_mid=r.mid "
            "WHERE r.user_id=? AND r.nonce=?", (uid, nonce)).fetchone()
    return {"accepted": True, **dict(row)} if row else {"accepted": False}


def record_submission(uid, nonce, digest, sid, mid, workspace, payload, *, new_session=False,
                      initial_workspace=None):
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT COUNT(*) FROM submission_queue WHERE session_id=? AND state='queued'", (sid,)).fetchone()[0] >= 50:
            raise ValueError("排队任务已达50项，请先处理已有队列")
        if new_session:
            now = time.time()
            conn.execute("INSERT INTO sessions(id,title,user_id,created,updated,workspace) VALUES(?,?,?,?,?,?)",
                         (sid, payload[0][:24], uid, now, now, initial_workspace))
        conn.execute("INSERT INTO submission_receipts "
                     "(user_id,nonce,digest,session_id,mid,workspace,payload) VALUES(?,?,?,?,?,?,?)",
                     (uid, nonce, digest, sid, mid, str(workspace), json.dumps(payload)))
        position = conn.execute("SELECT COALESCE(MAX(position),0)+1024 FROM submission_queue WHERE session_id=?", (sid,)).fetchone()[0]
        conn.execute("INSERT INTO submission_queue(user_id,nonce,session_id,mid,position,payload,preview_json) VALUES(?,?,?,?,?,?,?)",
                     (uid, nonce, sid, mid, position, json.dumps(payload), submission_preview(payload)))


def submission_preview(payload):
    text = payload[1].get("_input_text", payload[0])
    return json.dumps({"text":text[:4000], "text_truncated":len(text)>4000,
                       "editable":len(text.encode())<=64000, "attachments":payload[2],
                       "skills":[{"id":s.get("id"),"name":s.get("name")} for s in payload[1].get("_skills", [])]})


def claim_submission(uid, nonce, worker):
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        claimed = conn.execute("UPDATE submission_receipts SET worker=?, payload=NULL "
                               "WHERE user_id=? AND nonce=? AND worker IS NULL",
                               (worker, uid, nonce)).rowcount
        if claimed:
            conn.execute("UPDATE submission_queue SET state='claimed',payload=NULL,revision=revision+1 WHERE user_id=? AND nonce=?",
                         (uid, nonce))
            # A crash between claiming and entering the agent loop must also appear
            # as interrupted to the normal startup recovery and history UI.
            conn.execute("INSERT INTO session_turns(session_id,user_mid,state,started) "
                         "SELECT session_id,mid,'running',? FROM submission_receipts "
                         "WHERE user_id=? AND nonce=?", (time.time(), uid, nonce))
        return bool(claimed)


CHECK_STATES = {"pending", "running", "passed", "failed", "blocked", "cancelled", "interrupted", "stale"}
ASSESSMENTS = {"not_applicable", "passed", "failed", "insufficient", "blocked", "cancelled", "interrupted"}


def set_assessment(sid, mid, phase, assessment=None, reason="", repair_attempts=0):
    if phase not in {"preparing", "working", "verifying", "repairing", "finalizing", "finished"}:
        raise ValueError("无效执行阶段")
    if assessment is not None and assessment not in ASSESSMENTS:
        raise ValueError("无效验收状态")
    with _conn() as conn:
        conn.execute("INSERT INTO turn_assessments VALUES(?,?,?,?,?,?) "
                     "ON CONFLICT(session_id,user_mid) DO UPDATE SET phase=excluded.phase,"
                     "assessment=excluded.assessment,reason=excluded.reason,repair_attempts=excluded.repair_attempts",
                     (sid, mid, phase, assessment, reason, repair_attempts))


def get_assessments(sid, mids):
    if not mids:
        return {}
    with _conn() as conn:
        # The history page is already bounded by its existing pagination contract.
        marks = ",".join("?" for _ in mids)
        return {row["user_mid"]: dict(row) for row in conn.execute(
            f"SELECT * FROM turn_assessments WHERE session_id=? AND user_mid IN ({marks})",
            (sid, *mids))}


def start_check(sid, mid, check_key, attempt, detail):
    check_id = uuid.uuid4().hex
    with _conn() as conn:
        conn.execute("INSERT INTO turn_checks VALUES(?,?,?,?,?,'running',?,NULL,?,NULL)",
                     (check_id, sid, mid, check_key, attempt, time.time(),
                      json.dumps(detail, ensure_ascii=False)))
    return check_id


def finish_check(sid, check_id, status, detail, output="", *, output_ref=None):
    if status not in CHECK_STATES - {"pending", "running"}:
        raise ValueError("无效检查状态")
    if output_ref and (output_ref.split("/")[0] != sid or not output_ref.endswith(".txt")):
        raise ValueError("检查输出归属无效")
    reference = output_ref or (write_tool_result(sid, output)["path"] if output else None)
    with _conn() as conn:
        return conn.execute("UPDATE turn_checks SET status=?,ended=?,detail_json=?,output_ref=? "
                            "WHERE check_id=? AND session_id=? AND status IN ('running','pending')",
                            (status, time.time(), json.dumps(detail, ensure_ascii=False),
                             reference, check_id, sid)).rowcount == 1


def invalidate_check(sid, check_id):
    with _conn() as conn:
        row = conn.execute("SELECT detail_json,status FROM turn_checks WHERE session_id=? AND check_id=?",
                           (sid, check_id)).fetchone()
        if row:
            detail = json.loads(row["detail_json"])
            detail.update(ok=False, status="stale", executed_status=row["status"])
            conn.execute("UPDATE turn_checks SET status='stale',detail_json=? WHERE session_id=? AND check_id=?",
                         (json.dumps(detail, ensure_ascii=False), sid, check_id))


def interrupt_checks(sid, mid, reason):
    with _conn() as conn:
        conn.execute("UPDATE turn_checks SET status='interrupted',ended=? WHERE session_id=? "
                     "AND user_mid=? AND status IN ('running','pending')", (time.time(), sid, mid))
    set_assessment(sid, mid, "finished", "interrupted", reason)


def get_checks(sid, mid=None):
    with _conn() as conn:
        sql = "SELECT * FROM turn_checks WHERE session_id=?"
        values = [sid]
        if mid is not None:
            sql += " AND user_mid=?"
            values.append(mid)
        rows = conn.execute(sql + " ORDER BY started DESC, rowid DESC LIMIT 100", values).fetchall()
    return [{**json.loads(row["detail_json"]),
             **{key: row[key] for key in row.keys() if key != "detail_json"}}
            for row in reversed(rows)]


def check_output(sid, check_id, offset=1, limit=200):
    with _conn() as conn:
        row = conn.execute("SELECT output_ref FROM turn_checks WHERE session_id=? AND check_id=?",
                           (sid, check_id)).fetchone()
    if not row:
        raise ValueError("检查记录不存在")
    if not row["output_ref"]:
        return {"lines": [], "total_lines": 0, "shown": [1, 0]}
    if row["output_ref"].split("/")[0] != sid:
        raise ValueError("检查输出归属无效")
    return read_tool_result(row["output_ref"], offset, min(max(int(limit), 1), 500))


def turn_started(sid: str, user_mid: str, started: float | None = None) -> None:
    """回合开始：登记 running。重复登记（同 user_mid 重放）幂等覆盖。"""
    with _conn() as conn:
        conn.execute(
            "INSERT INTO session_turns(session_id, user_mid, state, started) "
            "VALUES(?,?, 'running', ?) "
            "ON CONFLICT(session_id, user_mid) DO UPDATE SET "
            "state='running', started=excluded.started, ended=NULL, error=NULL",
            (sid, user_mid, started if started is not None else time.time()))


def turn_round(sid: str, user_mid: str, rounds: int) -> None:
    """记下本回合已跑到的轮号（每轮一次小写；中断后能说明"跑到第几轮"）。"""
    with _conn() as conn:
        conn.execute("UPDATE session_turns SET rounds=? WHERE session_id=? AND user_mid=?",
                     (int(rounds), sid, user_mid))


def turn_finished(sid: str, user_mid: str, state: str, error: str | None = None) -> None:
    """回合收尾：写终态与结束时刻（seconds 精度够用，列表只做展示）。"""
    if state not in ("done", "error"):
        raise ValueError(f"回合终态只能是 done / error，收到 {state}")
    with _conn() as conn:
        conn.execute(
            "UPDATE session_turns SET state=?, ended=?, error=? "
            "WHERE session_id=? AND user_mid=?",
            (state, time.time(), (error or None), sid, user_mid))


def turn_seen(sid: str, user_mid: str) -> None:
    """把回合结果标记为已查看（清列表绿/红点）。"""
    with _conn() as conn:
        conn.execute("UPDATE session_turns SET seen=1 WHERE session_id=? AND user_mid=?",
                     (sid, user_mid))


def running_turns() -> list[dict]:
    """返回当前处于 running 状态的回合列表（启动恢复用，须在
    mark_running_turns_interrupted() 之前调用）。"""
    with _conn() as conn:
        rows = conn.execute(
            "SELECT t.session_id, t.user_mid, t.rounds, s.user_id "
            "FROM session_turns t "
            "JOIN sessions s ON s.id = t.session_id "
            "WHERE t.state='running' "
            "ORDER BY t.started ASC"
        ).fetchall()
    return [dict(r) for r in rows]


def finish_interrupted_submission(sid: str, user_mid: str) -> None:
    """中断续跑收尾后把对应 submission_queue 的 interrupted 行归档为 finished。"""
    with _conn() as conn:
        conn.execute(
            "UPDATE submission_queue SET state='finished', payload=NULL, reason='', "
            "revision=revision+1 WHERE session_id=? AND mid=? AND state='interrupted'",
            (sid, user_mid))


def mark_running_turns_interrupted() -> int:
    """启动时调用：把所有残留的 running 改判 interrupted，返回改了几条。

    这是"进程死了"的唯一证据来源——服务刚启动时内存里不可能有正在跑的回合，
    而库里还挂着的 running 只可能是上次进程退出时没来得及收尾的回合。
    """
    now = time.time()
    with _conn() as conn:
        cur = conn.execute(
            "UPDATE session_turns SET state='interrupted', ended=? WHERE state='running'",
            (now,))
        n = cur.rowcount or 0
        conn.execute("UPDATE turn_input_gates SET state='closed' WHERE state!='closed'")
        conn.execute("UPDATE turn_inputs SET state='expired' WHERE state='accepted'")
        conn.execute("UPDATE submission_queue SET state='finished',payload=NULL WHERE state='claimed' AND EXISTS "
                     "(SELECT 1 FROM session_turns t WHERE t.session_id=submission_queue.session_id AND t.user_mid=submission_queue.mid AND t.state IN ('done','error'))")
        conn.execute("UPDATE submission_queue SET state='interrupted',reason='服务重启时执行中断，请先检查项目',revision=revision+1 "
                     "WHERE state='claimed'")
        # 兜底：claimed 但对应回合已不在 running（或压根没有回合）——执行链在认领后
        # 异常退出、没走到 finish()，这类记录不落终态就会永远挂在界面上显示「已排队」。
        conn.execute("UPDATE submission_queue SET state='finished',payload=NULL,revision=revision+1 "
                     "WHERE state='claimed' AND NOT EXISTS "
                     "(SELECT 1 FROM session_turns t WHERE t.session_id=submission_queue.session_id "
                     "AND t.user_mid=submission_queue.mid AND t.state='running')")
        conn.execute("UPDATE submission_queue SET reason='前项任务执行中断，请检查后继续排队',revision=revision+1 "
                     "WHERE state='queued' AND reason='' AND session_id IN "
                     "(SELECT session_id FROM submission_queue WHERE state='interrupted')")
        conn.execute("UPDATE turn_checks SET status='interrupted',ended=? WHERE status IN ('running','pending')", (now,))
        conn.execute("UPDATE turn_assessments SET phase='finished',assessment='interrupted',"
                     "reason='服务重启，检查或回合未完成' WHERE phase!='finished'")
    if n:
        log.warning("发现 %d 个上次进程退出时仍在运行的回合，已标记为 interrupted", n)
    return n


def get_turn(sid: str, user_mid: str) -> dict | None:
    with _conn() as conn:
        row = conn.execute(
            "SELECT state, started, ended, rounds, error, seen FROM session_turns "
            "WHERE session_id=? AND user_mid=?", (sid, user_mid)).fetchone()
    return dict(row) if row else None


def get_turns(sid: str, user_mids: list[str]) -> dict[str, dict]:
    """批量取回合状态（历史接口用），返回 {user_mid: {...}}。"""
    if not user_mids:
        return {}
    marks = ",".join("?" * len(user_mids))
    with _conn() as conn:
        rows = conn.execute(
            f"SELECT user_mid, state, started, ended, rounds, error, seen FROM session_turns "
            f"WHERE session_id=? AND user_mid IN ({marks})", (sid, *user_mids)).fetchall()
    return {r["user_mid"]: {k: r[k] for k in
                            ("state", "started", "ended", "rounds", "error", "seen")}
            for r in rows}


def latest_turns(sids: list[str]) -> dict[str, dict]:
    """每个会话最近一条回合状态（列表徽标用），返回 {sid: {...}}。

    一条 SQL 批量取（与 last_message_previews 同一思路），不逐会话查。
    """
    if not sids:
        return {}
    marks = ",".join("?" * len(sids))
    with _conn() as conn:
        rows = conn.execute(
            f"SELECT session_id, user_mid, state, started, ended, rounds, error, seen "
            f"FROM session_turns WHERE session_id IN ({marks}) "
            f"ORDER BY started DESC", sids).fetchall()
    out: dict[str, dict] = {}
    for r in rows:  # 按 started 降序，每个会话第一次出现的即最新
        if r["session_id"] in out:
            continue
        out[r["session_id"]] = {k: r[k] for k in
                                ("user_mid", "state", "started", "ended",
                                 "rounds", "error", "seen")}
    return out


def list_sessions(user_id: int, archived: int = 0) -> list[dict]:
    """archived=0 任务栏列表 / archived=1 归档区列表（按归档时间倒序）。"""
    order = "archived_at DESC" if archived else "updated DESC"
    with _conn() as conn:
        rows = conn.execute(
            f"SELECT id, title, updated, workspace, archived, archived_at FROM sessions "
            f"WHERE user_id=? AND archived=? ORDER BY {order}", (user_id, archived)).fetchall()
    # 注意：返回原始 title（可能为空），"新任务"之类的展示兜底交给前端做。
    # 之前在这里兜底，导致"标题为空→设标题"的判断永远不成立，标题永远存不上。
    # workspace 随列表带回：前端按项目（工作区目录名）分组展示任务列表。
    return [{"id": r["id"], "title": r["title"], "updated": r["updated"],
             "workspace": r["workspace"], "archived": r["archived"],
             "archived_at": r["archived_at"]} for r in rows]


def last_message_previews(sids: list[str]) -> dict[str, str]:
    """每会话最后一条消息的一句话摘要（会话列表预览行用）。

    一次查询取全部会话：按 (session_id, ord) 取每会话 ord 最大的一条，content
    必须【整条】读出来再解析——它是 {"role":…,"content":…} 的 JSON，按字符数
    截断会截在字符串中间，json.loads 必失败，于是超过 300 字节的消息恒定拿不到
    预览行（46bff9a 用 substr(content,1,300) 就踩了这条：实测 23 个会话里 17 个
    没有预览，越长的消息越没有）。裁剪放在解析之后：正文取前 120 字。真实库上
    所有会话的最后一条合计约 20KB，读全量没有 IO 压力。

    返回 {sid: "角色前缀 + 压平的文本"}；没有消息/正文解析失败的会话不在
    字典里（前端退化为不显示预览行）。role 为 user 时带"你："前缀区分立场，
    assistant 的 tool_calls 消息（content 为 null）降级为"[调用工具 x, y]"。
    """
    if not sids:
        return {}
    placeholders = ",".join("?" * len(sids))
    with _conn() as conn:
        rows = conn.execute(
            f"SELECT m.session_id AS sid, m.role AS role, m.content AS content "
            f"FROM messages m JOIN (SELECT session_id, MAX(ord) AS ord FROM messages "
            f"WHERE session_id IN ({placeholders}) GROUP BY session_id) t "
            f"ON m.session_id = t.session_id AND m.ord = t.ord",
            sids).fetchall()
    out: dict[str, str] = {}
    for r in rows:
        try:
            msg = json.loads(r["content"])
        except (json.JSONDecodeError, TypeError):
            continue
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):  # 多部分 user 消息：只取文本部分
            text = " ".join(str(p.get("text") or "") for p in content
                            if isinstance(p, dict) and p.get("type") == "text")
        else:
            text = ""
        text = " ".join(text.split())  # 压平换行与连续空白（预览是单行省略）
        if not text:
            calls = msg.get("tool_calls") or []
            if not calls:
                continue
            names = ", ".join(((c.get("function") or {}).get("name") or "?") for c in calls)
            text = f"[调用工具 {names}]"
        prefix = {"user": "你：", "tool": "🔧 "}.get(r["role"], "")
        out[r["sid"]] = prefix + text[:120]
    return out


def archive_session(sid: str, archived: int) -> None:
    """归档 / 取消归档。取消归档时清掉 archived_at，会话按 updated 回任务栏原位。"""
    with _conn() as conn:
        conn.execute("UPDATE sessions SET archived=?, archived_at=? WHERE id=?",
                     (archived, time.time() if archived else None, sid))


def session_archived(sid: str) -> int:
    with _conn() as conn:
        row = conn.execute("SELECT archived FROM sessions WHERE id=?", (sid,)).fetchone()
    return row["archived"] if row else 0


def delete_session(sid: str) -> None:
    """删除任务：消息行、统计行、回合状态、外置正文文件一起清理。"""
    # 工作区路径必须在删 sessions 行之前取——删了就查不到了（记忆提取的
    # 兜底文件读取可能需要它，附件清理已不需要：附件恒在数据区）。
    ws = get_session_workspace(sid)
    with _conn() as conn:
        conn.execute("DELETE FROM messages WHERE session_id=?", (sid,))
        conn.execute("DELETE FROM message_usage WHERE session_id=?", (sid,))
        conn.execute("DELETE FROM session_turns WHERE session_id=?", (sid,))
        conn.execute("DELETE FROM sessions WHERE id=?", (sid,))
    _usage_cache_invalidate()  # 会话整删，usage 行随之清空
    # artifacts/<sid>/ 整棵删掉（该任务全部外置正文，随会话一起消失）
    shutil.rmtree(_artifacts_dir() / sid, ignore_errors=True)
    # docs/<sid>/ 同理：该任务生成的文档随会话一起消失，避免留下孤儿文件
    shutil.rmtree(_docs_dir() / sid, ignore_errors=True)
    # attachments/<sid>/ 同理：该任务上传的附件随会话一起消失（与 artifacts/docs 一致）
    shutil.rmtree(_attachments_dir() / sid, ignore_errors=True)
    # browser-profiles/<sid>/ 同理：该会话的浏览器 profile 副本（~90MB）随会话回收
    shutil.rmtree(DB_PATH.parent / "browser-profiles" / sid, ignore_errors=True)
    # browser-shots/<sid>/ 同理：该会话的浏览器截图随会话一起消失（此前是漏项，
    # 截图的清理完全没人管，用的越久攒的越多）
    shutil.rmtree(DB_PATH.parent / "browser-shots" / sid, ignore_errors=True)
    # tool_results/<sid>/ 同理：落盘的工具结果全文随会话一起消失
    shutil.rmtree(_tool_results_dir() / sid, ignore_errors=True)
    # scratch/<sid>/ 同理：本会话的临时验证/冒烟脚本随会话一起消失
    shutil.rmtree(_scratch_dir() / sid, ignore_errors=True)
    # 附件恒落数据区 attachments/<sid>/（见 _session_attach_root），上面的
    # rmtree 已覆盖；工作区里若残留 2026-10-12 之前旧布局的附件目录，交给
    # 启动迁移（migrate_legacy_workspace_files）收走，删除会话不再碰工作区。
    _ = ws  # 保留读取：记忆迁移兜底与未来扩展仍需会话工作区


# ---------------------------------------------------------------------------
# 消息存取：稳定身份 + 增量落盘 + 大内容外置 + 按窗口加载
# ---------------------------------------------------------------------------

def _artifacts_dir() -> Path:
    # 跟着库文件走（DB_PATH.parent/artifacts）：测试重定向 DB_PATH 时，
    # 归档目录也随行到临时目录，不污染项目根。
    return DB_PATH.parent / "artifacts"


# ---------------------------------------------------------------------------
# 文档存储：agent 生成的 Markdown 文档，按会话隔离存放
# ---------------------------------------------------------------------------
# 路径与 artifacts 平行（DB_PATH.parent/docs），同样跟随库文件走、便于测试重定向。
# 每会话一个子目录：data/docs/<session_id>/<name>.md。docs/ 落在 data/ 下，
# 已被 .gitignore 忽略，不会进版本库。

# 单份文档的大小上限（字节）。文档是给模型一次性写入的产物，正常几 KB~几十 KB；
# 上限设得宽松只为拦住异常写入（比如模型把整段历史塞进来），不限制合理使用。
MAX_DOC_BYTES = 2 * 1024 * 1024


def _docs_dir() -> Path:
    """文档根目录（跟随库文件所在目录，测试重定向 DB_PATH 时随之重定向）。"""
    return DB_PATH.parent / "docs"


def _safe_doc_name(name: str) -> str:
    """把用户/模型给的文件名归一成安全的单段文件名，返回 <name>.md。

    拒绝：空名、含路径分隔符（/ \\）、'..'、以及任何会逃出会话目录的形态。
    只接受纯文件名，扩展名统一为 .md（本期只支持 Markdown）。名字里允许中文、
    空格、点等常见字符——它们不构成逃逸风险，真正的防线是下面的 resolve 校验。
    """
    if not name or not isinstance(name, str):
        raise ValueError("文档名不能为空")
    raw = name.strip()
    # 去掉可能自带的 .md 后缀再统一补，避免 "a.md.md"
    if raw.lower().endswith(".md"):
        raw = raw[:-3]
    if not raw or raw in (".", "..") or "/" in raw or "\\" in raw:
        raise ValueError("文档名不合法：不能包含路径分隔符")
    return raw + ".md"


def _doc_path(sid: str, name: str) -> Path:
    """解析某会话下一份文档的绝对路径，并做越界白名单校验。

    与 read_artifact 同一套思路：name 是不可信输入（来自模型/前端），
    resolve() 消解 ../ 与软链后，结果必须严格位于 docs/<sid>/ 之内，
    且以 .md 结尾。不满足即拒绝并记日志（防路径逃逸、跨会话读取）。
    """
    base = (_docs_dir() / sid).resolve()
    p = (base / name).resolve()
    if p == base or base not in p.parents or p.suffix.lower() != ".md":
        log.warning("文档路径拒绝越界: sid=%r name=%r", sid, name)
        raise ValueError("非法的文档路径")
    return p


def list_docs(sid: str) -> list[dict]:
    """列出某会话的全部文档，按修改时间降序（最近生成的在前）。"""
    d = _docs_dir() / sid
    if not d.is_dir():
        return []
    out = []
    for p in d.glob("*.md"):
        if not p.is_file():
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        out.append({"name": p.name, "bytes": st.st_size, "mtime": st.st_mtime})
    out.sort(key=lambda x: x["mtime"], reverse=True)
    return out


def read_doc(sid: str, name: str) -> str:
    """读取某会话下一份文档的原文。"""
    p = _doc_path(sid, name)
    if not p.is_file():
        raise FileNotFoundError(f"文档不存在: {name}")
    return p.read_text(encoding="utf-8")


def delete_doc(sid: str, name: str) -> None:
    """删除某会话下的一份文档（用户在文档面板手动删除）。

    路径校验与 read_doc 同一套（_doc_path 防 ../ 逃逸、防跨会话）；文件
    不存在视为已删除（幂等，重复点删除不报错）。
    """
    p = _doc_path(sid, _safe_doc_name(name))
    if p.is_file():
        p.unlink()


def write_doc(sid: str, name: str, content: str) -> dict:
    """写入/覆盖一份文档，返回 {name, bytes, lines}。

    同名即覆盖（=更新）。先写 .tmp 再 os.replace 原子改名，与 _write_artifact
    一致：避免半截文件。超过 MAX_DOC_BYTES 直接拒绝，不落盘。
    """
    safe = _safe_doc_name(name)
    data = content if isinstance(content, str) else str(content)
    nbytes = len(data.encode("utf-8"))
    if nbytes > MAX_DOC_BYTES:
        raise ValueError(f"文档过大（{nbytes} 字节），上限 {MAX_DOC_BYTES} 字节")
    d = _docs_dir() / sid
    d.mkdir(parents=True, exist_ok=True)
    path = _doc_path(sid, safe)
    tmp = path.with_suffix(".md.tmp")
    tmp.write_text(data, encoding="utf-8")
    os.replace(tmp, path)
    return {"name": safe, "bytes": nbytes, "lines": len(data.splitlines())}


# ---------------------------------------------------------------------------
# 附件存储：用户上传的文本文件，按会话隔离存放（引用式，不注入上下文）
# ---------------------------------------------------------------------------
# 与 docs/ 完全平行：路径与 artifacts/docs 同址（DB_PATH.parent/attachments），
# 同样跟随库文件走、便于测试重定向；每会话一个子目录 attachments/<sid>/<name>。
# attachments/ 落在 data/ 下，已被 .gitignore 忽略，不会进版本库。
# 2026-10-12 起恒落数据区：曾经"优先落 <ws>/.coding-agent/attachments/"的布局
# 会让没被 .gitignore 覆盖的绑定工作区出现 git 变动（用户实测踩过），已废弃；
# agent 经文件工具的 attachments/ 前缀桥接访问（见 code_tools._resolve）。
#
# 为什么是"引用式"：早期附件把全文 base64 解码后直接注入消息正文，300KB 中文
# 就约 10 万 token，且随会话历史每轮重复携带——上限只能卡死在 300KB。改为落盘
# 后，消息里只带文件名与大小（几十 token），模型用 read_attachment 工具按需
# 分页读取，单文件上限得以放宽到 5MB，模型还能覆盖全文。

# 单个附件的大小上限（字节）。大附件走分块上传（见 staging_begin），
# 各分块请求体远小于 MAX_BODY_BYTES，故此处可放宽到 100MB 而不动 body 上限。
MAX_ATTACH_BYTES = 100 * 1024 * 1024
# 单会话全部附件的总量上限（字节）：防"反复上传把磁盘写满"的防呆阀。
MAX_ATTACH_TOTAL_BYTES = 500 * 1024 * 1024


def _attachments_dir() -> Path:
    """附件根目录（跟随库文件所在目录，测试重定向 DB_PATH 时随之重定向）。"""
    return DB_PATH.parent / "attachments"


# 附件子目录的桥接前缀名：agent 视角仍叫 .coding-agent/attachments（历史轨迹
# 与提示词里出现过这个名字），物理位置在数据区 attachments/ 下。
ATTACH_DIR_NAME = ".coding-agent/attachments"


def _session_attach_root(sid: str) -> Path:
    """某会话附件存放的根目录：恒落数据区 attachments/<sid>/（跟随库文件所在
    目录，测试重定向 DB_PATH 时随行）。

    为什么不再落进会话工作区（2026-10-12 撤销 2026-09-29 的布局）：附件进
    工作区曾换来"文件工具天然可达"，但没被 .gitignore 覆盖的绑定工作区会因此
    出现 git 变动——附件属于会话数据，不该出现在用户项目的变动区。现在由
    code_tools._resolve 的 attachments/ 桥接前缀放行，文件能力不缩水。

    <sid> 子目录保留（2026-09-29 引入）：按会话隔离，同工作区切换会话附件
    互不可见；删除会话时 rmtree <sid>/ 不会误伤其它会话的附件。
    """
    return _attachments_dir() / sid


def attachments_root() -> Path:
    """附件根目录（对外只读入口）。"""
    return _attachments_dir()


def _scratch_dir() -> Path:
    """会话临时脚本/冒烟验证暂存区根目录（跟随库文件目录，不进入用户工作区）。"""
    return DB_PATH.parent / "scratch"


def session_scratch_dir(sid: str) -> Path:
    """某会话的临时验证暂存区目录：data/scratch/<sid>/。"""
    return _scratch_dir() / sid


def session_attachments_dir(sid: str) -> Path:
    """某会话的附件目录（恒在数据区；不存在也返回路径，由调用方决定是否创建）。"""
    return _session_attach_root(sid)


def _safe_attach_name(name: str) -> str:
    """把用户/模型给的文件名归一成安全的单段文件名。

    拒绝：空名、含路径分隔符（/ \\）、'.' / '..'。与 _safe_doc_name 同一套
    思路，区别是不强制改扩展名（附件保留原始后缀，模型据此判断文件类型）。
    真正的防线是下面 _attach_path 的 resolve 校验。
    """
    if not name or not isinstance(name, str):
        raise ValueError("附件名不能为空")
    raw = name.strip().replace("\n", " ").replace("\r", " ")
    if not raw or raw in (".", "..") or "/" in raw or "\\" in raw:
        raise ValueError("附件名不合法：不能包含路径分隔符")
    return raw[:120]  # 文件名过长会撑爆路径，截断保平安


def _attach_path(sid: str, name: str) -> Path:
    """解析某会话下一个附件的绝对路径，并做越界白名单校验。

    与 _doc_path / read_artifact 同一套思路：name 是不可信输入（来自前端），
    resolve() 消解 ../ 与软链后，结果必须严格位于会话附件根目录之内。
    不满足即拒绝并记日志（防路径逃逸、跨会话读取）。
    """
    base = _session_attach_root(sid).resolve()
    p = (base / name).resolve()
    if p == base or base not in p.parents:
        log.warning("附件路径拒绝越界: sid=%r name=%r", sid, name)
        raise ValueError("非法的附件路径")
    return p


def _session_attach_bytes(sid: str) -> int:
    """本会话已有附件的总字节数（用于总量上限校验）。"""
    d = _session_attach_root(sid)
    if not d.is_dir():
        return 0
    total = 0
    for p in d.iterdir():
        # _extracted/ 是压缩包解压的派生产物，不计入附件配额
        if p.name == "_extracted":
            continue
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            continue
    return total


# ---------------------------------------------------------------------------
# 附件分块上传暂存区（大附件先分块落盘，commit 时才拼装成正式附件）
# ---------------------------------------------------------------------------
# 背景：附件原先 base64 内联进聊天请求体，单附件被 MAX_BODY_BYTES(12MB) 卡在 5MB。
# 参照 ZCode 的三段式（begin/chunk/commit）上传：每块都是独立的小 POST，远小于
# body 上限，于是"附件多大"与"请求体多大"解耦，单附件上限得以放宽到 100MB。
#
# 暂存区位置：<会话附件根>/.staging/<upload_id>/，与 _extracted 同域——都是
# 派生产物，list_attachments 的 is_file() 天然过滤掉。commit 时按序拼接校验
# sha256，再调 save_attachment 落成正式附件，工作区优先/会话隔离等既有机制全继承。

# 账号名：分块大小（字节）。384KiB 可被 3 整除 → 除末块外 base64 无 padding。
ATTACH_CHUNK_BYTES = 384 * 1024
# 未提交的暂存区存活时间（秒）：超过即视为放弃，惰性清理。
ATTACH_STAGING_TTL_SECONDS = 30 * 60


def _staging_root(sid: str) -> Path:
    """某会话的分块上传暂存根目录。"""
    return _session_attach_root(sid) / ".staging"


def staging_begin(sid: str, name: str, total_bytes: int, total_chunks: int,
                  sha256: str = "") -> dict:
    """开启一次分块上传：建暂存目录、写 meta.json、清理过期暂存区。

    返回 {upload_id, next_chunk_index}。next_chunk_index 恒为 0（新上传），
    但保留该字段是为了让前端与断点续传走同一套回执协议。
    """
    safe = _safe_attach_name(name)
    total_bytes = int(total_bytes or 0)
    if total_bytes <= 0:
        raise ValueError("附件大小必须为正")
    if total_bytes > MAX_ATTACH_BYTES:
        raise ValueError(f"附件过大（{total_bytes} 字节），上限 {MAX_ATTACH_BYTES} 字节")
    total_chunks = int(total_chunks or 0)
    if total_chunks <= 0 or total_chunks > 4096:
        raise ValueError("分块数不合法")
    cleanup_staging(sid)  # 惰性清理过期暂存区
    upload_id = uuid.uuid4().hex
    d = _staging_root(sid) / upload_id
    d.mkdir(parents=True, exist_ok=True)
    meta = {"upload_id": upload_id, "name": safe, "total_bytes": total_bytes,
            "total_chunks": total_chunks, "sha256": str(sha256 or ""),
            "chunk_bytes": ATTACH_CHUNK_BYTES, "created": time.time()}
    (d / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    log.info("分块上传开始 sid=%r name=%r size=%d chunks=%d", sid, safe, total_bytes, total_chunks)
    return {"upload_id": upload_id, "next_chunk_index": 0}


def _staging_dir(sid: str, upload_id: str) -> Path:
    """定位一次上传的暂存目录，并做越界校验（upload_id 是不可信输入）。"""
    if not upload_id or "/" in upload_id or "\\" in upload_id or ".." in upload_id:
        raise ValueError("upload_id 不合法")
    base = _staging_root(sid).resolve()
    d = (base / upload_id).resolve()
    if d == base or base not in d.parents:
        raise ValueError("非法的暂存路径")
    return d


def staging_put_chunk(sid: str, upload_id: str, chunk_index: int, data: bytes) -> dict:
    """写入一个分块；返回 {next_chunk_index}（已连续收到的下一块下标）。

    幂等：同一 chunk_index 重传即覆盖（断点续传时前端可安全重发尾部块）。
    """
    d = _staging_dir(sid, upload_id)
    meta_p = d / "meta.json"
    if not meta_p.is_file():
        raise FileNotFoundError("上传会话不存在或已过期")
    meta = json.loads(meta_p.read_text(encoding="utf-8"))
    idx = int(chunk_index)
    if idx < 0 or idx >= int(meta["total_chunks"]):
        raise ValueError("分块下标越界")
    blob = data if isinstance(data, bytes) else bytes(data)
    if len(blob) > ATTACH_CHUNK_BYTES:
        raise ValueError(f"分块过大（{len(blob)} > {ATTACH_CHUNK_BYTES} 字节）")
    (d / f"{idx:06d}.part").write_bytes(blob)
    # 从 0 起找第一个缺失块，作为"已连续收到"的进度——前端据此展示/续传
    nxt = 0
    while (d / f"{nxt:06d}.part").is_file() and nxt < int(meta["total_chunks"]):
        nxt += 1
    return {"next_chunk_index": nxt}


def staging_commit(sid: str, upload_id: str) -> dict:
    """拼装全部分块 → 校验大小与 sha256 → 落成正式附件，返回 save_attachment 的结果。"""
    d = _staging_dir(sid, upload_id)
    meta_p = d / "meta.json"
    if not meta_p.is_file():
        raise FileNotFoundError("上传会话不存在或已过期")
    meta = json.loads(meta_p.read_text(encoding="utf-8"))
    total_chunks = int(meta["total_chunks"])
    parts = [d / f"{i:06d}.part" for i in range(total_chunks)]
    missing = [i for i, p in enumerate(parts) if not p.is_file()]
    if missing:
        raise ValueError(f"分块不完整，缺少 {len(missing)} 块（首个缺失 #{missing[0]}）")
    blob = b"".join(p.read_bytes() for p in parts)
    if len(blob) != int(meta["total_bytes"]):
        raise ValueError(f"拼装大小不符（{len(blob)} != {meta['total_bytes']}）")
    want = str(meta.get("sha256") or "")
    if want:
        got = hashlib.sha256(blob).hexdigest()
        if got != want:
            raise ValueError("sha256 校验失败（传输损坏，请重传）")
    info = save_attachment(sid, meta["name"], blob)  # 超限/非法名在此抛错
    shutil.rmtree(d, ignore_errors=True)  # 落成即清暂存
    log.info("分块上传完成 sid=%r name=%r bytes=%d", sid, info["name"], info["bytes"])
    return info


def staging_abort(sid: str, upload_id: str) -> None:
    """放弃一次上传，清掉暂存目录（幂等）。"""
    try:
        d = _staging_dir(sid, upload_id)
    except ValueError:
        return
    shutil.rmtree(d, ignore_errors=True)


def cleanup_staging(sid: str | None = None) -> int:
    """清理超时未提交的暂存区；sid 为 None 时扫所有会话。返回清理掉的目录数。"""
    now = time.time()
    roots: list[Path] = []
    if sid:
        roots.append(_staging_root(sid))
    else:
        base = _attachments_dir()
        if base.is_dir():
            for sd in base.iterdir():
                if sd.is_dir():
                    roots.append(sd / ".staging")
    removed = 0
    for root in roots:
        if not root.is_dir():
            continue
        for d in root.iterdir():
            if not d.is_dir():
                continue
            try:
                mtime = (d / "meta.json").stat().st_mtime if (d / "meta.json").is_file() \
                    else d.stat().st_mtime
            except OSError:
                continue
            if now - mtime > ATTACH_STAGING_TTL_SECONDS:
                shutil.rmtree(d, ignore_errors=True)
                removed += 1
    if removed:
        log.info("清理过期附件暂存区 %d 个", removed)
    return removed


def attachment_info(sid: str, name: str) -> dict:
    """查一份已落盘附件的元信息，返回 {name, bytes}；不存在抛 FileNotFoundError。

    供"分块上传已落盘、发送时只带 name"的消息组装确认文件确实在（见
    services/messages._build_user_message），避免凭空引用一个不存在的附件。
    """
    p = _attach_path(sid, _safe_attach_name(name))
    if not p.is_file():
        raise FileNotFoundError(f"附件不存在: {name}")
    return {"name": p.name, "bytes": p.stat().st_size}


def save_attachment(sid: str, name: str, data: bytes) -> dict:
    """把一份附件写入会话附件目录（工作区优先），返回 {name, bytes, path}。

    同名即覆盖（用户重传同名文件）。先写 .tmp 再 os.replace 原子改名，与
    write_doc / _write_artifact 一致：避免半截文件。超单文件上限直接拒绝；
    覆盖同名文件时，总量校验按"替换后"计算，不会因重传而被误拒。
    """
    if not sid:
        raise ValueError("会话 id 不能为空")
    safe = _safe_attach_name(name)
    blob = data if isinstance(data, bytes) else bytes(data)
    nbytes = len(blob)
    if nbytes > MAX_ATTACH_BYTES:
        raise ValueError(f"附件过大（{nbytes} 字节），上限 {MAX_ATTACH_BYTES} 字节")
    d = _session_attach_root(sid)
    d.mkdir(parents=True, exist_ok=True)
    path = _attach_path(sid, safe)
    old = path.stat().st_size if path.is_file() else 0
    if _session_attach_bytes(sid) - old + nbytes > MAX_ATTACH_TOTAL_BYTES:
        raise ValueError(f"本会话附件总量超过上限（{MAX_ATTACH_TOTAL_BYTES} 字节）")
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(blob)
    os.replace(tmp, path)
    return {"name": safe, "bytes": nbytes, "path": str(path)}


def list_attachments(sid: str) -> list[dict]:
    """列出某会话的全部附件，按修改时间降序（最近上传的在前）。"""
    d = _session_attach_root(sid)
    if not d.is_dir():
        return []
    out = []
    for p in d.iterdir():
        # 跳过临时文件与解压目录（_extracted 是派生产物，不算附件本身）
        if not p.is_file() or p.name.endswith(".tmp"):
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        out.append({"name": p.name, "bytes": st.st_size, "mtime": st.st_mtime})
    out.sort(key=lambda x: x["mtime"], reverse=True)
    return out


def list_session_folder_attachments(sid: str) -> list[dict]:
    """从会话历史消息及回合补充（turn_inputs）中提取附带的本机文件夹引用（供附件浮窗展示与查看）。"""
    import re as _re
    with _conn() as c:
        rows = c.execute(
            "SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY ord DESC",
            (sid,),
        ).fetchall()
        input_rows = c.execute(
            "SELECT content_json FROM turn_inputs WHERE session_id=? AND content_json IS NOT NULL ORDER BY created DESC",
            (sid,),
        ).fetchall()
    seen: set[str] = set()
    out: list[dict] = []
    pat = _re.compile(r"### 附件文件夹：([^\r\n]+)")

    def _collect_from_content(content):
        parts = (
            [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
            if isinstance(content, list)
            else ([content] if isinstance(content, str) else [])
        )
        for txt in parts:
            for m in pat.finditer(txt):
                folder_p = m.group(1).strip()
                if not folder_p:
                    continue
                p = Path(folder_p)
                try:
                    norm_key = str(p.resolve())
                except OSError:
                    norm_key = folder_p.rstrip("/\\")
                if norm_key in seen:
                    continue
                seen.add(norm_key)
                try:
                    st = p.stat()
                    mtime = st.st_mtime
                    exists = p.is_dir()
                except OSError:
                    mtime = 0
                    exists = False
                out.append({
                    "kind": "folder",
                    "name": p.name or folder_p,
                    "path": folder_p,
                    "bytes": 0,
                    "mtime": mtime,
                    "exists": exists,
                })

    for (raw,) in rows:
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        _collect_from_content(msg.get("content"))
    for (raw,) in input_rows:
        try:
            content = json.loads(raw)
        except Exception:
            continue
        _collect_from_content(content)
    return out


def browse_session_folder(sid: str, folder_path: str, rel_file: str = "") -> dict:
    """查看会话中已附带过的本机文件夹（白名单校验：仅允许浏览本会话附带过的目录）。"""
    allowed = {it["path"] for it in list_session_folder_attachments(sid)}
    target_str = str(folder_path or "").strip()
    if target_str not in allowed:
        raise ValueError("该文件夹不在本会话的附件列表中")
    root = Path(target_str).resolve()
    if not root.is_dir():
        raise FileNotFoundError("文件夹不存在或已移除")

    if rel_file:
        target = (root / rel_file).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            raise ValueError("文件路径超出附件文件夹范围") from None
        if not target.is_file():
            raise FileNotFoundError("文件不存在")
        raw = target.read_bytes()
        truncated = len(raw) > 100_000
        if b"\x00" in raw[:4096]:
            return {"kind": "folder_file", "path": target_str, "file": rel_file, "binary": True, "bytes": len(raw), "content": ""}
        text = raw[:100_000].decode("utf-8", errors="replace")
        return {"kind": "folder_file", "path": target_str, "file": rel_file, "binary": False, "bytes": len(raw), "truncated": truncated, "content": text}

    skip = {".git", "__pycache__", "node_modules", ".venv", ".DS_Store"}
    files: list[dict] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in skip and not d.startswith("."))
        for fn in sorted(filenames):
            if fn in skip or fn.startswith("."):
                continue
            fp = Path(dirpath) / fn
            try:
                sz = fp.stat().st_size
            except OSError:
                sz = 0
            files.append({"rel": str(fp.relative_to(root)), "bytes": sz})
            if len(files) >= 200:
                break
        if len(files) >= 200:
            break
    return {"kind": "folder", "name": root.name or target_str, "path": target_str, "files": files, "truncated": len(files) >= 200}


def delete_attachment(sid: str, name: str) -> None:
    """删除某会话下的一份附件（用户在附件浮窗手动删除）。

    路径校验与 read_attachment_text 同一套（_attach_path 防 ../ 逃逸、
    防跨会话）。文件不存在视为已删除（幂等）。若该附件是压缩包且解压过，
    _extracted/<附件名>/ 的派生产物一并清掉——本体没了，解压结果没有
    独立存在的价值，留着只会占盘、且会出现在 run_bash 的目录列表里迷惑模型。
    """
    p = _attach_path(sid, _safe_attach_name(name))
    if p.is_file():
        p.unlink()
    extracted = _session_attach_root(sid) / "_extracted" / p.name
    if extracted.is_dir():
        shutil.rmtree(extracted, ignore_errors=True)


def read_attachment_text(sid: str, name: str, offset: int = 0,
                         limit: int = 2000) -> dict:
    """分页读取某会话下一份附件的文本内容。

    返回 {name, total_lines, offset, lines, content, truncated}。按行分页：
    5MB 附件可能有几十万行，模型一次拉不完也不该拉完——offset/limit 让它
    像翻书一样分段读。

    压缩包与二进制文件不按文本解码（那只会得到一屏乱码），而是返回
    {kind:"archive"|"binary", ...} 的结构描述，让模型知道"这是什么、
    里面有什么、下一步该怎么做"——见 archive_tools。
    """
    import archive_tools

    p = _attach_path(sid, _safe_attach_name(name))
    if not p.is_file():
        raise FileNotFoundError(f"附件不存在: {name}")

    # 归档：只列清单，不吐乱码（解压交给 read_attachment 的 extract 动作）
    kind = archive_tools.detect_archive(p)
    if kind:
        info = archive_tools.describe_archive(p)
        return {"name": p.name, "kind": "archive", "archive_kind": kind,
                "members": info["members"], "file_count": info["file_count"],
                "total_lines": 0, "offset": 0, "lines": 0,
                "content": "", "truncated": False}

    # 二进制（非归档）：明确告诉模型不能按文本读
    if archive_tools.is_probably_binary(p):
        return {"name": p.name, "kind": "binary", "archive_kind": None,
                "members": [], "file_count": 0, "total_lines": 0,
                "offset": 0, "lines": 0, "content": "", "truncated": False}

    text = p.read_bytes().decode("utf-8", errors="replace")
    all_lines = text.splitlines()
    total = len(all_lines)
    start = max(0, int(offset or 0))
    count = max(1, int(limit or 2000))
    chunk = all_lines[start:start + count]
    end = start + len(chunk)
    return {
        "name": p.name,
        "kind": "text",
        "archive_kind": None,
        "members": [],
        "file_count": 0,
        "total_lines": total,
        "offset": start,
        "lines": len(chunk),
        "content": "\n".join(chunk),
        "truncated": end < total,
    }


def extract_attachment(sid: str, name: str) -> dict:
    """把一个归档附件解压到附件区根下的 _extracted/<附件名>/。

    返回 {ok, kind, members, file_count, total_bytes, extracted_dir, rel_dir, abs_dir}。
    失败返回 {ok: False, error}。rel_dir 是解压目录相对【附件区根】的路径，
    供 agent 经 attachments/ 前缀桥接访问；abs_dir 是绝对路径（run_bash/grep 用）。
    """
    import archive_tools

    p = _attach_path(sid, _safe_attach_name(name))
    if not p.is_file():
        raise FileNotFoundError(f"附件不存在: {name}")
    dest = _session_attach_root(sid) / "_extracted" / p.name
    result = archive_tools.extract_archive(p, dest)
    if result.get("ok"):
        result["rel_dir"] = str(dest.relative_to(_session_attach_root(sid)))
        result["abs_dir"] = str(dest)
        result.pop("extracted_dir", None)  # Path 对象不可 JSON 序列化，去掉
    return result


def migrate_legacy_workspace_files(sid: str) -> int:
    """把 2026-10-12 之前落在【工作区】里的附件与会话记忆收回到数据区。

    布局改动后需要兜底的旧文件有两类：
    a) <ws>/.coding-agent/attachments/<sid>/（或更早的平铺 .coding-agent/
       attachments/）——本会话的搬回 data/attachments/<sid>/；
    b) <ws>/.agent-memory/ 里的 .md 记忆——搬进 data/memory/<工作区token>/。
    平铺的旧附件无法精确归属，约定归给【触发迁移的会话】（绑定该工作区的
    第一个会话）。同名以目标已有者为准，迁移后收掉旧目录空壳。返回迁移数。
    """
    ws = get_session_workspace(sid)
    if not ws:
        return 0
    base = Path(ws).expanduser()
    if not base.is_dir():
        return 0
    moved = 0
    # 附件：两个旧布局（带 <sid> 层的 / 平铺的）都从工作区搬回数据区
    attach_new = _attachments_dir() / sid
    for old_dir in (base / ATTACH_DIR_NAME / sid, base / ATTACH_DIR_NAME):
        if not old_dir.is_dir() or old_dir == attach_new:
            continue
        for p in list(old_dir.iterdir()):
            if not p.is_file() or p.name.endswith(".tmp"):
                continue
            target = attach_new / p.name
            if target.exists():
                continue  # 目标已有同名：保留已有的那份
            try:
                attach_new.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), str(target))
                moved += 1
            except OSError as e:
                log.warning("附件迁移失败 sid=%r name=%r: %s", sid, p.name, e)
        _rmdir_if_empty_chain(old_dir, stop=base)
    # 记忆：<ws>/.agent-memory/ 整目录收进数据区（含 MEMORY.md 索引）
    try:
        from memory import _legacy_mem_dir, memory_dir_for_project
        legacy_mem = _legacy_mem_dir(ws)
        if legacy_mem and legacy_mem.is_dir():
            # 走 memory_dir_for_project（不是手拼路径）：布局归 memory.py 一处管。
            # 此前这里硬编码 DB_PATH.parent/"memory"/workspace_token(ws)，
            # 布局一变（记忆 v2 改成 memory/projects/<project_id>/）它就会把
            # 回收的记忆散进一个无人读的平铺桶里。
            new_mem = memory_dir_for_project(ws)
            new_mem.mkdir(parents=True, exist_ok=True)
            for p in list(legacy_mem.iterdir()):
                if not p.is_file() or not p.name.endswith(".md"):
                    continue
                target = new_mem / p.name
                if target.exists():
                    continue
                try:
                    shutil.move(str(p), str(target))
                    moved += 1
                except OSError as e:
                    log.warning("记忆迁移失败 name=%r: %s", p.name, e)
            _rmdir_if_empty_chain(legacy_mem, stop=base)
    except OSError as e:
        log.warning("记忆目录迁移跳过（sid=%r）：%s", sid, e)
    if moved:
        log.info("工作区遗留文件已收回数据区：sid=%r %d 个", sid, moved)
    return moved


def _rmdir_if_empty_chain(d: Path, stop: Path) -> None:
    """目录空则删除，并向上收空壳（不越过 stop——绝不碰用户工作区其它内容）。"""
    try:
        while d.is_dir() and d != stop and not any(d.iterdir()):
            d.rmdir()
            d = d.parent
    except OSError:
        pass


def _all_session_workspaces() -> list[str]:
    """库中登记过的全部会话工作区路径（去重、去空）。"""
    with _conn() as conn:
        rows = conn.execute(
            "SELECT DISTINCT workspace FROM sessions WHERE workspace IS NOT NULL AND workspace != ''"
        ).fetchall()
    return [r["workspace"] for r in rows]


def migrate_legacy_workspace_files_all() -> int:
    """启动版迁移：对库中登记过的每个工作区跑一次 migrate_legacy_workspace_files。

    需要一个会话身份来归属"平铺旧附件"，约定给绑定该工作区的第一个会话
    （与旧迁移函数同一约定）。"""
    moved = 0
    for ws in _all_session_workspaces():
        with _conn() as conn:
            row = conn.execute(
                "SELECT id FROM sessions WHERE workspace=? ORDER BY created LIMIT 1",
                (ws,)).fetchone()
        if row:
            moved += migrate_legacy_workspace_files(row["id"])
    return moved


def cleanup_orphan_attachments() -> int:
    """清理孤儿会话目录：DB 里已无对应会话的 <dir>/<sid>/ 整棵删除。

    覆盖所有「按会话隔离落盘」的目录：attachments / docs / artifacts /
    tool_results / browser-shots / browser-profiles。正常路径靠 delete_session
    的 rmtree 就够；这里是兜底——进程被强杀（kill -9）时 rmtree 不会执行，
    或早期版本漏删（如 browser-shots 曾完全没人清），残留目录会永久占盘。
    启动时扫一遍即可。返回清理掉的目录数。
    """
    roots = [
        _attachments_dir(), _docs_dir(), _artifacts_dir(), _tool_results_dir(),
        _scratch_dir(),
        DB_PATH.parent / "browser-shots", DB_PATH.parent / "browser-profiles",
    ]
    with _conn() as conn:
        rows = conn.execute("SELECT id, user_id, workspace FROM sessions").fetchall()
    alive = {r["id"] for r in rows}
    # 共享工作区浏览器 profile（ws-<sha256[:16]>）按 (user_id, workspace) 存盘，
    # 不在 sessions.id 中，但只要该工作区还有存活会话就必须保留登录态。
    import hashlib
    alive_ws_keys: set[str] = set()
    for r in rows:
        ws = (r["workspace"] or "").strip()
        uid = r["user_id"]
        if ws and uid is not None:
            norm = os.path.realpath(ws)
            alive_ws_keys.add("ws-" + hashlib.sha256(f"{uid}\0{norm}".encode("utf-8")).hexdigest()[:16])
    removed = 0
    for root in roots:
        if not root.is_dir():
            continue
        is_profile_root = root.name == "browser-profiles"
        for d in root.iterdir():
            if not d.is_dir() or d.name in alive:
                continue
            if is_profile_root and d.name in alive_ws_keys:
                continue
            shutil.rmtree(d, ignore_errors=True)
            removed += 1
    if removed:
        log.info("清理孤儿会话目录 %d 个", removed)
    return removed


def cleanup_orphans() -> dict:
    """启动兜底：清掉三类"无主行"——属于已不存在会话的 messages /
    session_traces / message_usage，以及已删用户的 auth_tokens。

    正常路径由 delete_session 的显式 DELETE 覆盖；这里是历史遗留与异常退出
    （kill -9、旧版本曾漏删 session_traces）的清扫。返回各表删除行数。
    """
    counts = {}
    with _conn() as conn:
        for name, sql in (
            ("messages", "DELETE FROM messages WHERE session_id NOT IN (SELECT id FROM sessions)"),
            ("session_traces", "DELETE FROM session_traces WHERE session_id NOT IN (SELECT id FROM sessions)"),
            ("message_usage", "DELETE FROM message_usage WHERE session_id NOT IN (SELECT id FROM sessions) AND session_id NOT LIKE '\\_\\_%' ESCAPE '\\' AND kind NOT IN ('evolution', 'database_ai', 'vision', 'probe')"),
            ("auth_tokens", "DELETE FROM auth_tokens WHERE user_id NOT IN (SELECT id FROM users)"),
        ):
            counts[name] = conn.execute(sql).rowcount
    if any(counts.values()):
        log.info("清理孤儿行: %s", counts)
        _usage_cache_invalidate()  # 孤儿 usage 行被清，缓存作废
    return counts


def optimize_db() -> None:
    """回收 freelist 空洞并重排，缩小库文件（删会话留下的碎片）。启动时跑一次。

    PRAGMA optimize 刷新统计信息供查询计划使用；VACUUM 需要独占，包在 try 里，
    失败（如别的连接在用）不阻断启动。
    """
    try:
        with _conn() as conn:
            conn.execute("PRAGMA optimize")
        with _conn() as conn:
            conn.execute("VACUUM")
    except sqlite3.Error as e:  # 库被占用等情况下跳过，不影响服务启动
        log.warning("VACUUM 跳过: %s", e)


def _storable_body(m: dict) -> dict:
    """消息的"可存体"：剥掉 _mid/_ord（在列里有专位）与 _stats（在
    message_usage 表）。指纹与落库内容都基于它，保证两处序列化字节一致。

    另外剥掉 _derived.original：那是工具结果被清理前的原文，只为进程内
    `restore_cleared()` 提供退路。把它写进库等于把已经清掉的几万字符又存
    一份（清理省上下文的意义就没了），而重启后原文本来也用不上——历史
    恢复出来就是占位符，这是既定语义。
    """
    body = {k: v for k, v in m.items() if k not in ("_mid", "_ord", "_stats")}
    derived = body.get("_derived")
    if isinstance(derived, dict) and "original" in derived:
        trimmed = {k: v for k, v in derived.items() if k != "original"}
        if trimmed:
            body["_derived"] = trimmed
        else:
            body.pop("_derived", None)
    return body


def _fingerprint(blob: str) -> str:
    """内容指纹：对将写入 content 列的序列化字节求 sha1。"""
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()


def fingerprints(msgs: list[dict]) -> dict[str, str]:
    """从（恢复出来的）消息列表重建 {mid: 指纹} 字典。

    进程重启后 Agent 实例的 saved 字典丢失，用它重建——只覆盖"当前在内存
    窗口里"的消息即可：save_messages 只会查询历史里出现过的 mid，窗口之外
    的行根本不会被触碰。指纹必须与 save_messages 落库时的算法完全一致
    （同用 _storable_body + json.dumps），否则重启后第一轮会误判"全变了"
    而重写全表。
    """
    out: dict[str, str] = {}
    for m in msgs:
        mid = m.get("_mid")
        if not mid:
            continue  # 不带身份的消息（理论不存在）交给 save 重新分配
        out[mid] = _fingerprint(json.dumps(_storable_body(m), ensure_ascii=False))
    return out


def _assign_ords(conn: sqlite3.Connection, sid: str, history: list[dict],
                 _renumbered: bool = False) -> None:
    """给历史里没有 _ord 的消息分配显示序（就地写回消息本体）。

    新消息只有两种来路，对应两种分配方式：
    a) 尾部连续追加（普通的一轮对话）——从最后一个已知 ord 起按 ORD_GAP 递增；
    b) 夹在两条已知 ord 消息之间的孤立新消息（压缩刚插入的边界）——取两侧
       ord 的中点：唯一、单调、且不打扰任何已落盘消息的序号（间隔预留的
       目的就在这里，见 ORD_GAP 注释）。

    间隔耗尽兜底：中点插入每次把间隔对半，同一对消息之间反复插入会让间隔
    1024/2^k 递减直至相邻。实测当前 _maybe_compact 不会走到这一步——插入点
    每轮至少前移 5 个槽位（cut ≥ head+MIN_SEGMENT，且活区起点在上一条边界
    之后），同一对消息至多被插入一次，间隔最小折半到 512。但 _assign_ords
    是存储层，它的正确性不该依赖 agent.py 插入模式这条【隐性跨模块不变式】：
    换压缩策略、窗口恢复让锚点与边界在内存中相邻后再插入、防御分支命中，
    都可能让同一对消息被反复插边界。而 ord 没有唯一约束，间隔耗尽后的中点
    是【静默并列】而非报错——分页游标 ord<before_ord 会漏条目或打转，排序
    正确性退化为靠 rowid 并列兜底。所以在真正写出并列之前触发整会话重编号
    （_renumber_session_ords），把全部消息按当前顺序重排为 ORD_GAP 的倍数，
    再重新放置新消息。

    为什么重编号这个操作可接受：
    1. 触发频率趋近于零（现有压缩策略下不可达，纯防御），且一旦触发、间隔
       重新铺满 ORD_GAP，几十次压缩内不会再触发第二次；
    2. 有界：只影响单个会话，一次性 O(N) 行 UPDATE（N=该会话消息数），
       代价上封顶——对比的是"并列 ord 静默破坏分页与排序"这种数据级后果；
    3. 重编号只动 ord 列。_ord 不进 content、不进内容指纹（指纹只算 content
       字节），因此已有消息的内容零重写；若未来把 ord 编进 content/指纹，
       重编号必须发生在指纹比较之前——save_messages 先 _assign_ords 再算
       指纹的调用顺序已经保证了这一点。
    """
    if not history:
        return
    last_known = -1
    for i, m in enumerate(history):
        if "_ord" in m:
            last_known = i
    if last_known < 0:
        # 整段都没有 ord（全新会话）。兜底查一次库：极端情况下内存历史与库
        # 脱节（不该发生），从库内最大 ord 之后接续，好过从 0 起撞车。
        row = conn.execute("SELECT MAX(ord) FROM messages WHERE session_id=?", (sid,)).fetchone()
        nxt = (row[0] + ORD_GAP) if row and row[0] is not None else 0
        for m in history:
            m["_ord"] = nxt
            nxt += ORD_GAP
        return
    nxt = history[last_known]["_ord"] + ORD_GAP
    for m in history[last_known + 1:]:
        m["_ord"] = nxt
        nxt += ORD_GAP
    for i in range(last_known):
        m = history[i]
        if "_ord" in m:
            continue
        nxt_has = history[i + 1].get("_ord")
        prev_ord = history[i - 1]["_ord"] if i > 0 else (
            (nxt_has - ORD_GAP) if nxt_has is not None else 0)
        if nxt_has is None:
            m["_ord"] = prev_ord + ORD_GAP  # 防御：连续多条中段新消息，按追加链排
            continue
        if nxt_has - prev_ord <= 1:
            # 间隔耗尽（相邻，插不进任何整数）。重编号后重启整个放置流程；
            # 二次耗尽 = 数据已不一致（重编号铺满 ORD_GAP 后不可能再相邻），
            # 此刻静默写出并列是最坏选择，响亮失败留给排查。
            if _renumbered:
                raise RuntimeError(f"会话 {sid} 重编号后仍无 ord 间隔可用，数据疑似不一致")
            _renumber_session_ords(conn, sid, history)
            _assign_ords(conn, sid, history, _renumbered=True)
            return
        m["_ord"] = (prev_ord + nxt_has) // 2  # 压缩边界：取两侧中点


def _renumber_session_ords(conn: sqlite3.Connection, sid: str, history: list[dict]) -> None:
    """间隔耗尽兜底：把该会话【全部】消息按当前顺序重排为 ORD_GAP 的倍数。

    以数据库为准重排（窗口恢复时内存只是子集——锚点 + 边界之后的尾部，
    边界之前的消息不在内存里，只改内存必然与库内行撞号），再按 mid 把新序
    同步回内存历史。排序键 (ord, rowid) 与 get_messages 完全一致：即便库中
    已存在并列 ord（旧代码写出的），两处看到的顺序也相同，重排不会翻转
    时间线。重编号只 UPDATE ord 列——content 与指纹不动，已有消息的内容
    零重写（见 _assign_ords 的论证）。

    重排后记入 renumbered_sessions：app 层消费这个标记通知前端"分页游标已
    失效、请重拉时间线"（before_ord 游标指向的是旧序号值，新序号空间里它
    落在哪完全随机，继续用会漏条目或重复）。
    """
    rows = conn.execute("SELECT mid FROM messages WHERE session_id=? ORDER BY ord, rowid",
                        (sid,)).fetchall()
    fixed = {}
    for i, r in enumerate(rows):
        fixed[r["mid"]] = i * ORD_GAP
        conn.execute("UPDATE messages SET ord=? WHERE session_id=? AND mid=?",
                     (i * ORD_GAP, sid, r["mid"]))
    for m in history:
        mid = m.get("_mid")
        if mid in fixed:
            m["_ord"] = fixed[mid]
    renumbered_sessions.add(sid)
    log.warning("会话 %s 的 ord 间隔耗尽，已整会话重编号（%d 行，前端分页游标失效）",
                sid, len(rows))


# app 层消费：本轮 save_messages 是否触发过整会话重编号（消费后 discard）。
# 挂在模块级而不是返回值里：save_messages 的返回值是"写入行数"，语义已被
# 验收指标占用；重编号是罕见旁路事件，用集合把信号带给调用方最省事。
renumbered_sessions: set[str] = set()


def _write_artifact(sid: str, mid: str, blob: str) -> tuple[str, int]:
    """把超大消息的完整 JSON 写进 artifacts/<sid>/<mid>.json，返回 (相对路径, 字节数)。

    先写 .tmp 再 os.replace 原子改名：os.replace 在同一文件系统上是原子的，
    写到一半断电/崩溃只会留下一个孤儿 .tmp，绝不会让归档文件出现"半个 JSON"。
    """
    d = _artifacts_dir() / sid
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{mid}.json"
    tmp = d / f"{mid}.json.tmp"
    tmp.write_text(blob, encoding="utf-8")
    os.replace(tmp, path)
    # 相对路径以 artifacts 目录为根（read_artifact 的校验基准也是它）
    return f"{sid}/{mid}.json", len(blob.encode("utf-8"))


def _upsert_usage(conn: sqlite3.Connection, sid: str, mid: str, stats: dict) -> None:
    """_stats 落到 message_usage：token 三列按表结构展开（可查询、可聚合），
    完整原样进 stats_json（elapsed_s/cache_hit_rate/stopped 等前端回放要用的
    字段一个不丢）。主回合行固定 kind='turn'；若外部通道已通过 record_usage
    独立归账（usage_recorded=True），则跳过避免重复记账。"""
    if stats.get("usage_recorded"):
        return
    usage = stats.get("usage") or {}
    conn.execute(
        "INSERT OR REPLACE INTO message_usage(session_id, mid, prompt_tokens, completion_tokens, "
        "cached_tokens, stats_json, provider_id, model, kind, created) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (sid, mid, usage.get("prompt_tokens"), usage.get("completion_tokens"),
         usage.get("prompt_cache_hit_tokens"), json.dumps(stats, ensure_ascii=False),
         stats.get("provider_id"), stats.get("model"), "turn", time.time()),
    )


# 用量归账的合法 kind（record_usage 校验；未知值按 'turn' 落，宁可归进主账
# 也不丢数据）。'title'/'memory' 是预留：标题总结与记忆提取的后台调用目前
# 未接归账（llm.chat 不回传 usage），接上时直接用。
USAGE_KINDS = (
    "turn", "subagent", "cli", "compact", "title", "memory",
    "evolution", "intent_guard", "database_ai", "vision", "probe", "aborted",
)


# ---------------------------------------------------------------------------
# 用量聚合的进程级 TTL 缓存（方案A，2026-10-08）
#
# 压测定位（50 万行 message_usage）：单次聚合 P50 仅 61ms，但并发 32 时
# P50 407ms / P99 638ms——瓶颈是 N 个冷连接同时全表聚合的争用，不是查询本身。
# 用量页是低频查看场景，秒级陈旧无感：读走 TTL 缓存，写入口主动失效。
# 键空间极小（days/provider/model 组合），无需淘汰策略。
# ---------------------------------------------------------------------------

_USAGE_TTL = 5.0  # 秒；record_usage 等写入口会主动失效，TTL 只兜其它路径
_usage_cache: dict[tuple, tuple[float, object]] = {}
_usage_locks: dict[tuple, threading.Lock] = {}
_usage_locks_guard = threading.Lock()


def _usage_cache_get(key):
    hit = _usage_cache.get(key)
    if not hit:
        return None
    ts, val = hit
    return val if (time.time() - ts) < _USAGE_TTL else None


def _usage_cache_put(key, val):
    _usage_cache[key] = (time.time(), val)


def _usage_key_lock(key) -> threading.Lock:
    """按缓存键取锁：TTL 过期/失效后并发 miss 时只放一个请求去聚合
    （single-flight），其余在锁上等它填好缓存后直接取——否则 64 并发
    同时全表聚合会互相拖垮（压测实测 P99 5.9s、还伴随写超时错误）。
    键空间极小（days/provider/model 组合），锁表不回收无妨。"""
    with _usage_locks_guard:
        return _usage_locks.setdefault(key, threading.Lock())


def _usage_cache_invalidate():
    """message_usage 的任何写入（记账/删行/孤儿清理）后调用。"""
    _usage_cache.clear()


def record_usage(sid: str, kind: str, stats: dict, provider_id: str = "",
                 model: str = "") -> None:
    """把一条"隐藏消耗"的用量记进 message_usage（独立行归账，agent 经
    usage_sink 调用——agent 存储无关，app.py 注入闭包时带上 sid/provider/model）。

    kind 区分消耗来源：'turn'（主回合，随消息 _stats 落库的默认形态）、
    'subagent'（只读侦察子代理）、'compact'（上下文压缩总结）。mid 用合成
    前缀 + uuid：没有对应消息行的用量行是预期形态——get_messages 按 mid
    关联时自然忽略，latest_context_tokens 的 JOIN messages 命中不了，而
    用量页聚合（usage_summary / usage_session_rows）会把它们并进所属
    会话/供应商——这正是归账的目的：账单口径完整。
    """
    if kind not in USAGE_KINDS:
        kind = "turn"
    usage = stats.get("usage") or {}
    with _conn() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO message_usage(session_id, mid, prompt_tokens, "
            "completion_tokens, cached_tokens, stats_json, provider_id, model, kind, created) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (sid, f"{kind}:{uuid.uuid4().hex}", usage.get("prompt_tokens"),
             usage.get("completion_tokens"), usage.get("prompt_cache_hit_tokens"),
             json.dumps(stats, ensure_ascii=False), provider_id, model, kind, time.time()),
        )
    _usage_cache_invalidate()


def record_client_usage(sid: str, kind: str, msg, provider_id: str = "",
                        model: str = "") -> None:
    """从非流式 client.chat() 返回的 message[_usage] 中提取用量并安全记入 message_usage。"""
    try:
        if not isinstance(msg, dict):
            return
        usage = msg.get("_usage") or msg.get("usage")
        if not isinstance(usage, dict):
            return
        p = int(usage.get("prompt_tokens") or 0)
        c = int(usage.get("completion_tokens") or 0)
        ca = int(usage.get("prompt_cache_hit_tokens") or usage.get("cached_tokens") or 0)
        if p <= 0 and c <= 0 and ca <= 0:
            return
        record_usage(
            sid or f"__{kind}__",
            kind,
            {"usage": {"prompt_tokens": p, "completion_tokens": c, "prompt_cache_hit_tokens": ca}},
            provider_id=str(provider_id or ""),
            model=str(model or ""),
        )
    except Exception:
        pass


def _usage_since_ts(days: int | str | None) -> float | None:
    """把时间范围参数转换为起始 unix 时间戳：'today' = 本地今天 00:00:00。"""
    if days == "today":
        lt = time.localtime()
        return time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, lt.tm_wday, lt.tm_yday, lt.tm_isdst))
    if isinstance(days, int) and days > 0:
        return time.time() - days * 86400
    return None


def _usage_bucket_fmt(days: int | str | None) -> str:
    if days in (1, "today"):
        return "%H:00"
    if isinstance(days, int) and days <= 31:
        return "%m-%d"
    return "%Y-%m"


def usage_summary(days: int | str | None = None, bucket: str = "") -> list[dict]:
    """模型用量汇总：按 (provider_id, model) 聚合 message_usage。

    days：'today'（本地今天0点起）/ 最近 N 天 / None（全部）。
    bucket：可选时段分桶（如 '12-28' 或 '14:00'），点击趋势柱子时精准过滤该时段。
    """
    b = (bucket or "").strip()
    ck = ("summary", days, b)
    cached = _usage_cache_get(ck)
    if cached is not None:
        return cached
    with _usage_key_lock(ck):  # single-flight：并发 miss 只放一个去聚合
        cached = _usage_cache_get(ck)  # 等锁期间可能已被前一个填好
        if cached is not None:
            return cached
        conds, args = [], []
        since = _usage_since_ts(days)
        if since is not None:
            conds.append("u.created >= ?")
            args.append(since)
        if b:
            fmt = _usage_bucket_fmt(days)
            conds.append(f"strftime('{fmt}', u.created, 'unixepoch', 'localtime') = ?")
            args.append(b)
        where = ("WHERE " + " AND ".join(conds)) if conds else ""
        with _conn() as conn:
            rows = conn.execute(
                "SELECT u.provider_id, u.model, "
                # turns 只数主回合行（kind='turn'）：子代理/压缩是独立归账行，算进
                # "回合数"会虚高；token 三列是全部 kind 求和（账单口径）。
                # COALESCE 兜老数据：ALTER ADD COLUMN DEFAULT 不回填存量行。
                "SUM(CASE WHEN COALESCE(u.kind,'turn')='turn' THEN 1 ELSE 0 END) AS turns, "
                "SUM(u.prompt_tokens) AS prompt_tokens, "
                "SUM(u.completion_tokens) AS completion_tokens, "
                "SUM(u.cached_tokens) AS cached_tokens, p.name AS provider_name "
                "FROM message_usage u LEFT JOIN providers p ON p.id = u.provider_id "
                f"{where} GROUP BY u.provider_id, u.model ORDER BY prompt_tokens DESC", args).fetchall()
        out = [{"provider_id": r["provider_id"] or "", "model": r["model"] or "—",
                "provider_name": r["provider_name"] or "（已删除）", "turns": r["turns"],
                "prompt_tokens": r["prompt_tokens"] or 0, "completion_tokens": r["completion_tokens"] or 0,
                "cached_tokens": r["cached_tokens"] or 0} for r in rows]
        _usage_cache_put(ck, out)
        return out


def usage_session_rows(days: int | str | None = None, provider_id: str = "",
                       model: str = "") -> list[dict]:
    """模型用量的会话级下钻：某供应商/模型（或全部）分别花在哪些会话上。

    与 usage_summary 同口径（days 按 message_usage.created 过滤），按总用量
    倒序、最多 100 条。会话被删除的显示"（已删除会话）"。
    每行带 project（会话绑定目录的末段，未绑定/已删除为空串，前端归"其他"组）。
    """
    conds, args = [], []
    since = _usage_since_ts(days)
    if since is not None:
        conds.append("u.created >= ?")
        args.append(since)
    if provider_id:
        conds.append("u.provider_id = ?")
        args.append(provider_id)
    if model:
        conds.append("u.model = ?")
        args.append(model)
    ck = ("session_rows", days, provider_id, model)
    cached = _usage_cache_get(ck)
    if cached is not None:
        return cached
    with _usage_key_lock(ck):  # single-flight：同 usage_summary
        cached = _usage_cache_get(ck)
        if cached is not None:
            return cached
        where = ("WHERE " + " AND ".join(conds)) if conds else ""
        with _conn() as conn:
            rows = conn.execute(
                "SELECT u.session_id, s.title AS session_title, s.workspace AS workspace, "
                "SUM(CASE WHEN COALESCE(u.kind,'turn')='turn' THEN 1 ELSE 0 END) AS turns, "
                "SUM(u.prompt_tokens) AS prompt_tokens, "
                "SUM(u.completion_tokens) AS completion_tokens, "
                "SUM(u.cached_tokens) AS cached_tokens, "
                "MAX(u.created) AS last_used "
                "FROM message_usage u LEFT JOIN sessions s ON s.id = u.session_id "
                f"{where} GROUP BY u.session_id "
                # 裸列名在含 MAX() 的聚合查询里会取"最后一条记录"的值（SQLite 怪癖），
                # 导致实际按"最后一次请求"排序——必须写全聚合表达式才是会话总用量
                "ORDER BY SUM(u.prompt_tokens) + SUM(u.completion_tokens) DESC LIMIT 100",
                args).fetchall()
        # project 与任务列表分组同口径 = workspace 末段；行序仍是总用量倒序，
        # 分组次序由前端按首次出现保持（用量大的项目组排前面）
        out = [{"session_id": r["session_id"], "session_title": r["session_title"] or "（已删除会话）",
                "project": (r["workspace"] or "").rstrip("/").split("/")[-1] if r["workspace"] else "",
                "turns": r["turns"], "prompt_tokens": r["prompt_tokens"] or 0,
                "completion_tokens": r["completion_tokens"] or 0,
                "cached_tokens": r["cached_tokens"] or 0,
                "last_used": r["last_used"]} for r in rows]
        _usage_cache_put(ck, out)
        return out


def usage_timeseries(days: int | str | None = None, provider_id: str = "") -> list[dict]:
    """模型用量时间趋势聚合：按小时（今日/1天）/ 按天（7或30天）/ 按月（全部）返回分桶数据。"""
    ck = ("timeseries", days, provider_id)
    cached = _usage_cache_get(ck)
    if cached is not None:
        return cached
    with _usage_key_lock(ck):
        cached = _usage_cache_get(ck)
        if cached is not None:
            return cached
        conds, args = ["u.created IS NOT NULL"], []
        since = _usage_since_ts(days)
        if since is not None:
            conds.append("u.created >= ?")
            args.append(since)
        if provider_id:
            conds.append("u.provider_id = ?")
            args.append(provider_id)
        if days in (1, "today"):
            fmt = "%H:00"
        elif isinstance(days, int) and days <= 31:
            fmt = "%m-%d"
        else:
            fmt = "%Y-%m"
        where = "WHERE " + " AND ".join(conds)
        with _conn() as conn:
            rows = conn.execute(
                f"SELECT strftime('{fmt}', u.created, 'unixepoch', 'localtime') AS bucket, "
                "u.provider_id, COALESCE(p.name, '（已删除）') AS provider_name, "
                "COALESCE(u.model, '—') AS model, "
                "SUM(CASE WHEN COALESCE(u.kind,'turn')='turn' THEN 1 ELSE 0 END) AS turns, "
                "SUM(COALESCE(u.prompt_tokens, 0)) AS prompt_tokens, "
                "SUM(COALESCE(u.completion_tokens, 0)) AS completion_tokens, "
                "SUM(COALESCE(u.cached_tokens, 0)) AS cached_tokens "
                "FROM message_usage u LEFT JOIN providers p ON p.id = u.provider_id "
                f"{where} GROUP BY bucket, u.provider_id, u.model ORDER BY bucket ASC",
                args,
            ).fetchall()
        buckets: dict[str, dict] = {}
        for r in rows:
            b = r["bucket"] or "—"
            cur = buckets.setdefault(b, {
                "bucket": b, "turns": 0, "prompt_tokens": 0,
                "completion_tokens": 0, "cached_tokens": 0, "by_model": {},
            })
            pt = int(r["prompt_tokens"] or 0)
            ct = int(r["completion_tokens"] or 0)
            ca = int(r["cached_tokens"] or 0)
            cur["turns"] += int(r["turns"] or 0)
            cur["prompt_tokens"] += pt
            cur["completion_tokens"] += ct
            cur["cached_tokens"] += ca
            # 统一口径：若 cached > prompt，说明 prompt 是未缓存部分，总输入 = prompt + cached
            tot_in = (pt + ca) if ca > pt else pt
            mkey = f"{r['provider_id'] or ''}|{r['model']}"
            cur["by_model"][mkey] = cur["by_model"].get(mkey, 0) + tot_in + ct
        out = list(buckets.values())
        _usage_cache_put(ck, out)
        return out


def usage_by_kind(days: int | str | None = None, provider_id: str = "",
                  bucket: str = "") -> list[dict]:
    """按调用来源（kind）聚合 Token 消耗：一眼看清对话 / 子代理 / 自进化 / 意图守卫 / 数据库AI 各花多少。"""
    b = (bucket or "").strip()
    ck = ("by_kind", days, provider_id, b)
    cached = _usage_cache_get(ck)
    if cached is not None:
        return cached
    with _usage_key_lock(ck):
        cached = _usage_cache_get(ck)
        if cached is not None:
            return cached
        conds, args = [], []
        since = _usage_since_ts(days)
        if since is not None:
            conds.append("u.created >= ?")
            args.append(since)
        if provider_id:
            conds.append("u.provider_id = ?")
            args.append(provider_id)
        if b:
            fmt = _usage_bucket_fmt(days)
            conds.append(f"strftime('{fmt}', u.created, 'unixepoch', 'localtime') = ?")
            args.append(b)
        where = ("WHERE " + " AND ".join(conds)) if conds else ""
        with _conn() as conn:
            rows = conn.execute(
                "SELECT COALESCE(u.kind, 'turn') AS kind, COUNT(*) AS calls, "
                "SUM(COALESCE(u.prompt_tokens, 0)) AS prompt_tokens, "
                "SUM(COALESCE(u.completion_tokens, 0)) AS completion_tokens, "
                "SUM(COALESCE(u.cached_tokens, 0)) AS cached_tokens "
                f"FROM message_usage u {where} GROUP BY COALESCE(u.kind, 'turn')",
                args,
            ).fetchall()
        out = [{
            "kind": r["kind"] or "turn",
            "calls": int(r["calls"] or 0),
            "prompt_tokens": int(r["prompt_tokens"] or 0),
            "completion_tokens": int(r["completion_tokens"] or 0),
            "cached_tokens": int(r["cached_tokens"] or 0),
        } for r in rows]
        out.sort(key=lambda x: ((x["prompt_tokens"] + x["cached_tokens"]) if x["cached_tokens"] > x["prompt_tokens"] else x["prompt_tokens"]) + x["completion_tokens"], reverse=True)
        _usage_cache_put(ck, out)
        return out


def save_messages(sid: str, history: list[dict], saved: dict) -> int:
    """增量落盘一轮消息，返回实际写入的行数。

    saved 是 {mid: 内容指纹}，由调用方（Agent 实例）跨轮持有；只写「不在
    saved 中」或「指纹有变化」的消息（INSERT OR REPLACE，主键 (session_id,
    mid) 保证同一 mid 重复落盘不产生重复行），不再 DELETE 全表——旧方案每轮
    重写整段历史，写放大随会话长度是 O(n²)，这是本函数要根治的问题。

    附带两个副作用（都有明确收益）：
    1. 超过 MAX_INLINE_BYTES 的消息：完整 JSON 外置到 artifacts 文件，行内
       只留 head/tail 摘要，并且【就地】把内存里那条消息替换成摘要行——内存
       不再扛着 1MB 的工具输出，模型视图按需从归档还原（Agent._expand_artifact）；
    2. _stats 拆进 message_usage 表，content 行不再夹带统计。
    """
    if not history:
        return 0
    written = 0
    with _conn() as conn:
        # 会话可能在流式进行中被删除，此时不再写入（否则会留下孤儿消息行）
        if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
            return 0
        _assign_ords(conn, sid, history)
        for m in history:
            if m.get("_synthetic"):
                # 合成消息（收尾指令/循环提醒，见 agent.py 模块头注释）只活在
                # 内存与发给模型的请求里：不落库、不进指纹账本——重启恢复后
                # 历史里没有它，DB 仍是时间线唯一真相
                continue
            mid = m.get("_mid")
            if not mid:
                mid = uuid.uuid4().hex
                m["_mid"] = mid  # 身份写回消息本体：下一轮它仍然是"同一条"消息
            ord_v = m["_ord"]
            blob = json.dumps(_storable_body(m), ensure_ascii=False)
            fp = _fingerprint(blob)
            if saved.get(mid) == fp:
                continue  # 增量核心：库里已是这份内容（身份在、指纹同），跳过
            if m.get("_stats") is not None:
                _upsert_usage(conn, sid, mid, m["_stats"])
            if len(blob.encode("utf-8")) > MAX_INLINE_BYTES:
                rel, nbytes = _write_artifact(sid, mid, blob)
                stub = {"_artifact": True, "path": rel, "bytes": nbytes,
                        "head": blob[:2000], "tail": blob[-1000:],
                        "role": m.get("role", "")}
                if m.get("_completion_candidate"):
                    stub["_completion_candidate"] = True
                # 外置摘要行是"换头"的：白名单里的字段要跟着搬过去，否则
                # 大消息一旦归档就丢失这些语义（例如 _derived 记录的"这条
                # 工具结果被清理过、原来多长"，丢了就查不出上下文为何变少）
                for key in ("_task_evidence", "_task_state", "_references", "_supplement_of",
                            "_completion_feedback", "_superseded", "_derived",
                            "_tool_result_cleared", "_crash_balanced"):
                    if key in m:
                        stub[key] = m[key]
                # 外置归档同样不能带 _derived.original（清理前的原文），
                # 理由与 _storable_body 一致：那只是进程内的退路副本。
                if isinstance(stub.get("_derived"), dict):
                    stub["_derived"] = {k: v for k, v in stub["_derived"].items()
                                        if k != "original"}
                    if not stub["_derived"]:
                        stub.pop("_derived")
                row_content = json.dumps(stub, ensure_ascii=False)
                fp = _fingerprint(row_content)
                # 就地替换成摘要行：指纹改按"摘要行"记，下一轮重放这段历史
                # （无论来自内存还是 get_messages 恢复）都能对上、不再重写。
                m.clear()
                m.update(stub)
                m["_mid"], m["_ord"] = mid, ord_v
            else:
                row_content = blob
            conn.execute(
                "INSERT OR REPLACE INTO messages(mid, session_id, ord, role, content) "
                "VALUES(?,?,?,?,?)",
                (mid, sid, ord_v, m.get("role", ""), row_content),
            )
            saved[mid] = fp
            written += 1
    return written


def _tool_results_dir() -> Path:
    """工具结果落盘根目录（DB_PATH.parent/tool_results，跟随库文件走：
    测试重定向 DB_PATH 时随之落到临时目录，不污染项目根）。"""
    return DB_PATH.parent / "tool_results"


def write_tool_result(sid: str, content: str) -> dict:
    """工具结果全文落盘（轻引用，agent._backfill_tool_result 的 sink）。

    历史里只内联头部预览 + 引用（full.path），完整原文在这里按会话隔离存放：
    data/tool_results/<sid>/<sha1>.txt。文件名取内容 sha1——同一段结果被
    重复读取/重复执行时天然去重，不产生第二份文件。先写 .tmp 再 os.replace
    原子改名（与 _write_artifact 同一纪律：绝不留下半个文件）。返回
    {path, bytes, chars}，path 是相对 tool_results 目录的引用路径。
    """
    d = _tool_results_dir() / sid
    d.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha1(content.encode("utf-8")).hexdigest() + ".txt"
    path = d / name
    if not path.exists():
        tmp = d / (name + ".tmp")
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, path)
    return {"path": f"{sid}/{name}", "bytes": len(content.encode("utf-8")),
            "chars": len(content)}


def read_tool_result(rel_path: str, offset: int = 1, limit: int = 0) -> dict:
    """按行读回落盘的工具结果全文（read_tool_result 工具的读侧实现）。

    返回 {lines, total_lines, shown}，行号化由工具层（tools.py）统一渲染，
    本函数只管取数与边界校验。路径校验与 read_artifact 同款白名单口径：
    rel_path 来自模型（不可信输入），realpath 消解后必须仍严格位于
    tool_results 目录内且以 .txt 结尾，否则拒绝。
    """
    base = _tool_results_dir().resolve()
    p = (base / rel_path).resolve()
    if p == base or base not in p.parents or p.suffix != ".txt":
        log.warning("read_tool_result 拒绝越界路径: %r", rel_path)
        raise ValueError("非法的结果引用路径")
    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
    total = len(lines)
    try:
        start = max(1, int(offset or 1))
    except (TypeError, ValueError):
        start = 1
    try:
        limit_n = max(0, int(limit or 0))
    except (TypeError, ValueError):
        limit_n = 0
    end = start + limit_n - 1 if limit_n > 0 else total
    window = lines[start - 1:end]
    if not window:
        raise ValueError(f"读取区间为空：全文共 {total} 行，请求起始行 {start}")
    return {"lines": window, "total_lines": total,
            "shown": [start, start + len(window) - 1]}


def read_artifact(rel_path: str) -> dict:
    """读取外置归档，还原完整消息（dict）。

    路径校验（防逃逸）：rel_path 来自消息行/前端查询参数，是不可信输入。
    攻击场景：登录用户把 path 参数改成 "../../../.env" 就能借本接口读到库
    目录之外的任意文件（API Key、系统文件）；绝对路径在 pathlib 拼接时会
    【整个替换掉】基准目录，同样越界；符号链接则可能在 resolve 前指向外部。
    因此：realpath 消解（压平 ../ 与软链）之后，结果必须仍严格位于 artifacts
    目录之内，且以 .json 结尾——白名单式的双重校验，不满足即拒绝并记日志。
    """
    base = _artifacts_dir().resolve()
    p = (base / rel_path).resolve()
    if p == base or base not in p.parents or p.suffix != ".json":
        log.warning("read_artifact 拒绝越界路径: %r", rel_path)
        raise ValueError("非法的归档路径")
    return json.loads(p.read_text(encoding="utf-8"))


def get_messages(sid: str, since_ord: int | None = None,
                 before_ord: int | None = None, limit: int | None = None, mid: str | None = None) -> list[dict]:
    """按 ord 升序取回消息（自动回填 _mid/_ord/_stats）。

    参数全不传 = 全量加载（兼容旧行为）；since_ord/before_ord/limit 供窗口
    化：since_ord 取"该序及之后"（压缩边界起），before_ord 取"严格之前"
    （向上翻页），limit 语义是"最近 limit 条"（先降序取满一页再反转回升序，
    时间线分页要的是尾部一页，不是头部）。
    mid 按会话与消息身份精确读取，供实时图片需求恢复；不依赖最新一条消息。
    """
    with _conn() as conn:
        sql = "SELECT mid, ord, role, content FROM messages WHERE session_id=?"
        params: list = [sid]
        if mid is not None:
            sql += " AND mid = ?"
            params.append(mid)
        if since_ord is not None:
            sql += " AND ord >= ?"
            params.append(since_ord)
        if before_ord is not None:
            sql += " AND ord < ?"
            params.append(before_ord)
        if limit is not None:
            # (ord, rowid) 双键：ord 并列时按插入序兜底。健康库不会并列（重编号
            # 兜底保证），但旧数据可能已带并列——排序键必须与 _renumber_session_ords
            # 一致，否则"读的顺序"和"重排的顺序"可能翻转时间线
            sql += " ORDER BY ord DESC, rowid DESC LIMIT ?"
            params.append(int(limit))
        else:
            sql += " ORDER BY ord, rowid"
        rows = conn.execute(sql, params).fetchall()
        if limit is not None:
            rows = list(reversed(rows))  # 回升序：时间线自上而下渲染
        usage = {r["mid"]: r for r in conn.execute(
            "SELECT mid, stats_json, prompt_tokens, completion_tokens, cached_tokens "
            "FROM message_usage WHERE session_id=?", (sid,))}
    msgs = []
    for r in rows:
        msg = json.loads(r["content"])
        msg["_mid"], msg["_ord"] = r["mid"], r["ord"]
        u = usage.get(r["mid"])
        if u is not None:
            # 优先 stats_json（无损全量）；极端情况下只有列（手写库）再降级拼装
            msg["_stats"] = (json.loads(u["stats_json"]) if u["stats_json"] else
                             {"usage": {"prompt_tokens": u["prompt_tokens"],
                                        "completion_tokens": u["completion_tokens"],
                                        "cached_tokens": u["cached_tokens"]}})
        msgs.append(msg)
    return msgs


def message_skills(sid: str, mid: str) -> list:
    """取一条消息上记录的技能全文（前端徽章点开时的懒取通道）。

    只从 CONTENT JSON 里挑 _skills 键，不整条取回——用户消息可能连着几 MB 的
    附件外置引用，懒取的意义就是把传输面钉在技能本身。mid 必须落在 sid 名下
    （WHERE 同时约束两者），拿别人的消息 id 解析不出内容。
    """
    with _conn() as conn:
        row = conn.execute("SELECT content FROM messages WHERE session_id=? AND mid=?",
                           (sid, mid)).fetchone()
    if row is None:
        raise ValueError("消息不存在")
    try:
        msg = json.loads(row["content"])
    except (ValueError, TypeError):
        return []
    return msg.get("_skills", []) if isinstance(msg, dict) else []


def latest_context_tokens(sid: str) -> int | None:
    """该会话最近一次真实请求的 prompt_tokens（/api/context 的持久化兜底）。

    服务重启后内存 _ctx 为空，从 message_usage 回查：取 ord 最大的 assistant
    消息起往回扫。压缩边界之后的才可信——压缩前的旧值代表的是压缩前的上下文，
    比现在大，会误导分母占比。

    口径：优先 stats_json.context_tokens（最后一次请求的真实 prompt，agent
    落库 _stats 时带上）——usage.prompt_tokens 列是本回合多轮请求的累计值，
    历史被重复计数，不能当"当前上下文"用，只对没有 context_tokens 的老消息
    作降级兼容。停止得早的空回合（usage 全 0）必须跳过：0 不是"上下文为空"，
    是"还没收到过用量"，返回它会让徽章显示 0/100万（真实踩过）。
    """
    with _conn() as conn:
        boundary = conn.execute(
            "SELECT MAX(ord) FROM messages WHERE session_id=? AND role='compact'",
            (sid,)).fetchone()[0]
        sql = ("SELECT u.prompt_tokens, u.stats_json FROM message_usage u "
               "JOIN messages m ON m.session_id=u.session_id AND m.mid=u.mid "
               "WHERE u.session_id=? AND u.stats_json IS NOT NULL")
        params: list = [sid]
        if boundary is not None:
            sql += " AND m.ord>?"
            params.append(boundary)
        sql += " ORDER BY m.ord DESC, u.rowid DESC"
        rows = conn.execute(sql, params).fetchall()
        for r in rows:  # 新数据：最后一次请求的真实值
            try:
                ct = (json.loads(r["stats_json"]) or {}).get("context_tokens")
            except (json.JSONDecodeError, TypeError):
                continue
            if ct:
                return int(ct)
        for r in rows:  # 老数据降级：非零累计值（至少不会把 0 当上下文）
            if r["prompt_tokens"]:
                return int(r["prompt_tokens"])
        return None


def compact_boundary_ord(sid: str) -> int | None:
    """最后一条 role=compact 压缩边界的 ord（从未压缩过返回 None）。"""
    with _conn() as conn:
        row = conn.execute("SELECT MAX(ord) FROM messages WHERE session_id=? AND role='compact'",
                           (sid,)).fetchone()
    return row[0] if row and row[0] is not None else None


def first_user_message(sid: str) -> dict | None:
    """会话最初一条用户消息（模型视图的锚点）。

    _visible_history 逐字保留它作为整个任务的原始需求——窗口恢复时它落在
    压缩边界之前、本不该进内存，但缺了它，恢复后的历史里"第一条 user"会
    变成边界之后的消息：锚点丢失且该消息在视图里重复出现（既当锚点又在
    保留段里）。所以窗口恢复必须额外捎上这一条（见 restore_window）。
    """
    with _conn() as conn:
        row = conn.execute(
            "SELECT mid, ord, role, content FROM messages WHERE session_id=? AND role='user' "
            "ORDER BY ord LIMIT 1", (sid,)).fetchone()
        if row is None:
            return None
        msg = json.loads(row["content"])
        msg["_mid"], msg["_ord"] = row["mid"], row["ord"]
        u = conn.execute("SELECT stats_json, prompt_tokens, completion_tokens, cached_tokens "
                         "FROM message_usage WHERE session_id=? AND mid=?", (sid, row["mid"])).fetchone()
    if u is not None and u["stats_json"]:
        msg["_stats"] = json.loads(u["stats_json"])
    return msg


def restore_window(sid: str) -> list[dict]:
    """会话恢复用的窗口加载：从未压缩 = 全量；压缩过 = 锚点 + 最后一条边界
    及其之后的消息（边界摘要是后续再压缩的输入，必须加载）。

    收益：恢复的内存占用与当前窗口成正比，而非全会话长度——被压缩段的
    原文仍留在库里（真相不动），但不再整段进内存；模型视图与全量恢复
    逐字节一致（锚点 + 摘要 + 活区，见 _visible_history 的结构）。
    """
    b = compact_boundary_ord(sid)
    if b is None:
        return get_messages(sid)
    msgs = get_messages(sid, since_ord=b)
    anchor = first_user_message(sid)
    if anchor is not None and anchor["_ord"] < b:
        msgs.insert(0, anchor)
    return msgs


def count_messages(sid: str) -> int:
    with _conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM messages WHERE session_id=?",
                            (sid,)).fetchone()[0]


def has_messages_before(sid: str, ord_value: int) -> bool:
    """是否还有 ord 更小的消息（时间线分页判断 has_more 用）。"""
    with _conn() as conn:
        return bool(conn.execute("SELECT 1 FROM messages WHERE session_id=? AND ord<? LIMIT 1",
                                 (sid, ord_value)).fetchone())


def _short_user_preview(raw_content: str, limit: int = 80) -> str:
    """从 messages.content JSON 中提取轻量单行提问摘要（供左侧定位条预览卡用）。"""
    if not raw_content:
        return ""
    try:
        obj = json.loads(raw_content)
        if not isinstance(obj, dict):
            return ""
        text = obj.get("_input_text")
        if not isinstance(text, str) or not text.strip():
            c = obj.get("content")
            if isinstance(c, str):
                text = c
            elif isinstance(c, list):
                text = " ".join(
                    str(p.get("text") or "") for p in c
                    if isinstance(p, dict) and p.get("type") == "text"
                )
            else:
                text = ""
        text = " ".join(str(text).split()).strip()
        return (text[:limit] + "…") if len(text) > limit else text
    except Exception:
        return ""


def user_message_index(sid: str) -> list[dict]:
    """本会话全部【用户提问】的轻量索引（mid + ord + 可选 ts/preview），按 ord 升序。

    供左侧圆点定位条一次性画出整个会话的提问分布（往日按天聚合、今天按提示词展开，
    不受"时间线只加载最近 N 条"的窗口限制）。
    """
    with _conn() as conn:
        rows = conn.execute(
            "SELECT m.mid, m.ord, m.content, t.started AS ts "
            "FROM messages m "
            "LEFT JOIN session_turns t ON t.session_id=m.session_id AND t.user_mid=m.mid "
            "WHERE m.session_id=? AND m.role='user' "
            "AND NOT EXISTS (SELECT 1 FROM turn_inputs i WHERE i.id=m.mid AND i.session_id=m.session_id) "
            "ORDER BY m.ord, m.rowid", (sid,)).fetchall()
    out = []
    for r in rows:
        item = {"mid": r["mid"], "ord": r["ord"]}
        if r["ts"] is not None:
            item["ts"] = r["ts"]
        prev = _short_user_preview(r["content"])
        if prev:
            item["preview"] = prev
        out.append(item)
    return out


def window_around_ord(sid: str, ord_value: int, before: int = 50, after: int = 50) -> list[dict]:
    """取目标 ord 前后各若干条消息（供导航条\"跳到未加载的消息\"用）。

    返回 [{mid, ord, role}]，按 ord 升序。不取正文：前端拿到窗口边界后，
    再用现有的 before_ord 分页把该窗口加载进时间线。
    """
    with _conn() as conn:
        lo = conn.execute(
            "SELECT mid, ord, role FROM messages WHERE session_id=? AND ord<=? "
            "ORDER BY ord DESC, rowid DESC LIMIT ?", (sid, ord_value, int(before))).fetchall()
        hi = conn.execute(
            "SELECT mid, ord, role FROM messages WHERE session_id=? AND ord>? "
            "ORDER BY ord, rowid LIMIT ?", (sid, ord_value, int(after))).fetchall()
    rows = list(reversed(lo)) + list(hi)
    return [{"mid": r["mid"], "ord": r["ord"], "role": r["role"]} for r in rows]


# ---------------------------------------------------------------------------
# 供应商与模型
# ---------------------------------------------------------------------------

def list_providers() -> list[dict]:
    with _conn() as conn:
        provs = conn.execute("SELECT * FROM providers ORDER BY created").fetchall()
        models = conn.execute("SELECT * FROM provider_models ORDER BY name").fetchall()
    result = []
    for p in provs:
        result.append({
            "id": p["id"], "name": p["name"], "base_url": p["base_url"],
            "api_format": p["api_format"] or "openai",
            "api_key": p["api_key"], "enabled": bool(p["enabled"]),
            "context_window": p["context_window"] or 128000,  # 供应商级默认窗口（ALTER 补列，旧行也有值）
            "reasoning_replay": bool(p["reasoning_replay"]),  # 迁移 24 补列，旧行 DEFAULT 0
            "models": [{"name": m["name"], "context_window": m["context_window"],
                        "enabled": bool(m["enabled"]), "vision": bool(m["vision"])}
                       for m in models if m["provider_id"] == p["id"]],
        })
    return result


def get_provider(pid: str) -> dict | None:
    for p in list_providers():
        if p["id"] == pid:
            return p
    return None


def upsert_provider(pid: str, name: str, base_url: str, api_key: str | None, enabled: bool,
                    api_format: str | None = None, context_window: int | None = None,
                    reasoning_replay: bool | None = None) -> None:
    # context_window / reasoning_replay：None = 保持原值不变（前端编辑时不填就不动它）
    with _conn() as conn:
        exists = conn.execute("SELECT 1 FROM providers WHERE id=?", (pid,)).fetchone()
        fmt = api_format if api_format in ("openai", "anthropic") else None
        if exists:
            conn.execute("UPDATE providers SET name=?, base_url=?, enabled=? WHERE id=?",
                         (name, base_url, int(enabled), pid))
            if api_key is not None:  # None = 保持原 key 不变
                conn.execute("UPDATE providers SET api_key=? WHERE id=?", (api_key, pid))
            if fmt is not None:
                conn.execute("UPDATE providers SET api_format=? WHERE id=?", (fmt, pid))
            if context_window is not None:
                conn.execute("UPDATE providers SET context_window=? WHERE id=?", (context_window, pid))
            if reasoning_replay is not None:
                conn.execute("UPDATE providers SET reasoning_replay=? WHERE id=?",
                             (int(reasoning_replay), pid))
        else:
            conn.execute("INSERT INTO providers(id, name, base_url, api_format, api_key, enabled, "
                         "context_window, reasoning_replay, created) VALUES(?,?,?,?,?,?,?,?,?)",
                         (pid, name, base_url, fmt or "openai", api_key or "", int(enabled),
                          context_window if context_window is not None else 128000,
                          int(bool(reasoning_replay)), time.time()))


def delete_provider(pid: str) -> None:
    with _conn() as conn:
        conn.execute("DELETE FROM provider_models WHERE provider_id=?", (pid,))
        conn.execute("DELETE FROM providers WHERE id=?", (pid,))


def upsert_model(pid: str, name: str, context_window: int, enabled: bool,
                 vision: bool | None = None) -> None:
    with _conn() as conn:
        conn.execute(
            "INSERT INTO provider_models(provider_id, name, context_window, enabled, vision) VALUES(?,?,?,?,?) "
            "ON CONFLICT(provider_id, name) DO UPDATE SET context_window=excluded.context_window, "
            "enabled=excluded.enabled, vision=COALESCE(?, provider_models.vision)",
            (pid, name, context_window, int(enabled), 0 if vision is None else int(vision),
             None if vision is None else int(vision)),
        )


def delete_model(pid: str, name: str) -> None:
    with _conn() as conn:
        conn.execute("DELETE FROM provider_models WHERE provider_id=? AND name=?", (pid, name))


# ---------------------------------------------------------------------------
# 键值设置（当前激活模型）
# ---------------------------------------------------------------------------

def get_setting(key: str, default=None):
    with _conn() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def set_setting(key: str, value) -> None:
    with _conn() as conn:
        conn.execute("INSERT INTO settings(key, value) VALUES(?,?) "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (key, json.dumps(value, ensure_ascii=False)))


def ensure_active_model() -> None:
    """激活模型指向的供应商/模型被改名或删除后，自动纠正到第一个可用项。

    没有这一步：用户在管理面板里给模型改名后，settings 里的激活记录仍指向旧名，
    聊天时虽然能兜底回退，但会话/工具栏会一直处于"指向失效模型"的状态。
    """
    active = get_setting("active_model") or {}
    prov = get_provider(active.get("provider_id", ""))
    if prov is None or not prov["enabled"]:
        first = next((p for p in list_providers()
                      if p["enabled"] and any(m["enabled"] for m in p["models"])), None)
        if first:
            set_setting("active_model", {"provider_id": first["id"],
                                         "model": next(m["name"] for m in first["models"] if m["enabled"])})
        return
    enabled_names = [m["name"] for m in prov["models"] if m["enabled"]]
    if active.get("model") not in enabled_names and enabled_names:
        set_setting("active_model", {"provider_id": prov["id"], "model": enabled_names[0]})


# ---------------------------------------------------------------------------
# 自进化系统（Evolution Items / Sessions / Releases / L1-L2 Hot Rules）
# ---------------------------------------------------------------------------

def _decode_evo_row(row: sqlite3.Row, sessions: list[str] | None = None) -> dict:
    d = dict(row)
    try:
        d["element_capture"] = json.loads(d.pop("element_json")) if d.get("element_json") else None
    except Exception:
        d.pop("element_json", None)
        d["element_capture"] = None
    try:
        d["shots"] = json.loads(d.pop("shots_json") or "[]")
    except Exception:
        d.pop("shots_json", None)
        d["shots"] = []
    try:
        d["gate"] = json.loads(d.pop("gate_json")) if d.get("gate_json") else None
    except Exception:
        d.pop("gate_json", None)
        d["gate"] = None
    d["sessions"] = sessions if sessions is not None else []
    return d


def upsert_evolution_item(
    *,
    fingerprint: str,
    category: str,
    level: str = "L3",
    status: str = "pending",
    title: str,
    metric: str = "",
    summary: str = "",
    evidence: str = "",
    element_capture: dict | None = None,
    shots: list[dict] | None = None,
    diff_text: str = "",
    source: str = "probe",
    session_id: str | None = None,
) -> dict:
    """按 fingerprint 去重入库；若已存在则累加 hit_count 并追加关联 session_id。"""
    now = time.time()
    fp = (fingerprint or "").strip()[:120]
    with _conn() as conn:
        existing = conn.execute(
            "SELECT * FROM evolution_items WHERE fingerprint=?", (fp,)
        ).fetchone()
        if existing:
            item_id = existing["id"]
            # 已忽略的指纹不再主动抬回活跃态（除非手动恢复）
            new_status = existing["status"]
            if new_status in ("merged", "applied") and source != "manual":
                new_status = status
            merged_evidence = existing["evidence"] or ""
            if evidence and evidence not in merged_evidence:
                merged_evidence = (merged_evidence + "\n---\n" + evidence).strip()[-12000:]
            old_shots = []
            try:
                old_shots = json.loads(existing["shots_json"] or "[]")
            except Exception:
                old_shots = []
            if shots:
                existing_urls = {s.get("url") for s in old_shots if isinstance(s, dict)}
                for s in shots:
                    if isinstance(s, dict) and s.get("url") not in existing_urls:
                        old_shots.append(s)
            conn.execute(
                "UPDATE evolution_items SET hit_count=hit_count+1, metric=COALESCE(NULLIF(?,''),metric), "
                "summary=COALESCE(NULLIF(?,''),summary), evidence=?, shots_json=?, "
                "element_json=COALESCE(?,element_json), diff_text=COALESCE(NULLIF(?,''),diff_text), "
                "status=?, updated_at=? WHERE id=?",
                (
                    metric,
                    summary,
                    merged_evidence,
                    json.dumps(old_shots, ensure_ascii=False),
                    json.dumps(element_capture, ensure_ascii=False) if element_capture else None,
                    diff_text,
                    new_status,
                    now,
                    item_id,
                ),
            )
        else:
            item_id = "evo_" + uuid.uuid4().hex[:10]
            conn.execute(
                "INSERT INTO evolution_items("
                "id,fingerprint,category,level,status,title,metric,summary,evidence,"
                "element_json,shots_json,diff_text,gate_json,commit_hash,source,hit_count,created_at,updated_at"
                ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,1,?,?)",
                (
                    item_id, fp, category, level, status, title[:200], metric[:200],
                    summary[:1000], (evidence or "")[-12000:],
                    json.dumps(element_capture, ensure_ascii=False) if element_capture else None,
                    json.dumps(shots or [], ensure_ascii=False),
                    diff_text or "", source, now, now,
                ),
            )
        if session_id:
            conn.execute(
                "INSERT INTO evolution_item_sessions(item_id,session_id,hit_count,first_seen,last_seen) "
                "VALUES(?,?,1,?,?) "
                "ON CONFLICT(item_id,session_id) DO UPDATE SET hit_count=hit_count+1, last_seen=excluded.last_seen",
                (item_id, session_id, now, now),
            )
        row = conn.execute("SELECT * FROM evolution_items WHERE id=?", (item_id,)).fetchone()
        srows = conn.execute(
            "SELECT session_id FROM evolution_item_sessions WHERE item_id=? ORDER BY last_seen DESC",
            (item_id,),
        ).fetchall()
    return _decode_evo_row(row, [r["session_id"] for r in srows])


def get_evolution_item(item_id: str) -> dict | None:
    with _conn() as conn:
        row = conn.execute("SELECT * FROM evolution_items WHERE id=?", (item_id,)).fetchone()
        if not row:
            return None
        srows = conn.execute(
            "SELECT session_id FROM evolution_item_sessions WHERE item_id=? ORDER BY last_seen DESC",
            (item_id,),
        ).fetchall()
    return _decode_evo_row(row, [r["session_id"] for r in srows])


def list_evolution_items(session_id: str | None = None, include_closed: bool = True) -> list[dict]:
    with _conn() as conn:
        if session_id:
            rows = conn.execute(
                "SELECT e.* FROM evolution_items e "
                "JOIN evolution_item_sessions s ON s.item_id=e.id "
                "WHERE s.session_id=? ORDER BY e.updated_at DESC LIMIT 200",
                (session_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM evolution_items ORDER BY updated_at DESC LIMIT 200"
            ).fetchall()
        ids = [r["id"] for r in rows]
        sess_map: dict[str, list[str]] = {i: [] for i in ids}
        if ids:
            ph = ",".join("?" * len(ids))
            for sr in conn.execute(
                f"SELECT item_id, session_id FROM evolution_item_sessions "
                f"WHERE item_id IN ({ph}) ORDER BY last_seen DESC",
                ids,
            ).fetchall():
                sess_map.setdefault(sr["item_id"], []).append(sr["session_id"])
    items = [_decode_evo_row(r, sess_map.get(r["id"], [])) for r in rows]
    if not include_closed:
        items = [x for x in items if x["status"] not in ("merged", "applied", "ignored")]
    return items


def update_evolution_item(item_id: str, **fields) -> dict | None:
    allowed = {"status", "level", "title", "metric", "summary", "evidence",
               "diff_text", "commit_hash", "gate", "shots"}
    sets, vals = [], []
    for k, v in fields.items():
        if k not in allowed:
            continue
        if k == "gate":
            sets.append("gate_json=?")
            vals.append(json.dumps(v, ensure_ascii=False) if v is not None else None)
        elif k == "shots":
            sets.append("shots_json=?")
            vals.append(json.dumps(v or [], ensure_ascii=False))
        else:
            sets.append(f"{k}=?")
            vals.append(v)
    if not sets:
        return get_evolution_item(item_id)
    sets.append("updated_at=?")
    vals.append(time.time())
    vals.append(item_id)
    with _conn() as conn:
        conn.execute(f"UPDATE evolution_items SET {','.join(sets)} WHERE id=?", vals)
    return get_evolution_item(item_id)


def create_evolution_release(commits: list[str], item_ids: list[str], titles: list[str]) -> dict:
    rid = "rel-" + time.strftime("%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
    now = time.time()
    with _conn() as conn:
        conn.execute(
            "INSERT INTO evolution_releases(id,status,commits_json,item_ids_json,titles_json,created_at,reverted_at) "
            "VALUES(?,?,?,?,?,?,NULL)",
            (rid, "active", json.dumps(commits), json.dumps(item_ids),
             json.dumps(titles, ensure_ascii=False), now),
        )
    return {
        "id": rid, "status": "active", "commits": commits,
        "item_ids": item_ids, "titles": titles, "created_at": now, "reverted_at": None,
    }


def list_evolution_releases(limit: int = 30) -> list[dict]:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM evolution_releases ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
    out = []
    for r in rows:
        out.append({
            "id": r["id"],
            "status": r["status"],
            "commits": json.loads(r["commits_json"] or "[]"),
            "item_ids": json.loads(r["item_ids_json"] or "[]"),
            "titles": json.loads(r["titles_json"] or "[]"),
            "created_at": r["created_at"],
            "reverted_at": r["reverted_at"],
        })
    return out


def mark_evolution_release_reverted(release_id: str) -> None:
    with _conn() as conn:
        conn.execute(
            "UPDATE evolution_releases SET status='reverted', reverted_at=? WHERE id=?",
            (time.time(), release_id),
        )


def upsert_evolution_rule(*, item_id: str | None, level: str, rule_key: str, rule_value: str) -> dict:
    now = time.time()
    rid = "rule_" + uuid.uuid4().hex[:8]
    with _conn() as conn:
        conn.execute(
            "INSERT INTO evolution_rules(id,item_id,level,rule_key,rule_value,enabled,created_at,updated_at) "
            "VALUES(?,?,?,?,?,1,?,?) "
            "ON CONFLICT(rule_key) DO UPDATE SET rule_value=excluded.rule_value, enabled=1, "
            "item_id=COALESCE(excluded.item_id,evolution_rules.item_id), updated_at=excluded.updated_at",
            (rid, item_id, level, rule_key, rule_value, now, now),
        )
        row = conn.execute("SELECT * FROM evolution_rules WHERE rule_key=?", (rule_key,)).fetchone()
    return dict(row)


def list_evolution_rules(level: str | None = None, enabled_only: bool = True) -> list[dict]:
    sql = "SELECT * FROM evolution_rules WHERE 1=1"
    args: list = []
    if level:
        sql += " AND level=?"
        args.append(level)
    if enabled_only:
        sql += " AND enabled=1"
    sql += " ORDER BY updated_at DESC"
    with _conn() as conn:
        return [dict(r) for r in conn.execute(sql, args).fetchall()]


def update_evolution_rule(rule_id: str, *, rule_value: str | None = None, enabled: bool | None = None) -> dict | None:
    sets, vals = [], []
    if rule_value is not None:
        sets.append("rule_value=?")
        vals.append(rule_value.strip()[:300])
    if enabled is not None:
        sets.append("enabled=?")
        vals.append(1 if enabled else 0)
    if not sets:
        return None
    sets.append("updated_at=?")
    vals.append(time.time())
    vals.append(rule_id)
    with _conn() as conn:
        conn.execute(f"UPDATE evolution_rules SET {','.join(sets)} WHERE id=?", vals)
        row = conn.execute("SELECT * FROM evolution_rules WHERE id=?", (rule_id,)).fetchone()
    return dict(row) if row else None


def delete_evolution_rule(rule_id: str) -> bool:
    with _conn() as conn:
        cur = conn.execute("DELETE FROM evolution_rules WHERE id=?", (rule_id,))
    return cur.rowcount > 0


def get_session_evolution_metrics(sid: str) -> dict:
    """0-Token 聚合本会话的真实耗时、累计 Token 与用户摩擦次数。"""
    if not sid:
        return {"avg_latency_s": 0.0, "total_tokens": 0, "friction_count": 0}
    with _conn() as conn:
        # 累计 token（来自 message_usage）
        u_row = conn.execute(
            "SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tok "
            "FROM message_usage WHERE session_id=?",
            (sid,),
        ).fetchone()
        total_tokens = int(u_row["total_tok"] or 0) if u_row else 0

        # 回合平均耗时（来自 session_turns：列名为 started / ended）
        t_row = conn.execute(
            "SELECT AVG(ended - started) AS avg_s "
            "FROM session_turns WHERE session_id=? AND ended IS NOT NULL AND started IS NOT NULL",
            (sid,),
        ).fetchone()
        avg_latency = float(t_row["avg_s"] or 0.0) if t_row else 0.0

        # 用户摩擦次数（中途插话 turn_inputs + 摩擦类自进化项）
        f_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM turn_inputs WHERE session_id=?",
            (sid,),
        ).fetchone()
        steer_cnt = int(f_row["cnt"] or 0) if f_row else 0
    return {
        "avg_latency_s": round(avg_latency, 2),
        "total_tokens": total_tokens,
        "friction_count": steer_cnt,
    }
