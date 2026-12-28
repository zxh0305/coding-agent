"""Project-bound connection configuration and bounded database browsing."""
import json, os, re, sqlite3, threading, time, uuid
from pathlib import Path
import db
_LOCK=threading.RLock()

def _file():return db.DB_PATH.parent/'database-connections.json'
def _load():
    return json.loads(_file().read_text()) if _file().exists() else []
def _save(items):
    path=_file();path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_suffix('.tmp')
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as out:json.dump(items,out)
    os.replace(temp,path);os.chmod(path,0o600)
_VALID_ENVS = ("prod", "stg", "dev")
_VALID_POLICIES = ("ro", "rw_confirm", "deny")


def _normalize_meta(item: dict) -> dict:
    out = dict(item)
    env = str(out.get("env") or "dev").lower()
    if env not in _VALID_ENVS:
        env = "dev"
    policy = str(out.get("agent_policy") or ("ro" if env == "prod" else "rw_confirm")).lower()
    if policy not in _VALID_POLICIES:
        policy = "ro" if env == "prod" else "rw_confirm"
    out["env"] = env
    out["agent_policy"] = policy
    out["aliases"] = str(out.get("aliases") or "").strip()[:200]
    return out


def connections(uid,workspace):
    workspace=str(Path(workspace).expanduser().resolve()) if workspace is not None else None
    with _LOCK:
        return [
            _normalize_meta({k: v for k, v in x.items() if k not in ('password', 'ssh_password')})
            for x in _load()
            if x['owner'] == uid and (workspace is None or x['workspace'] == workspace)
        ]


def find_owned_connection(uid, ident: str):
    """按连接 id / 名称 / 别名在用户全部连接中查找（支持全局库与项目库）。"""
    needle = str(ident or "").strip()
    if not needle:
        raise ValueError("请指定数据库连接 ID 或名称")
    low = needle.lower()
    with _LOCK:
        owned = [_normalize_meta(x) for x in _load() if x["owner"] == uid]
    for x in owned:
        if x["id"] == needle:
            return x
    for x in owned:
        if x["name"].strip().lower() == low:
            return x
    for x in owned:
        aliases = [a.strip().lower() for a in re.split(r"[,，;；/]+", x.get("aliases") or "") if a.strip()]
        if low in aliases or low in x["name"].strip().lower():
            return x
    raise ValueError(f"未找到数据库连接「{needle}」，请先调用 database_connections 查看可用连接")


def update_policy(uid, workspace, ident, agent_policy):
    policy = str(agent_policy or "").strip().lower()
    if policy not in _VALID_POLICIES:
        raise ValueError("Agent 权限策略无效（可选 ro / rw_confirm / deny）")
    with _LOCK:
        item = _get(uid, workspace, ident)
        items = _load()
        for entry in items:
            if entry["id"] == item["id"]:
                entry["agent_policy"] = policy
        _save(items)
    return {"ok": True, "agent_policy": policy}


def _normalize_kind(raw) -> str:
    k = str(raw or '').strip().lower()
    if k in ('postgres', 'pg', 'postgresql'):
        return 'postgresql'
    return k


