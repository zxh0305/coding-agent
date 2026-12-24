"""右侧栏（Side Pane）路由：文件浏览 / 审查（工作区改动）/ 终端
===============================================================

三个视图都是用户自己在界面上的直接操作（不是 Agent 回合的一部分），所以：
  * 不经过 Agent 的权限闸门——与数据库工作台同一信任级别：登录用户在本机、
    以服务进程的身份操作自己的项目目录；
  * 工作区解析与 Agent 工具同源（project_directory / 用户默认项目），侧栏看到的
    就是当前任务真正在操作的目录；新任务态由前端把预选目录作为 workspace 传入。
"""

import codecs
import json
import os
import queue
import re
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

import db
from services.workspace import project_directory

_FS_LIST_CAP = 2000          # 单目录最多列出多少项（再大就该用搜索而不是翻了）
_FS_READ_CAP = 400_000       # 文件预览最多读多少字节（预览用，不是编辑器）
_DIFF_CAP = 400_000          # 单个文件的 diff 最多返回多少字符
_DIFF_LINES = 2000           # 未跟踪文件按"整文件新增"展开时最多画多少行
_TERM_TIMEOUT = 25.0         # 单条命令的执行上限（秒）；超时杀掉整个进程组
_TERM_OUTPUT_CAP = 200_000   # 单条命令最多带回多少输出字符（超出保留首尾）
_TERM_IDLE_TTL = 1800.0      # 常驻 shell 闲置多久后回收（秒）
_NUMSTAT = re.compile(r"^(\d+|-)\t(\d+|-)\t")


def _git_env():
    return {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}


def _run_git(ws, args, timeout=15):
    return subprocess.run(["git", "-C", str(ws), "--no-pager", *args], capture_output=True,
                          text=True, errors="replace", timeout=timeout, shell=False, env=_git_env())


def parse_status(porcelain_z):
    """`git status --porcelain=v1 -z` → {path: {"status":…}}。重命名/复制占两段（新名在前）。"""
    files = {}
    parts = porcelain_z.split("\0")
    i = 0
    while i < len(parts):
        item = parts[i]
        i += 1
        if len(item) < 4:
            continue
        code, path = item[:2], item[3:]   # 格式是 XY<空格>路径：第 3 个字符是分隔符
        if code[0] in "RC":
            i += 1
        files.setdefault(path, {"path": path, "status": code.strip() or "M", "added": 0, "removed": 0})
    return files


def merge_numstat(files, numstat_z):
    """把 `git diff --numstat -z` 的增删行数累加进 files。二进制文件的两列是 "-"，保持 0。"""
    parts = numstat_z.split("\0")
    i = 0
    while i < len(parts):
        m = _NUMSTAT.match(parts[i])
        if not m:
            i += 1
            continue
        added, removed, rest = m.group(1), m.group(2), parts[i][m.end():]
        path, consume = rest, 1
        if not path and i + 1 < len(parts):
            # 重命名：路径段为空，随后是 旧名\0新名\0 —— 取新名
            path = parts[i + 1]
            consume = 2
            if i + 2 < len(parts) and not _NUMSTAT.match(parts[i + 2]):
                path, consume = parts[i + 2], 3
        item = files.setdefault(path, {"path": path, "status": "M", "added": 0, "removed": 0})
        item["added"] += int(added) if added.isdigit() else 0
        item["removed"] += int(removed) if removed.isdigit() else 0
        i += consume
    return files


class _SideError(Exception):
    """目录解析失败：payload/status 由各路由统一转成 JSON 响应。"""

    def __init__(self, payload, status=400):
        super().__init__(payload.get("error", ""))
        self.payload, self.status = payload, status


