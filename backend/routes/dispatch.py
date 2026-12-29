"""三条路由分发链（do_GET / do_POST / do_DELETE）
=============================================

从原 app.py 的 Handler 类逐字搬移：分发顺序、正则、404 语义一字未改——URL 契约
与测试都依赖它。

通过模块属性（见 app.install_service_hooks）引用装配层与业务服务，避免
routes → app 的反向 import：

  GET  /api/sessions,...        → sessions mixin 的 _handle_session_events 等
  POST /api/sessions,...        → sessions / chat / models / workspace mixin
  DELETE /api/sessions,...      → sessions mixin 的 _delete_session_cleanup
"""

import json
import re
import urllib.parse

import db
import diagnostics
import stability_metrics
from routes.base import _BodyTooLarge, body_too_large_payload
from services.workspace import project_directory
from code_tools import DEFAULT_WORKSPACE
from services.messages import MAX_BODY_BYTES
from services.model_resolve import _active_window, _mask, _resolve_active

from routes import busref

# log 是 busref 的模块常量（不经注入），import 期取值安全；
# 注入点（_session_state 等）一律在调用点写 busref.<名>，不可在此处取别名。
log = busref.log


class DispatchMixin:
    """do_GET / do_POST / do_DELETE 三条分发链。"""

    def _method_not_allowed(self, method: str):
        """未实现的 HTTP 方法（PUT/PATCH/HEAD…）统一回 JSON 405。

        不覆写的话会落进 SimpleHTTPRequestHandler 的默认实现：回 501 + **HTML**
        错误页。本项目所有接口都是 JSON 契约，前端按 `res.json().error` 取文案，
        拿到 HTML 时解析抛错、只能显示一个笼统的"请求失败"，真实原因（方法不对）
        反而丢了。405（方法不允许）也比 501（未实现）更准确——没实现的是这个
        方法，不是这个服务。
        """
        log.info("不支持的 HTTP 方法 %s %s", method, self.path)
        self._json({"error": f"该接口不支持 {method} 方法", "code": "method_not_allowed"}, 405)

    # 未实现的方法显式接管，避免落回 SimpleHTTPRequestHandler 的 HTML 501
    do_PUT = lambda self: self._method_not_allowed("PUT")          # noqa: E731
    do_PATCH = lambda self: self._method_not_allowed("PATCH")      # noqa: E731
    do_HEAD = lambda self: self._method_not_allowed("HEAD")        # noqa: E731
    do_OPTIONS = lambda self: self._method_not_allowed("OPTIONS")  # noqa: E731

    def do_GET(self):
        # 与 do_POST 同款兜底：GET 链路任何接口异常原先会一路抛到 socketserver
        # ——socket 被直接关掉、不回任何 HTTP 响应，前端 fetch 只能报"无法连接
        # 后端服务"，把代码 bug 伪装成服务没启动。这里统一转成 500 JSON。
        # 95a0572 曾经在此真实翻车：历史接口的 property 误加括号调用，前端只见
        # "连不上后端"，真实堆栈只在进程日志里。
        try:
            self._do_get()
        except Exception:
            log.exception("接口处理出错")  # 完整堆栈进 agent.log
            try:
                self._json({"error": "服务器内部错误，详情见 backend 日志"}, 500)
            except Exception:
                pass  # SSE 等已开始写响应的接口报不了 500，只能断开（与原行为一致）

    def _do_get(self):
        if not self._require_auth():
            return
        path = urllib.parse.urlparse(self.path).path  # 剥掉 ?query 后的纯路径
        if path == "/api/databases":
            return self._handle_databases()
        if path == "/api/skills":
            return self._handle_skills()
        if re.fullmatch(r"/api/sessions/[^/]+/queue", path):
            return self._handle_session_queue(path.split("/")[3])
        if re.fullmatch(r"/api/sessions/[^/]+/browser", path):
            return self._handle_browser_control(path.split("/")[3])
        if re.fullmatch(r"/api/sessions/[^/]+/inputs", path):
            return self._handle_turn_inputs(path.split("/")[3])
        if path == "/api/experiments" or path.startswith("/api/experiments/"):
            return self._handle_experiments(path, "GET")
        if re.fullmatch(r"/api/sessions/[^/]+/checks(?:/[^/]+/output)?", path):
            parts = path.split("/")
            return self._handle_session_checks(parts[3], parts[5] if len(parts) > 5 else None)
        if path == "/api/auth/me":
            user = self._auth_user()   # auth 路径不走 _require_auth，这里自己解析
            if user is None:
                return self._json({"error": "未登录"}, 401)
            self._json({"username": user["username"]})
        elif path == "/api/config":
            # 带 session_id = 该任务用的模型；不带 = 全局默认（新任务将用的）
            self._json(self._config_view(self._query_sid()))
        elif path == "/api/models":
            sid = self._query_sid()
            models = []
            for p in db.list_providers():
                if not p["enabled"]:
                    continue
                for m in p["models"]:
                    if m["enabled"]:
                        models.append({"provider_id": p["id"], "provider_name": p["name"],
                                       "model": m["name"], "context_window": m["context_window"]})
            prov, active_model = _resolve_active(sid)
            self._json({"models": models, "active": active_model,
                        "active_provider": prov["id"]})
        elif path == "/api/usage/summary":
            # 模型用量汇总（管理模型弹窗的"用量"页）。days 支持 today / 正整数 / 0(全部)，支持 bucket 过滤单时段。
            q = self._query()
            raw_d = q.get("days", ["7"])[0]
            days = "today" if raw_d == "today" else (int(raw_d) if str(raw_d).isdigit() and int(raw_d) > 0 else None)
            self._json(db.usage_summary(days, q.get("bucket", [""])[0]))
        elif path == "/api/usage/kinds":
            # 模型用量按来源（kind）拆解：主对话 / 子代理 / 自进化 / 意图守卫 / 数据库AI / 中断回合等。
            q = self._query()
            raw_d = q.get("days", ["7"])[0]
            days = "today" if raw_d == "today" else (int(raw_d) if str(raw_d).isdigit() and int(raw_d) > 0 else None)
            self._json(db.usage_by_kind(days, q.get("provider_id", [""])[0], q.get("bucket", [""])[0]))
        elif path == "/api/usage/timeseries":
            # 模型用量趋势分桶（按小时/按天/按月）。
            q = self._query()
            raw_d = q.get("days", ["7"])[0]
            days = "today" if raw_d == "today" else (int(raw_d) if str(raw_d).isdigit() and int(raw_d) > 0 else None)
            self._json(db.usage_timeseries(days, q.get("provider_id", [""])[0]))
        elif path == "/api/stability":
            # 稳定性指标（回合成功率/首响/耗时/工具占比）。数据源是
            # diagnostics 的 rollup（每回合一行，含失败与停止的回合），
            # 与 /api/usage/* 的 message_usage 口径不同：那张表只有成功回合。
            q = self._query()
            days = q.get("days", ["7"])[0]
            days = int(days) if str(days).isdigit() and int(days) > 0 else None
            self._json(stability_metrics.aggregate(diagnostics.read_rollup(days)))
        elif path == "/api/usage/sessions":
            # 用量下钻：某供应商/模型分别花在哪些会话上（用量页模型行展开）。
            q = self._query()
            raw_d = q.get("days", ["7"])[0]
            days = "today" if raw_d == "today" else (int(raw_d) if str(raw_d).isdigit() and int(raw_d) > 0 else None)
            self._json(db.usage_session_rows(days, q.get("provider_id", [""])[0],
                                             q.get("model", [""])[0]))
        elif self.path == "/api/providers":
            provs = []
            for p in db.list_providers():
                provs.append({**p, "api_key": None, "api_key_masked": _mask(p["api_key"])})
            self._json(provs)
        elif path == "/api/project-context":
            self._handle_project_context()
        elif path == "/api/submissions":
            nonce = (self._query().get("nonce") or [""])[0]
            self._json(db.submission_status(self.user["id"], nonce))
        elif self.path.startswith("/api/workspace"):
            # 带当前任务 id 时返回该任务的绑定目录；不带 = 用户默认（仅展示用）。
            # custom = 该会话是否已绑定项目（新任务未选目录时为 false：前端
            # 显示"选择项目"，发送前强制先选）。
            sid = (self._query().get("session_id") or [""])[0]
            if sid and db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            if sid:
                ws = project_directory(self.user["id"], sid)
                return self._json({"path": str(ws or ""), "custom": bool(ws),
                                   "execution_path": str(ws or DEFAULT_WORKSPACE.resolve())})
            else:
                ws = db.get_setting(f"default_workspace:{self.user['id']}")
                custom = bool(ws)
            self._json({"path": str(ws) if ws else "", "custom": custom})
        elif path == "/api/fs/list":
            # 右侧栏「文件」：列目录（含文件）；工作区与会话工具同源解析
            self._handle_fs_list()
        elif path == "/api/fs/read":
            self._handle_fs_read()
        elif self.path.startswith("/api/fs/dirs"):
            self._handle_fs_dirs()
        elif path == "/api/fs/resolve_folder":
            # 拖拽文件夹的名字 → 本机路径候选（前端只拿到名字，浏览器不给路径）
            self._handle_fs_resolve_folder()
        elif path == "/api/git/working":
            # 右侧栏「审查」：工作区未提交改动（只读）
            self._handle_git_working()
        elif path == "/api/git/file_diff":
            self._handle_git_file_diff()
        elif self.path.startswith("/api/git/"):
            # Git 浮窗的三个只读接口：log（列表）/ show（单条 diff）/ summary
            self._handle_git(path)
        elif self.path == "/api/tools":
            from tools import TOOL_SCHEMAS
            self._json({"tools": [
                {"name": t["function"]["name"],
                 "description": t["function"]["description"],
                 "parameters": t["function"]["parameters"]}
                for t in TOOL_SCHEMAS
            ]})
        elif self.path.split("?")[0] == "/api/sessions":
            # 注意 self.path 含查询串，必须先剥掉再比较，否则 ?archived=1 会 404
            archived = (self._query().get("archived") or ["0"])[0]
            rows = db.list_sessions(self.user["id"], archived=int(archived == "1"))
            for r in rows:  # state 是内存态，db 层不掺和，在这里现算后随列表带回
                r["state"] = busref._session_state(r["id"])
            # 预览行：每会话最后一条消息的一句话摘要（一条 SQL 批量取，不逐会话查）
            previews = db.last_message_previews([r["id"] for r in rows])
            for r in rows:
                r["preview"] = previews.get(r["id"], "")
            self._json(rows)
        elif re.fullmatch(r"/api/sessions/[^/]+/perm_mode", path):
            # 会话的权限模式（前端输入框下拉）：闸门 mode_loader 每次判定现读
            sid = path.split("/")[3]
            if db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            self._handle_perm_mode(sid)
        elif path.startswith("/api/sessions/"):  # /api/sessions/<id>/messages|artifact
            parts = [p for p in path.split("/") if p]  # ["api","sessions",<id>,<子资源>]
            sid = parts[2] if len(parts) > 2 else ""
            if not sid or db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            sub = parts[3] if len(parts) > 3 else ""
            if sub == "artifact":
                return self._handle_session_artifact(sid)
            if sub == "events":
                return self._handle_session_events(sid)
            if sub == "turn":
                # 进行中回合的完整现场：前端切回/刷新后先拿它一次画全，再接流。
                # 不在跑时状态来自库里的 session_turns（done/error/interrupted）。
                return self._json(busref._turn_snapshot(sid))
            if sub == "docs":
                return self._handle_session_docs(sid)
            if sub == "attachments":
                return self._handle_session_attachments(sid)
            if sub == "browser" and len(parts) > 4 and parts[4] == "shot":
                return self._handle_browser_shot(sid)
            if sub == "todos":
                # 任务清单：todo_write 落库后的最新一份（空数组 = 已清空）
                return self._json({"todos": db.get_todos(sid)})
            return self._handle_session_messages(sid)
        elif path == "/api/cli/engines":
            from services import cli_engines
            force = (self._query().get("refresh") or [""])[0] in ("1", "true")
            return self._json({"engines": cli_engines.probe_engines(force=force)})
        elif path == "/api/memory":
            # 记忆（两层）：?layer=personal|project&session_id=&name=
            return self._handle_memory_list()
        elif self.path.startswith("/api/context"):
            sid = (self._query().get("session_id") or [""])[0]
            if sid and db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            stat = busref._ctx.get(sid, {})
            # tokens = 最近一次真实请求的 prompt_tokens（=模型当前上下文大小）。
            # 旧字段 prompt_tokens 是本回合多轮请求的累加值，会把重发的历史
            # 重复计数，只留给兼容；徽章口径用新的 context_tokens。
            # 内存无值（服务重启后）时回查 message_usage 最新记录兜底——
            # 落库的是每条 assistant 消息当时的 stats_json。
            tokens = stat.get("context_tokens")
            if tokens is None:
                tokens = db.latest_context_tokens(sid)
            self._json({
                "tokens": tokens or 0,
                "window": _active_window(sid),  # 分母按该任务的模型算（各会话窗口可以不同）
                "breakdown": stat.get("context"),
                "cache_hit_rate": stat.get("cache_hit_rate"),
            })
        elif self.path.startswith("/api/"):
            self._json({"error": "未知接口"}, 404)
        else:
            super().do_GET()  # 其余路径一律当静态文件

    def do_POST(self):
        try:
            if self.path.startswith("/api/auth/"):
                return self._handle_auth(self.path.rsplit("/", 1)[-1])
            if not self._require_auth():
                return
            path = urllib.parse.urlparse(self.path).path  # 剥掉 ?query 再匹配
            if path == "/api/project-context":
                return self._handle_project_context()
            if path == "/api/skills":
                return self._handle_skills()
            if path == "/api/experiments" or path.startswith("/api/experiments/"):
                return self._handle_experiments(path, "POST")
            if path == "/api/cli/engines/install":
                from services import cli_engines
                eid = str(self._body().get("engine_id") or "").strip()
                res = cli_engines.install_engine(eid)
                return self._json(res, 200 if res.get("ok") else 400)
            if path == "/api/databases":
                self._handle_databases()
            elif path == "/api/chat/stop":
                self._handle_chat_stop()
            elif path == "/api/sessions":
                # 新任务的第一次发送：创建任务 + 入队（老任务每次都带 id 走下面）
                self._handle_session_submit(None)
            elif re.fullmatch(r"/api/sessions/[^/]+/queue", path):
                self._handle_session_queue(path.split("/")[3])
            elif re.fullmatch(r"/api/sessions/[^/]+/browser", path):
                self._handle_browser_control(path.split("/")[3])
            elif re.fullmatch(r"/api/sessions/[^/]+/inputs", path):
                self._handle_turn_inputs(path.split("/")[3])
            elif re.fullmatch(r"/api/sessions/[^/]+/messages", path):
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_session_submit(sid)
            elif re.fullmatch(r"/api/sessions/[^/]+/attachments/(begin|chunk|commit|abort)", path):
                # 大附件分块上传（begin/chunk/commit/abort）：三段式事务，见 db.staging_*
                parts = path.split("/")
                sid, action = parts[3], parts[5]
                if not sid or db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                {
                    "begin": self._handle_attach_upload_begin,
                    "chunk": self._handle_attach_upload_chunk,
                    "commit": self._handle_attach_upload_commit,
                    "abort": self._handle_attach_upload_abort,
                }[action](sid)
            elif re.fullmatch(r"/api/sessions/[^/]+/permission/[^/]+", path):
                # 权限确认的决定回令：/api/sessions/<sid>/permission/<pid>
                parts = path.split("/")
                sid, pid = parts[3], parts[5]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_permission(sid, pid)
            elif re.fullmatch(r"/api/sessions/[^/]+/truncate", path):
                # 回退编辑：删除某条用户消息及其后的全部消息
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_truncate(sid)
            elif re.fullmatch(r"/api/sessions/[^/]+/compact", path):
                # /compact 斜杠命令：手动触发上下文压缩
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_compact(sid)
            elif path == "/api/active-model":
                self._handle_active_model()
            elif self.path == "/api/providers/save":
                self._handle_provider_save()
            elif self.path == "/api/providers/delete":
                self._handle_provider_delete()
            elif self.path == "/api/providers/models/save":
                self._handle_model_save()
            elif self.path == "/api/providers/models/delete":
                self._handle_model_delete()
            elif self.path == "/api/providers/test":
                self._handle_provider_test()
            elif re.fullmatch(r"/api/sessions/[^/]+/rename", path):
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_session_rename(sid)
            elif re.fullmatch(r"/api/sessions/[^/]+/perm_mode", path):
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_perm_mode(sid)
            elif re.fullmatch(r"/api/sessions/[^/]+/archive", path):
                # 归档：从任务栏消失，进归档区。运行中的任务也允许归档（回合在
                # 后台继续跑完，事件流照常推送，只是列表里看不见了）。
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                db.archive_session(sid, 1)
                log.info("归档会话 %s", sid)
                self._json({"ok": True, "sid": sid, "archived": 1})
            elif re.fullmatch(r"/api/sessions/[^/]+/unarchive", path):
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                db.archive_session(sid, 0)
                log.info("取消归档会话 %s", sid)
                self._json({"ok": True, "sid": sid, "archived": 0})
            elif path == "/api/sessions/unarchive":
                # 批量恢复（归档区勾选多行后一键恢复）。逐个校验归属：不属于
                # 当前用户的 id 跳过而不是整体 404——批量操作里混进一个坏 id
                # 不该让其余正常项全部失败。归档区里能被勾选的自然都是归档态，
                # archive_session(0) 本身幂等，不必再逐个查 archived。
                ids = self._body().get("ids")
                if not isinstance(ids, list) or not ids \
                        or not all(isinstance(i, str) and i for i in ids) or len(ids) > 100:
                    return self._json({"error": "ids 须为非空字符串数组（≤100）"}, 400)
                restored, skipped = 0, 0
                for sid in ids:
                    if db.session_owner(sid) != self.user["id"]:
                        skipped += 1
                        continue
                    db.archive_session(sid, 0)
                    restored += 1
                log.info("批量取消归档 %d 个会话（跳过 %d）", restored, skipped)
                self._json({"ok": True, "restored": restored, "skipped": skipped})
            elif re.fullmatch(r"/api/sessions/[^/]+/seen", path):
                # 标记该会话的绿/红点已读（清掉未读徽标）
                sid = path.split("/")[3]
                if db.session_owner(sid) != self.user["id"]:
                    return self._json({"error": "任务不存在或不属于当前用户"}, 404)
                self._handle_session_seen(sid)
            elif self.path == "/api/workspace":
                self._handle_workspace_set()
            elif self.path == "/api/memory":
                self._handle_memory_save()
            elif self.path == "/api/memory/move":
                self._handle_memory_move()
            elif self.path == "/api/git/checkout":
                self._handle_git_checkout()
            elif path == "/api/terminal":
                # 右侧栏「终端」：用户自己的命令，不经 Agent 权限闸门（见 routes/sidepane.py）
                self._handle_terminal()
            else:
                self._json({"error": "未知接口"}, 404)
        except _BodyTooLarge as e:
            # 体积问题要单独出口：混进下面的 400 会让文案变成"字段缺失"，
            # 用户传了大附件却被告知输入为空（真实踩过）。
            # 文案见 routes.base.body_too_large_payload（与 FastAPI 中间件共用
            # 一份，避免两处文案漂移）。
            self._json(body_too_large_payload(e.length), 413)
        except json.JSONDecodeError as e:
            self._json({"error": f"请求体不是合法 JSON：{e}"}, 400)
        except ValueError as e:
            self._json({"error": str(e)}, 400)
        except SystemExit as e:
            self._json({"error": str(e).strip() or "配置缺失"}, 400)
        except Exception:
            log.exception("接口处理出错")  # 完整堆栈进 agent.log
            self._json({"error": "服务器内部错误，详情见 backend 日志"}, 500)

    def do_DELETE(self):
        if not self._require_auth():
            return
        try:
            self._do_delete()
        except _BodyTooLarge as e:
            self._json({"error": f"请求体过大（{e.length} 字节，上限 "
                                 f"{MAX_BODY_BYTES} 字节）", "code": "body_too_large"}, 413)
        except json.JSONDecodeError as e:
            self._json({"error": f"请求体不是合法 JSON：{e}"}, 400)
        except ValueError as e:
            self._json({"error": str(e)}, 400)
        except Exception:
            log.exception("删除接口处理出错")
            self._json({"error": "服务器内部错误，详情见 backend 日志"}, 500)

    def _do_delete(self):
        # /api/sessions/<sid>/attachments?name=xxx / docs?name=xxx：单文件删除
        # （附件浮窗与文档面板的 🗑 按钮）。归属校验与 GET 同一套。
        m = re.fullmatch(r"/api/sessions/([^/]+)/(attachments|docs)",
                         urllib.parse.urlparse(self.path).path)
        if m:
            sid, kind = m.group(1), m.group(2)
            if db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            name = (self._query().get("name") or [""])[0]
            if not name:
                return self._json({"error": "缺少 name 参数"}, 400)
            try:
                if kind == "attachments":
                    db.delete_attachment(sid, name)
                else:
                    db.delete_doc(sid, name)
            except ValueError as e:
                return self._json({"error": str(e)}, 400)
            except FileNotFoundError:
                pass  # 幂等：已不存在视为删除成功
            return self._json({"ok": True})
        # 记忆：删除一条（?layer=personal|project&session_id= 指定层）
        if urllib.parse.urlparse(self.path).path == "/api/skills":
            return self._handle_skills()
        m = re.fullmatch(r"/api/memory/([^/]+)",
                         urllib.parse.urlparse(self.path).path)
        if m:
            return self._handle_memory_delete(m.group(1))
        if urllib.parse.urlparse(self.path).path == "/api/sessions":  # self.path 带 ?query，须剥掉再比较
            # 两种形态：?session_id=xxx 单删（原有入口，归档区行内 🗑）；
            # body {"ids": [...]} 批量删（归档区勾选后的批量删除按钮）。
            # 批量走同一套收摊逻辑，逐个校验归属与归档态——单个坏 id 跳过
            # 计数，不让其余正常项整体失败。
            ids = self._body().get("ids") if self.headers.get("Content-Length") else None
            if isinstance(ids, list):
                if not ids or not all(isinstance(i, str) and i for i in ids) or len(ids) > 100:
                    return self._json({"error": "ids 须为非空字符串数组（≤100）"}, 400)
                deleted, skipped = 0, 0
                for sid in ids:
                    if db.session_owner(sid) == self.user["id"] and db.session_archived(sid):
                        self._delete_session_cleanup(sid)
                        deleted += 1
                    else:
                        skipped += 1
                log.info("批量删除 %d 个会话（跳过 %d）", deleted, skipped)
                return self._json({"ok": True, "deleted": deleted, "skipped": skipped})

            sid = (self._query().get("session_id") or [""])[0]
            if db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            # 硬约束：只有归档区里的任务才允许删除。前端"删除"入口也只在归档区
            # 出现，这里再拦一道，防止直接调接口绕过"会话栏不可删"的设计。
            if not db.session_archived(sid):
                return self._json({"error": "任务未归档，请先归档再删除"}, 409)
            self._delete_session_cleanup(sid)
            log.info("删除会话 %s", sid)
            self._json({"ok": True})
        else:
            self._json({"error": "未知接口"}, 404)
