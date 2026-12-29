import sqlite3,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
import db
from services import databases as service
from tests.test_session_model import ApiTestBase
class DatabaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.root=Path(self.tmp.name)
        self.patch=patch.object(db,'DB_PATH',self.root/'app.db');self.patch.start();self.addCleanup(self.patch.stop)
        conn=sqlite3.connect(self.root/'sample.db');conn.execute('create table notes(id integer primary key, title text)');conn.executemany('insert into notes(title) values(?)',[('test',)]*220);conn.commit();conn.close()
        self.ident=service.save(1,str(self.root),dict(name='local',kind='sqlite',path='sample.db'))
    def test_query_bounded_and_structure(self):
        result=service.query(1,str(self.root),self.ident,'SELECT * FROM notes');self.assertEqual(len(result['rows']),200);self.assertTrue(result['limited']);self.assertIn('notes',str(service.tables(1,str(self.root),self.ident)))
    def test_writes_and_escape_denied(self):
        for sql in ['DELETE FROM notes','SELECT 1; DELETE FROM notes','WITH x AS (SELECT 1) DELETE FROM notes','SELECT load_extension(\'bad\')','PRAGMA writable_schema=ON','ATTACH DATABASE \'other.db\' AS other']:
            with self.assertRaises(ValueError):service.query(1,str(self.root),self.ident,sql)
        self.assertEqual(service.query(1,str(self.root),self.ident,'SELECT count(*) FROM notes')['rows'],[[220]])
    def test_owner_project_and_credentials(self):
        for uid,workspace in [(2,str(self.root)),(1,'other')]:
            with self.assertRaises(ValueError):service.query(uid,workspace,self.ident,'SELECT 1')
        ident=service.save(1,str(self.root),dict(name='mysql',kind='mysql',host='localhost',user='reader',database='demo',password='secret'))
        self.assertNotIn('secret',str(service.connections(1,str(self.root))));self.assertEqual(service._file().stat().st_mode & 0o777,0o600)
        service.remove(1,str(self.root),ident);self.assertEqual(len(service.connections(1,str(self.root))),1)
    def test_edit_mysql_preserves_password_without_returning_it(self):
        body=dict(name='mysql',kind='mysql',host='localhost',user='reader',database='demo',password='secret')
        ident=service.save(1,str(self.root),body)
        result=service.save(1,str(self.root),dict(body,id=ident,host='db.example',password=''))
        self.assertEqual(result,ident)
        self.assertEqual(service._get(1,str(self.root),ident)['password'],'secret')
        self.assertEqual(service._get(1,str(self.root),ident)['host'],'db.example')
        self.assertEqual(len(service.connections(1,str(self.root))),2)
        with self.assertRaises(ValueError):service.save(2,str(self.root),dict(body,id=ident))

    def test_catalog_and_table_details_are_separate_and_paginated(self):
        c=sqlite3.connect(self.root/'sample.db')
        for i in range(210):c.execute('CREATE TABLE "item_%03d" (value TEXT)'%i)
        c.commit();c.close()
        first=service.catalog(1,str(self.root),self.ident,search='item_')
        self.assertEqual(len(first['items']),100);self.assertTrue(first['has_more'])
        last=service.catalog(1,str(self.root),self.ident,page=2,search='item_')
        self.assertEqual(len(last['items']),10);self.assertFalse(last['has_more'])
        fields=service.table_schema(1,str(self.root),self.ident,'notes')
        self.assertEqual([r[0] for r in fields['rows']],['id','title'])
        rows=service.table_rows(1,str(self.root),self.ident,'notes',2)
        self.assertEqual(len(rows['rows']),20);self.assertFalse(rows['has_more'])
        with self.assertRaises(ValueError):service.table_schema(1,str(self.root),self.ident,'notes; DROP TABLE notes')

    def test_application_database_can_be_browsed_but_not_modified(self):
        db.init_db()
        ident=service.save(1,str(self.root),dict(name='Agent internal',kind='sqlite',path=str(db.DB_PATH)))
        self.assertTrue(service.test_connection(1,str(self.root),ident)['ok'])
        names=[item['name'] for item in service.catalog(1,str(self.root),ident)['items']]
        self.assertIn('sessions',names)
        self.assertIn('id',[r[0] for r in service.table_schema(1,str(self.root),ident,'sessions')['rows']])
        self.assertEqual(service.query(1,str(self.root),ident,'SELECT count(*) FROM sessions')['rows'],[[0]])
        with self.assertRaises(ValueError):service.query(1,str(self.root),ident,'DELETE FROM sessions')

    def test_missing_file_not_created(self):
        with self.assertRaises(ValueError):service.save(1,str(self.root),dict(name='bad',kind='sqlite',path='missing.db'))
        self.assertFalse((self.root/'missing.db').exists())
