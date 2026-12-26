"""测试数据库工作台 2.0 后端能力：环境标签、全局库发现、Agent CRUD 与生产只读拦截、大库分表检索、历史与审计。"""

from __future__ import annotations

import json
import sqlite3
from types import SimpleNamespace

import database_tools
import db
from services import database_history as history, database_snippets as snippets, databases


def _make_db(path):
    c = sqlite3.connect(path)
    c.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT, amount REAL)")
    c.execute("INSERT INTO orders(status, amount) VALUES('paid', 100), ('failed', 299)")
    c.commit()
    c.close()


def test_agent_sees_global_connections_by_name_or_alias_and_enforces_policy(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "app.db")
    db.init_db()
    uid = db.create_user("alice", "pw-123456")["id"]
    db.create_session("s-no-ws", uid, "无工作区会话", workspace=None)

    prod_file = tmp_path / "prod.db"
    stg_file = tmp_path / "stg.db"
    secret_file = tmp_path / "secret.db"
    for f in (prod_file, stg_file, secret_file):
        _make_db(f)

    ws_global = str(tmp_path.resolve())
    prod_id = databases.save(uid, ws_global, {
        "name": "麦芽生产主库", "kind": "sqlite", "path": str(prod_file),
        "env": "prod", "agent_policy": "ro", "aliases": "生产库, prod",
    })
    stg_id = databases.save(uid, ws_global, {
        "name": "测试环境 SIT", "kind": "sqlite", "path": str(stg_file),
        "env": "stg", "agent_policy": "rw_confirm", "aliases": "测试库, sit",
    })
    databases.save(uid, ws_global, {
        "name": "财务私库", "kind": "sqlite", "path": str(secret_file),
        "env": "prod", "agent_policy": "deny",
    })

    ctx = SimpleNamespace(session_id="s-no-ws", workspace=None)

    # 1. Agent 能列出所有允许访问的库（含全局库），过滤掉 deny，不暴露密码
    listed = json.loads(database_tools.database_connections(ctx))
    assert listed["ok"] is True
    assert listed["total"] == 2
    names = {x["name"] for x in listed["result"]}
    assert names == {"麦芽生产主库", "测试环境 SIT"}

    # 2. 支持直接按别名「生产库」查只读数据
    q_prod = json.loads(database_tools.database_query("生产库", "SELECT status, amount FROM orders WHERE status='failed'", ctx))
    assert q_prod["ok"] is True
    assert q_prod["result"]["rows"] == [["failed", 299.0]]

    # 3. 生产只读库执行 DELETE 被硬拦截，并写入 Agent 审计日志
    blocked = json.loads(database_tools.database_execute("生产库", "DELETE FROM orders", ctx))
    assert blocked["ok"] is False
    assert "只读" in blocked["error"]

    # 4. 测试库支持完整增删改查（CRUD）
    ins = json.loads(database_tools.database_execute("测试库", "INSERT INTO orders(status, amount) VALUES('pending', 50)", ctx))
    assert ins["ok"] is True
    assert ins["result"]["affected_rows"] == 1
    upd = json.loads(database_tools.database_execute(stg_id, "UPDATE orders SET status='paid' WHERE status='pending'", ctx))
    assert upd["ok"] is True

    # 5. Agent 查询审计自动记录了只读查询、拦截与写入
    audits = history.list_history(uid, source="agent")
    assert len(audits) >= 4
    assert any(a["status"] == "blocked" and a["conn_id"] == prod_id for a in audits)
    assert any(a["status"] == "ok" and "INSERT" in a["sql"] for a in audits)


