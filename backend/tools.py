"""
工具层（Tools / Function Calling）
==================================

LLM 本身只会"生成文字"，改不了文件、跑不了命令。
工具就是给 Agent 装上的"手脚"：

  1. schema —— JSON 格式的"说明书"，随每次请求发给 LLM。
     LLM 靠它知道有哪些工具、各自做什么、参数怎么填。
  2. 实现   —— 真正干活的 Python 函数，由 Agent 在【本地】执行，
     再把执行结果作为消息塞回对话，LLM 下一轮就能"看到"结果。

一个工具什么时候被调用、传什么参数，是 LLM 决定的；
但真正执行的一定是我们本地的 Python 代码 —— 这就是 Function Calling 的本质。

工具面收敛原则（对齐 Claude Code / ZCode 的"少而强"）：能被 run_bash 覆盖的
小工具不单列（早期 demo 工具 calculator / current_time / get_weather 已移除，
时间改为 system 消息注入，见 agent._system_content）——每个工具的 schema 都
随每次请求全量发送，砍掉冗余工具就是省上下文。
"""

import inspect
import json
from dataclasses import dataclass, field
from pathlib import Path

# ---------------------------------------------------------------------------
# 第一部分：工具实现（普通 Python 函数，返回值统一转成字符串）
# ---------------------------------------------------------------------------


# 任务清单工具（todo_write）：长任务的可见进度条
# 对齐 Claude Code TodoWrite / ZCode todo.ts 的设计：模型把多步任务拆成清单，
# 随进度更新状态（pending → in_progress → done）。清单内容存在 ToolContext
# （会话隔离），同时 Agent 依据返回值产出 todo_update 事件推给前端渲染清单卡——
# 用户不用翻执行过程就能看到"现在做到第几步、还剩什么"。
# ---------------------------------------------------------------------------

_TODO_STATUS = ("pending", "in_progress", "done")


def todo_write(todos: list, ctx: "ToolContext" = None) -> str:
    """整体替换当前会话的任务清单。todos：[{content, status}]。

    每次都发全量清单（而不是增量改动）——模型端"一次写全"比"记住上次再改"
    更不易漂移，这也是 CC TodoWrite 的取舍。校验：status 必须合法、content
    非空；同一时刻至多一条 in_progress（多出的自动降为 pending，不报错——
    提示即可，别让格式小错打断任务流）。
    """
    if not isinstance(todos, list) or not todos:
        return error_result("todos 必须是非空数组",
                            "示例：{\"todos\": [{\"content\": \"读代码\", \"status\": \"done\"}]}；"
                            "任务全部完成或不再需要清单时传 [{\"content\": \"(cleared)\", \"status\": \"done\"}] 或说明已清空")
    clean, in_progress_seen = [], False
    for i, t in enumerate(todos):
        if not isinstance(t, dict) or not str(t.get("content") or "").strip():
            return error_result(f"第 {i + 1} 项缺少 content",
                                "每项须为 {\"content\": 任务描述, \"status\": pending|in_progress|done}")
        status = str(t.get("status") or "pending")
        if status not in _TODO_STATUS:
            return error_result(f"第 {i + 1} 项 status 非法: {status}",
                                "status 只允许 pending / in_progress / done")
        if status == "in_progress":
            if in_progress_seen:
                status = "pending"  # 多个 in_progress 自动降级（首个保留）
            in_progress_seen = True
        clean.append({"content": str(t["content"]).strip()[:200], "status": status})
    if ctx is not None:
        ctx.todos = clean
    done = sum(1 for t in clean if t["status"] == "done")
    return json.dumps({"ok": True, "todos": clean,
                       "progress": f"{done}/{len(clean)}"}, ensure_ascii=False)