def save(uid,workspace,body):
    workspace=str(Path(workspace).expanduser().resolve())
    kind=_normalize_kind(body.get('kind'));name=body.get('name','').strip()
    if kind not in ('sqlite','mysql','postgresql') or not name or len(name)>100:raise ValueError('连接名称或类型无效')
    existing=_get(uid,workspace,body['id']) if body.get('id') else None
    env=str(body.get('env') or (existing.get('env') if existing else 'dev')).strip().lower()
    if env not in _VALID_ENVS:env='dev'
    default_pol='ro' if env=='prod' else 'rw_confirm'
    agent_policy=str(body.get('agent_policy') or (existing.get('agent_policy') if existing else default_pol)).strip().lower()
    if agent_policy not in _VALID_POLICIES:agent_policy=default_pol
    aliases=str(body.get('aliases') if 'aliases' in body else (existing.get('aliases','') if existing else '')).strip()[:200]
    item=dict(id=existing['id'] if existing else uuid.uuid4().hex,owner=uid,workspace=workspace,name=name,kind=kind,
              env=env,agent_policy=agent_policy,aliases=aliases)
    if kind=='sqlite':
        path=Path(body.get('path','')).expanduser()
        if not path.is_absolute():path=Path(workspace)/path
        path=path.resolve()
        if not path.is_file():raise ValueError('SQLite 文件不存在，不会创建新库')
        item['path']=str(path)
    else:
        label='PostgreSQL' if kind=='postgresql' else 'MySQL'
        default_port=5432 if kind=='postgresql' else 3306
        for key in ('host','user','database'):
            value=body.get(key)
            if not isinstance(value,str) or not value or len(value)>255:raise ValueError(f'{label} 连接信息不完整')
            item[key]=value
        item['port']=int(body.get('port') or default_port)
        same_remote=bool(existing and _normalize_kind(existing.get('kind'))==kind)
        item['password']=body.get('password','') or (existing.get('password','') if same_remote else '')
        if not isinstance(item['password'],str) or not 1<=item['port']<=65535:raise ValueError('连接信息无效')
        ssh_enabled=bool(body.get('ssh_enabled'))
        item['ssh_enabled']=ssh_enabled
        if ssh_enabled:
            ssh_host=str(body.get('ssh_host') or '').strip()
            ssh_user=str(body.get('ssh_user') or '').strip()
            ssh_port=int(body.get('ssh_port') or 22)
            ssh_key_path=str(body.get('ssh_key_path') or '').strip()
            ssh_password=body.get('ssh_password','') or (existing.get('ssh_password','') if existing and existing.get('ssh_enabled') else '')
            if not ssh_host or len(ssh_host)>255 or not ssh_user or len(ssh_user)>255:
                raise ValueError('SSH 隧道主机和用户名不能为空')
            if not 1<=ssh_port<=65535 or not isinstance(ssh_password,str):
                raise ValueError('SSH 隧道端口或密码无效')
            item['ssh_host']=ssh_host
            item['ssh_port']=ssh_port
            item['ssh_user']=ssh_user
            item['ssh_password']=ssh_password
            item['ssh_key_path']=ssh_key_path
    with _LOCK:
        items=[x for x in _load() if x['id']!=item['id']];items.append(item);_save(items)
    if existing:
        from services.database_runtime import forget
        forget(uid,workspace,item['id'])
    return item['id']
def remove(uid,workspace,ident):
    workspace=str(Path(workspace).expanduser().resolve())
    with _LOCK:_save([x for x in _load() if not(x['id']==ident and x['owner']==uid and x['workspace']==workspace)])
    from services.database_runtime import forget
    forget(uid,workspace,ident)
def _get(uid,workspace,ident):
    workspace=str(Path(workspace).expanduser().resolve())
    with _LOCK:
        for x in _load():
            if x['id']==ident and x['owner']==uid and x['workspace']==workspace:return x
    raise ValueError('连接不存在或不属于当前项目')
def _connect(item,metadata=False,writable=False):
    kind=_normalize_kind(item.get('kind'))
    if kind=='sqlite':
        conn=sqlite3.connect(Path(item['path']).as_uri()+('?mode=rw' if writable else '?mode=ro'),uri=True,timeout=3,check_same_thread=not writable)
        conn.setlimit(sqlite3.SQLITE_LIMIT_LENGTH,200000)
        if writable:return conn
        conn.execute('PRAGMA query_only=ON');deadline=time.monotonic()+5
        conn.set_progress_handler(lambda:time.monotonic()>deadline,1000)
        allowed={sqlite3.SQLITE_SELECT,sqlite3.SQLITE_READ,sqlite3.SQLITE_FUNCTION,sqlite3.SQLITE_RECURSIVE}
        conn.set_authorizer(lambda action,*args:sqlite3.SQLITE_OK if (metadata and action==sqlite3.SQLITE_PRAGMA and str(args[0]).lower() in ('table_info','table_xinfo','index_list','index_info','index_xinfo')) or action in allowed and not(action==sqlite3.SQLITE_FUNCTION and str(args[1]).lower() in ('load_extension','writefile','readfile')) else sqlite3.SQLITE_DENY)
        return conn

    tunnel=None
    target_host=item['host']
    target_port=int(item['port'])
    if item.get('ssh_enabled'):
        from services.database_ssh import acquire_tunnel, wrap_connection
        # 共享隧道租约：同一跳板机+目标库的多次查询复用同一条 SSH 会话，不再每次
        # 查询都重做一遍 SSH 握手（connection.close() 时只归还引用，见 database_ssh）
        tunnel=acquire_tunnel(
            item.get('ssh_host',''),
            int(item.get('ssh_port') or 22),
            item.get('ssh_user',''),
            ssh_password=item.get('ssh_password',''),
            ssh_key_path=item.get('ssh_key_path',''),
            remote_host=target_host,
            remote_port=target_port,
        )
        target_host,target_port=tunnel.address

    try:
        if kind=='postgresql':
            try:import psycopg2
            except ImportError:raise ValueError('PostgreSQL 驱动未安装，请安装 psycopg2-binary') from None
            conn=psycopg2.connect(
                host=target_host,port=target_port,
                user=item['user'],password=item['password'],dbname=item['database'],
                connect_timeout=5,options='-c statement_timeout=5000',
            )
            if not writable:
                conn.set_session(readonly=True,autocommit=True)
            else:
                conn.autocommit=False
            return wrap_connection(conn,tunnel) if tunnel else conn

        try:import pymysql
        except ImportError:raise ValueError('MySQL 驱动未安装，请运行 python start.py 或安装 requirements.txt') from None
        conn=pymysql.connect(host=target_host,port=target_port,user=item['user'],password=item['password'],database=item['database'],charset='utf8mb4',connect_timeout=3,read_timeout=6,write_timeout=3,autocommit=writable,cursorclass=pymysql.cursors.SSCursor)
        try:
            with conn.cursor() as cursor:
                cursor.execute('SET SESSION MAX_EXECUTION_TIME=5000')
                if not writable:cursor.execute('START TRANSACTION READ ONLY')
        except Exception:conn.close();raise
        return wrap_connection(conn,tunnel) if tunnel else conn
    except Exception:
        if tunnel is not None:tunnel.release()
        raise