def test_schema_table_ddl_where_filter_and_large_db_search(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "app.db")
    db.init_db()
    uid = db.create_user("bob", "pw-123456")["id"]
    db.create_session("s-big", uid, "大库测试", workspace=None)

    big_db = tmp_path / "big.db"
    c = sqlite3.connect(big_db)
    for i in range(35):
        c.execute(f"CREATE TABLE tbl_{i:02d}(id INTEGER PRIMARY KEY, note TEXT)")
    c.execute("INSERT INTO tbl_01(note) VALUES('alpha'), ('beta')")
    c.commit()
    c.close()

    cid = databases.save(uid, str(tmp_path.resolve()), {"name": "大库", "kind": "sqlite", "path": str(big_db)})
    ctx = SimpleNamespace(session_id="s-big", workspace=None)

    # 超过 30 张表时自动切轻量目录摘要，不撑爆上下文
    summary = json.loads(database_tools.database_schema(cid, ctx=ctx))
    assert summary["ok"] is True
    assert summary["result"]["mode"] == "catalog_summary"
    assert len(summary["result"]["items"]) == 35

    # 按 search 过滤
    filtered = json.loads(database_tools.database_schema(cid, search="tbl_01", ctx=ctx))
    assert filtered["ok"] is True
    assert [x["name"] for x in filtered["result"]["items"]] == ["tbl_01"]

    # 按 table 查单表字段 + DDL
    detail = json.loads(database_tools.database_schema(cid, table="tbl_01", ctx=ctx))
    assert detail["ok"] is True
    assert "CREATE TABLE tbl_01" in detail["result"]["ddl"]

    # 表数据 WHERE 快捷筛选
    rows = databases.table_rows(uid, str(tmp_path.resolve()), cid, "tbl_01", where="note = 'beta'")
    assert rows["rows"] == [[2, "beta"]]

    # 全局常用 SQL 与单连接常用 SQL 共存
    snippets.save(uid, str(tmp_path.resolve()), {"name": "全局巡检", "sql": "SELECT 1", "tag": "巡检", "scope": "global"}, cid)
    snippets.save(uid, str(tmp_path.resolve()), {"name": "本库查询", "sql": "SELECT 2", "tag": "排查", "scope": "current"}, cid)
    sn_list = snippets.list_snippets(uid, str(tmp_path.resolve()), cid)
    assert {s["name"] for s in sn_list} == {"全局巡检", "本库查询"}


def test_history_isolated_by_conn_id(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "agent.db")
    uid = 42
    history.record(uid, "conn_a", "A库", "dev", "SELECT * FROM users", source="user")
    history.record(uid, "conn_b", "B库", "stg", "SELECT * FROM orders", source="user")

    only_a = history.list_history(uid, source="user", conn_id="conn_a")
    assert len(only_a) == 1 and only_a[0]["conn_id"] == "conn_a"
    assert only_a[0]["title"] == "查询用户信息"

    # 显式传入用途标题（如 AI 写 SQL 提示词）优先保留
    history.record(uid, "conn_a", "A库", "dev", "SELECT COUNT(*) FROM users", source="user", title="查一下总用户数")
    titled = history.list_history(uid, source="user", conn_id="conn_a")
    assert titled[0]["title"] == "查一下总用户数"

    only_b = history.list_history(uid, source="user", conn_id="conn_b")
    assert len(only_b) == 1 and only_b[0]["conn_id"] == "conn_b"

    history.clear_history(uid, source="user", conn_id="conn_a")
    assert history.list_history(uid, source="user", conn_id="conn_a") == []
    assert len(history.list_history(uid, source="user", conn_id="conn_b")) == 1


def test_ai_sql_falls_back_across_global_models(tmp_path, monkeypatch):
    from services import database_ai, model_resolve

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "agent.db")
    uid = 42
    db_file = tmp_path / "sample.db"
    _make_db(db_file)
    ws = str(tmp_path.resolve())
    cid = databases.save(uid, ws, {"name": "dev_db", "kind": "sqlite", "path": str(db_file), "env": "dev"})

    p_bad = {"id": "p_bad", "name": "内网测试", "api_format": "openai", "api_key": "k1", "base_url": "http://bad", "enabled": 1, "models": [{"name": "m1", "enabled": 1}]}
    p_ok = {"id": "p_ok", "name": "生产通道", "api_format": "openai", "api_key": "k2", "base_url": "https://ok", "enabled": 1, "models": [{"name": "m2", "enabled": 1}]}
    monkeypatch.setattr(database_ai, "_candidate_models", lambda sid=None: [(p_bad, "m1"), (p_ok, "m2")])

    class FakeClient:
        def __init__(self, base_url):
            self.base_url = base_url
        def chat(self, messages):
            if self.base_url == "http://bad":
                raise RuntimeError("Remote end closed connection without response")
            return {"content": "```sql\nSELECT COUNT(*) FROM orders LIMIT 100;\n```"}

    monkeypatch.setattr(model_resolve, "create_client", lambda fmt, **kw: FakeClient(kw["base_url"]))
    res = database_ai.generate_sql(uid, ws, cid, "统计订单总数")
    assert res["sql"] == "SELECT COUNT(*) FROM orders LIMIT 100;"
    assert res["provider"] == "生产通道"
    assert res["model"] == "m2"

    # 全部模型都失败时，汇总所有候选失败原因
    monkeypatch.setattr(database_ai, "_candidate_models", lambda sid=None: [(p_bad, "m1")])
    try:
        database_ai.generate_sql(uid, ws, cid, "统计订单总数")
        assert False, "expected ValueError"
    except ValueError as err:
        assert "内网测试/m1" in str(err)
        assert "Remote end closed connection" in str(err)