def error_result(error: str, hint: str = "", *, code: str = "") -> str:
    """统一失败信封：{ok:false, error, hint?, error_code?}。

    所有工具的失败（参数错误/执行异常/权限拒绝 permissions.rejection_result）
    共用这一个结构，模型只需要学一次「ok:false → 读 error 与 hint 改道」。
    error 说明为什么失败；hint 给下一步建议（换路径/换工具/先侦察），
    让模型改道而不是原样重试。

    code 是可机读的失败分类（与 code_tools._err 同一口径）：模型不必再猜
    "是路径错了还是根本不是图片"，也便于 Casey 一眼分开"服务不可用"与
    "本次动作失败"这两类完全不同的故障。
    """
    payload = {"ok": False, "error": error}
    if code:
        payload["error_code"] = code
    if hint:
        payload["hint"] = hint
    return json.dumps(payload, ensure_ascii=False)


# ---------------------------------------------------------------------------
# 第二部分：工具 schema（发给 LLM 的"说明书"，格式与 OpenAI 兼容接口一致）
# ---------------------------------------------------------------------------

TOOL_SCHEMAS: list[dict] = []

# ---------------------------------------------------------------------------
# 第二部分：注册表 + 统一执行器（Agent 只跟这里打交道）
# ---------------------------------------------------------------------------

@dataclass
class ToolContext:
    """工具执行上下文：一次工具调用能"看见"的全部环境。

    图片和看图后端曾经是本模块的两个模块级全局变量——两个会话并发执行
    analyze_image 时，后设置的图片列表会覆盖先设置的，A 会话的模型可能
    拿到 B 会话的图。教训：工具层不持有任何"当前请求"状态，状态挂在
    调用方（Agent 实例）上，随每次 execute_tool 显式传入。
    """

    file_observations: object = None              # Agent 会话内读取版本；独立工具调用可不提供
    environment_blocked: bool = False
    environment_path: str | None = None          # 本轮确认的项目 Python 路径
    workspace: Path | None = None               # 本会话的工作区（文件/命令工具的边界）
    images: list = field(default_factory=list)  # 本轮用户消息附带的图片（OpenAI content 部分）
    todos: list = field(default_factory=list)   # 本会话任务清单（todo_write 维护，会话隔离）
    vision_backend: object = None               # fn(image_parts, question) -> str，由 app.py 注入
    browser: object = None                      # BrowserManager（browser_tools），由 agent.py 按
                                                # 会话注入；工具层不持有实例（与会话生命周期同寿）
    executor: object = None                     # 命令执行提供者（executor.py seam）：None =
                                                # 本机子进程；换 Docker 沙箱即注入新提供者
    session_id: str | None = None               # 本会话 id（文档工具据此确定文档归属）
    tool_result_reader: object = None           # fn(rel_path, offset, limit) -> dict：
                                                # 落盘工具结果的读侧实现（db.read_tool_result，
                                                # app.py 注入）。None = 无读回能力
    subagent_runner: object = None              # fn(tasks: list[str]) -> str：只读子代理
                                                # 运行器（spawn_subagent 用，支持并行扇出）。
                                                # Agent 构造时自装配，工具层不 import
                                                # agent——依赖保持单向
    bridge_roots: object = None                 # fn() -> {前缀: 绝对路径}：沙箱桥接根
                                                # （attachments/、.agent-memory/，物理上
                                                # 在数据区）。Agent 构造时自装配；文件
                                                # 工具经 code_tools._resolve 放行这些前缀
    cancel_event: object = None                 # threading.Event | None：本轮停止开关。
                                                # run_bash 把它交给 Executor，用户点停止
                                                # 时长命令的进程组立即被杀，而不是等它跑完

TOOL_REGISTRY = {
    "todo_write": todo_write,
}

# ---- 子代理工具（subagent_tools.py）：读侧扇出的独立上下文侦察 ----
from subagent_tools import (SUBAGENT_TOOL_REGISTRY, SUBAGENT_TOOL_READ_ONLY,
                            SUBAGENT_TOOL_SCHEMAS)

TOOL_SCHEMAS += SUBAGENT_TOOL_SCHEMAS
TOOL_REGISTRY.update(SUBAGENT_TOOL_REGISTRY)