class DatabaseApiTests(ApiTestBase):
    def test_auth_and_scope(self):
        self.assertEqual(self.call('GET','/api/databases?session_id=foreign')[0],404)
        self.assertEqual(self.call('GET','/api/databases?session_id=s1',token=False)[0],401)
    def test_project_connections_need_no_session_or_messages(self):
        root=str(Path(self.tmp).resolve())
        with db._conn() as c:before=c.execute('SELECT count(*) FROM sessions').fetchone()[0]
        code,result=self.call('GET','/api/databases?workspace='+__import__('urllib.parse',fromlist=['quote']).quote(root))
        self.assertEqual(code,200);self.assertEqual(result['connections'],[])
        with db._conn() as c:self.assertEqual(c.execute('SELECT count(*) FROM sessions').fetchone()[0],before)
        self.assertEqual(self.call('GET','/api/databases?workspace='+root,token=False)[0],401)

    def test_agent_and_cli_share_project_executor(self):
        import json,io,sys
        from types import SimpleNamespace
        from contextlib import redirect_stdout
        from database_tools import database_query,database_connections
        import database_cli
        root=Path(self.tmp);db.create_session('db-scope',self.uid,workspace=str(root))
        c=sqlite3.connect(root/'sample.db');c.execute('create table sample(value text)');c.execute("insert into sample values('hello')");c.commit();c.close()
        ident=service.save(self.uid,str(root),dict(name='test',kind='sqlite',path='sample.db'))
        ctx=SimpleNamespace(session_id='db-scope',workspace=root)
        self.assertTrue(json.loads(database_query(ident,'SELECT * FROM sample',ctx))['ok'])
        self.assertNotIn('path',database_connections(ctx))
        self.assertFalse(json.loads(database_query(ident,'DELETE FROM sample',ctx))['ok'])
        self.assertFalse(json.loads(database_query(ident,'SELECT 1',SimpleNamespace(session_id='db-scope',workspace='other')))['ok'])
        output=io.StringIO()
        with patch.object(sys,'argv',['database_cli','query','--owner',str(self.uid),'--workspace',str(root),'--connection',ident,'--sql','SELECT * FROM sample']),redirect_stdout(output):database_cli.main()
        self.assertEqual(json.loads(output.getvalue())['rows'],[['hello']])

    def test_global_workbench_without_session(self):
        status,data=self.call('GET','/api/databases?global=1')
        self.assertEqual(status,200);self.assertIn('connections',data)
        self.assertEqual(self.call('GET','/api/databases?global=1',token=False)[0],401)


