"""热路径原生化（Step 4）：高频 JSON 与字节下载不再过 LegacyShim。

为什么要有它
------------
第一层的 LegacyShim 把所有 /api/* 收进线程池 + 内存缓冲（BytesIO）：正确但
有两笔不必要的开销——

  * 字节下载（browser/shot、experiments download）先整文件读进内存再回写，
    大文件下载内存随文件大小线性上涨；
  * 高频轮询 JSON（sessions 列表 / config / turn）每次都要借一个线程池槽位。

本模块把「逻辑短、语义可精确复刻」的热端点改成原生路由：下载走 FileResponse
（从磁盘分块流式发送，不整读进内存），JSON 直接在事件循环组包（sqlite 快查，
无需线程池）。语义与 legacy 逐条对齐——鉴权（含 browser/shot 的 ?token= 例外）、
归属 404、错误信封、Cache-Control、Content-Disposition 全部同款，并由
tests/test_native_hotpath.py 对每条路由做 legacy diff（status + body 字节一致）。

messages 分页的组包逻辑在 services/conversation_view.messages_page——两条路径
共用一份实现；config 的载荷同理在 routes.base.config_view。这两个函数是唯一
真相源，本模块只做 HTTP 适配，不复制业务逻辑。

低频端点仍走 catch-all 的 LegacyShim（登记为技术债，第二层清理）。
"""

from __future__ import annotations

import json
import os
import urllib.parse

from fastapi import Request, Response
from fastapi.responses import FileResponse

import config
import db
from routes import busref
from routes.base import config_view
from services.conversation_view import messages_page

# 与 legacy HandlerBase._json 字节级一致的 JSON 响应（ensure_ascii=False、
# charset=utf-8；Content-Length 由 Starlette 按 content 长度自动补）。
def _json_bytes(obj, status: int = 200) -> Response:
    return Response(content=json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                    status_code=status,
                    media_type="application/json; charset=utf-8")


_UNAUTHORIZED = {"error": "未登录或登录已失效", "code": "unauthorized"}
_NOT_OWNER = {"error": "任务不存在或不属于当前用户"}


def _auth_user(request: Request) -> dict | None:
    """与 HandlerBase._auth_user 同款：只认 Authorization: Bearer <token>。"""
    header = request.headers.get("authorization", "")
    if not header.startswith("Bearer "):
        return None
    return db.user_for_token(header[7:].strip())


def _require_user(request: Request, *, allow_query_token: bool = False):
    """返回 (user, error_response)。error 非 None 时调用方直接返回它。

    allow_query_token 仅限 browser/shot 与 workspace/image（窄口子：<img>
    带不了自定义请求头，token 只好出现在 URL 里；其余端点不开这个暴露面）。
    """
    user = _auth_user(request)
    if user is None and allow_query_token:
        tok = (_query(request).get("token") or [""])[0]
        if tok:
            user = db.user_for_token(tok)
    if user is None:
        return None, _json_bytes(_UNAUTHORIZED, 401)
    return user, None


def _query(request: Request) -> dict:
    return urllib.parse.parse_qs(request.url.query)


def _owned_sid(request: Request, sid: str):
    """返回 (user, error_response)：归属不符与 legacy 同款 404 信封。"""
    user, err = _require_user(request)
    if err is not None:
        return None, err
    if not sid or db.session_owner(sid) != user["id"]:
        return None, _json_bytes(_NOT_OWNER, 404)
    return user, None


