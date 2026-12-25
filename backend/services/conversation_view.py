"""会话消息分页视图（原生路由与 legacy mixin 共用的唯一组包实现）。

为什么抽出来
------------
Step 4（热路径原生化）把 GET /api/sessions/<sid>/messages 挪到 FastAPI 原生
路由后，"这页消息该怎么组"就有了两个调用方：routes/sessions.py 的
_handle_session_messages（legacy 链路，单测都压在它身上）与 server/native.py。
组包逻辑有上百行（trace/supplements/changes/assessment/turn/running_trace），
复制一份必然漂移——所以抽成这一个函数，两边都调它，改动只落一处。

入参 qs 与 HandlerBase._query() 同形（parse_qs 的 dict）。
返回 (status, payload)：status=400 表示参数错误（payload 已带 error 文案）。
"""

from __future__ import annotations

import db
import skills


def messages_page(sid: str, qs: dict, *, session_state_fn=None, buses=None) -> tuple[int, dict]:
    """session_state_fn / buses：运行态查询（busref._session_state / busref._buses），
    由调用方注入——services 层不反向依赖 routes（test_architecture 的分层约束），
    两个调用方（legacy mixin 与原生路由）都从 routes.busref 取同源对象传进来。"""
    try:
        limit = min(500, max(1, int(qs.get("limit", ["100"])[0])))
    except ValueError:
        limit = 100
    raw_before = qs.get("before_ord", [None])[0]
    try:
        before_ord = int(raw_before) if raw_before is not None else None
    except (TypeError, ValueError):
        return 400, {"error": "before_ord 须为整数"}
    # around_ord：导航条跳到「窗口之外」的消息时用——以该 ord 为中心取一页，
    # 前端据此把它所在的窗口加载进时间线（返回的是窗口内 mid/ord/role 索引，
    # 正文仍走常规分页，避免在这里重复实现一套渲染数据组装）。
    raw_around = qs.get("around_ord", [None])[0]
    try:
        around_ord = int(raw_around) if raw_around is not None else None
    except (TypeError, ValueError):
        return 400, {"error": "around_ord 须为整数"}
    if around_ord is not None:
        win = db.window_around_ord(sid, around_ord, before=limit, after=limit)
        return 200, {"window": win, "user_index": db.user_message_index(sid)}
    requested_mid = (qs.get("mid") or [None])[0]
    msgs = db.get_messages(sid, before_ord=before_ord, limit=1 if requested_mid else limit, mid=requested_mid)
    items = []
    for m in msgs:
        role = m.get("role")
        if m.get("_completion_candidate"):
            continue
        if m.get("_supplement_of"):
            continue
        if role not in ("user", "assistant", "compact"):
            continue  # 工具消息/带 tool_calls 的中间 assistant 不进时间线
        # mid 一并带回：它是事件流（delta/done/turn_end.user_mid）与时间线
        # 之间的关联键——前端补发去重（"这回合已在时间线里"）靠它比对
        if m.get("_artifact"):
            items.append({"role": role, "content": "", "ord": m["_ord"], "mid": m["_mid"],
                          "artifact": True, "path": m.get("path"),
                          "bytes": m.get("bytes"), "head": m.get("head"),
                          "stats": m.get("_stats"), "skills": skills.slim(m.get("_skills"))})
        elif m.get("content"):
            # 助手消息带回耗时/token 统计（回放渲染用，来自 message_usage 表）
            # 技能只带元数据（skills.slim）：列表随会话翻页整段重传，全文跟
            # 着走会让刷新一次拖回几十 MB；展开徽章时按 mid 懒取。
            item = {"role": role, "content": m["content"], "ord": m["_ord"],
                    "mid": m["_mid"], "stats": m.get("_stats"), "skills": skills.slim(m.get("_skills"))}
            # 带 tool_calls 的中间 assistant 消息必须把这个字段带出去：它的
            # 正文只是"过程说明"（如"现在开始改"），已随最终回答的 trace 落库
            # （type=process_text），前端 historyNode 靠 tool_calls 判断"这条
            # 不进时间线"，否则回放时每段过程说明都变回一张正文卡片——与实时
            # 视图（降级进执行过程面板）割裂，时间线被大量碎句刷屏。
            # 曾经漏带：前端拿不到 tool_calls，判空恒成立，过滤形同虚设。
            if m.get("tool_calls"):
                item["tool_calls"] = m["tool_calls"]
            items.append(item)
        if items and items[-1].get("mid") == m.get("_mid") and m.get("_references"):
            items[-1]["references"] = m["_references"]
    # 执行过程轨迹按本页的 mid 批量取（只有最终回答消息才有）：前端历史
    # 回放渲染折叠条，点开可看当时每一步做了什么
    answer_mids = [it["mid"] for it in items if it["role"] == "assistant"]
    traces = db.get_traces(sid, answer_mids)
    for it in items:
        if it["mid"] in traces:
            it["trace"] = traces[it["mid"]]
    # 本回合的文件改动（turn.py 以 user_mid 为键写在轨迹行的附加字段里）：
    # 随用户消息带回，前端回放时在对应回合画改动画布。与 trace 分开取，
    # 因为二者挂在不同的消息上（answer_mid vs user_mid）。
    user_mids = [it["mid"] for it in items if it["role"] == "user" and it["mid"]]
    from services.conversation_inputs import list_inputs
    supplements = list_inputs(sid, parents=user_mids)
    for item in items:
        related = [s for s in supplements if s["user_mid"] == item["mid"]]
        if related:
            item["supplements"] = related
    extras = db.get_trace_extras(sid, user_mids)
    for it in items:
        if it["mid"] in extras:
            it["changes"] = extras[it["mid"]].get("changes")
    # 回合状态（session_turns）随用户消息带回：前端据此在时间线上画出
    # "◐ 上次被中断 · 跑到第 N 轮"，而不是让用户面对一个永远转圈的空回合。
    assessments = db.get_assessments(sid, user_mids)
    for it in items:
        if it["mid"] in assessments:
            it["assessment"] = assessments[it["mid"]]
    turns = db.get_turns(sid, user_mids)
    for it in items:
        if it["mid"] in turns:
            it["turn"] = turns[it["mid"]]
    # has_more：本页【抓取范围】的最小 ord 之前还有更早的消息
    # （向上翻页入口的显隐依据）。
    #
    # 必须用 msgs（数据库返回的原始一页）而不是 items（过滤后的时间线项）：
    # 工具消息、带 tool_calls 的中间 assistant、以及正文为空的消息都会被上面
    # 的循环滤掉。若本页最旧的那条恰好被滤掉，items[0]["ord"] 就比真实抓取
    # 边界【更大】，has_messages_before 会误判为"没有更早的了"——用户点
    # "加载更早"没反应，时间线卡住一截且无任何提示。空页时同样按抓取边界
    # 判断：一页全是工具消息也要能继续往前翻。
    oldest_ord = msgs[0]["_ord"] if msgs else None
    has_more = oldest_ord is not None and db.has_messages_before(sid, oldest_ord)
    # 进行中回合的快照：切走再切回的页面靠它补画执行过程（含已累积的思考
    # 内容）。回合结束后快照行已删、正式轨迹已按 answer_mid 落库，这里自然
    # 取不到——running=false 时这笔查询直接跳过，正常路径零额外开销。
    from services.intent_guard import get_saved_intent_status
    _intent = get_saved_intent_status(sid)
    if session_state_fn is not None and session_state_fn(sid) == "running":
        user_mid = next((it["mid"] for it in reversed(items)
                         if it["role"] == "user"), None)
        snap = db.get_trace(sid, user_mid) if user_mid else None
        if snap:
            _bus = buses.get(sid) if buses else None
            return 200, {"messages": items, "has_more": has_more,
                         "user_index": db.user_message_index(sid),
                         "running_trace": snap,
                         "running_started_at":
                             (_bus.round_started_at if _bus else None),
                         "intent_status": _intent}
    # user_index：本会话【全部】用户提问的轻量索引（mid+ord，不含正文）。
    # 左侧导航条用它一次性画出整个会话的提问分布，不受「只加载最近 N 条」
    # 的窗口限制；点击某条时若尚未加载，再用 before_ord 分页把那一页取回来。
    return 200, {"messages": items, "has_more": has_more,
                 "user_index": db.user_message_index(sid),
                 "intent_status": _intent}