def test_agent_can_save_connection_to_workbench(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "agent.db")
    uid = 99
    sid = "sess-save-conn"
    ws = str(tmp_path.resolve())
    monkeypatch.setattr(db, "session_owner", lambda s: uid if s == sid else None)
    monkeypatch.setattr(db, "get_session_workspace", lambda s: ws if s == sid else None)

    db_file = tmp_path / "chat_added.db"
    _make_db(db_file)
    ctx = SimpleNamespace(session_id=sid, workspace=ws)

    # 1. 通过 SQLite 路径创建并自动测试连接
    r1 = json.loads(database_tools.database_save_connection(
        name="对话新建库", kind="sqlite", path=str(db_file), env="dev", aliases="新建测试", ctx=ctx,
    ))
    assert r1["ok"] is True
    assert r1["result"]["connected"] is True
    assert r1["result"]["name"] == "对话新建库"

    # 2. 数据库工作台列表立即可见，且可立刻查库
    listed = json.loads(database_tools.database_connections(ctx))
    assert any(x["name"] == "对话新建库" for x in listed["result"])
    q = json.loads(database_tools.database_query("新建测试", "SELECT COUNT(*) FROM orders", ctx))
    assert q["ok"] is True and q["result"]["rows"] == [[2]]

    # 3. 通过 MySQL URL 连接串保存（不测试连通），密码绝不泄露到返回结果
    r2 = json.loads(database_tools.database_save_connection(
        name="生产只读库",
        url="mysql://readonly_u:TopSecretPass99@10.0.0.8:3307/prod_biz",
        env="prod",
        aliases="生产库",
        test=False,
        ctx=ctx,
    ))
    assert r2["ok"] is True
    assert r2["result"]["kind"] == "mysql"
    assert r2["result"]["agent_policy"] == "ro"
    assert r2["result"]["target"] == "10.0.0.8:3307/prod_biz"
    assert "TopSecretPass99" not in json.dumps(r2)

    # 4. PostgreSQL + SSH 隧道保存，密码与 SSH 密码均不泄露到列表或工具返回
    r3 = json.loads(database_tools.database_save_connection(
        name="GEO 生产库",
        kind="postgresql",
        host="127.0.0.1",
        port=5450,
        database="geo",
        user="geo",
        password="PgSecretPassword",
        ssh_enabled=True,
        ssh_host="47.93.227.168",
        ssh_port=32122,
        ssh_user="deploy",
        ssh_password="SshSecretPassword",
        env="prod",
        aliases="geo生产",
        test=False,
        ctx=ctx,
    ))
    assert r3["ok"] is True
    assert r3["result"]["kind"] == "postgresql"
    assert r3["result"]["ssh_enabled"] is True
    assert r3["result"]["agent_policy"] == "ro"
    assert "PgSecretPassword" not in json.dumps(r3)
    assert "SshSecretPassword" not in json.dumps(r3)
    conns = databases.connections(uid, None)
    pg_conn = next(x for x in conns if x["name"] == "GEO 生产库")
    assert pg_conn["ssh_enabled"] is True
    assert "password" not in pg_conn and "ssh_password" not in pg_conn