def test_connection(uid,workspace,ident):
    result=query(uid,workspace,ident,'SELECT 1')
    return {'ok':True,'message':'连接成功，只读查询可用'}

_READ_REASONS={1045:'MySQL 认证失败，请检查用户名和密码',1049:'MySQL 数据库不存在',1142:'数据库账号没有所需读取权限',1146:'查询的表不存在',1064:'SQL 语法错误',1193:'数据库不支持查询超时设置，请使用支持 MAX_EXECUTION_TIME 的 MySQL',2003:'无法连接 MySQL，请检查地址、端口和服务状态',2013:'MySQL 连接中断或查询超时',3024:'查询超过执行时间限制'}

def _reason(kind,error):
    """User-facing reason for a driver error; None when nothing more specific is known."""
    kind=_normalize_kind(kind)
    if kind=='sqlite':
        text=str(error)
        if 'attempt to write a readonly database' in text:raise ValueError('SQLite 文件只读，无法写入')
        if 'no such column' in text:raise ValueError('字段不存在，请刷新后重试')
        return None
    if kind=='postgresql':
        text=str(error).strip()
        low=text.lower()
        if 'password authentication failed' in low:return 'PostgreSQL 认证失败，请检查用户名和密码'
        if 'does not exist' in low and 'database' in low:return 'PostgreSQL 数据库不存在'
        if 'permission denied' in low:return 'PostgreSQL 账号没有所需权限'
        if 'statement timeout' in low:return 'PostgreSQL 查询超时'
        if 'connection refused' in low or 'could not connect' in low:return '无法连接 PostgreSQL，请检查地址、端口及 SSH 隧道状态'
        return text.splitlines()[0][:240] if text else None
    code=error.args[0] if error.args else None
    return _READ_REASONS.get(code)

