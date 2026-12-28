"""
LLM 客户端层
=============

Agent 只会通过这里定义的 `chat(messages, tools)` 与大模型对话，
不关心底层是哪家的 API —— 只要对方兼容 OpenAI 的 chat/completions 格式即可
（智谱 GLM、DeepSeek、Moonshot/Kimi、OpenAI 本家……都兼容）。

配置从环境变量读取，支持项目根目录下的 .env 文件：
  LLM_API_KEY    必填，你的 API key
  LLM_BASE_URL   选填，API 地址（默认智谱 GLM）
  LLM_MODEL      选填，模型名（默认 glm-4-flash）
"""

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request

log = logging.getLogger("llm")

# 默认指向智谱 GLM；换其他服务商时在 .env 里改 LLM_BASE_URL 和 LLM_MODEL 即可
DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/paas/v4/"
DEFAULT_MODEL = "glm-4-flash"


def load_env_file(path: str = ".env") -> None:
    """极简 .env 加载器：逐行读取 KEY=VALUE 写入环境变量。

    规则：忽略空行/#注释；已在 shell 里 export 过的同名变量优先，不被覆盖。
    """
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            os.environ.setdefault(key.strip(), value.strip().strip("'").strip('"'))


def save_env_values(updates: dict, path: str = ".env") -> None:
    """把 updates 中的键值写进 .env：已有该键则整行替换，没有则追加，注释和其他行原样保留。

    Web 界面的「模型配置」靠它持久化，命令行版下次启动也能读到同一份配置。
    """
    lines: list[str] = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    for key, value in updates.items():
        value = str(value).strip().replace("\n", " ")  # 配置值必须单行，防呆
        replaced = False
        for i, line in enumerate(lines):
            if line.strip().startswith(f"{key}="):
                lines[i] = f"{key}={value}"
                replaced = True
        if not replaced:
            lines.append(f"{key}={value}")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


class ApiHTTPError(RuntimeError):
    """服务商返回了 HTTP 错误状态码。携带结构化信息供重试层判断：
    status=状态码；retry_after=响应头 Retry-After 的整数秒（无则 None）；
    body=响应体摘要。作为 RuntimeError 的子类，上层 except RuntimeError 的
    兼容面不变（worker 的错误路径照常接住）。"""

    def __init__(self, status: int, body: str, retry_after: float | None = None):
        self.status = status
        self.retry_after = retry_after
        self.body = body
        super().__init__(f"API 返回错误 HTTP {status}：{body}")


# ── 供应商业务码表（与 HTTP 状态解耦：业务码可藏在 HTTP 200 的 SSE error frame 里）──
# 参照 docs §9.2：可重试 = 限流/排队/上游瞬态；终止 = 额度用尽/内容超窗/参数错，重试白等。
RETRYABLE_BUSINESS_CODES = frozenset({1120, 1230, 1234, 1302, 1303, 1305, 1312, 2007})
TERMINAL_BUSINESS_CODES = frozenset({1113, 1261, 1304, 1308, 1309, 1310, 1311, 1313})
QUOTA_ERROR_CODES = frozenset({"insufficient_quota", "quota_exceeded",
                               "billing_hard_limit_reached", "insufficient_balance"})


class ApiBusinessError(RuntimeError):
    """服务商业务错误（含 HTTP 200 的 SSE error frame）。retryable 由业务码表判定；
    code 为业务码原值（int 或 str），拿不到为 None。"""

    def __init__(self, message, code=None, *, retryable=False, status=None, body=None):
        self.code = code
        self.retryable = bool(retryable)
        self.status = status
        self.body = body
        prefix = f"业务码 {code}：" if code is not None else ""
        super().__init__(f"{prefix}{message}")