def install_native_routes(app) -> None:
    """在 catch-all（/api/{path:path}）之前注册原生热路径。顺序敏感：
    FastAPI 按注册顺序匹配，先注册者胜出。"""

    # ---- 高频 JSON -------------------------------------------------------

    @app.get("/api/sessions")
    async def sessions_list(request: Request):
        user, err = _require_user(request)
        if err is not None:
            return err
        archived = (_query(request).get("archived") or ["0"])[0]
        rows = db.list_sessions(user["id"], archived=int(archived == "1"))
        for r in rows:  # state 是内存态，db 层不掺和，在这里现算后随列表带回
            r["state"] = busref._session_state(r["id"])
        # 预览行：每会话最后一条消息的一句话摘要（一条 SQL 批量取，不逐会话查）
        previews = db.last_message_previews([r["id"] for r in rows])
        for r in rows:
            r["preview"] = previews.get(r["id"], "")
        return _json_bytes(rows)

    @app.get("/api/config")
    async def config_endpoint(request: Request):
        user, err = _require_user(request)
        if err is not None:
            return err
        # 带 session_id = 该任务用的模型；不属于当前用户 → 按全局默认处理
        # （与 HandlerBase._query_sid 同款窄化，读接口不泄露会话存在性）
        sid = (_query(request).get("session_id") or [""])[0]
        if sid and db.session_owner(sid) != user["id"]:
            sid = ""
        return _json_bytes(config_view(sid or None))

    @app.get("/api/sessions/{sid}/turn")
    async def turn_snapshot(sid: str, request: Request):
        user, err = _owned_sid(request, sid)
        if err is not None:
            return err
        # 进行中回合的完整现场：前端切回/刷新后先拿它一次画全，再接流。
        return _json_bytes(busref._turn_snapshot(sid))

    @app.get("/api/sessions/{sid}/messages")
    async def session_messages(sid: str, request: Request):
        user, err = _owned_sid(request, sid)
        if err is not None:
            return err
        status, payload = messages_page(sid, _query(request),
                                        session_state_fn=busref._session_state,
                                        buses=busref._buses)
        return _json_bytes(payload, status)

    # ---- 会话内文本读取（artifact / docs / attachments）------------------

    @app.get("/api/sessions/{sid}/artifact")
    async def session_artifact(sid: str, request: Request):
        user, err = _owned_sid(request, sid)
        if err is not None:
            return err
        # 路径校验双保险与 legacy 同款：前缀必须是本任务 id，db.read_artifact
        # 再做 realpath 白名单（防 ../、绝对路径、非 .json）
        rel = (_query(request).get("path") or [""])[0]
        if not rel or not rel.startswith(f"{sid}/"):
            return _json_bytes({"error": "非法的归档路径"}, 400)
        try:
            msg = db.read_artifact(rel)
        except ValueError as e:
            return _json_bytes({"error": str(e)}, 400)
        except (OSError, json.JSONDecodeError):
            return _json_bytes({"error": "归档文件缺失或损坏"}, 404)
        return _json_bytes({"message": msg})

    @app.get("/api/sessions/{sid}/docs")
    async def session_docs(sid: str, request: Request):
        user, err = _owned_sid(request, sid)
        if err is not None:
            return err
        name = (_query(request).get("name") or [""])[0]
        if not name:
            return _json_bytes({"docs": db.list_docs(sid)})
        try:
            content = db.read_doc(sid, name)
        except ValueError as e:
            return _json_bytes({"error": str(e)}, 400)
        except (OSError, FileNotFoundError):
            return _json_bytes({"error": "文档不存在"}, 404)
        return _json_bytes({"name": name, "content": content})

    @app.get("/api/sessions/{sid}/attachments")
    async def session_attachments(sid: str, request: Request):
        user, err = _owned_sid(request, sid)
        if err is not None:
            return err
        qs = _query(request)
        folder = (qs.get("folder") or [""])[0]
        if folder:
            rel_file = (qs.get("file") or [""])[0]
            try:
                info = db.browse_session_folder(sid, folder, rel_file=rel_file)
            except ValueError as e:
                return _json_bytes({"error": str(e)}, 400)
            except FileNotFoundError as e:
                return _json_bytes({"error": str(e)}, 404)
            except OSError as e:
                return _json_bytes({"error": f"文件夹读取失败：{e}"}, 500)
            return _json_bytes(info)
        name = (qs.get("name") or [""])[0]
        if not name:
            items = db.list_attachments(sid) + db.list_session_folder_attachments(sid)
            return _json_bytes({"attachments": items,
                                "total_bytes": sum(it.get("bytes", 0) for it in items)})
        try:
            offset = max(0, int((qs.get("offset") or ["0"])[0]))
            limit = min(5000, max(1, int((qs.get("limit") or ["2000"])[0])))
        except ValueError:
            return _json_bytes({"error": "offset/limit 须为整数"}, 400)
        try:
            info = db.read_attachment_text(sid, name, offset=offset, limit=limit)
        except ValueError as e:
            return _json_bytes({"error": str(e)}, 400)
        except FileNotFoundError:
            return _json_bytes({"error": "附件不存在"}, 404)
        except OSError as e:
            return _json_bytes({"error": f"附件读取失败：{e}"}, 500)
        # 归档 / 二进制：只回描述，不回内容（与 legacy 同款）
        return _json_bytes(info)

    # ---- 字节下载（FileResponse 流式，不整读进内存）----------------------

    @app.get("/api/sessions/{sid}/browser/shot")
    async def browser_shot(sid: str, request: Request):
        # <img> 标签带不了请求头：与 legacy 同款开 ?token= 查询参数鉴权口子
        # （legacy._require_auth 只对 /events 与 /browser/shot 两个路径放行）
        user, err = _require_user(request, allow_query_token=True)
        if err is not None:
            return err
        if not sid or db.session_owner(sid) != user["id"]:
            return _json_bytes(_NOT_OWNER, 404)
        qs = _query(request)
        n = (qs.get("n") or [""])[0]
        root = config.DATA_DIR / "browser-shots" / sid
        if n.isdigit():
            target = root / f"shot-{int(n):04d}.png"
        else:
            shots = sorted(root.glob("shot-*.png")) if root.is_dir() else []
            target = shots[-1] if shots else None
        if not target or not target.is_file():
            return _json_bytes({"error": "截图不存在"}, 404)
        return FileResponse(target, media_type="image/png",
                            headers={"Cache-Control": "no-store"})

    # 回答里 markdown 图片（![](shots/xxx.png)）指向会话工作区内的文件：
    # 浏览器拿不到工作区相对路径，这里按会话工作区根解析并流式回字节。
    # 只放行图片扩展名（模型输出的 markdown 不可信，不能变成任意文件读取口子），
    # 路径 realpath 必须落在本会话工作区内（防 ../ 与符号链接逃逸）。
    _WS_IMAGE_TYPES = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
        ".ico": "image/x-icon", ".avif": "image/avif",
    }

    @app.get("/api/sessions/{sid}/workspace/image")
    async def session_workspace_image(sid: str, request: Request):
        # <img> 标签带不了请求头：与 browser/shot 同款开 ?token= 查询参数鉴权口子
        user, err = _require_user(request, allow_query_token=True)
        if err is not None:
            return err
        if not sid or db.session_owner(sid) != user["id"]:
            return _json_bytes(_NOT_OWNER, 404)
        rel = (_query(request).get("path") or [""])[0].strip()
        if not rel or "\x00" in rel:
            return _json_bytes({"error": "缺少图片路径"}, 400)
        ws = db.get_session_workspace(sid)
        if not ws:
            return _json_bytes({"error": "会话没有关联工作区"}, 404)
        root = os.path.realpath(ws)
        target = os.path.realpath(rel if os.path.isabs(rel) else os.path.join(root, rel))
        if target != root and not target.startswith(root + os.sep):
            return _json_bytes({"error": "非法的图片路径"}, 400)
        media = _WS_IMAGE_TYPES.get(os.path.splitext(target)[1].lower())
        if not media:
            return _json_bytes({"error": "仅支持图片文件"}, 400)
        if not os.path.isfile(target):
            return _json_bytes({"error": "图片不存在"}, 404)
        return FileResponse(target, media_type=media,
                            headers={"Cache-Control": "no-store",
                                     "X-Content-Type-Options": "nosniff"})

    @app.get("/api/experiments/{rid}/download")
    async def experiment_download(rid: str, request: Request):
        user, err = _require_user(request)
        if err is not None:
            return err
        from experiments.web import WebError, manager
        artifact = (_query(request).get("id") or [""])[0]
        try:
            target = manager.artifact(rid, user["id"], artifact)
        except WebError as e:
            return _json_bytes({"error": str(e)}, e.status)
        except (UnicodeDecodeError, OSError):
            return _json_bytes({"error": "实验记录不可读或已损坏"}, 422)
        return FileResponse(
            target,
            media_type="application/octet-stream",
            headers={
                "X-Content-Type-Options": "nosniff",
                "Content-Disposition":
                    "attachment; filename*=UTF-8''" + urllib.parse.quote(target.name),
            },
        )

    from routes.evolution import install_evolution_routes
    from services.evolution_planner import start_background_scheduler
    install_evolution_routes(app, _require_user, _owned_sid)
    start_background_scheduler()
