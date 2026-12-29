"""
Coding 工具集
==============

让 Agent 能在"工作区"目录里读写本地代码、执行命令——这就是主流 coding agent
（Claude Code / Codex CLI 等）的基本工作方式：直接在本地文件夹中干活，不要求 git。

安全边界（初学阶段在本机直接干活的最低保障）：
1. 路径越界保护：所有文件操作被限制在工作区内，`../..` 逃逸直接报错；
   权限层（permissions.py）在调度前复用同一检查，把越界从「执行时报错」
   提前为「带原因的权限拒绝」；另有 attachments/ 与 .agent-memory/ 两个
   桥接前缀放行到数据区（_bridge_roots 注入，见 BRIDGE_ATTACH/BRIDGE_MEMORY）；
2. 权限闸门：高危命令不再在本模块静默拦截——命令拆解、allow/deny/ask
   三态判定与用户确认全部收编进 permissions.py（拆段匹配能看清 `ls;rm -rf /`
   这类复合命令，也不会再误伤引号里的字符串）；
3. 超时与输出上限：防止命令卡死，也防止海量输出撑爆模型上下文。

真正的生产环境应把执行隔离进 Docker（见 docs/coding-agent-selection.md）。
"""

import inspect
import json
import os
import re
from pathlib import Path

from executor import default_executor
from services.file_observations import serialized_file_tool, ObservationConflict, fingerprint

_PROJECT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_WORKSPACE = _PROJECT_DIR / "workspace"