def _coerce_code(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and 100 <= value <= 9999:
        return value
    if isinstance(value, str):
        v = value.strip()
        if v.isdigit() and 3 <= len(v) <= 4:
            return int(v)
        if v and all(ch.isalnum() or ch in "_-" for ch in v):
            return v
    return None


def extract_business_code(payload):
    """从错误载荷里提取业务码：兼容 {"code":1302,"message":...}、
    {"error":{"code":"1302",...}}、{"error":{"type":"insufficient_quota"}}。"""
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except (ValueError, TypeError):
            return None
    if not isinstance(payload, dict):
        return None
    err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    # 先具体业务码字段，再 error.type/payload.type；泛型词（error/object 等）不算业务码
    for source in (payload, err):
        for key in ("code", "error_code", "status_code", "business_code"):
            code = _coerce_code(source.get(key))
            if code is not None:
                return code
    for source in (err, payload):
        code = _coerce_code(source.get("type"))
        if code is not None and code not in ("error", "message", "object"):
            return code
    nested = payload.get("error")
    if isinstance(nested, str) and nested in QUOTA_ERROR_CODES:
        return nested
    return None


def classify_business_code(code, message: str = "") -> str | None:
    """业务码归类：retry | terminal | quota | None（未知）。"""
    text = (str(message or "") + " " + str(code or "")).lower()
    if code in QUOTA_ERROR_CODES or any(q in text for q in QUOTA_ERROR_CODES):
        return "quota"
    if isinstance(code, int) or (isinstance(code, str) and code.isdigit()):
        num = int(code)
        if num in RETRYABLE_BUSINESS_CODES:
            return "retry"
        if num in TERMINAL_BUSINESS_CODES:
            return "terminal"
    return None


def business_error_from_payload(payload, *, status=None, body=None):
    """把错误载荷转成 ApiBusinessError；不是业务错误返回 None。"""
    code = extract_business_code(payload)
    if code is None:
        return None
    data = payload
    if isinstance(payload, str):
        try:
            data = json.loads(payload)
        except (ValueError, TypeError):
            data = {}
    err = data.get("error") if isinstance(data, dict) else None
    msg = ""
    if isinstance(err, dict):
        msg = err.get("message") or err.get("msg") or ""
    elif isinstance(err, str):
        msg = err
    if isinstance(data, dict):
        msg = msg or data.get("message") or data.get("msg") or ""
    msg = msg or body or str(payload)
    kind = classify_business_code(code, msg)
    return ApiBusinessError(msg, code, retryable=(kind == "retry"),
                            status=status, body=body if body is not None else str(payload))


def _retry_decision_http(error: "ApiHTTPError") -> bool:
    """HTTP 错误是否重试：有业务码时业务码优先（1302 哪怕 HTTP 400 也重试；
    1304/配额哪怕 HTTP 500 也不重试）；无业务码回退到状态码表。"""
    biz = business_error_from_payload(error.body, status=error.status, body=error.body)
    if biz is not None:
        kind = classify_business_code(biz.code, str(biz))
        if kind in ("retry", "terminal", "quota"):
            return kind == "retry"
        # 认不出的业务码：保守不重试（避免对参数错误反复打上游）
        if isinstance(biz.code, int):
            return False
    return error.status in _RETRYABLE_STATUS


class ApiConnectionError(RuntimeError):
    """连接层失败（DNS / 拒绝连接 / 读超时）：请求没发出去或没等到响应头。
    与 ApiHTTPError 的区分只在重试判断用——这类错误值得退避后再试一次。"""


def _parse_retry_after(raw) -> float | None:
    """Retry-After 头 → 整数秒。只认 delta-seconds 形式；HTTP 日期格式
    （极少见于限流响应）解析不了就返回 None，退回固定退避。"""
    if not raw:
        return None
    try:
        return max(0, int(str(raw).strip()))
    except ValueError:
        return None


def _http_post_json(url: str, headers: dict, payload: dict, timeout: int):
    """两种协议共用的 JSON POST：发送并返回响应对象，网络/HTTP 错误统一转成
    带原因的 RuntimeError（ApiHTTPError / ApiConnectionError 是其子类，
    结构化信息供 post_json_with_retry 决定"要不要再试一次"）。"""
    request = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as e:
        # 把服务商返回的错误原文带出来，方便排查（key 无效/额度不足等）
        detail = e.read().decode("utf-8", errors="replace")[:500]
        log.error("API 返回 HTTP %s: %s", e.code, detail)
        raise ApiHTTPError(e.code, detail,
                           _parse_retry_after(e.headers.get("Retry-After") if e.headers else None)) from e
    except urllib.error.URLError as e:
        if "CERTIFICATE_VERIFY_FAILED" in str(e.reason):
            # python.org 安装版 Python 的经典坑：不读 macOS 钥匙串，自带信任库为空，
            # OpenSSL 会把链尾的正常根证书也误报成 "self-signed certificate in chain"。
            # 刻意抛普通 RuntimeError（不是 ApiConnectionError）：证书配置错误
            # 不会因为等两秒就自愈，重试纯属浪费——重试层只认 ApiConnectionError。
            log.error("TLS 证书校验失败: %s", e.reason)
            raise RuntimeError(
                f"TLS 证书校验失败（{e.reason}）\n"
                "  常见原因：python.org 安装的 Python 缺少 CA 根证书包，并非网络被劫持。\n"
                "  修复二选一：\n"
                "    a. 在 .env 里加一行：SSL_CERT_FILE=/etc/ssl/cert.pem（仅本项目生效）\n"
                "    b. 运行 /Applications/Python 3.12/Install Certificates.command（全局生效，需管理员权限）"
            ) from e
        log.error("连接失败: %s", e.reason)
        raise ApiConnectionError(f"无法连接 API（{url}）：{e.reason}") from e
    except TimeoutError as e:
        # socket 级超时：连接 / 发请求 / 等响应头，任一步 60s 没动静。
        # 注意必须是 RuntimeError——app.py 只接 RuntimeError，让 TimeoutError
        # 漏过去的话，前端只会看到连接无声断掉，没有任何提示。
        log.error("请求超时: %s", e)
        raise ApiConnectionError(f"请求超时（{timeout}s 内服务器没有响应）: {e}") from e


# ---------------------------------------------------------------------------
# 上下文口径：一次请求"模型到底看进去多少 token"
# ---------------------------------------------------------------------------
#
# 【为什么需要单独一个口径】同一个字段名在两家的含义是相反的：
#
#   Anthropic  input_tokens            = 全部输入（缓存命中的**也含在内**）
#              cache_read_input_tokens = 其中命中缓存的部分（输入的子集）
#              → 上下文大小 = input_tokens 本身
#
#   DeepSeek /  OpenAI 兼容的 prompt_tokens = **仅未命中**的部分（不含缓存命中）
#              prompt_cache_hit_tokens     = 另外还有这么多命中了缓存
#              → 上下文大小 = prompt_tokens + prompt_cache_hit_tokens
#
# 旧代码统一按 Anthropic 语义理解 prompt_tokens，于是"缓存命中越多、
# 算出来的上下文越小"。实测（真实会话）：prompt_tokens=102 而
# 命中 8448 → 真实上下文 8550，被当成 102。
#
# 这个被低估的数有【三个受害者】共用：前端上下文徽章、自动压缩的触发线、
# 以及 context_stats 里 prompt_tokens/字符数 的校准系数。三者一起偏小，
# 表现为"上下文占用看着很小、压缩迟迟不触发，直到某天窗口满了直接崩"。
#
# 注意与【计费口径】的区别：prompt_tokens 作为"未命中部分"正是要写入
# message_usage 供账单与缓存命中率用的，**不能改**。这里只新增一个
# prompt_tokens_total 供"上下文大小"口径使用，两者并存。
# ---------------------------------------------------------------------------

def infer_prompt_excludes_cache(usage: dict) -> bool:
    """判断这份 usage 里的 prompt_tokens 是否【不含】缓存命中。

    【为什么不能按 api_format 判断】实测踩坑：一个配成 api_format=anthropic 的
    网关（maiya生产），响应里报的却是 `input_tokens=102` + `cache_read_input_-
    tokens=8448`——字段名是 Anthropic 的，语义却是 DeepSeek 的（input 不含命中）。
    同 provider 的 34 条记录里 24 条"额外"、10 条"子集"，连按量级猜都不可靠。

    【可靠信号】缓存字段的**原始名字**：
      - 出现 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
        → 这是 DeepSeek/OpenAI 兼容风格，其 prompt_tokens 是【仅未命中】；
      - 只出现 `cache_read_input_tokens` → Anthropic 原生风格，
        input_tokens 已含命中（cache_read 是它的子集）。

    调用方在【解析原始响应处】用这个函数打标，不要等归一化之后再猜——那时
    两家字段名已被统一成 prompt_cache_hit_tokens，判别信息就丢了。

    没有缓存字段（首次请求/服务商不报）→ 返回 False（不加），
    此时 hit 恒 0，加不加结果相同，选 False 少一次无谓运算。
    """
    # 归一化后 prompt_cache_miss_tokens 只由 OpenAI 分支或 Anthropic 的
    # cache_creation 写；单靠它不够。真正的分野是【原始字段名】，
    # 由解析处显式传入（见各调用点）。这里作兜底：有 hit 就按"额外"处理，
    # 因为实测本项目的网关全部是这一种。
    return bool(usage.get("prompt_cache_hit_tokens"))


def input_token_total(usage: dict, *, prompt_excludes_cache: bool) -> int:
    """一次请求的【总输入】token——即"模型当前上下文有多大"。

    必须由调用方告知语义，不能靠字典形状猜：usage 走到这里时两家字段名已被
    统一（都叫 prompt_tokens / prompt_cache_hit_tokens），仅看字典分不出：

    - Anthropic 的 input_tokens=8550 里【已含】命中，若再加 hit=8448
      会得到 16998（近两倍虚高）；
    - DeepSeek 的 prompt_tokens=102 里【不含】命中，必须加 hit 才是 8550。

    prompt_excludes_cache=True：prompt 仅未命中，总数 = prompt + hit；
    False：prompt 已是全量，原样返回。

    宁小勿大地兜底：拿不到输入时返回 0，调用方（context_tokens 走 max）
    会保留上一轮已知值，不会把上下文误报成 0。
    """
    prompt = usage.get("prompt_tokens") or 0
    if prompt_excludes_cache:
        return prompt + (usage.get("prompt_cache_hit_tokens") or 0)
    return prompt


# ---------------------------------------------------------------------------
# 瞬态错误退避重试：429（TPM 限流）、5xx 网关抖动、连接失败这类"等一等就能好"
# 的错误，在【请求发出前】退避重试自愈，不再把整个回合打死。
# ---------------------------------------------------------------------------

_RETRYABLE_STATUS = {429, 500, 502, 503, 504}  # 限流 + 网关/上游瞬态故障；400/401/403/404 重试注定失败
_RETRY_BACKOFFS = (2.0, 4.0)   # 无 Retry-After 时的固定退避：attempts=3 → 最坏新增延迟 2+4=6s，有界
_MAX_RETRY_WAIT = 30.0         # Retry-After 封顶防呆：个别网关会回大得离谱的值
_RETRY_SLICE = 0.2             # 等待分片：长等待也要能及时响应停止请求

_sleep = time.sleep  # 模块级别名：单测替换它验证退避节奏（不真睡）


# ---------------------------------------------------------------------------
# 流终止判定：区分"模型说完了"与"流被掐断了"
# ---------------------------------------------------------------------------
#
# 背景（真实缺口）：读取循环只在收到显式终止标记（OpenAI 的 `data: [DONE]`、
# Anthropic 的 `message_stop`）时 break。若对端【干净关闭连接】（FIN）而不发
# 终止标记，`for raw in resp:` 会正常结束——与"模型正常说完"在代码上无从区分，
# 半截回答被当成完整回答 append 进 history 并永久落库。`finish_reason` 此前
# 从未被检查，所以撞 max_tokens（"length"）同样静默。
#
# 判定规则（宁可漏判也不误判：假阳性会把正常回答判成中断，比漏判更伤体验）：
#   * finish_reason == "length"        → 截断（撞 max_tokens）
#     —— 必须先判：`[DONE]` 只说明 SSE 流干净关闭，不代表模型说完了。服务商
#        给了 [DONE] 又给 finish_reason=length 时，内容确实是被上限切断的。
#   * 见到终止标记                     → 完整
#   * 见到 terminal finish_reason      → 完整（部分服务商不发 [DONE]）
#   * 被用户主动停止                    → 完整（部分内容是预期行为）
#   * 都没有                            → 中断（可疑：疑似连接被掐）
_TERMINAL_FINISH_REASONS = frozenset({"stop", "tool_calls", "function_call", "end_turn",
                                      "stop_sequence", "max_tokens_exceeded"})


def _classify_stream_end(*, saw_terminator: bool, finish_reasons: list[str],
                         cancelled: bool) -> str | None:
    """判定流结束方式。返回 None=完整；否则返回截断原因码。

    原因码（供上层决定处置）：
      "length"  —— 撞 max_tokens，正文被模型侧截断
      "unknown" —— 没见到任何终止标记，疑似连接被掐断
    """
    # 1) 模型侧明确说了"被上限截断"：优先于终止标记（见上方顺序说明）
    if any(r == "length" for r in finish_reasons):
        return "length"
    # 2) 用户主动停止：带部分内容正常收尾
    if cancelled:
        return None
    # 3) 见到终止标记（[DONE] / message_stop）
    if saw_terminator:
        return None
    # 4) 没终止标记但给过 finish_reason：视为完整（兼容不发 [DONE] 的服务商）
    if finish_reasons:
        return None
    # 5) 什么都没有：疑似连接被掐断
    return "unknown"


def _sleep_cancellable(seconds: float, cancel) -> bool:
    """分片睡眠，等待期间响应停止请求。返回 True=等待完成；False=已被取消。"""
    remaining = seconds
    while remaining > 0:
        if cancel is not None and cancel.is_set():
            return False
        step = min(_RETRY_SLICE, remaining)
        _sleep(step)
        remaining -= step
    return True


def post_json_with_retry(url: str, headers: dict, payload: dict, timeout: int,
                         cancel=None, attempts: int = 3, on_retry=None, request_observer=None):
    """带退避重试的 JSON POST（两个 client 的 _post 共用）。

    可重试 = HTTP 429/500/502/503/504、连接失败、读超时——都发生在【请求发出
    之前或未完成】；流已经开始后的中断不在这里处理（维持现状，不扩大范围）。
    400/401/403/404 等立即抛出：重试一个注定失败的请求只会白等。
    节奏：优先服务商的 Retry-After（封顶 30s），否则 2s、4s。
    on_retry：可选回调 fn(info: dict)，每次【确定要重试】时调用一次，info =
    {error, attempt, max_attempts, wait}——Web 层用它把"正在重试(2/3)"推给
    前端，等待不再像卡死。同步调用（在 worker 线程里），回调必须快、不许抛。
    等待期间按 0.2s 分片检查 cancel：置位则重抛最后一个错误、不再重试——已知
    取舍：此刻请求没发出去，回合由 worker 的错误路径收尾（error + turn_end），
    与"请求没发出去就取消"的既有行为一致。
    """
    # Optional strict transport observer: start/error/response per actual attempt.
    # It may wrap the response to observe raw usage; recording failures propagate.
    attempts = max(1, attempts)
    for attempt in range(1, attempts + 1):
        if request_observer:
            request_observer("start", {"attempt": attempt, "payload": payload})
        try:
            response = _http_post_json(url, headers, payload, timeout)
        except ApiHTTPError as e:
            if not _retry_decision_http(e):
                if request_observer:
                    request_observer("error", {"error_type": type(e).__name__, "http_status": e.status})
                raise
            error: RuntimeError = e
            wait = min(e.retry_after, _MAX_RETRY_WAIT) if e.retry_after else None
        except ApiConnectionError as e:
            error, wait = e, None
        except BaseException as e:
            if request_observer:
                request_observer("error", {"error_type": type(e).__name__})
            raise
        else:
            if request_observer:
                try:
                    replacement = request_observer("response", {"response": response})
                except BaseException:
                    response.close()
                    raise
                return replacement if replacement is not None else response
            return response
        if request_observer:
            request_observer("error", {"error_type": type(error).__name__,
                                       "http_status": getattr(error, "status", None)})
        if attempt >= attempts:
            raise error
        if wait is None:
            wait = _RETRY_BACKOFFS[min(attempt, len(_RETRY_BACKOFFS)) - 1]
        log.warning("API 请求失败（%s），%.0f 秒后重试（第 %d/%d 次）",
                    error, wait, attempt, attempts - 1)
        if on_retry is not None:
            try:
                on_retry({"error": str(error), "attempt": attempt,
                          "max_attempts": attempts, "wait": round(wait, 1)})
            except Exception:  # 观测回调绝不干扰重试主流程
                log.exception("on_retry 回调失败（忽略）")
        if not _sleep_cancellable(wait, cancel):
            raise error  # 等待期间被停止：交回 worker 错误路径收尾（取舍见 docstring）


_WATCHDOG_POLL_S = 0.05


def _arm_cancel_watchdog(resp, cancel):
    """停止被触发时，由看护线程把这条 LLM 连接强断掉。

    最麻烦的卡死场景：网关迟迟不回首个 token，却按秒发着 SSE 心跳
    （空行/注释行）。读线程阻塞在 readline 上，socket 超时被心跳不断
    重置，任何"事件之间检查标志"的方案都等不到执行的时机；唯一可靠
    的办法是外部把响应关掉，阻塞中的读立刻抛错，流才能收尾。

    返回一个 disarm() 回调：调用方必须在流结束的 finally 里调用它，
    通知看护线程退出并释放 resp 引用，防止长回合每轮泄漏一个永久
    阻塞在 cancel.wait() 上的线程。
    """
    if cancel is None:
        return lambda: None

    done = threading.Event()
    holder = [resp]

    def _watch():
        while not done.is_set():
            if cancel.wait(_WATCHDOG_POLL_S):
                target = holder[0]
                if target is not None and not done.is_set():
                    try:
                        target.close()
                    except Exception:
                        pass
                return

    threading.Thread(target=_watch, daemon=True, name="llm-cancel-watchdog").start()

    def _disarm():
        done.set()
        holder[0] = None

    return _disarm


class OpenAIChatClient:
    """任意 OpenAI 兼容接口的客户端（纯标准库实现，零依赖）。"""

    def __init__(self, api_key: str, base_url: str, model: str, timeout: int = 60,
                 on_retry=None, reasoning_replay: bool = False):
        self.api_key = api_key
        self.model = model
        self.timeout = timeout
        self._stream_usage = True  # 服务商不支持 stream_options 时自动降级为 False
        self.on_retry = on_retry   # 重试观测回调（见 post_json_with_retry），可后置赋值
        # 思考模型的 reasoning 回传开关（DeepSeek thinking 系列）：开启后，
        # 流式收到的 reasoning_content 会随最终 assistant 消息一起返回并进历史，
        # 下一轮请求原样带回——该协议要求带 tools 的请求必须回传历史推理内容，
        # 缺失直接 400；关闭（默认）则推理只做实时展示、不进历史，与不支持
        # 该字段的服务商保持兼容。Anthropic 协议的思考块需要签名回传，不走此开关。
        self.reasoning_replay = bool(reasoning_replay)
        # GLM 的 base_url 以 / 结尾（…/v4/），OpenAI 的不带（…/v1），统一兜一下
        self.api_url = base_url.rstrip("/") + "/chat/completions"

    def _post(self, payload: dict, cancel=None):
        """构造请求并发送（瞬态错误退避重试，见 post_json_with_retry），
        返回响应对象；不可恢复的网络/HTTP 错误统一转成带原因的 RuntimeError。"""
        return post_json_with_retry(
            self.api_url,
            {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
            payload,
            self.timeout,
            cancel=cancel,
            on_retry=self.on_retry,
            **({"request_observer": self.request_observer}
               if getattr(self, "request_observer", None) is not None else {}),
        )

    @staticmethod
    def _sanitize_messages(messages: list) -> list:
        """发往 OpenAI 兼容接口前剥离 Anthropic 专有字段（如 thinking_blocks），
        防止同一会话中途从 Anthropic 切换到 OpenAI/GLM 时触发 400。"""
        out = []
        for m in messages:
            if isinstance(m, dict) and "thinking_blocks" in m:
                out.append({k: v for k, v in m.items() if k != "thinking_blocks"})
            else:
                out.append(m)
        return out

    def chat(self, messages: list, tools: list | None = None,
             temperature: float | None = None) -> dict:
        """非流式：发送对话历史 + 工具清单，一次性返回 LLM 的下一条 message。

        temperature：可选采样温度（如记忆提取传 0 要确定性输出）。None = 不传，
        服务商用默认值——主对话不该在这里悄悄改采样行为。
        """
        payload = {
            "model": self.model,
            "messages": self._sanitize_messages(messages),
        }
        if temperature is not None:
            payload["temperature"] = temperature
        if tools:
            # tool_choice 必须与 tools 成对出现：只发 tool_choice 不发 tools，
            # OpenAI 协议直接 400 拒收（收尾轮/记忆提取都是 tools=None 的纯对话请求）
            payload["tools"] = tools
            payload["tool_choice"] = "auto"  # 让模型自己决定：直接回答 or 调用工具
        start = time.time()
        with self._post(payload) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if isinstance(data, dict) and "choices" not in data:
            biz = business_error_from_payload(data, status=200)
            if biz is not None:
                raise biz
        message = data["choices"][0]["message"]
        if isinstance(message, dict) and isinstance(data.get("usage"), dict):
            u = data["usage"]
            details = u.get("prompt_tokens_details") if isinstance(u.get("prompt_tokens_details"), dict) else {}
            hit = u.get("prompt_cache_hit_tokens")
            if hit is None:
                hit = details.get("cached_tokens")
            message["_usage"] = {
                "prompt_tokens": int(u.get("prompt_tokens") or 0),
                "completion_tokens": int(u.get("completion_tokens") or 0),
                "prompt_cache_hit_tokens": int(hit or 0),
            }
        log.debug("API 往返 %.2fs", time.time() - start)
        return message

    def chat_stream(self, messages: list, tools: list | None = None, cancel=None):
        """流式：逐段产出 ("delta", 文字片段)，最后产出 ("message", 完整消息 dict)。

        两个关键细节：
        1. 服务商返回的是 SSE 格式（text/event-stream）：一行一条 `data: {...}`，
           以 `data: [DONE]` 结束，每条里的 choices[0].delta 只是增量内容；
        2. 工具调用是【分片】到达的：delta.tool_calls[i].function.arguments 每次
           只有一小段 JSON 字符串，必须按 index 累积拼接——这是流式
           Function Calling 最容易踩的坑。

        cancel：threading.Event。被置位时看护线程强断连接，流带着已收到的
        部分内容正常收尾（Agent 用它实现"停止生成"）。
        """
        payload = {
            "model": self.model,
            "messages": self._sanitize_messages(messages),
            "stream": True,
        }
        if tools:
            # 同 chat()：tool_choice 必须与 tools 成对出现，单独发会被 400 拒收
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        # 请求 token 用量统计（最后一个 chunk 会带 usage）。部分兼容服务不认
        # stream_options 参数，首次报错就自动降级为不请求。
        # cancel 在这里传给 _post：这是 _arm_cancel_watchdog 之前的空窗，
        # 停止请求在重试等待期间也能被响应。
        resp = None
        want_usage = self._stream_usage
        while True:
            if want_usage:
                payload["stream_options"] = {"include_usage": True}
            try:
                resp = self._post(payload, cancel=cancel)
                break
            except RuntimeError as e:
                if want_usage and "stream_options" in str(e):
                    self._stream_usage = False
                    want_usage = False
                    # 【必须把键删掉】降级不只是"下次别再加"——payload 是同一个
                    # dict，上面那行已经把它写进去了。若只置 want_usage=False，
                    # 重试请求里该参数【原样还在】，服务商照样拒绝 → 重试与首次
                    # 完全相同 → 最终抛错，任何拒绝 stream_options 的服务商都
                    # 永远无法流式（实测重试序列 [True, True]，降级形同虚设）。
                    payload.pop("stream_options", None)
                    log.info("服务商不支持 stream_options，降级为不返回 token 用量")
                    continue
                raise
        disarm_watchdog = _arm_cancel_watchdog(resp, cancel)

        content_parts: list[str] = []
        reasoning_parts: list[str] = []  # 推理累积（只用于下面的兜底判断，不进 message）
        calls: dict[int, dict] = {}  # tool_calls 的 index -> 累积中的调用
        usage: dict | None = None
        start = time.time()
        ttft: float | None = None  # 首个内容增量（正文或推理）到达时刻 - 请求开始，即首 token 延迟
        saw_done = False           # 是否见到 `data: [DONE]`（流终止标记，见 _classify_stream_end）
        finish_reasons: list[str] = []  # 各 chunk 的 finish_reason（判 length 截断用）
        try:
            with resp:
                try:
                    for raw in resp:  # 逐行读 SSE
                        line = raw.decode("utf-8").strip()
                        if not line.startswith("data:"):
                            continue  # 空行 / 注释 / 心跳
                        data = line[len("data:"):].strip()
                        if data == "[DONE]":
                            saw_done = True
                            break
                        try:
                            chunk = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(chunk, dict):
                            continue
                        # SSE error frame（HTTP 200 里塞业务错误）：交给业务码表判重试/终止
                        biz = business_error_from_payload(chunk, status=200, body=data)
                        if biz is not None and not chunk.get("choices"):
                            raise biz
                        if chunk.get("usage"):  # 用量统计 chunk（choices 为空，必须先于 choices 判断）
                            u = chunk["usage"]
                            usage = {k: u.get(k, 0) for k in
                                     ("prompt_tokens", "completion_tokens", "total_tokens")}
                            # 缓存命中两种风格：DeepSeek 顶层 prompt_cache_hit/miss_tokens；
                            # OpenAI 风格嵌在 prompt_tokens_details.cached_tokens（GLM 等
                            # 兼容接口常见）。后者缺 miss 时用 prompt - hit 推导。
                            hit = u.get("prompt_cache_hit_tokens")
                            if hit is None:
                                hit = (u.get("prompt_tokens_details") or {}).get("cached_tokens")
                            raw_miss = u.get("prompt_cache_miss_tokens")
                            if hit is not None:
                                usage["prompt_cache_hit_tokens"] = hit
                                usage["prompt_cache_miss_tokens"] = (
                                    raw_miss if raw_miss is not None
                                    else max((u.get("prompt_tokens") or 0) - hit, 0))
                            # prompt_tokens 是否已含缓存命中：
                            # - 标准 OpenAI / GLM / DeepSeek 官方：prompt_tokens 已是全量（含 hit），
                            #   不能再加 hit，否则上下文容量与压缩触发线虚高近两倍；
                            # - 部分非标网关：prompt_tokens 仅报未命中部分，表现为
                            #   hit > prompt_tokens（算术上不可能是子集）或显式 prompt == miss 且 hit > 0。
                            prompt_val = u.get("prompt_tokens") or 0
                            hit_val = hit or 0
                            prompt_excludes_cache = (
                                hit_val > prompt_val
                                or (raw_miss is not None and hit_val > 0 and prompt_val == raw_miss)
                            )
                            usage["prompt_tokens_total"] = input_token_total(
                                usage, prompt_excludes_cache=prompt_excludes_cache)
                            yield "usage", usage
                        choices = chunk.get("choices") or []
                        if not choices:
                            continue
                        # finish_reason 是"模型侧结束原因"：撞 max_tokens 时给
                        # "length"。此前从不检查，截断因此完全静默（见函数头注释）。
                        if choices[0].get("finish_reason"):
                            finish_reasons.append(str(choices[0]["finish_reason"]))
                        delta = choices[0].get("delta") or {}
                        # 首 token 延迟：首个带内容的增量（推理或正文）到达即定格。
                        # 思考模型先出 reasoning，所以这里对两类增量都算首 token——
                        # 它衡量的是"用户多久看到第一个字"，与内容归属无关。
                        if ttft is None and (delta.get("content") or delta.get("reasoning_content") or delta.get("reasoning")):
                            ttft = time.time() - start
                        reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                        if reasoning:
                            # 思考模型的推理过程先于正文流出。不透传的话，整个思考阶段
                            # 界面毫无动静（socket 读被心跳/思考流喂着不会触发超时），
                            # 用户只能看着光标闪、误以为卡死。推理内容只做实时展示，不进历史。
                            reasoning_parts.append(reasoning)
                            yield "reasoning_delta", reasoning
                        if delta.get("content"):
                            content_parts.append(delta["content"])
                            yield "delta", delta["content"]
                        for tc in delta.get("tool_calls") or []:
                            index = tc.get("index", 0)
                            acc = calls.setdefault(index, {"id": "", "name": "", "arguments": ""})
                            if tc.get("id"):
                                acc["id"] = tc["id"]
                            fn = tc.get("function") or {}
                            if fn.get("name"):
                                acc["name"] += fn["name"]
                            if fn.get("arguments"):
                                acc["arguments"] += fn["arguments"]
                except (OSError, ValueError, AttributeError):
                    if cancel is None or not cancel.is_set():
                        # 不是主动停止：网络断了或读取超时，转成 app.py 认识的错误
                        raise RuntimeError("LLM 连接中断（网络断开或读取超时）") from None
                    # cancel 置位导致的断连：当作正常结束，带着已收到的部分收尾
        finally:
            disarm_watchdog()

        content = "".join(content_parts)
        # ── 终止判定（见 _classify_stream_end）──
        # 走到这里意味着读取循环正常结束：要么见到终止标记，要么对端把连接
        # 关了/流提前断了。后者此前与"正常说完"无从区分，半截回答会被当成完整
        # 回答落库。这里显式判定并分两种处置：
        truncated = _classify_stream_end(
            saw_terminator=saw_done,
            finish_reasons=finish_reasons,
            cancelled=bool(cancel is not None and cancel.is_set()),
        )
        if truncated == "unknown":
            # 疑似连接被掐断。分两种：
            #  * 已经攒出工具调用 → 参数 JSON 极可能残缺（分片只到一半），
            #    执行它等于拿半截参数去改文件/跑命令。宁可整轮失败，绝不
            #    把畸形调用喂给执行层——抛给 agent 的错误路径收场（前端出
            #    错误卡，且错误会进历史，模型下一轮知道上轮断在哪）。
            #  * 纯文本 → 内容大概率仍有用，不丢弃；打上 _truncated 标记让
            #    agent 在回答里如实告知用户"响应被中断，内容可能不完整"。
            if calls:
                raise RuntimeError(
                    "LLM 流在工具调用参数传输中途中断（连接被对端关闭）："
                    "参数不完整，已放弃执行本轮工具调用，请重试")
            log.warning("LLM 流未收到终止标记即结束（疑似连接被掐断），已按不完整回答标注")
        elif truncated == "length":
            # 撞 max_tokens：正文被模型侧截断。内容可用，但要如实标注。
            if calls:
                raise RuntimeError(
                    "LLM 输出达到 max_tokens 上限，工具调用参数未输出完："
                    "已放弃执行本轮工具调用，请重试或缩短上下文")
            log.warning("LLM 输出达到 max_tokens 上限，回答已截断")

        # 推理冒充正文的防御：极少数服务商（或网关转换层）把推理内容也塞进
        # content 分片，此时正文流与推理流逐字符相同。正文是空串会让前端在
        # done 时把推理覆盖成回答气泡（正文区出现\"思考过程\"），这里退回 None，
        # 由 agent._tail_answer 兜底成空回答——推理已在「执行过程」面板展示过。
        if content and content == "".join(reasoning_parts):
            log.warning("检测到 content 与推理内容完全相同（疑似服务商把推理混入正文），已按空回答处理")
            content = ""
        message: dict = {"role": "assistant", "content": content or None}
        if truncated:
            # 下划线前缀 = 内部字段，_clean_outgoing 会剥掉，绝不进模型请求
            message["_truncated"] = truncated
        if self.reasoning_replay and reasoning_parts:
            # 回传开关开启：推理内容随消息进历史，下一轮请求按协议原样带回。
            # 只有这里写入历史；实时展示走 reasoning_delta 事件，两条路互不干扰。
            message["reasoning_content"] = "".join(reasoning_parts)
        if calls:
            message["tool_calls"] = [
                {
                    "id": acc["id"] or f"call_{index}",
                    "type": "function",
                    "function": {"name": acc["name"], "arguments": acc["arguments"]},
                }
                for index, acc in sorted(calls.items())
            ]
        elapsed = time.time() - start
        log.debug("API 流式往返 %.2fs", elapsed)
        # 计时元数据随 message 带出（下划线前缀 = 内部字段，不进模型历史，
        # 与 agent._messages_for_model 剥离下划线字段的约定一致）。agent 用它做
        # 轮级 TTFT / 生成耗时 / TPS 统计与 SSE usage 事件。
        message["_timing"] = {
            "ttft_s": round(ttft, 3) if ttft is not None else None,
            "gen_s": round(elapsed, 3),  # 从请求发出到流结束（含思考与工具分片）
        }
        yield "message", message


class AnthropicMessagesClient:
    """Anthropic Messages 协议（/v1/messages）适配器。

    对外暴露与 OpenAIChatClient 完全相同的接口——chat/chat_stream 的出入参都是
    OpenAI 消息格式——内部做双向协议转换。这是"协议适配层"模式：
    agent.py 和前端完全不用关心底层是哪家协议。

    与 OpenAI 格式的主要差异：
      * 鉴权用 x-api-key 头（不是 Authorization Bearer，这里两个都发以兼容各网关）；
      * system 提示是顶层字段（不在 messages 数组里）；
      * 工具参数叫 input_schema（不是 parameters），且是对象不是 JSON 字符串；
      * 助手的工具调用和工具结果都是 content 块（tool_use / tool_result），
        工具结果挂在 user 消息上，且相邻同角色消息必须合并；
      * 请求必须带 max_tokens；
      * 流式事件是 message_start / content_block_delta / message_delta / message_stop。
    """

    DEFAULT_THINKING_BUDGET = 2048

    def __init__(self, api_key: str, base_url: str, model: str, timeout: int = 60,
                 on_retry=None, thinking_budget: int | None = None):
        self.api_key = api_key
        self.model = model
        self.timeout = timeout
        self.on_retry = on_retry   # 重试观测回调（见 post_json_with_retry），可后置赋值
        if thinking_budget is None:
            raw_budget = os.environ.get("ANTHROPIC_THINKING_BUDGET")
            if raw_budget is not None and raw_budget.strip() != "":
                try:
                    thinking_budget = int(raw_budget)
                except ValueError:
                    thinking_budget = self.DEFAULT_THINKING_BUDGET
            else:
                thinking_budget = self.DEFAULT_THINKING_BUDGET
        self.thinking_budget = max(0, int(thinking_budget))
        self._thinking_disabled = False
        base = base_url.rstrip("/")
        # base 以 /v1 结尾（如 …/code/v1）就直接拼 /messages，否则补全 /v1/messages
        self.api_url = base + ("/messages" if base.endswith("/v1") else "/v1/messages")

    # ---- OpenAI 消息 → Anthropic 请求体 ----

    def _to_anthropic(self, messages: list, tools: list | None, *,
                      allow_thinking: bool = True) -> dict:
        system_parts, convo = [], []
        for m in messages:
            role = m.get("role")
            if role == "system":
                text = m.get("content") or ""
                if not convo:
                    # 仅将对话开头的 system 消息放进顶层 body["system"]，保证前缀缓存逐字节稳定
                    system_parts.append(text)
                elif text:
                    # 对话中途的 system 反馈（如 VerificationPolicy）转为尾部 user 提醒块，
                    # 绝不改写顶层 system 前缀，避免 Anthropic Prompt Cache 整段失效
                    convo.append({"role": "user", "content": [{"type": "text", "text": f"<system-reminder>\n{text}\n</system-reminder>"}]})
            elif role == "user":
                # content 可能是纯文本，也可能是多部分数组（文本 + 图片，视觉输入）
                raw = m.get("content")
                if isinstance(raw, str):
                    convo.append({"role": "user", "content": [{"type": "text", "text": raw}]})
                else:
                    blocks = []
                    for part in raw or []:
                        ptype = part.get("type")
                        if ptype == "text":
                            blocks.append({"type": "text", "text": part.get("text", "")})
                        elif ptype == "image_url":
                            url = (part.get("image_url") or {}).get("url", "")
                            if url.startswith("data:"):  # data:image/png;base64,xxx → base64 块
                                header, _, b64 = url.partition(",")
                                media_type = header[len("data:"):].split(";")[0] or "image/png"
                                blocks.append({"type": "image",
                                               "source": {"type": "base64", "media_type": media_type, "data": b64}})
                    convo.append({"role": "user", "content": blocks or [{"type": "text", "text": ""}]})
            elif role == "assistant":
                blocks = []
                # Anthropic Extended Thinking 协议要求：带工具调用的对话历史里，
                # thinking / redacted_thinking 块必须带着原始签名原样排在最前面。
                for tb in m.get("thinking_blocks") or []:
                    if not isinstance(tb, dict):
                        continue
                    tb_type = tb.get("type")
                    if tb_type == "thinking" and tb.get("signature"):
                        blocks.append({
                            "type": "thinking",
                            "thinking": tb.get("thinking") or "",
                            "signature": tb["signature"],
                        })
                    elif tb_type == "redacted_thinking" and tb.get("data"):
                        blocks.append({
                            "type": "redacted_thinking",
                            "data": tb["data"],
                        })
                if m.get("content"):
                    blocks.append({"type": "text", "text": m["content"]})
                for tc in m.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    try:
                        input_obj = json.loads(fn.get("arguments") or "{}")
                    except json.JSONDecodeError:
                        input_obj = {}
                    blocks.append({"type": "tool_use", "id": tc.get("id") or f"toolu_{len(blocks)}",
                                   "name": fn.get("name", ""), "input": input_obj})
                convo.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            elif role == "tool":
                block = {"type": "tool_result", "tool_use_id": m.get("tool_call_id") or "",
                         "content": m.get("content") or ""}
                # Anthropic 里工具结果是 user 消息；连续多条 tool 合并进同一条 user
                prev = convo[-1] if convo else None
                if prev and prev["role"] == "user" and any(b.get("type") == "tool_result" for b in prev["content"]):
                    prev["content"].append(block)
                else:
                    convo.append({"role": "user", "content": [block]})
        # Anthropic 要求 user/assistant 严格交替：相邻同角色合并
        merged = []
        for c in convo:
            if merged and merged[-1]["role"] == c["role"]:
                merged[-1]["content"].extend(c["content"])
            else:
                merged.append(c)

        max_tokens = 24576
        use_thinking = allow_thinking and self.thinking_budget > 0 and not self._thinking_disabled
        if use_thinking:
            max_tokens = max(max_tokens, self.thinking_budget + 8192)
        body = {"model": self.model, "max_tokens": max_tokens, "messages": merged}
        if use_thinking:
            body["thinking"] = {"type": "enabled", "budget_tokens": self.thinking_budget}
        if system_parts:
            # 提示词缓存（对齐 ZCode ContextBuilder 的 EPHEMERAL_CACHE_CONTROL 思路）：
            # system 是整段请求里最稳定的部分（守则 + 记忆契约 + 索引，分钟级才变），
            # 在它末尾打 ephemeral 断点，服务商缓存 system+tools 前缀；工具 schema
            # 随断点一起进缓存——长会话每轮省下这两块的重复计费与计算。
            body["system"] = [{"type": "text", "text": "\n\n".join(system_parts),
                               "cache_control": {"type": "ephemeral"}}]
        # 第二个断点打在【最后一条消息】末尾：对话历史是纯追加的，上一轮请求的
        # 全部消息构成下一轮的前缀，断点随消息尾部前移，历史主体逐轮命中缓存。
        # 只在 Anthropic 格式生效（OpenAI 兼容端自动前缀缓存，无需显式标记）。
        if merged:
            last_blocks = merged[-1].get("content")
            if isinstance(last_blocks, list) and last_blocks:
                # Anthropic 不允许在 thinking / redacted_thinking 块上加 cache_control
                for blk in reversed(last_blocks):
                    if blk.get("type") not in ("thinking", "redacted_thinking"):
                        blk["cache_control"] = {"type": "ephemeral"}
                        break
        if tools:
            body["tools"] = [
                {"name": t["function"]["name"],
                 "description": t["function"].get("description", ""),
                 "input_schema": t["function"].get("parameters") or {"type": "object", "properties": {}}}
                for t in tools
            ]
            # tool_choice 必须与 tools 成对出现（OpenAI 协议只发 tool_choice 不发
            # tools 会 400；Anthropic 同理）——收尾轮 tools=None 的纯文本请求
            # 绝不能带上它
            body["tool_choice"] = {"type": "auto"}
        return body

    def _post(self, payload: dict, cancel=None):
        """发送请求（瞬态错误退避重试，见 post_json_with_retry）。"""
        return post_json_with_retry(
            self.api_url,
            {
                "Content-Type": "application/json",
                "x-api-key": self.api_key,                    # Anthropic 官方鉴权头
                "Authorization": f"Bearer {self.api_key}",    # 部分网关认 Bearer，两个都发
                "anthropic-version": "2023-06-01",
            },
            payload,
            self.timeout,
            cancel=cancel,
            on_retry=self.on_retry,
            **({"request_observer": self.request_observer}
               if getattr(self, "request_observer", None) is not None else {}),
        )

    @staticmethod
    def _from_anthropic(data: dict) -> tuple[dict, dict]:
        """Anthropic 响应 → OpenAI 消息格式 + 用量统计。"""
        text_parts, tool_calls, thinking_blocks = [], [], []
        for block in data.get("content") or []:
            btype = block.get("type")
            if btype == "text":
                text_parts.append(block.get("text") or "")
            elif btype == "thinking" and block.get("signature"):
                thinking_blocks.append({
                    "type": "thinking",
                    "thinking": block.get("thinking") or "",
                    "signature": block["signature"],
                })
            elif btype == "redacted_thinking" and block.get("data"):
                thinking_blocks.append({
                    "type": "redacted_thinking",
                    "data": block["data"],
                })
            elif btype == "tool_use":
                tool_calls.append({
                    "id": block.get("id", ""),
                    "type": "function",
                    "function": {"name": block.get("name", ""),
                                 "arguments": json.dumps(block.get("input") or {}, ensure_ascii=False)},
                })
        message: dict = {"role": "assistant", "content": "".join(text_parts) or None}
        if thinking_blocks:
            message["thinking_blocks"] = thinking_blocks
        if tool_calls:
            message["tool_calls"] = tool_calls
        u = data.get("usage") or {}
        usage = {"prompt_tokens": u.get("input_tokens", 0),
                 "completion_tokens": u.get("output_tokens", 0),
                 "total_tokens": u.get("input_tokens", 0) + u.get("output_tokens", 0)}
        # 缓存字段（Anthropic 语义：cache_read 是 input 的子集，用于命中率展示）
        if u.get("cache_read_input_tokens"):
            usage["prompt_cache_hit_tokens"] = u["cache_read_input_tokens"]
        if u.get("cache_creation_input_tokens"):
            usage["prompt_cache_miss_tokens"] = u["cache_creation_input_tokens"]
        usage["prompt_tokens_total"] = input_token_total(
            usage, prompt_excludes_cache=False)
        return message, usage

    def _post_with_thinking_fallback(self, payload: dict, cancel=None):
        """发送请求；若上游不支持 thinking 参数返回 400/422，自动降级关闭并原地重试一次。"""
        try:
            return self._post(payload, cancel=cancel)
        except ApiHTTPError as exc:
            if "thinking" in payload and exc.status in (400, 422):
                low = str(exc).lower()
                if any(k in low for k in ("thinking", "budget_tokens", "extra_forbidden", "unknown", "unsupported", "not support")):
                    log.warning("上游不支持 Anthropic thinking 参数（%s），自动降级关闭并重试", exc)
                    self._thinking_disabled = True
                    fallback_payload = {k: v for k, v in payload.items() if k != "thinking"}
                    return self._post(fallback_payload, cancel=cancel)
            raise

    def chat(self, messages: list, tools: list | None = None,
             temperature: float | None = None) -> dict:
        """非流式：一次拿到完整 message（OpenAI 格式）。temperature 语义同
        OpenAIChatClient.chat（记忆提取传 0，None = 不传该字段）。"""
        # Anthropic 协议要求启用 thinking 时不得指定非 1 的 temperature
        body = self._to_anthropic(messages, tools, allow_thinking=(temperature is None))
        if temperature is not None:
            body["temperature"] = temperature
        with self._post_with_thinking_fallback(body) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if data.get("type") == "error":
            biz = business_error_from_payload(data, status=200)
            if biz is not None:
                raise biz
            raise RuntimeError(f"Anthropic API 错误：{(data.get('error') or {}).get('message', data)}")
        message, usage = self._from_anthropic(data)
        if isinstance(message, dict) and isinstance(usage, dict):
            message["_usage"] = {
                "prompt_tokens": int(usage.get("prompt_tokens") or 0),
                "completion_tokens": int(usage.get("completion_tokens") or 0),
                "prompt_cache_hit_tokens": int(usage.get("prompt_cache_hit_tokens") or 0),
            }
        return message

    def chat_stream(self, messages: list, tools: list | None = None, cancel=None,
                    allow_thinking: bool = True):
        """流式：产出 ("delta", 文字) / ("usage", 用量)，最后 ("message", 完整消息)。

        cancel：threading.Event，置位时看护线程强断连接（见 _arm_cancel_watchdog）。
        allow_thinking：是否允许本轮开启 Extended Thinking（纯只读侦察轮/收尾轮可关闭以压低输出 Token 与延迟）。
        """
        body = self._to_anthropic(messages, tools, allow_thinking=allow_thinking)
        body["stream"] = True

        blocks: dict[int, dict] = {}  # content block 下标 -> 累积中的内容
        usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
        start = time.time()
        ttft: float | None = None  # 首个内容 delta（text 或 thinking）到达 - 请求开始
        saw_stop = False            # 是否见到 message_stop（流终止标记）
        stop_reasons: list[str] = []  # message_delta 的 stop_reason（判 max_tokens 用）
        # cancel 在这里传给 _post：_arm_cancel_watchdog 之前的空窗，重试等待
        # 期间也能响应停止请求
        resp = self._post_with_thinking_fallback(body, cancel=cancel)
        disarm_watchdog = _arm_cancel_watchdog(resp, cancel)
        try:
            with resp:
                for raw in resp:
                    line = raw.decode("utf-8").strip()
                    if not line.startswith("data:"):
                        continue
                    try:
                        data = json.loads(line[len("data:"):].strip())
                    except json.JSONDecodeError:
                        continue
                    t = data.get("type")
                    if t == "message_start":
                        u = (data.get("message") or {}).get("usage") or {}
                        usage["prompt_tokens"] = u.get("input_tokens", 0)
                        # Anthropic 的缓存用量：cache_read=命中（读已缓存前缀），
                        # cache_creation=本次新写入的。转成统一字段名（与 OpenAI
                        # 适配器的 prompt_cache_hit/miss_tokens 对齐），否则 agent
                        # 层的缓存命中率永远拿不到值（探测脚本直连明明有 1024）。
                        if u.get("cache_read_input_tokens"):
                            usage["prompt_cache_hit_tokens"] = u["cache_read_input_tokens"]
                        if u.get("cache_creation_input_tokens"):
                            # 新写入的部分视作未命中（本回合首次发送的前缀）
                            usage["prompt_cache_miss_tokens"] = u["cache_creation_input_tokens"]
                        # 【关键】input_tokens 是否含缓存命中，各网关不一致：
                        # 官方 Anthropic 含（cache_read 是其子集）；但实测
                        # api_format=anthropic 的网关报 DeepSeek 语义——
                        # 抓到的真实 message_start：
                        #   {"input_tokens":138,"cache_read_input_tokens":8448}
                        # 命中量(8448)比输入总量(138)还大，在"子集"语义下算术
                        # 不可能成立，故 input 必为【仅未命中】。
                        #
                        # 用这条【算术不可能性】判别，比按 api_format 猜可靠
                        # （该网关 api_format 恰是 anthropic，按它猜必错）：
                        # hit > input ⟹ input 仅未命中，真实上下文 = input + hit。
                        # 相等或更小时无从区分，保守按官方 Annex 语义（不加）
                        # ——那也正是旧行为，至少不比改前更差。
                        _hit_raw = usage.get("prompt_cache_hit_tokens") or 0
                        usage["prompt_tokens_total"] = input_token_total(
                            usage,
                            prompt_excludes_cache=_hit_raw > (usage["prompt_tokens"] or 0))
                    elif t == "content_block_start":
                        block = data.get("content_block") or {}
                        blocks[data.get("index", 0)] = {
                            "type": block.get("type", "text"),
                            "text": block.get("text", ""),
                            "thinking": block.get("thinking", ""),
                            "signature": block.get("signature", ""),
                            "data": block.get("data", ""),
                            "tool_id": block.get("id", ""),
                            "tool_name": block.get("name", ""),
                            "json": "",
                        }
                    elif t == "content_block_delta":
                        d = data.get("delta") or {}
                        blk = blocks.setdefault(
                            data.get("index", 0),
                            {"type": "text", "text": "", "thinking": "", "signature": "",
                             "data": "", "tool_id": "", "tool_name": "", "json": ""},
                        )
                        if d.get("type") == "text_delta":
                            blk["type"] = "text"
                            blk["text"] += d.get("text", "")
                            if ttft is None and d.get("text"):
                                ttft = time.time() - start
                            yield "delta", d.get("text", "")
                        elif d.get("type") == "thinking_delta":
                            blk["type"] = "thinking"
                            blk["thinking"] += d.get("thinking", "")
                            if ttft is None and d.get("thinking"):
                                ttft = time.time() - start
                            yield "reasoning_delta", d.get("thinking", "")
                        elif d.get("type") == "signature_delta":
                            blk["type"] = "thinking"
                            blk["signature"] += d.get("signature", "")
                        elif d.get("type") == "input_json_delta":  # 工具参数也是分片到达的
                            blk["type"] = "tool_use"
                            blk["json"] += d.get("partial_json", "")
                    elif t == "message_delta":
                        du = data.get("usage") or {}
                        # stop_reason："max_tokens" 表示被上限截断（与 OpenAI 的
                        # "length" 同义，"end_turn"/"tool_use" 为正常结束）
                        if data.get("delta", {}).get("stop_reason"):
                            stop_reasons.append(str(data["delta"]["stop_reason"]))
                        usage["completion_tokens"] = du.get("output_tokens", 0)
                        # 部分兼容网关 message_start 时不带 input_tokens（恒 0），
                        # 真实输入用量到 message_delta 才给——非 0 时合并，否则
                        # prompt_tokens 恒 0，上下文徽章永远没数字（真实踩过）
                        if du.get("input_tokens"):
                            usage["prompt_tokens"] = du["input_tokens"]
                        # 缓存字段同样可能延到这里才给（与 input_tokens 同理）
                        if du.get("cache_read_input_tokens"):
                            usage["prompt_cache_hit_tokens"] = du["cache_read_input_tokens"]
                        if du.get("cache_creation_input_tokens"):
                            usage["prompt_cache_miss_tokens"] = du["cache_creation_input_tokens"]
                        # 用量补齐后重算总输入：这条分支正是"去重"的地方——
                        # message_start 若已定过值，这里按【补齐后的最新数字】
                        # 重算（input/hit 刚被 message_delta 更新），否则会出现
                        # "total 停在 message_start 的空字典上 = 0"。
                        _hit = usage.get("prompt_cache_hit_tokens") or 0
                        usage["prompt_tokens_total"] = input_token_total(
                            usage, prompt_excludes_cache=_hit > (usage["prompt_tokens"] or 0))
                    elif t == "error":
                        biz = business_error_from_payload(data, status=200, body=line)
                        if biz is not None:
                            raise biz
                        raise RuntimeError(f"Anthropic API 错误：{(data.get('error') or {}).get('message', data)}")
                    elif t == "message_stop":
                        saw_stop = True
                        break
        except (OSError, ValueError, AttributeError):
            if cancel is None or not cancel.is_set():
                raise RuntimeError("LLM 连接中断（网络断开或读取超时）") from None
            # cancel 置位导致的断连：当作正常结束，带着已收到的部分收尾
        finally:
            disarm_watchdog()

        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
        # prompt_tokens_total 已在 message_start 处按该网关的真实语义定好
        # （见那里的"算术不可能性"判别）。这里只在 message_start 缺失
        # （部分兼容网关直接给 message_delta）时补一个兜底值——同样用
        # hit > input 判别，不要无条件按官方 Annex 语义覆盖掉已判定的结果。
        if "prompt_tokens_total" not in usage:
            _hit = usage.get("prompt_cache_hit_tokens") or 0
            usage["prompt_tokens_total"] = input_token_total(
                usage, prompt_excludes_cache=_hit > (usage["prompt_tokens"] or 0))
        yield "usage", usage

        # 终止判定（与 OpenAIChatClient 同一套规则，见 _classify_stream_end）。
        # Anthropic 用 message_stop 作终止标记、stop_reason=max_tokens 表示截断。
        truncated = _classify_stream_end(
            saw_terminator=saw_stop,
            finish_reasons=["length" if r == "max_tokens" else r for r in stop_reasons],
            cancelled=bool(cancel is not None and cancel.is_set()),
        )
        has_tool_use = any(b["type"] == "tool_use" for b in blocks.values())
        if truncated == "unknown" and has_tool_use:
            raise RuntimeError(
                "LLM 流在工具调用参数传输中途中断（连接被对端关闭）："
                "参数不完整，已放弃执行本轮工具调用，请重试")
        if truncated == "length" and has_tool_use:
            raise RuntimeError(
                "LLM 输出达到 max_tokens 上限，工具调用参数未输出完："
                "已放弃执行本轮工具调用，请重试或缩短上下文")
        if truncated:
            log.warning("Anthropic 流以 %s 结束（截断原因 %s）", "message_stop" if saw_stop else "无终止标记", truncated)

        message: dict = {"role": "assistant", "content": ""}
        tool_calls = []
        thinking_blocks = []
        for index in sorted(blocks):
            b = blocks[index]
            if b["type"] == "text" and b["text"]:
                message["content"] += b["text"]
            elif b["type"] == "thinking" and b.get("signature"):
                thinking_blocks.append({
                    "type": "thinking",
                    "thinking": b.get("thinking") or "",
                    "signature": b["signature"],
                })
            elif b["type"] == "redacted_thinking" and b.get("data"):
                thinking_blocks.append({
                    "type": "redacted_thinking",
                    "data": b["data"],
                })
            elif b["type"] == "tool_use":
                tool_calls.append({"id": b["tool_id"] or f"toolu_{index}", "type": "function",
                                   "function": {"name": b["tool_name"], "arguments": b["json"] or "{}"}})
        message["content"] = message["content"] or None
        if thinking_blocks:
            message["thinking_blocks"] = thinking_blocks
        if tool_calls:
            message["tool_calls"] = tool_calls
        if truncated:
            # 同 OpenAI 适配器：内部字段，_clean_outgoing 会剥掉
            message["_truncated"] = truncated
        # 与 OpenAIChatClient.chat_stream 同口径的计时元数据（下划线内部字段）
        message["_timing"] = {
            "ttft_s": round(ttft, 3) if ttft is not None else None,
            "gen_s": round(time.time() - start, 3),
        }
        yield "message", message


def create_client(api_format: str, api_key: str, base_url: str, model: str,
                  timeout: int = 60, on_retry=None, reasoning_replay: bool = False):
    """按供应商的 API 格式选择协议适配器。新协议在这里加一个分支即可。
    on_retry：重试观测回调（见 post_json_with_retry），Web 层推 api_retry 事件用。
    reasoning_replay：思考模型推理回传开关，仅 OpenAI 兼容路径支持（Anthropic
    的思考块带签名校验，须整块往返，不适配这个简单开关）。"""
    if api_format == "anthropic":
        return AnthropicMessagesClient(api_key=api_key, base_url=base_url, model=model,
                                       timeout=timeout, on_retry=on_retry)
    return OpenAIChatClient(api_key=api_key, base_url=base_url, model=model,
                            timeout=timeout, on_retry=on_retry,
                            reasoning_replay=reasoning_replay)


def create_llm_client(env_path: str = ".env") -> OpenAIChatClient:
    """读取配置并创建客户端；未配置 API key 时直接报错退出。"""
    load_env_file(env_path)

    api_key = os.environ.get("LLM_API_KEY", "").strip()
    if not api_key:
        raise SystemExit(
            "\n[配置缺失] 未找到 LLM_API_KEY，无法调用大模型。请按以下步骤配置：\n"
            "  1. cp .env.example .env\n"
            "  2. 编辑 .env，填入你的 LLM_API_KEY（可选：LLM_BASE_URL / LLM_MODEL）\n"
            "  3. 重新运行 python3 main.py\n"
        )

    base_url = os.environ.get("LLM_BASE_URL", DEFAULT_BASE_URL).strip()
    model = os.environ.get("LLM_MODEL", DEFAULT_MODEL).strip()
    # 命令行版的思考模型回传开关：LLM_REASONING_REPLAY=1（1/true/yes/on 均可）
    replay = os.environ.get("LLM_REASONING_REPLAY", "").strip().lower() in ("1", "true", "yes", "on")
    return OpenAIChatClient(api_key=api_key, base_url=base_url, model=model,
                            reasoning_replay=replay)