# ---- 合并 Coding 工具（code_tools.py）：读写工作区文件、执行命令 ----
from code_tools import (CODE_TOOL_REGISTRY, CODE_TOOL_READ_ONLY, CODE_TOOL_SCHEMAS,
                       format_numbered_lines)

TOOL_SCHEMAS += CODE_TOOL_SCHEMAS
TOOL_REGISTRY.update(CODE_TOOL_REGISTRY)

# ---- 图片识别工具（analyze_image）----
# 设计模式："用工具补偿模型短板"。主模型不支持视觉（或看不清细节）时，
# 由这个工具借一个标记了"视觉"的模型把图片转成文字描述。
#
# 依赖注入：工具层不该知道"有哪些模型、怎么构造客户端"，看图函数由 app.py
# 构造 Agent 时注入（ToolContext.vision_backend）。工具需要的图片数据也不
# 来自模型参数——模型看不见像素，图片列表由 Agent 每轮从用户消息里提取后
# 更新到 ToolContext.images。

def read_tool_result(ref: str, offset: int = 1, limit: int = 0, ctx: ToolContext = None) -> str:
    """分段读回落盘的工具结果全文（结果落盘轻引用的读侧，db.read_tool_result）。

    ref 必须来自工具结果信封里的 full.path——那是结果超长被落盘时留下的引用，
    不是可以凭空构造的文件名。offset/limit 与 read_file 同轴（1 起的行号），
    输出同样带行号。读侧经 ctx.tool_result_reader 注入（agent 存储无关），
    未注入 = 系统未配置，返回可读错误而不是崩溃。
    """
    reader = ctx.tool_result_reader if ctx is not None else None
    if reader is None:
        return error_result("结果阅读后端未配置（系统内部问题，请联系服务部署者）")
    if not ref or not isinstance(ref, str):
        return error_result("ref 不能为空",
                            'ref 取自工具结果信封里的 full.path 字段，例如 {"full": {"path": "..."}}')
    try:
        start = max(1, int(offset or 1))
    except (TypeError, ValueError):
        start = 1
    try:
        limit_n = max(0, int(limit or 0))
    except (TypeError, ValueError):
        limit_n = 0
    try:
        info = reader(ref, start, limit_n)
    except ValueError as e:
        # 越界路径 / 空区间：给出可操作的改道建议
        return error_result(str(e),
                            "ref 必须逐字符取自工具结果信封里的 full.path，不要自己拼造路径；"
                            "起始行不要超过全文行数")
    except Exception as e:
        return error_result(f"{type(e).__name__}: {e}", "读盘失败，可稍后重试或改用其它工具")
    lines, total = info["lines"], info["total_lines"]
    content = format_numbered_lines(lines, start)
    shown_end = (info.get("shown") or [start, start + len(lines) - 1])[1]
    if shown_end < total:
        content += (f"\n...[已截断：全文共 {total} 行，本次显示第 {start}-{shown_end} 行。"
                    f"继续读取请传 offset={shown_end + 1}]")
    return json.dumps({"ok": True, "ref": ref, "result": content,
                       "total_lines": total, "shown": [start, shown_end]},
                      ensure_ascii=False)


TOOL_SCHEMAS.append({
    "type": "function",
    "function": {
        "name": "read_tool_result",
        "description": "分段读回落盘的工具结果全文。什么时候用：某个工具结果超长被落盘时"
                       "（结果末尾会有「完整原文已落盘：<path>」提示并带 full.path 引用），"
                       "预览部分不够用、需要看余下内容时。"
                       "ref 必须逐字符取自该信封的 full.path 字段，不要自己拼造路径；"
                       "offset/limit 按行分段（1 起的行号），返回带行号原文。"
                       "示例：read_tool_result {\"ref\": \"<full.path>\", \"offset\": 1, \"limit\": 200}。",
        "parameters": {
            "type": "object",
            "properties": {
                "ref": {"type": "string",
                        "description": "结果引用路径，逐字符取自工具结果信封里的 full.path"},
                "offset": {"type": "integer", "description": "起始行号（1 起），默认 1"},
                "limit": {"type": "integer", "description": "最多读的行数，默认 0 = 读到末尾"},
            },
            "required": ["ref"],
        },
    },
})
TOOL_REGISTRY["read_tool_result"] = read_tool_result  # 只读盘上的结果文件（read_only 标记见 TOOL_READ_ONLY）