def query(uid,workspace,ident,sql,*,_params=None,_metadata=False):
    item=_get(uid,workspace,ident);kind=_normalize_kind(item['kind'])
    if not isinstance(sql,str) or len(sql)>32000:raise ValueError('SQL 无效或超过长度限制')
    sql=sql.strip().removesuffix(';').rstrip()
    ordinary=re.match(r'^(SELECT|WITH|EXPLAIN)\b',sql,re.I)
    metadata=(
        (kind=='mysql' and re.match(r'^(SHOW\s+(?:FULL\s+)?(?:TABLES|COLUMNS|INDEX|INDEXES|KEYS|CREATE\s+TABLE)\b|DESCRIBE\s+)',sql,re.I))
        or (kind=='postgresql' and re.match(r'^SHOW\s+\w+',sql,re.I))
    )
    if not ordinary and not metadata and not _metadata:raise ValueError('仅支持只读查询、EXPLAIN 和表结构查询')
    if not _metadata and kind=='mysql' and re.search(r';|\b(INTO|OUTFILE|DUMPFILE|SLEEP|BENCHMARK|GET_LOCK|RELEASE_LOCK)\b',sql,re.I):raise ValueError('不支持多语句或带副作用的查询')
    if not _metadata and kind=='postgresql' and re.search(r';|\b(COPY|PG_SLEEP|PG_TERMINATE_BACKEND)\b',sql,re.I):raise ValueError('不支持多语句或带副作用的查询')
    conn=None;cursor=None
    try:
        conn=_connect(item,metadata=_metadata);cursor=conn.cursor();cursor.execute(sql,_params) if _params is not None else cursor.execute(sql)
        cols=[x[0] for x in cursor.description or []];rows=[];size=0;limited=False
        for _ in range(201):
            row=cursor.fetchone()
            if row is None:break
            values=[value if isinstance(value,(str,int,float,bool,type(None))) else str(value) for value in row]
            size+=len(json.dumps(values,ensure_ascii=False))
            if len(rows)>=200 or size>200000:limited=True;break
            rows.append(values)
        return {'columns':cols,'rows':rows,'limited':limited}
    except ValueError:raise
    except Exception as error:
        raise ValueError(_reason(item['kind'],error) or '连接或查询失败：请检查连接信息、只读权限、SQL 语法及超时限制') from None
    finally:
        if conn:
            # We deliberately abandon rows beyond the cap, rather than draining
            # an unbounded SSCursor. Disarm PyMySQL's destructor before closing
            # its one-shot socket (never pooled or reused).
            result=getattr(conn,'_result',None)
            if result is not None and getattr(result,'unbuffered_active',False):
                result.unbuffered_active=False
                if cursor is not None:
                    cursor._result=None
                    cursor.connection=None
            conn.close()
def tables(uid,workspace,ident):
    item=_get(uid,workspace,ident);kind=_normalize_kind(item['kind'])
    if kind=='sqlite':
        sql="SELECT name,type,sql FROM sqlite_schema WHERE type IN ('table','view','index') AND name NOT LIKE 'sqlite_%' ORDER BY name"
    elif kind=='postgresql':
        sql="SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name,ordinal_position"
    else:
        sql='SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_KEY,COLUMN_DEFAULT,EXTRA,COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION'
    return query(uid,workspace,ident,sql)


def _page(value):
    if type(value) is not int or not 0<=value<=100000:raise ValueError('分页参数无效')
    return value

def catalog(uid,workspace,ident,page=0,search=''):
    page=_page(page);item=_get(uid,workspace,ident);kind=_normalize_kind(item['kind'])
    if not isinstance(search,str) or len(search)>100:raise ValueError('搜索内容过长')
    if kind=='sqlite':
        sql="SELECT name,type,'',NULL FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name LIKE ? ORDER BY name LIMIT 101 OFFSET ?"
    elif kind=='postgresql':
        sql=("SELECT c.relname, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'BASE TABLE' END, "
             "COALESCE(obj_description(c.oid, 'pg_class'), ''), CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint ELSE NULL END "
             "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
             "WHERE n.nspname = current_schema() AND c.relkind IN ('r','p','v','m') AND c.relname ILIKE %s "
             "ORDER BY c.relname LIMIT 101 OFFSET %s")
    else:
        sql="SELECT TABLE_NAME,TABLE_TYPE,TABLE_COMMENT,TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE %s ORDER BY TABLE_NAME LIMIT 101 OFFSET %s"
    result=query(uid,workspace,ident,sql,_params=('%'+search+'%',page*100),_metadata=True)
    return {
        'database': item.get('database') or Path(item['path']).name,
        'items': [dict(name=r[0], type=r[1], comment=r[2], rows=r[3]) for r in result['rows'][:100]],
        'page': page,
        'has_more': len(result['rows']) > 100,
    }

def _table(uid,workspace,ident,name):
    if not isinstance(name,str) or not name or len(name)>255:raise ValueError('表名称无效')
    item=_get(uid,workspace,ident);kind=_normalize_kind(item['kind'])
    if kind=='sqlite':
        sql="SELECT name FROM sqlite_schema WHERE name=? AND type IN ('table','view')"
    elif kind=='postgresql':
        sql="SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = %s"
    else:
        sql='SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s'
    if not query(uid,workspace,ident,sql,_params=(name,),_metadata=True)['rows']:raise ValueError('表不存在或无权读取')
    quote='"' if kind in ('sqlite','postgresql') else '`'
    return item,quote+name.replace(quote,quote*2)+quote