class AgentCacheTests(unittest.TestCase):
    """Agent 数据库工具层的只读结果短时缓存：命中省重复连接，写后立即失效。"""

    def setUp(self):
        import database_tools
        from types import SimpleNamespace
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._patch = patch.object(db, 'DB_PATH', self.root / 'app.db')
        self._patch.start()
        self.addCleanup(self._patch.stop)
        self.addCleanup(self._tmp.cleanup)
        db.init_db()
        self.uid = db.create_user('cacheuser', 'pw-123456')['id']
        db.create_session('s-cache', self.uid, '缓存测试', workspace=str(self.root))
        sample = self.root / 'sample.db'
        c = sqlite3.connect(sample)
        c.execute('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)')
        c.execute("INSERT INTO items(name) VALUES('a')")
        c.commit()
        c.close()
        self.cid = service.save(self.uid, str(self.root.resolve()), dict(name='缓存库', kind='sqlite', path=str(sample)))
        self.ctx = SimpleNamespace(session_id='s-cache', workspace=self.root)
        self.database_tools = database_tools

    def test_query_cache_hits_and_invalidates_on_write(self):
        import json
        calls = []
        real_query = service.query
        def counted(*a, **kw):
            calls.append(a[3])
            return real_query(*a, **kw)
        with patch.object(service, 'query', counted):
            first = json.loads(self.database_tools.database_query(self.cid, 'SELECT name FROM items', self.ctx))
            second = json.loads(self.database_tools.database_query(self.cid, 'SELECT name FROM items', self.ctx))
            self.assertTrue(first['ok'] and second['ok'])
            self.assertEqual(first['result']['rows'], [['a']])
            self.assertEqual(second['result']['rows'], [['a']])
            self.assertEqual(calls.count('SELECT name FROM items'), 1)  # 第二次命中缓存，不再新建连接查库
            ins = json.loads(self.database_tools.database_execute(self.cid, "INSERT INTO items(name) VALUES('b')", self.ctx))
            self.assertTrue(ins['ok'])
            third = json.loads(self.database_tools.database_query(self.cid, 'SELECT name FROM items', self.ctx))
            self.assertEqual(third['result']['rows'], [['a'], ['b']])  # 写成功后缓存已作废，读到新值
            self.assertEqual(calls.count('SELECT name FROM items'), 2)

    def test_schema_cache_avoids_repeat_queries(self):
        import json
        schema_calls = []
        real_schema = service.table_schema
        def counted_schema(*a, **kw):
            schema_calls.append(a[3])
            return real_schema(*a, **kw)
        q_calls = []
        real_query = service.query
        def counted_query(*a, **kw):
            q_calls.append(a[3])
            return real_query(*a, **kw)
        with patch.object(service, 'table_schema', counted_schema), patch.object(service, 'query', counted_query):
            first = json.loads(self.database_tools.database_schema(self.cid, table='items', ctx=self.ctx))
            second = json.loads(self.database_tools.database_schema(self.cid, table='items', ctx=self.ctx))
            self.assertTrue(first['ok'])
            self.assertIn('CREATE TABLE items', first['result']['ddl'])
            self.assertEqual(second, first)
            self.assertEqual(len(schema_calls), 1)  # 第二次同表结构命中缓存
            self.assertEqual(len(q_calls), 4)  # 仅首查的 4 条元数据查询，没有重复的 table_schema 二次查询
            upd = json.loads(self.database_tools.database_execute(self.cid, 'ALTER TABLE items ADD COLUMN note TEXT', self.ctx))
            self.assertTrue(upd['ok'])
            third = json.loads(self.database_tools.database_schema(self.cid, table='items', ctx=self.ctx))
            self.assertEqual(len(schema_calls), 2)  # 写操作后表结构缓存也失效，能重新取到最新 DDL
            self.assertTrue(any(r[0] == 'note' for r in third['result']['rows']))

    def test_query_cache_key_ignores_trailing_whitespace_and_semicolon(self):
        """同一语句只是尾部多了换行/分号时同样命中缓存（缓存键与 query 执行前的归一化一致）。"""
        import json
        calls = []
        real_query = service.query
        def counted(*a, **kw):
            calls.append(a[3])
            return real_query(*a, **kw)
        with patch.object(service, 'query', counted):
            first = json.loads(self.database_tools.database_query(self.cid, 'SELECT name FROM items', self.ctx))
            second = json.loads(self.database_tools.database_query(self.cid, '  SELECT name FROM items;\n', self.ctx))
            self.assertTrue(first['ok'] and second['ok'])
            self.assertEqual(second['result']['rows'], [['a']])
            self.assertEqual(len(calls), 1)  # 归一化后命中缓存，不再新建连接查库

    def test_query_cache_key_folds_whitespace_outside_literals(self):
        """多行 SQL 只是换行/缩进不同（引号外空白）也命中缓存；字面量与注释不折叠。"""
        import json
        calls = []
        real_query = service.query
        def counted(*a, **kw):
            calls.append(a[3])
            return real_query(*a, **kw)
        with patch.object(service, 'query', counted):
            one = json.loads(self.database_tools.database_query(
                self.cid, 'SELECT name FROM items WHERE name = \'a\'', self.ctx))
            two = json.loads(self.database_tools.database_query(
                self.cid, 'SELECT name\nFROM items\n    WHERE name = \'a\';', self.ctx))
            self.assertTrue(one['ok'] and two['ok'])
            self.assertEqual(len(calls), 1)  # 引号外空白折叠后命中缓存

            # 字面量内的空格差异不得误命中：两句都真正执行
            self.database_tools.database_query(self.cid, "SELECT name FROM items WHERE name = 'a b'", self.ctx)
            self.database_tools.database_query(self.cid, "SELECT name FROM items WHERE name = 'a  b'", self.ctx)
            self.assertEqual(len(calls), 3)

            # 含注释的语句不做空白折叠（折叠换行会改变注释吞并范围）
            c1 = self.database_tools._sql_cache_key('SELECT 1 -- x\nFROM items')
            c2 = self.database_tools._sql_cache_key('SELECT 1 -- x FROM items')
            self.assertNotEqual(c1, c2)