# analyze_image 从磁盘读图的上限与格式表。
# 上限取 10MB：与「用户消息附件」那侧不同——那边受单条消息 base64 总长约束
# （MAX_IMAGE_B64≈6MB→原图约 4.5MB），这里是本地读盘不占消息体，给运行中
# 生成的截图/下载图更宽的口子；再大就建议先压缩，别把整包塞给视觉模型。
IMAGE_PATH_MAX_BYTES = 10 * 1024 * 1024

# 扩展名一律不可信：格式只看文件头魔数（见 _sniff_image_mime）。
# webp 的魔数是 RIFF....WEBP，第二段要在偏移 8 处另判，所以单独处理。
_IMAGE_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)


def _sniff_image_mime(head: bytes) -> str:
    """按文件头认出图片格式；认不出返回空串（调用方按"不是图片"处理）。

    只放行视觉模型普遍支持的 png/jpeg/webp/gif。bmp/tiff 之类虽然也是图片，
    但上游模型常直接拒收，放行只会把错误推迟到更难懂的地方。
    """
    for magic, mime in _IMAGE_MAGIC:
        if head.startswith(magic):
            return mime
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return ""


def _image_part_from_path(path: str, ctx: "ToolContext") -> tuple:
    """从工作区（含 attachments/、.agent-memory/ 桥接区）读一张图，转成 image_url part。

    复用 code_tools 的 _resolve：路径安全边界与 read_file 完全同一套（只认
    工作区与桥接前缀，越界报错），这里不另开第二条放行规则——工具能读盘看图，
    不能因此变成"能读任意文件"。

    返回 (part, None) 或 (None, 失败信封字符串)。
    """
    from code_tools import _bridge_roots, _resolve, _ws  # 延迟导入：tools.py ↔ code_tools 互相引用

    try:
        p = _resolve(path, _ws(ctx), _bridge_roots(ctx))
    except ValueError as e:  # 越界 / 空路径
        return None, error_result(str(e),
                                  "只能读工作区内的文件（用相对路径，如 shot.png；"
                                  "会话附件用 attachments/xxx）",
                                  code="PATH_DENIED")
    # 兼容脚本直接写到工作区物理 .scratch/ 目录（而 _resolve 优先桥接到 data/scratch/<sid>/）的情况：
    # 仅在桥接目标不存在且相对路径在工作区安全边界内时回退检查工作区物理路径。
    if not p.exists():
        try:
            alt = _resolve(path, _ws(ctx), {})
            if alt.exists() and not alt.is_dir():
                p = alt
        except ValueError:
            pass
    if not p.exists():
        return None, error_result(
            f"文件不存在：{path}",
            "先用 list_dir 查看工作区的真实目录结构确认路径；若图是脚本刚生成的，"
            "确认脚本确实把它写进了工作区（而不是临时目录或工作区外）",
            code="PATH_NOT_FOUND")
    if p.is_dir():
        return None, error_result(f"{path} 是目录不是图片文件", "用 list_dir 看目录里有哪些图片文件")
    size = p.stat().st_size
    if size == 0:
        return None, error_result(f"{path} 是空文件（0 字节）",
                                  "截图/下载可能没成功落盘，重跑生成步骤或换个输出路径",
                                  code="NOT_AN_IMAGE")
    if size > IMAGE_PATH_MAX_BYTES:
        return None, error_result(
            f"图片过大：{path} 有 {size / 1048576:.1f}MB，上限 {IMAGE_PATH_MAX_BYTES // 1048576}MB",
            "先用 run_bash 压缩或裁剪（如 sips -Z 1600 in.png --out small.png，或 "
            "python 里用 PIL resize），再分析压缩后的文件",
            code="IMAGE_TOO_LARGE")
    with p.open("rb") as f:
        data = f.read()
    mime = _sniff_image_mime(data[:16])
    if not mime:
        return None, error_result(
            f"{path} 不是可识别的图片（按文件头判断，扩展名不可信）",
            "只支持 png/jpeg/webp/gif。若这是下载来的 svg/pdf/压缩包里的图，先转换/解压；"
            "若想直接看文本内容，改用 read_file",
            code="NOT_AN_IMAGE")
    import base64
    url = f"data:{mime};base64,{base64.b64encode(data).decode()}"
    return {"type": "image_url", "image_url": {"url": url}}, None