def table_schema(uid,workspace,ident,name):
    item,quoted=_table(uid,workspace,ident,name);kind=_normalize_kind(item['kind'])
    if kind=='sqlite':
        result=query(uid,workspace,ident,'PRAGMA table_info('+quoted+')',_metadata=True)
        return {'columns':['字段','类型','可空','默认值','主键'],'rows':[[r[1],r[2],'否' if r[3] or r[5] else '是',r[4],'是' if r[5] else ''] for r in result['rows']],'limited':result['limited']}
    if kind=='postgresql':
        sql=("SELECT c.column_name AS 字段, c.data_type AS 类型, CASE WHEN c.is_nullable='YES' THEN '是' ELSE '否' END AS 可空, "
             "c.column_default AS 默认值, "
             "CASE WHEN EXISTS (SELECT 1 FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu "
             "ON tc.constraint_name=kcu.constraint_name AND tc.table_schema=kcu.table_schema "
             "WHERE tc.constraint_type='PRIMARY KEY' AND tc.table_schema=c.table_schema AND tc.table_name=c.table_name AND kcu.column_name=c.column_name) THEN 'PRI' ELSE '' END AS 键, "
             "COALESCE(col_description((quote_ident(c.table_schema)||'.'||quote_ident(c.table_name))::regclass, c.ordinal_position), '') AS 说明 "
             "FROM information_schema.columns c WHERE c.table_schema = current_schema() AND c.table_name = %s ORDER BY c.ordinal_position")
        return query(uid,workspace,ident,sql,_params=(name,),_metadata=True)
    return query(uid,workspace,ident,"SELECT COLUMN_NAME AS `字段`,COLUMN_TYPE AS `类型`,IS_NULLABLE AS `可空`,COLUMN_DEFAULT AS `默认值`,COLUMN_KEY AS `键`,EXTRA AS `属性`,COLUMN_COMMENT AS `说明` FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION",_params=(name,),_metadata=True)

def table_ddl(uid,workspace,ident,name,schema=None):
    item,quoted=_table(uid,workspace,ident,name);kind=_normalize_kind(item['kind'])
    if kind=='sqlite':
        res=query(uid,workspace,ident,"SELECT sql FROM sqlite_schema WHERE name=? AND type IN ('table','view')",_params=(name,),_metadata=True)
        ddl=(res['rows'][0][0] if res['rows'] else '') or ''
    elif kind=='postgresql':
        # 调用方已取过字段结构时直接复用，省掉一次重复的 table_schema 查询（含一次新建连接）
        sch=schema if schema is not None else table_schema(uid,workspace,ident,name)
        col_lines=[]
        pks=[]
        for r in sch['rows']:
            col_name,col_type,nullable,default_val,key_flag=r[0],r[1],r[2],r[3],r[4]
            parts=[f'  "{col_name}" {col_type}']
            if nullable=='否':parts.append('NOT NULL')
            if default_val:parts.append(f'DEFAULT {default_val}')
            col_lines.append(' '.join(parts))
            if key_flag=='PRI':pks.append(f'"{col_name}"')
        if pks:col_lines.append(f'  PRIMARY KEY ({", ".join(pks)})')
        ddl=f'CREATE TABLE {quoted} (\n' + ',\n'.join(col_lines) + '\n);' if col_lines else ''
    else:
        res=query(uid,workspace,ident,f'SHOW CREATE TABLE {quoted}',_metadata=True)
        ddl=(res['rows'][0][1] if res['rows'] and len(res['rows'][0])>1 else '') or ''
    return {'table':name,'ddl':ddl}