class _FakeTransport:
    def __init__(self):
        self.active = True
    def is_active(self):
        return self.active


class _FakeClient:
    def __init__(self, transport):
        self._transport = transport
    def get_transport(self):
        return self._transport
    def close(self):
        pass


class _FakeSSHTunnel:
    """替身：记录建了几条 SSH 会话（start 次数），不真的连网。"""
    created = []
    def __init__(self, ssh_host, ssh_port, ssh_user, **kwargs):
        self.ssh_host, self.ssh_port, self.ssh_user = ssh_host, ssh_port, ssh_user
        self.kwargs = kwargs
        self.local_host = '127.0.0.1'
        self.local_port = 0
        self._client = None
        self._server = None
        self.stopped = False
        self.transport = _FakeTransport()
        _FakeSSHTunnel.created.append(self)
    def start(self):
        self.local_port = 20000 + len(_FakeSSHTunnel.created)
        self._client = _FakeClient(self.transport)
        self._server = object()
        return self.local_host, self.local_port
    def stop(self):
        self.stopped = True
        self._client = None
        self._server = None


class SharedTunnelTests(unittest.TestCase):
    """SSH 隧道共享：同一跳板机+目标库的多次查询复用一条 SSH 会话，连接关闭只归还引用。"""

    def setUp(self):
        from services import database_ssh
        self.ssh = database_ssh
        _FakeSSHTunnel.created = []
        self._patch = patch.object(database_ssh, 'SSHTunnel', _FakeSSHTunnel)
        self._patch.start()
        self.addCleanup(self._patch.stop)
        database_ssh.close_shared_tunnels()
        self.addCleanup(database_ssh.close_shared_tunnels)
        self.kw = dict(ssh_password='pw', remote_host='10.0.0.1', remote_port=3306)

    def test_acquire_reuses_single_ssh_session_and_releases(self):
        a = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        b = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        self.assertEqual(a.address, b.address)
        self.assertEqual(len(_FakeSSHTunnel.created), 1)  # 第二条查询复用同一条 SSH 会话
        tunnel = _FakeSSHTunnel.created[0]
        a.release(); a.release()  # 幂等
        b.release()
        self.assertFalse(tunnel.stopped)  # 空闲不立即掐断，留给后续查询复用
        c = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        self.assertEqual(c.address, a.address)
        self.assertEqual(len(_FakeSSHTunnel.created), 1)
        c.release()

    def test_dead_tunnel_is_replaced_and_credentials_change_isolated(self):
        a = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        a.release()
        _FakeSSHTunnel.created[0].transport.active = False  # 模拟 SSH 会话断开
        b = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        self.assertEqual(len(_FakeSSHTunnel.created), 2)
        self.assertTrue(_FakeSSHTunnel.created[0].stopped)
        b.release()
        other = self.ssh.acquire_tunnel('jump.example', 22, 'ops', ssh_password='new-pw',
                                        remote_host='10.0.0.1', remote_port=3306)
        self.assertEqual(len(_FakeSSHTunnel.created), 3)  # 凭据变化不复用旧隧道
        other.release()

    def test_connection_close_releases_lease_instead_of_stopping_tunnel(self):
        lease = self.ssh.acquire_tunnel('jump.example', 22, 'ops', **self.kw)
        tunnel = _FakeSSHTunnel.created[0]
        class _Conn:
            closed = False
            def close(self):
                self.closed = True
        wrapped = self.ssh.wrap_connection(_Conn(), lease)
        wrapped.close()
        self.assertTrue(wrapped._conn.closed)
        self.assertFalse(tunnel.stopped)  # 只是归还引用，SSH 会话留给下一条查询复用
        self.assertEqual(self.ssh._SHARED[lease._key]['refs'], 0)