def analyze_image(image_id: str = "", question: str = "请详细描述这张图片的内容",
                  path: str = "", ctx: ToolContext = None) -> str:
    """看图：用户消息里的附件（image_id）或工作区里的图片文件（path）。

    path 是本工具最常被需要的入口——截图、验证码、渲染效果图、折线图，agent
    常常是自己用 run_bash 生成/下载到工作区的，以前只能干瞪眼。显式传 path
    时以 path 为准，不再回退浏览器截图（避免"想看的文件不存在"却悄悄分析
    了另一张图这种最坏的静默错位）。
    """
    source = ""
    if path:
        part, fail = _image_part_from_path(str(path), ctx)
        if fail:
            return fail
        images, index, source = [part], 0, str(path)
    else:
        images = ctx.images if ctx is not None else []
        if not images:
            # 没传 path 且消息里没图时，回退浏览器最近一次截图：browser_screenshot
            # 之后 agent 调本工具即可"看见"页面（browser_tools 把 base64 挂在
            # ctx.browser 上）。新路径优先，这条回退保持不变以兼容旧调用习惯。
            shot = getattr(getattr(ctx, "browser", None), "last_shot_b64", None) if ctx is not None else None
            if not shot:
                return error_result(
                    "既没有传 path，当前消息也没有附带图片，浏览器也没有最新截图",
                    "看工作区里的图片请传 path（如 {\"path\": \"shot.png\"}）；看网页请先调 "
                    "browser_screenshot（可带 to_path 存盘）再调本工具；看用户刚发的图用 image_id",
                    code="NO_IMAGE")
            images = [{"type": "image_url", "image_url": {"url": f"data:image/png;base64,{shot}"}}]
            index, source = 0, "browser_screenshot"
        else:
            # image_id：'1'/'2'/... 按用户消息中图片出现顺序；空值默认第一张
            digits = "".join(ch for ch in str(image_id) if ch.isdigit())
            index = (int(digits) - 1) if digits else 0
            if index < 0 or index >= len(images):
                index = 0
            source = f"message_image_{index + 1}"
    backend = ctx.vision_backend if ctx is not None else None
    if backend is None:
        return error_result("图片识别后端未配置（系统内部问题，请联系服务部署者）")
    try:
        description = backend([images[index]], question)
    except RuntimeError as e:
        # 视觉模型调用失败：把原因交回主模型，让它告知用户怎么办
        return error_result(f"视觉模型调用失败：{e}",
                            "请在「管理模型」里给某个模型勾选'视觉'并确保其 Key 可用，然后重试")
    payload = {"ok": True, "result": description}
    if path:
        payload["path"] = source
    else:
        payload["image_id"] = str(index + 1)
    return json.dumps(payload, ensure_ascii=False)


TOOL_SCHEMAS.append({
    "type": "function",
    "function": {
        "name": "todo_write",
        "description": "维护当前任务的待办清单（整体替换）。多步任务（≥3 步或需要跨多轮工具调用）"
                       "开始时先写全清单，每完成一步就更新状态：pending 待做 / in_progress 进行中"
                       "（同一时刻至多一条）/ done 已完成。简单问答、单步任务不要用。"
                       "示例：{\"todos\": [{\"content\": \"定位 bug\", \"status\": \"done\"},"
                       "{\"content\": \"修复并验证\", \"status\": \"in_progress\"}]}。",
        "parameters": {
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "description": "全量清单，每次调用都发完整列表",
                    "items": {
                        "type": "object",
                        "properties": {
                            "content": {"type": "string", "description": "任务项描述（≤200 字）"},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "done"],
                                       "description": "状态"},
                        },
                        "required": ["content", "status"],
                    },
                },
            },
            "required": ["todos"],
        },
    },
})