def table_rows(uid,workspace,ident,name,page=0,where=''):
    page=_page(page);item,quoted=_table(uid,workspace,ident,name);kind=_normalize_kind(item['kind'])
    where_clause=''
    if isinstance(where,str) and where.strip():
        w=where.strip()
        if len(w)>1000 or ';' in w or '--' in w or '/*' in w:
            raise ValueError('筛选条件不能包含分号或注释')
        where_clause=' WHERE '+w
    if kind=='sqlite':
        info=query(uid,workspace,ident,'PRAGMA table_info('+quoted+')',_metadata=True)
        keys=[r[1] for r in sorted(info['rows'],key=lambda r:r[5]) if r[5]]
        quote='"'
    elif kind=='postgresql':
        info=query(uid,workspace,ident,
                   "SELECT kcu.column_name FROM information_schema.table_constraints tc "
                   "JOIN information_schema.key_column_usage kcu ON tc.constraint_name=kcu.constraint_name AND tc.table_schema=kcu.table_schema "
                   "WHERE tc.constraint_type='PRIMARY KEY' AND tc.table_schema=current_schema() AND tc.table_name=%s ORDER BY kcu.ordinal_position",
                   _params=(name,),_metadata=True)
        keys=[r[0] for r in info['rows']];quote='"'
    else:
        info=query(uid,workspace,ident,"SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION",_params=(name,),_metadata=True)
        keys=[r[0] for r in info['rows']];quote='`'
    order=' ORDER BY '+','.join(quote+k.replace(quote,quote*2)+quote for k in keys) if keys else ''
    result=query(uid,workspace,ident,f'SELECT * FROM {quoted}{where_clause}{order} LIMIT 101 OFFSET {page*100}',_metadata=True)
    result['has_more']=len(result['rows'])>100;result['rows']=result['rows'][:100];result['page']=page;result['stable_order']=bool(keys)
    return result


def rename(uid,workspace,ident,name):
    if not isinstance(name,str) or not name.strip() or len(name)>100:raise ValueError('请输入连接名称（最多100字）')
    with _LOCK:
        item=_get(uid,workspace,ident);items=_load()
        for entry in items:
            if entry['id']==item['id']:entry['name']=name.strip()
        _save(items)
    return {'ok':True}


# --- Single-cell editing --------------------------------------------------------
# A cell edit changes one column of one row: one bound UPDATE, committed once and
# never retried. The same UPDATE is rendered with literals so the user sees what
# changed and can hand it to ops. Row identity comes from the grid; the server
# re-checks that it resolves to exactly one row that still exists.
_SQLITE_TEXT_TYPE=re.compile(r'^(?:TEXT|CHAR|CLOB|VARCHAR|NCHAR|NVARCHAR|BLOB\b(?!\s*\(\s*0\s*\)))',re.I)
_SQLITE_NUMERIC_TYPE=re.compile(r'INT|REAL|FLOA|DOUB|NUM|DEC|BOOL',re.I)
_MYSQL_TEXT_TYPE=re.compile(r'CHAR|TEXT|BLOB|ENUM|SET|JSON|BINARY|GEOMETRY')
_MYSQL_DATE_TYPE=re.compile(r'DATE|TIME|YEAR')
_MYSQL_INTEGER_TYPE=re.compile(r'^(?:TINYINT|SMALLINT|MEDIUMINT|INT(?:EGER)?\b|BIGINT|YEAR|BIT|BOOL)')
_MYSQL_NUMBER=re.compile(r'-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?')

def _literal(text):
    return "'"+text.replace("'","''")+"'"

def _quote_name(quote,name):
    return quote+name.replace(quote,quote*2)+quote

def _literal_value(kind,text,column_type):
    """Render a value as a SQL literal that keeps the column's stored type."""
    if text is None:return 'NULL'
    if kind=='sqlite':
        untyped=_SQLITE_TEXT_TYPE.match(column_type or '') or not _SQLITE_NUMERIC_TYPE.search(column_type or '')
        if untyped:return _literal(text)
        try:float(text)
        except ValueError:return _literal(text)
        return text
    if _MYSQL_DATE_TYPE.search(column_type):return _literal(text)
    if _MYSQL_INTEGER_TYPE.match(column_type) and re.fullmatch(r'-?\d+',text):return text
    if not _MYSQL_TEXT_TYPE.search(column_type) and _MYSQL_NUMBER.fullmatch(text):return text
    return _literal(text)

def _sqlite_reason(error):
    """Translate the SQLite errors a cell edit can hit into what the user must do."""
    text=str(error)
    if 'readonly database' in text or 'read-only' in text:return 'SQLite 文件或目录只读，数据库账号无法写入'
    if 'no such column' in text:return '字段不存在，请刷新表数据后重试'
    if 'no such table' in text:return '表不存在，请刷新后重试'
    if 'locked' in text or 'busy' in text:return '数据库正被其他程序写入，请稍后重试'
    if 'UNIQUE constraint failed' in text:return '该值与其他行重复，违反唯一约束'
    if 'NOT NULL constraint failed' in text:return '该字段不允许为空'
    if 'CHECK constraint failed' in text:return '该值未通过字段检查约束'
    return '请检查字段类型、约束和账号写权限'