class SidePaneRoutes:
    # ---------- 公共：解析侧栏应该看向哪个目录 ----------
    def _side_ws(self, query=None):
        """返回侧栏应看向的目录；失败抛 _SideError。优先级：会话绑定 > 传入的 workspace > 用户默认。"""
        qs = query if query is not None else self._query()
        uid = self.user["id"]
        sid = (qs.get("session_id") or [""])[0]
        if sid and db.session_owner(sid) != uid:
            raise _SideError({"error": "任务不存在或不属于当前用户"}, 404)
        directory = project_directory(uid, sid) if sid else None
        requested = (qs.get("workspace") or [""])[0]
        if directory is None and requested:
            if not os.path.isabs(requested):
                raise _SideError({"error": "目录须为绝对路径"}, 400)
            directory = Path(requested).expanduser()
        if directory is None:
            setting = db.get_setting(f"default_workspace:{uid}")
            directory = Path(setting) if setting else None
        if directory is None or not directory.is_dir():
            raise _SideError({"error": "没有可浏览的项目目录，请先选择项目"}, 400)
        return directory

    def _side_ws_or_json(self, query=None):
        """_json() 没有返回值，不能用「返回错误响应」的写法传播失败；这里统一转成 (目录, 是否已响应)。"""
        try:
            return self._side_ws(query), False
        except _SideError as e:
            self._json(e.payload, e.status)
            return None, True

    # ---------- 文件浏览 ----------
    def _handle_fs_list(self):
        ws, failed = self._side_ws_or_json()
        if failed:
            return
        requested = (self._query().get("path") or [""])[0]
        if requested and not os.path.isabs(requested):
            return self._json({"error": "目录须为绝对路径"}, 400)
        target = Path(requested).expanduser() if requested else ws
        try:
            target = target.resolve()
            if not target.is_dir():
                return self._json({"error": "目录不存在"}, 400)
            names = os.listdir(target)
        except OSError as e:
            return self._json({"error": f"无法读取目录：{e}"}, 400)
        entries = []
        for name in names[:_FS_LIST_CAP]:
            full = target / name
            try:
                is_dir = full.is_dir()
                st = full.lstat()
            except OSError:
                continue
            entries.append({"name": name, "dir": is_dir, "size": 0 if is_dir else st.st_size,
                            "mtime": int(st.st_mtime), "symlink": os.path.islink(full)})
        # 目录在前、隐藏项靠后，其余按名字（大小写不敏感）
        entries.sort(key=lambda e: (not e["dir"], e["name"].startswith("."), e["name"].lower()))
        parent = target.parent
        # workspace 与 path 同一口径（都 resolve 过）：macOS 上 /tmp 是 /private/tmp 的
        # 符号链接，若一个解析一个不解析，前端按前缀算相对路径永远算不出来（面包屑只剩项目名）
        self._json({"path": str(target), "workspace": str(ws.resolve()),
                    "parent": None if parent == target else str(parent),
                    "entries": entries, "truncated": len(names) > _FS_LIST_CAP})

    def _handle_fs_read(self):
        requested = (self._query().get("path") or [""])[0]
        if not requested or not os.path.isabs(requested):
            return self._json({"error": "文件须为绝对路径"}, 400)
        target = Path(requested).expanduser()
        try:
            if not target.is_file():
                return self._json({"error": "不是文件"}, 400)
            stat = target.stat()
            with open(target, "rb") as fh:
                raw = fh.read(_FS_READ_CAP)
        except OSError as e:
            return self._json({"error": f"无法读取文件：{e}"}, 400)
        binary = b"\x00" in raw[:8192]
        self._json({"path": str(target), "name": target.name, "size": stat.st_size,
                    "mtime": int(stat.st_mtime), "binary": binary,
                    "truncated": stat.st_size > len(raw),
                    "content": "" if binary else raw.decode("utf-8", errors="replace")})

    # ---------- 审查：工作区改动 ----------
    def _handle_git_working(self):
        ws, failed = self._side_ws_or_json()
        if failed:
            return
        try:
            if _run_git(ws, ["rev-parse", "--is-inside-work-tree"]).returncode != 0:
                return self._json({"ok": False, "reason": "not_repo", "files": []})
            branch = _run_git(ws, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip() or "（空分支）"
            files = parse_status(_run_git(ws, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).stdout)
            files = merge_numstat(files, _run_git(ws, ["diff", "--numstat", "-z"]).stdout)
            files = merge_numstat(files, _run_git(ws, ["diff", "--cached", "--numstat", "-z"]).stdout)
        except subprocess.TimeoutExpired:
            return self._json({"error": "git 执行超时"}, 504)
        for item in files.values():
            if item["status"] != "??":
                continue
            # 未跟踪文件没有 numstat：文本文件按行数记成新增，二进制保持 0
            try:
                with open(ws / item["path"], "rb") as fh:
                    head = fh.read(8192)
                if b"\x00" not in head:
                    with open(ws / item["path"], "rb") as fh:
                        item["added"] = sum(1 for _ in fh)
            except OSError:
                continue
        ordered = sorted(files.values(), key=lambda f: (f["status"] == "??", f["path"]))
        self._json({"ok": True, "workspace": str(ws), "branch": branch, "files": ordered})

    def _handle_git_file_diff(self):
        ws, failed = self._side_ws_or_json()
        if failed:
            return
        rel = (self._query().get("path") or [""])[0]
        root = ws.resolve()
        target = (ws / rel).resolve() if rel and not os.path.isabs(rel) else None
        if target is None or not str(target).startswith(str(root) + os.sep):
            return self._json({"error": "文件须位于当前项目内"}, 400)
        try:
            tracked = _run_git(ws, ["ls-files", "--error-unmatch", "--", rel]).returncode == 0
            diff = ""
            if tracked:
                # --no-ext-diff / --no-textconv：不执行仓库配置的外部驱动，预览永远只读
                for args in (["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--", rel],
                             ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--", rel]):
                    diff = _run_git(ws, args).stdout
                    if diff.strip():
                        break
        except subprocess.TimeoutExpired:
            return self._json({"error": "git 执行超时"}, 504)
        if not diff.strip():
            # 未跟踪 / 没有行级差异（如仅权限变化）：按"整文件新增"展开
            try:
                with open(target, "rb") as fh:
                    head = fh.read(8192)
                if b"\x00" in head:
                    return self._json({"ok": True, "path": rel, "diff": "", "binary": True})
                lines = target.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError as e:
                return self._json({"error": f"无法读取文件：{e}"}, 400)
            shown = lines[:_DIFF_LINES]
            tail = f"\n… 其余 {len(lines) - _DIFF_LINES} 行未展开\n" if len(lines) > _DIFF_LINES else ""
            diff = (f"--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{len(shown)} @@\n"
                    + "".join(f"+{line}\n" for line in shown) + tail)
        self._json({"ok": True, "path": rel, "diff": diff[:_DIFF_CAP], "binary": False,
                    "truncated": len(diff) > _DIFF_CAP})

    # ---------- 终端：每个（用户, 目录）一条常驻 bash ----------
    def _handle_terminal(self):
        body = self._body()
        ws, failed = self._side_ws_or_json({"session_id": [str(body.get("session_id") or "").strip()],
                                            "workspace": [str(body.get("workspace") or "").strip()]})
        if failed:
            return
        key = (self.user["id"], str(ws))
        if body.get("action") == "info":
            # 终端提示符用：user@host 目录 %（和系统终端一个样子）
            import getpass, socket
            return self._json({"ok": True, "cwd": str(ws),
                               "user": getpass.getuser() or "user",
                               "host": socket.gethostname().split(".")[0] or "localhost"})
        if body.get("action") == "kill":
            _kill_shell(key)
            return self._json({"ok": True})
        if body.get("action") == "complete":
            entry = _get_shell(key, ws)
            cwd = entry.get("cwd") or str(ws)
            return self._json({"ok": True, "candidates": _terminal_complete(cwd, str(body.get("command") or ""))})
        command = str(body.get("command") or "")
        if not command.strip():
            return self._json({"ok": True, "output": "", "exit_code": None, "cwd": str(ws), "killed": False})
        if len(command) > 20000:
            return self._json({"error": "命令过长"}, 400)
        if body.get("stream"):
            return self._terminal_stream(key, ws, command, body)
        try:
            output, code, cwd, killed = _run_in_shell(key, ws, command, _TERM_TIMEOUT)
        except OSError as e:
            return self._json({"error": f"无法启动 shell：{e}"}, 500)
        self._json({"ok": True, "output": output, "exit_code": code, "cwd": cwd, "killed": killed})

    def _terminal_stream(self, key, ws, command, body):
        """POST /api/terminal 的流式分支：SSE 增量推送输出（chunk* → done|error）。

        旧的 JSON 响应原样保留（stream 未置位时走上面），单测与旧客户端不受影响。
        写连接失败（用户关掉标签页）只停止推送，命令本身仍受 25 秒超时兜底。
        """
        events = queue.Queue()
        outcome = {}

        def worker():
            try:
                out, code, cwd, killed = _run_in_shell(key, ws, command, _TERM_TIMEOUT, on_chunk=events.put)
                outcome.update({"ok": True, "exit_code": code, "cwd": cwd, "killed": killed})
            except OSError as e:
                outcome.update({"error": f"无法启动 shell：{e}"})
            except Exception as e:  # 不让后台线程静默吞掉异常导致 SSE 永远挂着
                outcome.update({"error": f"终端执行失败：{e}"})
            finally:
                events.put(None)

        threading.Thread(target=worker, daemon=True, name="sidepane-term-sse").start()
        self.protocol_version = "HTTP/1.0"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def send(obj):
            self.wfile.write(b"data: " + json.dumps(obj, ensure_ascii=False).encode("utf-8") + b"\n\n")
            self.wfile.flush()

        sent, truncated = 0, False
        try:
            while True:
                item = events.get()
                if item is None:
                    break
                if sent >= _TERM_OUTPUT_CAP:
                    truncated = True
                    continue
                piece = item
                if sent + len(piece) > _TERM_OUTPUT_CAP:
                    piece = piece[:_TERM_OUTPUT_CAP - sent]
                    truncated = True
                sent += len(piece)
                if piece:
                    send({"type": "chunk", "data": piece})
            if outcome.get("error"):
                send({"type": "error", "error": outcome["error"]})
            else:
                if truncated:
                    send({"type": "chunk", "data": "\n… 输出过长，已截断 …\n"})
                send({"type": "done", "ok": True, "exit_code": outcome.get("exit_code"),
                      "cwd": outcome.get("cwd"), "killed": outcome.get("killed")})
        except (BrokenPipeError, ConnectionResetError, ValueError, OSError):
            pass


# ============================== 常驻 shell（纯逻辑，便于单测） ==============================
_shells = {}
_shells_lock = threading.Lock()


def _spawn(directory):
    """非交互 bash：从 stdin 逐条读命令。cd / 变量 / 函数在多条命令之间保持。

    管道走二进制字节流：读线程用 os.read 拿到哪算哪，才能把输出边跑边推给前端
    （文本行缓冲要等换行 / 缓冲满才吐，进度条类输出会整段卡到命令结束）。
    """
    env = {**os.environ, "PS1": "", "TERM": "dumb", "PAGER": "cat", "GIT_PAGER": "cat"}
    return subprocess.Popen(
        ["/bin/bash", "--noprofile", "--norc"], cwd=str(directory), env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        bufsize=0,
        start_new_session=True,   # 自成进程组：超时可整组杀掉（含 sleep / 子进程）
    )


def _pump(entry):
    """每条 shell 一个读线程：边读边把输出交给"当前这条命令"，并识别它的结束标记。"""
    proc = entry["proc"]
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

    def handle(line):
        cur = entry["current"]
        if cur is None:
            return
        prefix = cur["prefix"]
        if line.startswith(prefix):
            code, _, cwd = line[len(prefix):].rstrip("\n").partition("\t")
            cur["code"], cur["cwd"] = code, cwd
            cur["done"].set()
            return
        cur["chunks"].append(line)
        cb = cur.get("on_chunk")
        if cb:
            try:
                cb(line)
            except Exception:
                pass   # 回调（SSE 队列）出错不能把读线程带死，命令仍要能正常收尾

    buf = ""
    try:
        fd = proc.stdout.fileno()
        while True:
            raw = os.read(fd, 4096)
            if not raw:
                break
            buf += decoder.decode(raw)
            while True:
                i = buf.find("\n")
                if i < 0:
                    break
                handle(buf[:i + 1])
                buf = buf[i + 1:]
    except (ValueError, OSError):
        pass
    finally:
        try:
            tail = buf + decoder.decode(b"", final=True)
        except Exception:
            tail = buf
        if tail:
            handle(tail)
        entry["dead"] = True
        cur = entry["current"]
        if cur is not None:
            cur["done"].set()


def _kill_shell(key):
    with _shells_lock:
        entry = _shells.pop(key, None)
    if not entry:
        return
    try:
        os.killpg(entry["proc"].pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            entry["proc"].kill()
        except OSError:
            pass
    for stream in (entry["proc"].stdin, entry["proc"].stdout):
        try:
            stream.close()
        except Exception:
            pass


def _reap_idle(now):
    """回收闲置过久的 shell（kill 在锁外做：_kill_shell 自己会取锁）。"""
    with _shells_lock:
        stale = [k for k, v in _shells.items() if now - v["used"] > _TERM_IDLE_TTL]
    for k in stale:
        _kill_shell(k)


def _get_shell(key, directory):
    """取（或建）这条 shell；顺手回收闲置过久的其它 shell。"""
    now = time.monotonic()
    _reap_idle(now)
    with _shells_lock:
        entry = _shells.get(key)
        if entry is not None and (entry["dead"] or entry["proc"].poll() is not None):
            _shells.pop(key, None)
            entry = None
        if entry is None:
            entry = {"proc": _spawn(directory), "lock": threading.Lock(), "used": now,
                     "current": None, "dead": False}
            _shells[key] = entry
            threading.Thread(target=_pump, args=(entry,), daemon=True, name="sidepane-shell").start()
        entry["used"] = now
        return entry


def _run_in_shell(key, directory, command, timeout=_TERM_TIMEOUT, on_chunk=None):
    """执行一条命令并等待结束标记。返回 (output, exit_code, cwd, killed)。

    结束标记带一次性随机串：命令自身即便打印出同样的文字也不会被误认成标记。
    超时视为失控命令：杀掉整条 shell（连带它拉起的子进程），下次调用自动重建。
    on_chunk：可选回调，每读到一段输出就立刻调用（SSE 流式推送用）。
    """
    entry = _get_shell(key, directory)
    with entry["lock"]:
        proc = entry["proc"]
        token = uuid.uuid4().hex
        cur = {"prefix": f"__SP_{token}__ ", "chunks": [], "done": threading.Event(),
               "code": "", "cwd": "", "on_chunk": on_chunk}
        entry["current"] = cur
        try:
            script = (command.rstrip("\n") + "\n"
                      + f"printf '\\n__SP_{token}__ %s\\t%s\\n' \"$?\" \"$PWD\"\n")
            proc.stdin.write(script.encode("utf-8"))
            proc.stdin.flush()
        except (BrokenPipeError, ValueError, OSError):
            cur["done"].set()
        try:
            finished = cur["done"].wait(timeout)
        finally:
            if entry["current"] is cur:
                entry["current"] = None
        if not finished:
            _kill_shell(key)
            return _clip("".join(cur["chunks"])), None, str(directory), True
        # 没等到结束标记 shell 就断了：用户点了「停止」（进程组被杀）或命令里带了 exit
        killed = not cur["code"]
        code = int(cur["code"]) if cur["code"].lstrip("-").isdigit() else None
        cwd = cur["cwd"] or str(directory)
        entry["cwd"] = cwd
        return _clip("".join(cur["chunks"])), code, cwd, killed


def _clip(text):
    if len(text) <= _TERM_OUTPUT_CAP:
        return text
    half = _TERM_OUTPUT_CAP // 2
    return text[:half] + f"\n… （省略 {len(text) - _TERM_OUTPUT_CAP} 字符）…\n" + text[-half:]


# 终端 Tab 补全：常用内建命令（PATH 里扫不到的 shell 关键字兜底）
_TERM_BUILTINS = {
    "cd", "ls", "pwd", "echo", "exit", "cat", "grep", "find", "git", "python", "python3",
    "node", "npm", "mkdir", "touch", "rm", "cp", "mv", "which", "man", "clear", "history",
    "source", "export", "alias", "uname", "bash", "zsh", "open", "code", "less", "more",
    "head", "tail", "wc", "chmod", "tar", "unzip", "curl", "tree", "diff", "sort", "ps",
    "kill", "env", "date", "whoami", "hostname", "du", "ln", "awk", "sed", "make", "vim",
}


def _terminal_complete(cwd, command):
    """Tab 补全：首段补命令名，其余补文件/目录路径。返回候选项字符串列表。"""
    stripped = command.lstrip()
    if not stripped:
        return []
    has_space = " " in stripped
    if not has_space:
        return _complete_command(stripped.strip("'\""))
    cmd_name = stripped.split(" ", 1)[0]
    last = stripped.rsplit(" ", 1)[-1].strip("'\"")
    return _complete_path(cwd, last, dirs_only=(cmd_name == "cd"))


def _complete_command(prefix):
    out = set(_TERM_BUILTINS)
    for d in os.environ.get("PATH", "").split(os.pathsep):
        if not d:
            continue
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for e in names:
            if e.startswith(prefix) and os.access(os.path.join(d, e), os.X_OK):
                out.add(e)
    return sorted(x for x in out if x.startswith(prefix))[:64]


def _complete_path(cwd, last, dirs_only=False):
    dirpart, base = os.path.split(last)
    if dirpart == "~" or dirpart.startswith("~/"):
        base_dir = os.path.expanduser(dirpart)
    elif dirpart:
        base_dir = os.path.join(cwd, dirpart)
    else:
        base_dir = cwd
    try:
        entries = os.listdir(base_dir)
    except OSError:
        return []
    out = []
    for e in entries:
        if not e.startswith(base):
            continue
        is_dir = os.path.isdir(os.path.join(base_dir, e))
        if dirs_only and not is_dir:
            continue
        full = os.path.join(dirpart, e) if dirpart else e
        out.append(full + "/" if is_dir else full)
    return sorted(out)[:64]