TOOL_SCHEMAS.append({
    "type": "function",
    "function": {
        "name": "analyze_image",
        "description": "识别/分析一张图片：描述内容、定位细节或读出图中文字。你（主模型）看不到图片像素，"
                       "凡需要看图都必须调它。图片来源三选一，问答里按需选："
                       "① path —— 工作区里的图片文件（你自己用 run_bash 截的图、下载的图、"
                       "browser_screenshot 带 to_path 存下的图），支持 png/jpeg/webp/gif，"
                       "按文件头识别、扩展名不可信，单张上限 10MB；"
                       "② image_id —— 用户这条消息里的附件，'1' 是第一张、留空默认第一张；"
                       "③ 都不传 —— 回退浏览器最新截图（等价于先 browser_screenshot 再调本工具）。"
                       "question 写具体想了解什么，问得越准答案越有用。"
                       "示例：{\"path\": \"shot.png\", \"question\": \"验证码是几位数字？\"}、"
                       "{\"image_id\": \"1\", \"question\": \"图中的报错文字是什么\"}。",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string",
                         "description": "工作区内的图片路径（相对路径，如 shot.png、out/chart.webp）；"
                                        "显式传它时优先于 image_id，不再回退浏览器截图"},
                "image_id": {"type": "string",
                             "description": "用户消息里第几张图：'1' 是第一张；留空默认第一张"},
                "question": {"type": "string",
                             "description": "你想从这张图里了解什么，例如'图中有什么文字'；不填则返回整体描述"},
            },
            "required": [],
        },
    },
})
TOOL_REGISTRY["analyze_image"] = analyze_image

def read_skill(id: str, ctx: ToolContext | None = None) -> str:
    """按技能 ID 或名称读取完整 SKILL.md 指令（支持项目、个人与本机全局技能）。"""
    import db
    import skills

    ident = str(id or "").strip()
    if not ident:
        return error_result("请提供要读取的技能 id（如 global:agent-reach）")
    uid = getattr(ctx, "user_id", None) if ctx is not None else None
    if not uid and ctx is not None and ctx.session_id:
        try:
            uid = db.session_owner(ctx.session_id)
        except Exception:
            uid = None
    uid = int(uid or 1)
    project = str(ctx.workspace) if (ctx is not None and ctx.workspace) else None

    skill = None
    try:
        skill = skills.read(uid, ident, project)
    except (FileNotFoundError, ValueError):
        # 容错：允许模型直接传短名/slug（如 "agent-reach"）或技能显示名
        low = ident.lower()
        for cand in skills.listing(uid, project, summary=True, diagnostics=[]):
            if (cand.get("id", "").lower() == low
                    or cand.get("slug", "").lower() == low
                    or cand.get("name", "").lower() == low):
                skill = skills.read(uid, cand["id"], project)
                break
    if not skill:
        return error_result(f"未找到技能：{ident}", hint="请从系统提示词的【可用技能库（Skills）】列表中选择准确的 id")

    payload = {
        "ok": True,
        "id": skill["id"],
        "name": skill["name"],
        "source": skill["source"],
        "result": skill["body"],
    }
    if skill.get("path"):
        payload["path"] = skill["path"]
    return json.dumps(payload, ensure_ascii=False)


TOOL_SCHEMAS.append({
    "type": "function",
    "function": {
        "name": "read_skill",
        "description": "读取指定技能的完整 SKILL.md 使用规范（支持项目技能、个人技能以及本机全局 ~/.agents/skills、~/.claude/skills、~/.codex/skills 中的技能）。"
                       "当任务命中系统提示词【可用技能库（Skills）】中的某个技能时，先调用本工具读取完整指令再按规范执行。",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string",
                       "description": "技能标识，如 'global:agent-reach'、'agent-reach' 或项目/个人技能 id"},
            },
            "required": ["id"],
        },
    },
})
TOOL_REGISTRY["read_skill"] = read_skill

