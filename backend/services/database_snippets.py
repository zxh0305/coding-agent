"""Durable SQL snippets, scoped to the same application user and project."""
import json,os,time,uuid
from pathlib import Path
from services.databases import _LOCK
import db

def _path():return db.DB_PATH.parent/'database-snippets.json'
def _read():return json.loads(_path().read_text()) if _path().exists() else []
def _scope(uid,workspace):return uid,str(Path(workspace).resolve())
def list_snippets(uid,workspace,connection=None):
    uid,workspace=_scope(uid,workspace)
    scopes={workspace}
    if connection:
        _migrate(uid,workspace,connection)
        scopes={'connection:'+connection,'global'}
    with _LOCK:
        items=[dict(x,scope='global' if x.get('workspace')=='global' else 'current')
               for x in _read()
               if x['owner']==uid and x['workspace'] in scopes and x.get('name')]
        return sorted(items,key=lambda x:x['updated'],reverse=True)
def save(uid,workspace,body,connection=None):
    uid,workspace=_scope(uid,workspace)
    req_scope=str(body.get('scope') or '').strip().lower()
    if req_scope=='global':
        target_ws='global'
    elif connection:
        target_ws='connection:'+connection
    else:
        target_ws=workspace
    name=body.get('name');sql=body.get('sql')
    tag=str(body.get('tag') or '').strip()[:40]
    if not isinstance(name,str) or not name.strip() or len(name)>100:raise ValueError('请输入名称（最多100字）')
    if not isinstance(sql,str) or not sql.strip() or len(sql)>32000:raise ValueError('请输入 SQL（最多32000字符）')
    with _LOCK:
        items=_read();ident=body.get('snippet_id')
        allowed_ws={target_ws}
        if connection:allowed_ws|={'connection:'+connection,'global'}
        if ident and not any(x['id']==ident and x['owner']==uid and x['workspace'] in allowed_ws for x in items):raise ValueError('常用 SQL 不存在或不属于当前项目')
        ident=ident or uuid.uuid4().hex
        item={'id':ident,'owner':uid,'workspace':target_ws,'name':name.strip(),'tag':tag,'sql':sql,'updated':time.time()}
        items=[x for x in items if x['id']!=ident];items.append(item);_write(items)
    return ident
def remove(uid,workspace,ident,connection=None):
    uid,workspace=_scope(uid,workspace)
    scopes={'connection:'+connection,'global'} if connection else {workspace}
    with _LOCK:_write([x for x in _read() if not(x['id']==ident and x['owner']==uid and x['workspace'] in scopes)])
def _write(items):
    path=_path();path.parent.mkdir(parents=True,exist_ok=True);temp=path.with_suffix('.tmp')
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as out:json.dump(items,out,ensure_ascii=False)
    os.replace(temp,path);os.chmod(path,0o600)


def _migrate(uid,workspace,connection):
    # Retain legacy SQL and copy it once to each connection in the old project.
    scope='connection:'+connection
    with _LOCK:
        items=_read();marker='migration:'+connection
        if any(x['owner']==uid and x['workspace']==marker for x in items):return
        items.extend([dict(x,id=uuid.uuid4().hex,workspace=scope) for x in items if x['owner']==uid and x['workspace']==workspace])
        items.append(dict(id=uuid.uuid4().hex,owner=uid,workspace=marker,name='',sql='',updated=time.time()))
        _write(items)