def atomic_write_text(path: Path, content: str) -> None:
    """先写同目录 .tmp 再 os.replace —— 写入用户文件一律走这里。

    【为什么必须原子】os.replace 在同一文件系统内是原子的：读方（编辑器、
    另开的一个 read_file、下一次 apply_patch）永远看不到"写了一半"的文件。
    而直接 write_text 会先把目标清零再逐块写入，中间态是**截断的文件**——
    此刻断电 / kill -9 / OOM，用户正在编辑的源码就停在半截，且没有备份可回滚。

    实测本仓此前只有这一条写入路径没做原子写（memory.py / db.py 的
    artifact、attachment、doc、tool_result 全都做了）。而 apply_patch 与
    write_file 恰恰是 agent 改代码的最高频路径——最该保护的地方反而漏了。

    tmp 名带 pid：多个进程/线程同时写同一文件时不会互相踩（os.replace 仍
    保证最终只有一份完整内容胜出）。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp{os.getpid()}")
    try:
        tmp.write_text(content, encoding="utf-8", newline="")
        os.replace(tmp, path)
    except BaseException:
        # 写失败（磁盘满、权限、被锁）要清掉半截 tmp，别在用户目录里留垃圾
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise

# 遍历时永远跳过的目录。除通用噪音外，还包含 data/ 下的运行时产物目录：
# browser-profiles（浏览器扩展源码含整张 TLD 域名表，曾被整读进历史后触发
# 供应商风控、全会话 400）、logs（服务端日志里全是报错原文，读入即自我污染）、
# backups / attachments / browser-shots / artifacts（二进制与大文件聚集地）。
# 这些目录对编码任务没有价值，产出物却极易撑爆上下文。
IGNORED_DIRS = {".git", "__pycache__", "node_modules", ".venv", "venv", ".idea", ".vscode",
                "browser-profiles", "browser-shots", "attachments", "backups",
                "artifacts", "logs"}

DEFAULT_READ_LINES = 350  # read_file 未传 limit 时的默认行数上限（兼顾大文件完整视野与上下文控制）
MAX_READ_LINES = 600      # 单次 read_file 的行数硬上限（显式传 limit 时也不超过此值）
MAX_READ_CHARS = 14_000   # 单次 read_file 的字符数硬上限（按整行边界截断）
MAX_OUTPUT_CHARS = 5_000  # 命令输出上限（保留末尾，报错通常在尾部）
MAX_GREP_MATCHES = 30
MAX_GREP_LINE_CHARS = 240 # grep 单行最大字符数，防止超长压缩行/日志行撑爆上下文
BASH_TIMEOUT = 30          # run_bash 默认超时（秒），模型可用 timeout 参数放宽
BASH_TIMEOUT_MAX = 600     # 单次超时上限：可以要更久，但不能无界占用会话锁

# 行号栏宽度（右对齐空格填充）：4 位足够容纳绝大多数源文件；行号与正文之间
# 用制表符分隔。行号化是给 apply_patch 铺路的——锚定成功率直接取决于模型
# 能否精确引用文件原文（带行号的输出让"引用第几行"有据可查）。
_READ_LINE_WIDTH = 4


def format_numbered_lines(lines: list[str], start: int = 1) -> str:
    """把源码行渲染成「右对齐行号 + 制表符 + 原文」的统一格式。

    行号从 start（1 起）编号。这是 read_file 与 grep 输出的共同格式（纯函数，
    供单测直接断言）。为什么必须行号化：apply_patch 是锚定式编辑，模型的
    search 文本要落到具体行上；没有行号的读回，模型只能"凭印象"定位，
    锚定失败率显著上升，还容易在多轮阅读后把两次看到的行混在一起。
    """
    width = max(_READ_LINE_WIDTH, len(str(start + max(len(lines) - 1, 0))))
    return "\n".join(f"{i:>{width}}\t{text}" for i, text in enumerate(lines, start))


def _ok(payload: dict) -> str:
    """成功信封：统一补上 ok:true，工具实现只写业务字段。"""
    return json.dumps({"ok": True, **payload}, ensure_ascii=False)


def _err(msg: str, hint: str = "", *, code: str = "") -> str:
    """失败信封：{ok:false, error, hint?}。hint 是给模型的下一步建议——
    错误只说明"失败了"，hint 才能让模型改道（换路径/换工具/先侦察），
    而不是原样重试同一命令。"""
    payload = {"ok": False, "error": msg}
    if code:
        payload["error_code"] = code
    if hint:
        payload["hint"] = hint
    return json.dumps(payload, ensure_ascii=False)


# ---------------------------------------------------------------------------
# 工作区与路径安全
# ---------------------------------------------------------------------------

_WORKSPACE_SEED = {
    "README.txt": "这是 Agent 的工作区目录。你可以直接对 Agent 说：\n"
                  "  「运行 demo.py，它有个 bug，2+3 应该等于 5，请修复并验证」\n"
                  "  「在 workspace 里新建一个猜数字小游戏」\n",
    "demo.py": '# 练习用：里面有一个故意的 bug，让 Agent 修复它并运行验证\n'
               'def add(a, b):\n'
               '    return a - b  # TODO: 这里有个 bug\n'
               '\n'
               'if __name__ == "__main__":\n'
               '    print("2 + 3 =", add(2, 3))\n',
}


def prepare_workspace(ws: str | Path | None = None) -> Path:
    """解析工作区根目录并确保存在，返回绝对路径。

    优先级：显式传入（会话自己的工作区）> 项目 workspace/ 默认。工作区只来自
    会话绑定，环境变量不再参与兜底——遗留的 .env 值曾指向项目根本身，
    兜底兜进源码目录的事故面不保留。
    工作区曾经是全局唯一的环境变量——任何一个用户切换，所有会话立即跟着变，
    并发生成的两个 Agent 会互相踩对方目录；现在每个任务解析出自己的路径，
    通过 ToolContext 注入到每次工具调用（见 tools.py），互不可见。
    """
    if ws:
        target = Path(ws).expanduser().resolve()
    else:
        target = Path(DEFAULT_WORKSPACE).expanduser().resolve()
    if not target.exists():
        target.mkdir(parents=True, exist_ok=True)
        # 只给内置默认工作区放练习文件；用户自选的目录保持原样，别往里塞东西
        if target == DEFAULT_WORKSPACE:
            for name, content in _WORKSPACE_SEED.items():
                atomic_write_text(target / name, content)
    return target


def _ws(ctx) -> Path:
    """工具执行时的工作区：来自注入的 ToolContext，缺省回落到默认工作区。"""
    return prepare_workspace(getattr(ctx, "workspace", None) if ctx is not None else None)


# 沙箱内的两个桥接前缀：附件区与会话记忆区。【物理上】它们落在本项目的数据区
# （data/attachments、data/memory/<工作区token>，见 db.py / memory.py）——落在
# 数据区是为了不再污染绑定工作区的 git 变动（用户实测踩过）；【逻辑上】模型
# 仍用 attachments/… 与 .agent-memory/… 这两个相对前缀访问它们。前缀名不变，
# 因为 system 里的记忆契约写的是 .agent-memory/，且历史会话的轨迹里也是它。
BRIDGE_ATTACH = "attachments"       # 本会话附件区根（read_file/apply_patch/list_dir/grep 可达）
BRIDGE_MEMORY = ".agent-memory"     # 记忆区根（读写均放行；轮末提取也写这里）
BRIDGE_SCRATCH = ".scratch"         # 本会话临时脚本/冒烟验证暂存区（物理落 data/scratch/<sid>/，不污染用户 Git）
# 记忆 v2：.agent-memory/ 是【个人层】（关于用户这个人的跨项目偏好），
# 其下 project/ 子目录是【项目层】（这个代码库的事实）。默认路径给个人层，
# 因为"你这个人的偏好"是最高频、最该跟着人走的那类。
BRIDGE_MEMORY_PROJECT = ".agent-memory/project"


def _bridge_roots(ctx) -> dict[str, Path]:
    """本会话的两个桥接根目录（前缀 → 物理绝对路径）。

    由 ToolContext 注入（app.py 构造 Agent 时装配），解析失败（会话未知等）
    返回空表——前缀按普通相对路径处理，自然落到越界报错，绝不静默放大权限。
    """
    roots = getattr(ctx, "bridge_roots", None)
    return roots() if callable(roots) else {}


def _resolve(path: str, ws: Path, bridge: dict[str, Path] | None = None) -> Path:
    """把（相对工作区的）路径解析成绝对路径，并拦截越界访问。

    这是本模块最重要的一道防线：resolve() 消解掉 ../ 和符号链接之后，
    再校验目标必须仍在放行根之内。ws 是【本次调用】的工作区，由 ctx 注入。

    桥接前缀（attachments/、.agent-memory/）按字面前缀匹配——不是路径包含
    判断，"..%2e" 之类的花活拼不出这个字面前缀；且后续还要过根内包含校验，
    双闸都在。桥接根之外的一切照旧只认工作区，最严边界不放松。

    前缀**按长度降序**匹配，不按注册顺序：`.agent-memory/project/x.md` 同时
    满足 `.agent-memory/` 的 startswith，若先撞上短前缀就会被吞进个人层
    （实测过）。排序把"调用方注册顺序"这个隐藏依赖消掉——调用方随便怎么
    组装 bridge 表都不会错，而不是靠每个调用方都记得把长前缀写前面。
    """
    if not path or not isinstance(path, str):
        raise ValueError("path 不能为空")
    norm = path.replace("\\\\", "/").lstrip("/")
    for prefix, root in sorted((bridge or {}).items(),
                               key=lambda kv: len(kv[0]), reverse=True):
        if norm == prefix or norm.startswith(prefix + "/"):
            target = (root / norm[len(prefix):].lstrip("/")).resolve()
            if target == root or root in target.parents:
                return target
            raise ValueError(f"路径越界：{path} 超出 {prefix}/ 桥接区")
    target = (ws / path).resolve()
    if target != ws and ws not in target.parents:
        raise ValueError(f"路径越界：{path} 位于工作区之外，Agent 只能访问工作区内的文件")
    return target


# ---------------------------------------------------------------------------
# 六个工具：read_file / write_file / apply_patch / list_dir / grep / run_bash
# ---------------------------------------------------------------------------

# 六个工具的 ctx 形参不进 schema（模型看不到），由 execute_tool 在执行时注入——
# 模型只该决定"操作哪个相对路径"，"在哪个工作区里操作"是服务端的会话属性。


@serialized_file_tool
def read_file(path: str, offset: int = 1, limit: int = 0, ctx=None) -> str:
    """读取文件，返回带行号的原文（apply_patch 锚定的取材来源）。

    offset/limit（均按 1 起的行号轴）：offset 是起始行，limit 是最多读几行
    （0 = 不限）。超过 MAX_READ_LINES 行自动截断，并在尾部明确提示用
    offset/limit 读后续段——截断提示不是客套话：模型看不到的部分如果被
    当成"整个文件"，apply_patch 的锚定与 write_file 的整文件覆盖都会误伤。
    """
    p = _resolve(path, _ws(ctx), _bridge_roots(ctx))
    if not p.exists():
        return _err(f"文件不存在: {path}", "先 list_dir 查看工作区的真实目录结构，确认路径拼写", code="PATH_NOT_FOUND")
    if p.is_dir():
        return _err(f"{path} 是目录，请用 list_dir 查看")
    raw = p.read_bytes()
    text = raw.decode("utf-8", errors="replace")
    all_lines = text.splitlines()
    total = len(all_lines)

    # offset/limit 归一：容忍字符串数字/0/负数/垃圾值（模型偶尔传 0 表示"从头"，
    # 传"abc"则是幻觉参数）——一律宽容归一，绝不因参数问题打断读取任务
    try:
        start = max(1, int(offset or 1))
    except (TypeError, ValueError):
        start = 1
    try:
        limit = max(0, int(limit or 0))
    except (TypeError, ValueError):
        limit = 0
    effective_limit = limit if limit > 0 else DEFAULT_READ_LINES
    end = start + effective_limit - 1
    # 行数兜底与显式 limit 同一通道：先按 end 切片，再按 MAX_READ_CHARS 整行截断
    hard_end = min(end, total, start - 1 + MAX_READ_LINES)
    raw_window = all_lines[start - 1:hard_end]
    window = []
    char_budget = 0
    for ln in raw_window:
        line_cost = len(ln) + 8  # 行号 + \t + \n
        if window and char_budget + line_cost > MAX_READ_CHARS:
            break
        window.append(ln)
        char_budget += line_cost

    observations = getattr(ctx, "file_observations", None)
    version = None
    unchanged = False
    mtime = None
    try:
        mtime = p.stat().st_mtime_ns
    except OSError:
        pass
    if observations is not None and (window or not raw):
        prior = observations.previous_version(p)
        version = observations.observe(p, raw, start, start + len(window) - 1, total, mtime=mtime)
        # 同视图未变化：sha256 与上次读取一致，直接标注，模型无需把相同内容再当新证据
        unchanged = prior is not None and prior == version
    if not window and not raw:
        return _ok({"path": path, "result": "", "total_lines": 0, "shown": [1, 0], **({"version": version} if version else {})})
    if not window:
        return _err(f"读取区间为空：文件共 {total} 行，请求起始行 {start}"
                    + (f"（超出了文件末尾）" if start > total else ""),
                    f"用 offset=1 重读，或先用 grep 定位目标内容所在的行号")

    # 截断判定：显式 limit 截短、默认/最大行数上限或字符上限截短，都要让模型知道"下面还有"
    truncated = (start - 1 + len(window)) < total
    content = format_numbered_lines(window, start)
    if truncated:
        next_offset = start + len(window)
        content += (f"\n...[已截断：文件共 {total} 行，本次显示第 {start}-{start + len(window) - 1} 行。"
                    f"用 offset/limit 读取后续段：传 offset={next_offset}。"
                    f"修改前务必读到目标位置的真实原文]")
    payload = {"path": path, "result": content,
               "total_lines": total, "shown": [start, start + len(window) - 1],
               **({"version": version} if version else {}),
               **({"unchanged": True,
                   "note": "文件自上次读取后未变化（mtime/sha256 一致）；同视图可复用本次行号，"
                           "无需为相同内容重复确认"} if unchanged else {})}
    return _ok(payload)


def _commit_observed(path, text, ctx, *, original, whole=False):
    observations = getattr(ctx, "file_observations", None)
    if observations is None:
        atomic_write_text(path, text)
        return None
    if original is None:
        import tempfile
        fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".agent-create-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
                stream.write(text)
            try:
                os.link(temporary, path)
            except FileExistsError:
                raise ObservationConflict("FS_STALE_VERSION", "新建目标已存在，请先读取当前文件")
        finally:
            os.unlink(temporary)
    else:
        observations.require(path, original, whole=whole)
        try:
            current = path.read_bytes()
        except FileNotFoundError:
            raise ObservationConflict("FS_STALE_VERSION", "文件已被删除，请确认当前工作区")
        if fingerprint(current) != fingerprint(original):
            raise ObservationConflict("FS_STALE_VERSION", "文件在编辑期间改变，请重新读取")
        atomic_write_text(path, text)
    raw = text.encode()
    return observations.observe(path, raw, 1, len(text.splitlines()), len(text.splitlines()))


@serialized_file_tool
def write_file(path: str, content: str, ctx=None) -> str:
    """新建文件，或整文件覆盖。修改已有文件的局部内容请优先用 apply_patch。"""
    p = _resolve(path, _ws(ctx), _bridge_roots(ctx))
    if p.is_dir():
        return _err(f"{path} 是目录，不能当作文件写入",
                    "换一个文件路径；若想看该目录里已有什么，用 list_dir")
    original = p.read_bytes() if p.exists() else None
    if original is not None and getattr(ctx, "file_observations", None) is not None:
        ctx.file_observations.require(p, original, whole=True)
    p.parent.mkdir(parents=True, exist_ok=True)
    version = _commit_observed(p, content, ctx, original=original, whole=True)

    return _ok({"path": path, **({"version": version} if version else {}),
                "changed": original != content.encode("utf-8"),
                "result": f"已写入 {path}（{len(content.encode('utf-8'))} 字节 / {len(content.splitlines())} 行）",
                "bytes": len(content.encode("utf-8")), "lines": len(content.splitlines())})


def _strip_line_no(line: str) -> str:
    """剥离模型可能从带行号输出里原样复制来的行号栏（"  17\\t"）。

    read_file 的输出带行号，模型偶尔会把行号一起写进 search——这是行号化
    带来的新失败模式，在这里统一兜掉（只剥行首"空白+数字+制表符"形态，
    正文里正常的代码不受影响）。"""
    return re.sub(r"^\s*\d+\t", "", line)


def _anchored_hit(text: str, s: str) -> int:
    """s 在 text 中【行首锚定】的唯一命中位置；非唯一或未命中返回 -1。

    为什么锚定到行首而不能用裸子串：剥离行号栏后的 search 常丢掉前导缩进
    （行号栏连同其前的空白一起剥离），裸子串会命中"原文前导空格的尾部"
    （"  return..." 匹配进 "    return..." 的后两个空格），把错误缩进
    原样写进文件。要求命中位置是行首（0 或紧跟 \\n）才能接受。"""
    if not s:
        return -1
    hits = []
    start = 0
    while True:
        idx = text.find(s, start)
        if idx < 0:
            break
        if idx == 0 or text[idx - 1] == "\n":
            hits.append(idx)
        start = idx + 1
    return hits[0] if len(hits) == 1 else -1


def _reindent_by_position(replace_lines: list[str], file_indents: list[str]) -> list[str]:
    """救援路径的缩进重建：完全以【文件被替换段】的行位置为准。

    replace 第 j 行继承 file_indents[min(j, len-1)] 的缩进（模型在救援场景下
    的缩进已证明不可信——可能是错位数、可能被行号栏污染，一律不采）；
    超出被替换段行数的新增行继承上一行的缩进、再叠加它自己相对【新增段首行】
    的额外缩进（新增嵌套块保层级）。空行不补缩进。
    """
    out = []
    base_extra = None
    for j, ln in enumerate(replace_lines):
        if not ln.strip():
            out.append("")
            continue
        base = file_indents[min(j, len(file_indents) - 1)]
        if j < len(file_indents):
            out.append(base + ln.lstrip())
        else:
            # 新增行：相对第一个新增行的缩进差保留，贴在继承基线上
            if base_extra is None:
                base_extra = len(ln) - len(ln.lstrip())
            delta = max(0, (len(ln) - len(ln.lstrip())) - base_extra)
            out.append(base + " " * delta + ln.lstrip())
    return out


def _apply_single_hunk(text: str, search: str, replace: str):
    """对文本执行单处三层锚定替换。

    返回 (new_text, first_line, note, err_json)。失败时 new_text 为 None，err_json 为错误信封。
    """
    if not isinstance(search, str) or not search.strip():
        return None, 0, None, _err("search 不能为空", "把要替换的原文（取自 read_file 的输出）写进 search")
    if not isinstance(replace, str):
        return None, 0, None, _err("replace 必须为字符串", "提供替换后的文本字符串")

    count = text.count(search)
    pos = text.find(search) if count == 1 else -1
    if pos >= 0:
        new_text = text[:pos] + replace + text[pos + len(search):]
        return new_text, text[:pos].count("\n") + 1, None, None

    stripped_search = "\n".join(_strip_line_no(ln) for ln in search.splitlines())
    stripped_replace = "\n".join(_strip_line_no(ln) for ln in replace.splitlines())
    pos = _anchored_hit(text, stripped_search) if stripped_search != search else -1
    if pos >= 0:
        new_text = text[:pos] + stripped_replace + text[pos + len(stripped_search):]
        return new_text, text[:pos].count("\n") + 1, None, None

    # 救援比较用剥过行号栏的版本：strip() 只去空白，"  2\treturn…"
    # 原样 strip 会留下 "2\treturn…"，永远配不上文件行
    s_lines = stripped_search.splitlines()
    file_lines = text.splitlines()
    s_stripped = [ln.strip() for ln in s_lines]
    hits = [i for i in range(len(file_lines) - len(s_lines) + 1)
            if [ln.strip() for ln in file_lines[i:i + len(s_lines)]] == s_stripped]
    if len(hits) != 1:
        if not any(ln.strip() for ln in s_lines):
            return None, 0, None, _err("search 不能全为空行", "把要替换的原文（取自 read_file 的输出）写进 search")
        if len(hits) > 1:
            return None, 0, None, _err(
                f"search 原文在文件中出现了 {len(hits)} 处（按内容去缩进比较），无法定位",
                "在 search 中多包含几行上下文（可含行号输出里相邻行的原文），使其在文件中唯一")
        return None, 0, None, _err(
            "未找到要替换的原文：search 必须与文件内容逐字符一致（包括空格和缩进）",
            "先 read_file 该文件，从刚返回的带行号原文里逐字符复制 search，禁止凭记忆书写")
    i = hits[0]
    # 缩进完全以文件被替换段为准重建（模型缩进在救援场景下不可信）
    replace_lines = stripped_replace.splitlines()
    file_indents = [
        fl[:len(fl) - len(fl.lstrip())] if fl.strip() else ""
        for fl in file_lines[i:i + len(s_lines)]
    ]
    fixed_lines = _reindent_by_position(replace_lines, file_indents)
    new_lines = file_lines[:i] + fixed_lines + file_lines[i + len(s_lines):]
    new_text = "\n".join(new_lines) + ("\n" if text.endswith("\n") else "")
    how = "锚定救援：search 与原文存在缩进/行尾空白差异，已按原文件逐行缩进对齐替换"
    return new_text, i + 1, how, None


@serialized_file_tool
def apply_patch(path: str, search: str = "", replace: str = "", edits: list | None = None, ctx=None) -> str:
    """锚定式编辑（支持单处 search/replace 或原子批量 edits）。"""
    p = _resolve(path, _ws(ctx), _bridge_roots(ctx))
    if not p.exists():
        return _err(f"文件不存在: {path}", "先 list_dir 查看工作区的真实目录结构，确认路径拼写", code="PATH_NOT_FOUND")
    original = p.read_bytes()
    observations = getattr(ctx, "file_observations", None)
    if observations is not None:
        observations.require(p, original)
    text = original.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")

    if edits is not None:
        if not isinstance(edits, list) or not edits:
            return _err("edits 必须为非空数组", "每项为 {\"search\": ..., \"replace\": ...}")
        hunks = []
        for idx, item in enumerate(edits):
            if not isinstance(item, dict):
                return _err(f"edits[{idx}] 必须为对象", "每项须包含 search 与 replace 字符串")
            h_s = next((item[k] for k in ("search", "old_str", "old_string", "old") if k in item), None)
            h_r = next((item[k] for k in ("replace", "new_str", "new_string", "new") if k in item), None)
            if h_s is None or h_r is None:
                return _err(f"edits[{idx}] 缺少 search 或 replace 字段", "每项须包含 search 与 replace 字符串")
            hunks.append((h_s, h_r))
    else:
        hunks = [(search, replace)]

    cur_text = text
    total_added, total_removed = 0, 0
    first_line = 1
    last_line_end = 1
    notes: list[str] = []
    snippets: list[str] = []

    for idx, (h_search, h_replace) in enumerate(hunks):
        nxt, fl, how, err = _apply_single_hunk(cur_text, h_search, h_replace)
        if err is not None:
            if len(hunks) > 1:
                info = json.loads(err)
                info["error"] = f"第 {idx + 1}/{len(hunks)} 处编辑失败（整批未写入）：{info['error']}"
                return json.dumps(info, ensure_ascii=False)
            return err
        cur_text = nxt
        if idx == 0:
            first_line = fl
        last_line_end = fl + len(h_search.splitlines()) - 1
        total_added += len(h_replace.splitlines())
        total_removed += len(h_search.splitlines())
        if how and how not in notes:
            notes.append(how)
        # 收集精简上下文片段（批量时最多展示前 3 处避免过长）
        if len(snippets) < 3:
            all_lines = cur_text.splitlines()
            rep_count = max(1, len(h_replace.splitlines()))
            c_start = max(1, fl - 2)
            c_end = min(len(all_lines), fl + rep_count + 1)
            if c_end - c_start + 1 > 30:
                c_end = c_start + 29
            snippets.append(format_numbered_lines(all_lines[c_start - 1:c_end], c_start))

    version = _commit_observed(p, cur_text, ctx, original=original)
    summary = (
        f"已批量修改 {path}（共 {len(hunks)} 处，+{total_added} / −{total_removed} 行）"
        if len(hunks) > 1
        else f"已修改 {path}（第 {first_line} 行起 +{total_added} / −{total_removed} 行）"
    )
    payload = {
        "path": path, **({"version": version} if version else {}),
        "changed": original != cur_text.encode("utf-8"),
        "result": summary,
        "snippet": "\n---\n".join(snippets),
        "added": total_added, "removed": total_removed,
        "matched_lines": [first_line, last_line_end],
    }
    if len(hunks) > 1:
        payload["edits_applied"] = len(hunks)
    if notes:
        payload["note"] = "；".join(notes)
    return _ok(payload)


def list_dir(path: str = ".", ctx=None) -> str:
    path = (path or ".").strip() or "."
    p = _resolve(path, _ws(ctx), _bridge_roots(ctx))
    if not p.is_dir():
        return _err(f"{path} 不是目录",
                    "想看的是文件内容的话用 read_file；确认路径是否写对可先 list_dir 根目录")
    entries = []
    for e in sorted(p.iterdir(), key=lambda x: (x.is_file(), x.name))[:200]:
        if e.is_dir():
            entries.append({"name": e.name + "/", "type": "dir"})
        else:
            entries.append({"name": e.name, "type": "file", "bytes": e.stat().st_size})
    return _ok({"path": path, "result": entries})


def grep(pattern: str, path: str = ".", ctx=None) -> str:
    """在工作区内做正则搜索：匹配行渲染成与 read_file 相同的
    「行号+制表符」格式（file 字段与 line 字段单独给出）。path 可为目录或单文件。"""
    try:
        rx = re.compile(pattern)
    except re.error as e:
        return _err(f"正则表达式不合法: {e}", "简化正则再试，或把特殊字符加 \\ 转义")
    ws = _ws(ctx)
    root = _resolve(path, ws, _bridge_roots(ctx))
    if root.is_file():
        files = [root]  # os.walk 对文件路径一次都不迭代，直接传会静默返回 0 匹配
    else:
        files = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
            files.extend(Path(dirpath) / name for name in filenames)
    matches = []
    for fp in files:
        try:
            if fp.stat().st_size > 1_000_000:
                continue
            with open(fp, "rb") as probe:  # 二进制文件（含 \0）跳过
                if b"\0" in probe.read(1024):
                    continue
            with open(fp, encoding="utf-8", errors="replace") as f:
                for lineno, line in enumerate(f, 1):
                    if rx.search(line):
                        try:
                            rel = str(fp.relative_to(ws))
                        except ValueError:
                            rel = f"{path}/{fp.relative_to(root)}"
                        line_text = line.rstrip("\n")
                        if len(line_text) > MAX_GREP_LINE_CHARS:
                            line_text = line_text[:MAX_GREP_LINE_CHARS] + "..."
                        matches.append({
                            "file": rel,
                            "line": lineno,
                            "text": format_numbered_lines([line_text], lineno),
                        })
                        if len(matches) >= MAX_GREP_MATCHES:
                            return _ok({"path": path, "result": matches, "total": len(matches),
                                        "note": f"已达 {MAX_GREP_MATCHES} 条上限，请缩小搜索范围（收窄 path 或换更具体的 pattern）"})
        except OSError:
            continue
    return _ok({"path": path, "result": matches, "total": len(matches)})


_OUT_OF_WORKSPACE_FIND_RE = re.compile(
    r"(?:^|[;&|]\s*|\n\s*)find\s+(?:/(?:\s|$)|~(?:/|\s|$)|/(?:Users|home|var|opt|usr|etc|private)\b)"
)
_EXTERNAL_PIP_DOWNLOAD_RE = re.compile(
    r"(?:^|[;&|]\s*|\n\s*)(?:\S*python(?:\d+(?:\.\d+)*)?\s+-m\s+pip|pip3?)\s+download\b"
)
# ssh/scp/sftp 等远程连接命令：每次都卡在 TCP 超时或交互式认证上（单次 15~30s），
# 实测一个回合连试 4~5 次（ssh -o ConnectTimeout=15 → ssh -p 32122 …）就吃掉 100s+，
# 且为了找主机往往顺带翻 ~/.ssh 里的密钥/配置。只在【命令位置】匹配（行首 / ; /
# && / || / 换行之后），避免误伤 `grep -E "Host|ssh" file`、`grep "ssh_host" .`
# 这类把 ssh 当参数的检索命令；单竖线不作为命令分隔——grep 的裸 `|` 正则是合法参数。
_SSH_CMD_RE = re.compile(
    r"(?:^|;|&&|\|\||\n)\s*"
    r"(?:\w+=\S+\s+)*"
    r"(?:(?:sudo|timeout\s+\S+|env|command|nohup)\s+)*"
    r"(?:[\w./~-]*/)?(?:ssh|scp|sftp|sshpass|mosh)(?=\s|$)"
)
# ~/.ssh（含 $HOME/.ssh、/root/.ssh、/home/*/.ssh、/Users/*/.ssh）是宿主凭据目录：
# 既越出工作区边界，又含私钥/known_hosts，不允许进入命令参数或输出。
_SSH_SECRET_PATH_RE = re.compile(
    r"(?:~|\$HOME|\$\{HOME\}|/root|/home/[^/\s]+|/Users/[^/\s]+)/\.ssh(?:/|\b)"
)


def _check_workspace_bash_guard(command: str) -> str | None:
    """拦截明显越出工作区的全盘扫描、外部源码下载与远程 ssh 探测，避免白白卡死 60-90 秒。"""
    if _OUT_OF_WORKSPACE_FIND_RE.search(command):
        return _err(
            "禁止在工作区之外执行全盘或大范围 find 扫描（耗时极长且越出工作区边界）",
            "请使用 grep / list_dir，或限定在当前工作区目录 `.` 内搜索",
            code="OUT_OF_WORKSPACE_SCAN",
        )
    if _EXTERNAL_PIP_DOWNLOAD_RE.search(command):
        return _err(
            "禁止使用 pip download 下载外部包源码",
            "请直接阅读当前工作区内的源码、git 历史与测试来定位和修复问题",
            code="EXTERNAL_DOWNLOAD_BLOCKED",
        )
    if _SSH_CMD_RE.search(command):
        return _err(
            "禁止通过 shell 发起 ssh/scp/sftp 远程连接：每次都卡在 TCP 超时或交互式认证上（单次 15~30s），"
            "反复试探会把单回合拖到分钟级",
            "本工作区任务基于仓库内源码与测试定位问题；确需远端信息时先向用户说明需求，由用户自行执行或显式授权",
            code="REMOTE_SSH_BLOCKED",
        )
    if _SSH_SECRET_PATH_RE.search(command):
        return _err(
            "禁止读取 ~/.ssh 等宿主凭据目录（越出工作区边界，且含私钥/known_hosts）",
            "只在工作区目录 `.` 内检索；部署/连接信息请读仓库内已脱敏的 deploy、justfile 或 skills 配置",
            code="SSH_SECRET_PATH_BLOCKED",
        )
    return None


def run_bash(command: str, ctx=None, timeout: int = 0, workdir: str = ".") -> str:
    """在工作区目录里执行 shell 命令（cwd 锁定工作区、默认 30 秒超时、输出截断）。

    高危判定不在这里做：本函数只管执行。allow/deny/ask 三态判定（含命令
    拆解与用户确认）在调度前的权限闸门（permissions.py）完成——那里能把
    `ls;rm -rf /` 拆开看、也能让 `rm -rf /tmp/test` 这类操作先过问用户。
    到达这里 = 已获放行。

    timeout：秒，0/缺省 = BASH_TIMEOUT(30)，上限 BASH_TIMEOUT_MAX(600)。
    install / 测试套件 / 构建这类合法慢命令必须能要到足够时间——此前超时是
    常量、schema 里没有这个参数，模型对 npm install 只能反复被掐断而无路可走。

    "怎么跑"由执行提供者决定（ctx.executor，executor.py seam）：默认本机
    子进程；注入 Docker 提供者即得沙箱隔离，本函数与权限闸门一行不改。
    提供者契约：run(command, cwd, timeout) -> ExecResult，超时以
    timed_out=True 返回而非抛异常；输出不截断不合并（截断拼合是工具层职责）。
    """
    if not command or not isinstance(command, str):
        return _err("command 不能为空", "把要执行的命令写进 command 参数")
    guard_err = _check_workspace_bash_guard(command)
    if guard_err is not None:
        return guard_err
    try:
        limit = int(timeout or 0)
    except (TypeError, ValueError):
        limit = 0
    limit = BASH_TIMEOUT if limit <= 0 else min(limit, BASH_TIMEOUT_MAX)
    if getattr(ctx, "environment_blocked", False):
        return _err("项目解释器已失效", "请在项目上下文中重新选择环境后再发送消息", code="ENVIRONMENT_UNAVAILABLE")
    executor = getattr(ctx, "executor", None) or default_executor()
    # cancel 交给执行器：用户点停止时进程组立即被杀，不必等命令自己跑完。
    # 旧写法只在 run 返回之后才查 cancel_event，一条 30 秒的命令会让"停止"
    # 等满 30 秒。注入的 Executor 若实现了 cancel 形参就传（Docker 实现同样
    # 需要）；没实现的旧提供者按原样调用，行为不变。
    cancel = getattr(ctx, "cancel_event", None)
    parameters = inspect.signature(executor.run).parameters
    options = {}
    if cancel is not None and "cancel" in parameters:
        options["cancel"] = cancel
    environment_path = getattr(ctx, "environment_path", None)
    environment = None
    if environment_path:
        if "env" not in parameters:
            return _err("执行器不支持项目环境", "使用支持环境参数的执行器，或显式选择系统环境", code="ENVIRONMENT_UNSUPPORTED")
        environment = dict(os.environ)
        environment["PATH"] = str(Path(environment_path).parent) + os.pathsep + environment.get("PATH", "")
        environment["VIRTUAL_ENV"] = str(Path(environment_path).parent.parent)
        environment.pop("PYTHONHOME", None)
    scratch_root = _bridge_roots(ctx).get(BRIDGE_SCRATCH)
    if scratch_root is not None and "env" in parameters:
        scratch_root.mkdir(parents=True, exist_ok=True)
        if environment is None:
            environment = dict(os.environ)
        environment["AGENT_SCRATCH"] = str(scratch_root)
    if environment is not None:
        options["env"] = environment
    cwd = _resolve(workdir, _ws(ctx))
    if not cwd.is_relative_to(_ws(ctx).resolve()) or not cwd.is_dir():
        return _err("命令工作目录不可用", "请选择当前项目内的有效目录", code="PATH_NOT_FOUND")
    try:
        res = executor.run(command, cwd=cwd, timeout=limit, **options)
    except Exception as e:
        return json.dumps({"ok":False, "outcome":"executor_error", "error_code":"EXECUTOR_ERROR",
                           "error":f"执行器故障: {type(e).__name__}: {e}",
                           "hint":"未取得命令退出状态，先检查执行器；不能认领命令已成功或直接重做有副作用的操作"}, ensure_ascii=False)
    if getattr(res, "cancelled", False):
        return json.dumps({"ok":False, "cancelled":True, "error":"命令被用户停止",
                           "hint":"本回合已停止，不要重试", "result":(res.stdout or "")[-4000:]}, ensure_ascii=False)
    if res.timed_out:
        return json.dumps({"ok":False, "timed_out":True, "exit_code":res.exit_code,
                           "error":f"命令执行超过 {limit} 秒被终止",
                           "result":((res.stdout or "") + "\n" + (res.stderr or ""))[-6000:],
                           "hint":f"确认慢命令后可放宽 timeout 至最多 {BASH_TIMEOUT_MAX} 秒，或拆成更小的步骤分次执行"},
                          ensure_ascii=False)
    stdout = (res.stdout or "")[-MAX_OUTPUT_CHARS:]
    stderr = (res.stderr or "")[-MAX_OUTPUT_CHARS // 2:]
    combined = (stdout + ("\n[stderr]\n" + stderr if stderr else "")).strip() or "（无输出）"
    # 输出只进 result 一个字段（已含 stdout 与 [stderr] 段，各自截断过）。
    # 之前 payload 同时带 stdout/stderr/result 三份——同一段输出在工具结果里
    # 存两遍，而工具结果一旦进历史就会随之后每轮请求重复携带，纯浪费。
    payload = {"exit_code": res.exit_code, "result": combined}
    if res.exit_code != 0:
        # 非零退出走失败信封：模型看 ok 就能分流；原始输出保留在 result 里
        # 供定位（命令失败不是工具失败，输出本身就是最重要的错误信息）
        payload["error"] = f"命令退出码 {res.exit_code}"
        payload["hint"] = "先读 stderr 定位原因再调整命令；不要原样重试同一条命令"
        if re.search(r"(?m)^ModuleNotFoundError: No module named ['\"][^'\"\n]+['\"]\s*$", stderr):
            payload["error_code"] = "DEPENDENCY_MISSING"
            payload["hint"] = "当前解释器报告缺少模块；先确认项目环境和依赖声明，安装仍须遵守权限，不要直接改用系统环境或降低测试要求"
        return json.dumps({"ok": False, **payload}, ensure_ascii=False)
    return _ok(payload)


# ---------------------------------------------------------------------------
# schema 与注册表（与 tools.py 相同的三段式）
# ---------------------------------------------------------------------------

CODE_TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "读取工作区内一个文本文件，返回带行号的原文（格式 \"  17\\tdef foo():\"，行号+制表符+原文，行号从 1 起）。"
                           "什么时候用：修改任何文件之前、需要确认某段代码的真实内容时。什么时候不用：找某个函数在哪用 grep 更快；"
                           "看目录结构用 list_dir。"
                           "关键纪律：apply_patch 的 search 文本必须逐字符取自本工具刚返回的原文（不含行号栏），"
                           "禁止凭记忆书写——记错一个缩进就锚定失败。"
                           "示例：read_file {\"path\": \"src/main.py\"} 读全文件（超过 2000 行会截断并提示后续 offset）；"
                           "read_file {\"path\": \"src/main.py\", \"offset\": 120, \"limit\": 40} 只读第 120–159 行。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区的路径，如 'src/main.py'"},
                    "offset": {"type": "integer", "description": "起始行号（1 起），默认 1。配合 limit 分段读大文件"},
                    "limit": {"type": "integer", "description": "最多读的行数，默认 0 = 读到文件尾或 2000 行上限"},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "新建文件，或用 content 整文件覆盖一个已有文件。"
                           "什么时候用：新建文件；或对中小型文件（≤400 行）做大范围/多处耦合重构（如并发锁、事务、状态机、解析器整体改写），"
                           "以及同一文件已连续局部修改 ≥2 轮仍需大改时——整文件重写更自洽、轮数更少、不易改出不一致。"
                           "什么时候不用：大文件或只需改几行/单个函数时——用 apply_patch（省 token，且不会误伤文件其它部分）。"
                           "Agent 会话中覆盖已有文件前必须完整 read_file；版本过期会拒绝修改并要求重读。"
                           "一次性接口实测/冒烟脚本/调试临时文件请写入 .scratch/ 前缀（物理隔离在数据区，不污染项目 Git；run_bash 里用 $AGENT_SCRATCH 引用）。"
                           "示例：write_file {\"path\": \"utils.py\", \"content\": \"def helper():\\n    return 1\\n\"}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区的路径（新文件的父目录会自动创建）"},
                    "content": {"type": "string", "description": "完整的文件内容（覆盖式写入，不是追加）"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "apply_patch",
            "description": "精确修改已有文件的局部代码（1–3 处小改或大文件局部修改）：单处修改传 search/replace，同文件多处修改优先传 edits 数组一次原子完成（避免拆分多轮）。"
                           "若是对 ≤400 行的中小型文件做大范围/强耦合重构（并发、事务、状态机等），或同一文件已修补 ≥2 轮仍不稳定，请直接改用 write_file 一次性完整重写，避免连续多轮零碎 apply_patch 越改越乱。"
                           "硬性要求：search 必须与文件当前内容逐字符一致（含缩进），且在文件中唯一——"
                           "所以 search 文本必须逐字符复制自刚刚 read_file 返回的带行号原文，没读过文件不许调用本工具；"
                           "锚点不唯一时在 search 里多带几行上下文。"
                           "修改成功后会返回修改点附近的带行号 snippet，可直接核对而无需再次 read_file。"
                           "单处示例：apply_patch {\"path\": \"calc.py\", \"search\": \"return a - b\", \"replace\": \"return a + b\"}；"
                           "批量示例：apply_patch {\"path\": \"calc.py\", \"edits\": [{\"search\": \"...\", \"replace\": \"...\"}, {\"search\": \"...\", \"replace\": \"...\"}]}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区的路径"},
                    "search": {"type": "string", "description": "单处修改时要被替换的原文（逐字符精确匹配）"},
                    "replace": {"type": "string", "description": "单处修改时替换后的新内容"},
                    "edits": {
                        "type": "array",
                        "description": "同文件多处修改时的原子替换列表（传入 edits 时忽略顶层 search/replace）",
                        "items": {
                            "type": "object",
                            "properties": {
                                "search": {"type": "string"},
                                "replace": {"type": "string"},
                            },
                            "required": ["search", "replace"],
                        },
                    },
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_dir",
            "description": "列出工作区内某个目录的内容（文件名、类型、大小），每个文件名只列一层。"
                           "什么时候用：接到新任务先看一眼工作区结构；read_file 报「文件不存在」时核对真实路径。"
                           "什么时候不用：找代码符号（函数/类/变量名）用 grep；看文件内容用 read_file。"
                           "示例：list_dir {\"path\": \"src\"}；根目录直接 list_dir {}。",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "description": "相对工作区的目录路径，默认列出根目录"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "grep",
            "description": "在工作区文件内容中做正则搜索，返回全部匹配行（file + line + 带行号原文），最多 50 条。"
                           "什么时候用：定位函数/类的定义与所有调用点、找报错信息来源、找配置项——先 grep 定位再 read_file 精读。"
                           "什么时候不用：已经知道文件和大概位置时直接 read_file 的 offset/limit；浏览目录结构用 list_dir。"
                           "pattern 是 Python 正则；path 可限定目录或单个文件。"
                           "示例：grep {\"pattern\": \"def \\\\w+\\\\(\", \"path\": \"src\"} 列出 src 下所有函数定义行。",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "正则表达式，如 'add\\\\(' 查 add 的调用点"},
                    "path": {"type": "string", "description": "限定搜索的目录或文件（可精确到单个文件），默认整个工作区"},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_bash",
            "description": "在工作区目录里执行一条 shell 命令（默认 30 秒超时，可用 timeout 参数放宽到最多 600 秒；"
                           "输出超长时保留尾部 8000 字符）。"
                           "什么时候用：跑程序/测试验证改动、git status、pip list 这类检查。"
                           "什么时候不用：能被专用工具做的事——读文件用 read_file（不要 cat，前者带行号且受限工作区内）、"
                           "搜索用 grep（不要 grep 命令，专用的会返回结构化结果）、改文件绝不走 sed/echo 重定向。"
                           "调用前先用一句话说明这条命令的目的；预期输出很长时主动接 head/tail 缩窄。"
                           "慢命令（npm/pip install、pytest、构建）请显式传 timeout，别让它被默认的 30 秒掐断；"
                           "装包类可再加 --no-audit/--prefer-offline 等提速开关。"
                           "高危命令（rm -rf、sudo、git push 等）会先弹卡请求用户确认，拒绝会带原因返回。"
                           "示例：run_bash {\"command\": \"python3 demo.py\"}；"
                           "run_bash {\"command\": \"npm install\", \"timeout\": 300}；"
                           "长输出如 run_bash {\"command\": \"ls -la | head -30\"}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "workdir": {"type": "string", "description": "项目内的相对工作目录，默认项目根"},
                    "command": {"type": "string", "description": "要执行的 shell 命令"},
                    "timeout": {"type": "integer",
                                "description": "超时秒数，默认 30、上限 600。安装/构建/测试等慢命令请显式调大"},
                },
                "required": ["command"],
            },
        },
    },
]

CODE_TOOL_REGISTRY = {
    "read_file": read_file,
    "write_file": write_file,
    "apply_patch": apply_patch,
    "list_dir": list_dir,
    "grep": grep,
    "run_bash": run_bash,
}

# 工具元数据 read_only：该工具是否只读（不改动工作区/会话的任何状态）。
# read_file / list_dir / grep 只打开文件读 → True，可被 Agent 安全地并行执行；
# write_file / apply_patch 真的会写、run_bash 是任意 shell 命令（无法证明它
# 不写，哪怕看起来只是 cat/ls）→ False，必须串行。
# tools.py 会把这份表并入全局 TOOL_READ_ONLY，Agent 的分组调度以它为准。
CODE_TOOL_READ_ONLY = {
    "read_file": True,
    "write_file": False,
    "apply_patch": False,
    "list_dir": True,
    "grep": True,
    "run_bash": False,
}