# ---- 文档工具（doc_tools.py）：agent 生成 Markdown 文档 ----
from doc_tools import DOC_TOOL_REGISTRY, DOC_TOOL_READ_ONLY, DOC_TOOL_SCHEMAS

TOOL_SCHEMAS += DOC_TOOL_SCHEMAS
TOOL_REGISTRY.update(DOC_TOOL_REGISTRY)

# ---- 附件工具（attachment_tools.py）：读取用户上传的会话附件 ----
from attachment_tools import (ATTACH_TOOL_REGISTRY, ATTACH_TOOL_READ_ONLY,
                              ATTACH_TOOL_SCHEMAS)

TOOL_SCHEMAS += ATTACH_TOOL_SCHEMAS
TOOL_REGISTRY.update(ATTACH_TOOL_REGISTRY)

# ---- 浏览器工具（browser_tools.py）：内置 Chromium 验证/登录/调研 ----
# 可选依赖：playwright 未安装时工具返回可读安装指引，不影响其它功能
from browser_tools import (BROWSER_TOOL_REGISTRY, BROWSER_TOOL_READ_ONLY,
                           BROWSER_TOOL_SCHEMAS)

TOOL_SCHEMAS += BROWSER_TOOL_SCHEMAS
TOOL_REGISTRY.update(BROWSER_TOOL_REGISTRY)

# ---------------------------------------------------------------------------
# 工具元数据：read_only（是否只读、能否并行）
#
# 标记原则：只有"对工作区与会话状态零写入"的工具才标 True——
# read_file / list_dir / grep 只打开文件读，todo_write 只写 ToolContext 内存，
# 它们与同组其它只读工具并行执行的结果和串行完全一致。
# 其余一律 False（按写操作串行）：write_file / apply_patch / run_bash 真的
# 会写；analyze_image 虽不写工作区，但要出网/跨模型调用，保守起见也不并行。
# Agent 的分组调度完全依据这份表（见 agent.py）。
# ---------------------------------------------------------------------------

TOOL_READ_ONLY = {
    "analyze_image": False,
    # todo_write 只写 ToolContext 内存（不碰工作区/不出网），并行安全
    "todo_write": True,
    # read_tool_result 只读盘上的结果文件（路径校验在 db.read_tool_result）
    "read_tool_result": True,
    "read_skill": True,
}
TOOL_READ_ONLY.update(CODE_TOOL_READ_ONLY)  # 并入 coding 工具的标记（同样的合并方式）
TOOL_READ_ONLY.update(DOC_TOOL_READ_ONLY)   # 并入文档工具（create_doc 为非只读，走串行）
TOOL_READ_ONLY.update(ATTACH_TOOL_READ_ONLY)  # 并入附件工具（list/read_attachment 均只读）
TOOL_READ_ONLY.update(BROWSER_TOOL_READ_ONLY)  # 并入浏览器工具（全部非只读：出网/改页面状态）
TOOL_READ_ONLY.update(SUBAGENT_TOOL_READ_ONLY)  # 并入子代理工具（spawn_subagent 串行，见其注释）

def is_read_only(name: str) -> bool:
    """name 是否只读工具。未知工具返回 False——没有元数据就当写操作走串行，永远站在安全侧。"""
    spec = TOOL_SPECS.get(name)
    if spec is not None:
        return spec.read_only
    return bool(TOOL_READ_ONLY.get(name))


def is_concurrent_safe(name: str) -> bool:
    """能否与同组只读调用并行（调度器唯一判据，来自 ToolSpec）。"""
    spec = TOOL_SPECS.get(name)
    if spec is not None:
        return spec.read_only and spec.concurrent_safe
    return bool(TOOL_READ_ONLY.get(name))