def _columns(conn,kind,table):
    """Field name -> declared type, or raise when the table is not readable."""
    kind=_normalize_kind(kind)
    if kind=='sqlite':
        temporary=[row[0] for row in conn.execute("SELECT name FROM sqlite_temp_master WHERE type IN ('table','view') AND name=?",(table,))]
        if not temporary and not conn.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name=?",(table,)).fetchall():raise ValueError('表不存在或无权读取')
        return {row[1] or '':row[2] for row in conn.execute('PRAGMA '+(('temp.' if temporary else '')+'table_xinfo(')+_literal(table)+')')}
    if kind=='postgresql':
        with conn.cursor() as cursor:
            cursor.execute("SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=%s ORDER BY ordinal_position",(table,))
            types={row[0]:row[1] or '' for row in cursor.fetchall()}
        if not types:raise ValueError('表不存在或无权读取')
        return types
    with conn.cursor() as cursor:
        cursor.execute("SELECT COLUMN_NAME,COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION",(table,))
        types={row[0]:row[1] or '' for row in cursor.fetchall()}
    if not types:raise ValueError('表不存在或无权读取')
    return types

_BAD_DEFAULT=re.compile(r'^\s*(?:CURRENT_TIMESTAMP|CURRENT_TIMESTAMP\(\)|NOW\(\)|LOCALTIME|LOCALTIMESTAMP)\s*$',re.I)

def _check(uid,workspace,ident,table,column,key,value):
    """Validate a cell edit without writing; returns the statement and its literals."""
    for name,label in ((table,'表名称'),(column,'字段名称')):
        if not isinstance(name,str) or not name or len(name)>255:raise ValueError(label+'无效')
    if value is not None and not isinstance(value,str):raise ValueError('单元格内容无效')
    if value is not None and len(value)>200000:raise ValueError('内容过长，最多 200000 字符')
    if not isinstance(key,dict) or not key or len(key)>32:raise ValueError('缺少主键或唯一值，无法定位这一行')
    for name,raw in key.items():
        if not isinstance(name,str) or not name or len(name)>255:raise ValueError('定位字段无效')
        if raw is not None and not isinstance(raw,str):raise ValueError('定位字段值无效')
    item=_get(uid,workspace,ident);kind=item['kind']
    if kind=='sqlite' and Path(item['path']).resolve()==Path(db.DB_PATH.resolve()):raise ValueError('应用自身的数据库请在应用里修改，工作台不提供直接改表')
    conn=_connect(item,metadata=True)
    try:types=_columns(conn,kind,table)
    finally:conn.close()
    for name in (column,*key):
        if name not in types:raise ValueError('字段不存在或无权读取，请刷新表数据后重试')
    quote='"' if kind in ('sqlite','postgresql') else '`'
    table_sql=_quote_name(quote,table)
    if kind=='sqlite':
        # NULL keys become a literal "IS NULL": a bound NULL in "IS ?" is treated as
        # a one-shot flag by SQLite's statement planner and would only match once.
        where=' AND '.join(_quote_name(quote,name)+(' IS NULL' if raw is None else ' IS ?') for name,raw in key.items())
        statement=f'UPDATE {table_sql} SET {_quote_name(quote,column)} = ? WHERE {where}'
        parameters=[value]+[raw for raw in key.values() if raw is not None]
    else:
        statement=f'UPDATE {table_sql} SET {_quote_name(quote,column)} = %s WHERE '+' AND '.join(_quote_name(quote,name)+(' IS NULL' if raw is None else ' = %s') for name,raw in key.items())
        parameters=[value]+[raw for raw in key.values() if raw is not None]
    literal_where=' AND '.join(_quote_name(quote,name)+' IS NULL' if raw is None else _quote_name(quote,name)+' = '+_literal_value(kind,raw,types[name]) for name,raw in key.items())
    preview=f'UPDATE {table_sql} SET {_quote_name(quote,column)} = {_literal_value(kind,value,types[column])} WHERE {literal_where}'
    return {'item':item,'kind':kind,'statement':statement,'parameters':parameters,
            'sql':preview,'table':table,'column':column,'key':dict(key),'value':value}

def table_columns(uid,workspace,ident,table):
    """Field names of one table, for SQL console completion; one small query per table."""
    if not isinstance(table,str) or not table or len(table)>255:raise ValueError('表名称无效')
    kind=_normalize_kind(_get(uid,workspace,ident)['kind'])
    if kind=='sqlite':
        sql="SELECT name FROM pragma_table_xinfo(?)"
    elif kind=='postgresql':
        sql="SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=%s ORDER BY ordinal_position"
    else:
        sql="SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION"
    result=query(uid,workspace,ident,sql,_params=(table,),_metadata=True)
    return {'table':table,'columns':[row[0] for row in result['rows'] if row[0]]}