def tool_permission(name: str) -> str:
    """该工具的默认权限策略（ToolSpec.permission：read/allow/write/rules）。"""
    return spec_for(name).permission


def tool_spec(name: str):
    """按名字取统一 ToolSpec（未知工具返回安全侧默认规格）。"""
    return spec_for(name)


def tool_schema(name: str) -> dict | None:
    """按名字查工具的 parameters 定义。

    仅在参数解析失败路径调用（失败是例外不是常态，线性扫一遍无所谓）：
    把期望参数形状随失败信封回传，模型在同一轮就能自行修正参数重试，
    不必"猜字段名 → 再错一轮 → 再猜"。未知工具返回 None（错误信封不带
    schema 字段）。
    """
    for s in TOOL_SCHEMAS:
        fn = s.get("function") or {}
        if fn.get("name") == name:
            return fn.get("parameters")
    return None


def execute_tool(name: str, arguments: dict, ctx: ToolContext | None = None) -> str:
    """按名字执行工具。

    注意：工具报错时【不抛异常】，而是按统一失败信封 {ok:false, error, hint?}
    返回给 LLM——模型看到原因与建议才能自行纠正（换参数重试 / 换个工具 /
    直接告知用户），绝不静默失败。

    ctx：本次调用的执行上下文（工作区、图片、看图后端），由 Agent 注入。
    声明了 ctx 形参的工具才拿到它。ctx 不出现在 schema 里——"在哪个工作区
    干活"是会话属性，由服务端决定，不该是模型可填的参数。
    """
    func = TOOL_REGISTRY.get(name)
    if func is None:
        return error_result(f"未知工具：{name}", "确认工具名是否在系统提供的工具清单里（区分大小写）")
    try:
        if "ctx" in inspect.signature(func).parameters:
            return func(**arguments, ctx=ctx)
        return func(**arguments)
    except TypeError as e:  # 参数缺失/多传/类型不对：统一转信封，并附上期望 schema
        # 让模型在同一轮对照修正、原样重试（DeepSeek harness 的"错误带 schema
        # 回传"模式）。schema 可选：未知工具没有定义可附。
        payload = {"ok": False, "error": f"参数不匹配: {e}",
                   "hint": "对照 schema 核对参数名与类型后重试"}
        schema = tool_schema(name)
        if schema:
            payload["schema"] = schema
        return json.dumps(payload, ensure_ascii=False)
    except Exception as e:
        return error_result(f"{type(e).__name__}: {e}", "执行失败，可调整参数重试或换用其它工具")


def describe_tools() -> str:
    """列出工具清单（启动横幅用）。"""
    return "\n".join(f"  - {s['function']['name']}: {s['function']['description']}" for s in TOOL_SCHEMAS)

# Project-bound database tools share the workbench's read-only executor.
from database_tools import REGISTRY as DATABASE_TOOLS, SCHEMAS as DATABASE_SCHEMAS
TOOL_REGISTRY.update(DATABASE_TOOLS)
TOOL_SCHEMAS.extend(DATABASE_SCHEMAS)

# 纯代码/CLI 编程场景的精简核心工具集（9 个工具，Schema 体积较全量 24 工具减半，
# 避免浏览器/数据库/文档工具白占首轮上下文并诱导误调）。
CODING_CORE_TOOLSET: frozenset[str] = frozenset({
    "read_file",
    "write_file",
    "apply_patch",
    "list_dir",
    "grep",
    "run_bash",
    "read_tool_result",
    "todo_write",
    "spawn_subagent",
})
TOOL_READ_ONLY.update({name: name not in ("database_execute", "database_save_connection") for name in DATABASE_TOOLS})
# 统一规格表（tool_specs.py）是调度/权限的唯一事实来源：并入后覆盖上面各模块
# 的零散标记，保证 is_read_only / is_concurrent_safe / permissions 读同一份数据。
from tool_specs import TOOL_SPECS, spec_for, read_only_names, write_tool_names
TOOL_READ_ONLY.update({name: spec_for(name).read_only for name in TOOL_SPECS})