def edit_identity(uid,workspace,ident,table):
    """How the grid may identify a row for editing (primary key preferred)."""
    if not isinstance(table,str) or not table or len(table)>255:raise ValueError('表名称无效')
    item=_get(uid,workspace,ident);kind=_normalize_kind(item['kind'])
    if kind=='sqlite' and Path(item['path']).resolve()==Path(db.DB_PATH.resolve()):
        return {'editable':False,'primary':[],'unique':[],'reason':'应用自身的数据库请在应用里修改，工作台不提供直接改表'}
    conn=_connect(item,metadata=True)
    try:
        if kind=='sqlite':
            info=conn.execute('PRAGMA table_xinfo('+_literal(table)+')').fetchall()
            if not info:raise ValueError('表不存在或无权读取')
            primary=[row[1] for row in info if row[5] and row[6] in (0,1)]
            if primary:return {'editable':True,'primary':primary,'unique':[],'reason':''}
            # No integer rowid access here (views and WITHOUT ROWID tables): accept a unique index.
            unique=[]
            for row in conn.execute('PRAGMA index_list('+_literal(table)+')').fetchall():
                if not row[2]:continue
                parts=conn.execute('PRAGMA index_xinfo('+_literal(row[1])+')').fetchall()
                keys=[(part[2],part[4]) for part in sorted(parts,key=lambda part:part[0]) if part[5]]
                if keys and all(name not in (None,'rowid','_rowid_','oid') for name,_ in keys):unique.append([name for name,_ in keys])
            return {'editable':bool(unique),'primary':[],'unique':unique[:3],'reason':'' if unique else '没有主键，也没有可用于定位的唯一索引，无法安全地只改一行'}
        if kind=='postgresql':
            with conn.cursor() as cursor:
                cursor.execute("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=%s ORDER BY ordinal_position",(table,))
                if not cursor.fetchall():raise ValueError('表不存在或无权读取')
                cursor.execute("SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name=kcu.constraint_name AND tc.table_schema=kcu.table_schema WHERE tc.constraint_type='PRIMARY KEY' AND tc.table_schema=current_schema() AND tc.table_name=%s ORDER BY kcu.ordinal_position",(table,))
                primary=[row[0] for row in cursor.fetchall()]
            return {'editable':bool(primary),'primary':primary,'unique':[],'reason':'' if primary else '没有主键，无法安全地只改一行'}
        with conn.cursor() as cursor:
            cursor.execute("SELECT COLUMN_NAME,IS_NULLABLE,DATA_TYPE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION",(table,))
            columns=cursor.fetchall()
            if not columns:raise ValueError('表不存在或无权读取')
            nullable={row[0]:(row[1]=='YES') for row in columns}
            default={row[0]:row[3] or '' for row in columns}
            auto={row[0]:(re.search(r'auto_increment|generated',row[4] or '',re.I) is not None) for row in columns}
            cursor.execute("SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION",(table,))
            primary=[row[0] for row in cursor.fetchall()]
            cursor.execute("SELECT INDEX_NAME,COLUMN_NAME,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s AND NON_UNIQUE=0 AND INDEX_NAME<>'PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX",(table,))
            groups=[]
            for name,column,non_unique in cursor.fetchall():
                if groups and groups[-1][0]==name:groups[-1][1].append(column)
                else:groups.append([name,[column]])
    finally:conn.close()
    if primary:return {'editable':True,'primary':primary,'unique':[],'reason':''}
    unique=[]
    for _,keys in groups:
        if all(name in auto for name in keys) and not any(auto[name] for name in keys):
            if all(not nullable[name] and not _BAD_DEFAULT.match(default[name]) for name in keys):unique.append(keys)
    return {'editable':bool(unique),'primary':[],'unique':unique[:3],'reason':'' if unique else '没有主键，也没有可用于定位的非空唯一索引，无法安全地只改一行'}

def update_preview(uid,workspace,ident,table,column,key,value):
    """The exact UPDATE a manual edit would run, for review and for handing to ops."""
    plan=_check(uid,workspace,ident,table,column,key,value)
    return {'table':table,'column':column,'sql':plan['sql'],'old_value':plan['key'].get(column),'new_value':value}
