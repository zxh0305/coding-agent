"""自进化中心与意图守卫 2.0 原生 FastAPI 路由。"""

from __future__ import annotations

import json
import urllib.parse

from fastapi import Request, Response
from fastapi.responses import FileResponse

import db
from services import evolution_planner, evolution_probe, evolution_release, evolution_worker, intent_guard


def _json(obj, status: int = 200) -> Response:
    return Response(
        content=json.dumps(obj, ensure_ascii=False).encode("utf-8"),
        status_code=status,
        media_type="application/json; charset=utf-8",
    )


async def _body_json(request: Request) -> dict:
    try:
        raw = await request.body()
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def install_evolution_routes(app, require_user, owned_sid) -> None:
    """挂接自进化与意图守卫 2.0 端点（在 catch-all LegacyShim 之前注册）。"""

    # ---- 意图守卫 2.0：在线修改目标 / Pin 硬约束 / 放行本次 / 沉淀为 L1 规则 ----

    @app.patch("/api/sessions/{sid}/intent")
    async def patch_session_intent(sid: str, request: Request):
        user, err = owned_sid(request, sid)
        if err is not None:
            return err
        body = await _body_json(request)
        goal = body.get("goal") if "goal" in body else None
        constraints = body.get("constraints") if isinstance(body.get("constraints"), list) else None
        allow_once = bool(body.get("allow_once"))
        poll_interval_s = body.get("poll_interval_s") if "poll_interval_s" in body else None
        state = intent_guard.update_intent_state(
            sid,
            goal=str(goal) if goal is not None else None,
            constraints=constraints,
            allow_once=allow_once,
            poll_interval_s=poll_interval_s,
        )
        return _json({"ok": True, "intent_status": state})

    @app.post("/api/sessions/{sid}/intent/analyze")
    async def analyze_session_intent(sid: str, request: Request):
        user, err = owned_sid(request, sid)
        if err is not None:
            return err
        publish_fn = None
        try:
            import bus as busref
            publish_fn = busref._event_bus(sid).publish
        except Exception:
            publish_fn = None
        res = intent_guard.trigger_manual_analysis(sid, publish_fn=publish_fn)
        return _json(res)

    @app.post("/api/sessions/{sid}/intent/promote")
    async def promote_session_intent(sid: str, request: Request):
        user, err = owned_sid(request, sid)
        if err is not None:
            return err
        body = await _body_json(request)
        rule_text = str(body.get("rule_text") or "").strip()
        steer_count = int(body.get("steer_count") or 2)
        item = evolution_probe.promote_intent_to_l1(sid, rule_text, steer_count=steer_count)
        return _json({"ok": True, "item": item})

    # ---- 自进化：本会话体检（严格按 session_id 隔离） & 全局中心 ----

    @app.get("/api/evolution/session/{sid}")
    async def evolution_session_view(sid: str, request: Request):
        user, err = owned_sid(request, sid)
        if err is not None:
            return err
        metrics = db.get_session_evolution_metrics(sid)
        ses_items = db.list_evolution_items(session_id=sid, include_closed=False)
        all_open = db.list_evolution_items(include_closed=False)
        global_ready = sum(1 for x in all_open if x["status"] == "ready")
        return _json({
            "session_id": sid,
            "metrics": metrics,
            "items": ses_items,
            "global_ready_count": global_ready,
            "active_runs": evolution_release.count_active_runs(),
            "branch": evolution_worker.get_branch_status(),
        })

    @app.get("/api/evolution/items")
    async def evolution_items_list(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        qs = urllib.parse.parse_qs(request.url.query)
        scope = (qs.get("scope") or ["all"])[0]
        sid = (qs.get("session_id") or [""])[0]
        if scope == "session" and sid:
            if db.session_owner(sid) != user["id"]:
                return _json({"error": "任务不存在或不属于当前用户"}, 404)
            items = db.list_evolution_items(session_id=sid, include_closed=True)
        else:
            items = db.list_evolution_items(include_closed=True)
        return _json({
            "items": items,
            "releases": db.list_evolution_releases(limit=30),
            "rules": db.list_evolution_rules(enabled_only=False),
            "active_runs": evolution_release.count_active_runs(),
            "branch": evolution_worker.get_branch_status(),
            "last_ai_diag": db.get_setting("evolution_last_ai_diag"),
        })

    @app.patch("/api/evolution/rules/{rule_id}")
    async def evolution_update_rule(rule_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        rv = body.get("rule_value") if "rule_value" in body else None
        en = bool(body.get("enabled")) if "enabled" in body else None
        rule = db.update_evolution_rule(
            rule_id,
            rule_value=str(rv) if rv is not None else None,
            enabled=en,
        )
        if not rule:
            return _json({"error": "规则不存在"}, 404)
        return _json({"ok": True, "rule": rule})

    @app.delete("/api/evolution/rules/{rule_id}")
    async def evolution_delete_rule(rule_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        ok = db.delete_evolution_rule(rule_id)
        if not ok:
            return _json({"error": "规则不存在"}, 404)
        return _json({"ok": True})

    @app.post("/api/evolution/rules/compact")
    async def evolution_compact_rules(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        res = evolution_planner.compact_l1_rules()
        return _json(res, 200 if res.get("ok") else 500)

    @app.post("/api/evolution/diagnose")
    async def evolution_ai_diagnose(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        scope = str(body.get("scope") or "all")
        sid = str(body.get("session_id") or "").strip() or None
        if scope == "session" and sid and db.session_owner(sid) != user["id"]:
            return _json({"error": "任务不存在或不属于当前用户"}, 404)
        res = evolution_planner.run_ai_deep_diagnosis(
            session_id=sid if scope == "session" else None,
            max_sessions=6,
        )
        return _json(res, 200 if res.get("ok") else 500)

    @app.post("/api/evolution/scan")
    async def evolution_scan(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        sid = str(body.get("session_id") or "").strip() or None
        found = evolution_probe.scan_backend_log(session_id=sid)
        return _json({"ok": True, "found": len(found), "items": found})

    @app.post("/api/evolution/report")
    async def evolution_manual_report(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        sid = str(body.get("session_id") or "").strip() or None
        if sid and db.session_owner(sid) != user["id"]:
            sid = None
        item = evolution_probe.create_manual_report(
            session_id=sid,
            title=str(body.get("title") or ""),
            category=str(body.get("category") or "friction"),
            screenshots=body.get("screenshots") if isinstance(body.get("screenshots"), list) else [],
            element_capture=body.get("element_capture") if isinstance(body.get("element_capture"), dict) else None,
            frontend_logs=body.get("frontend_logs") if isinstance(body.get("frontend_logs"), list) else [],
            breadcrumbs=body.get("breadcrumbs") if isinstance(body.get("breadcrumbs"), list) else [],
            env=body.get("env") if isinstance(body.get("env"), dict) else None,
        )
        return _json({"ok": True, "item": item})

    @app.post("/api/evolution/frontend-error")
    async def evolution_frontend_error(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        sid = str(body.get("session_id") or "").strip() or None
        if sid and db.session_owner(sid) != user["id"]:
            sid = None
        item = evolution_probe.ingest_frontend_error(
            session_id=sid,
            message=str(body.get("message") or ""),
            stack=str(body.get("stack") or ""),
            source=str(body.get("source") or ""),
            breadcrumbs=body.get("breadcrumbs") if isinstance(body.get("breadcrumbs"), list) else [],
            env=body.get("env") if isinstance(body.get("env"), dict) else None,
        )
        return _json({"ok": True, "item": item})

    @app.get("/api/evolution/screenshots/{filename}")
    async def evolution_screenshot(filename: str, request: Request):
        user, err = require_user(request, allow_query_token=True)
        if err is not None:
            return err
        target = evolution_probe.resolve_screenshot_file(filename)
        if not target:
            return _json({"error": "截图不存在"}, 404)
        ext = target.suffix.lower().lstrip(".")
        mime = {
            "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
            "webp": "image/webp", "gif": "image/gif", "svg": "image/svg+xml",
        }.get(ext, "application/octet-stream")
        return FileResponse(target, media_type=mime, headers={"Cache-Control": "private, max-age=3600"})

    @app.post("/api/evolution/items/{item_id}/ignore")
    async def evolution_ignore(item_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        it = db.update_evolution_item(item_id, status="ignored")
        if not it:
            return _json({"error": "条目不存在"}, 404)
        return _json({"ok": True, "item": it})

    @app.post("/api/evolution/items/{item_id}/restore")
    async def evolution_restore(item_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        cur = db.get_evolution_item(item_id)
        if not cur:
            return _json({"error": "条目不存在"}, 404)
        next_status = "hot_ready" if cur["level"] in ("L1", "L2") else "pending"
        it = db.update_evolution_item(item_id, status=next_status)
        return _json({"ok": True, "item": it})

    @app.post("/api/evolution/items/{item_id}/discard")
    async def evolution_discard(item_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        it = db.update_evolution_item(item_id, status="pending", gate=None, commit_hash=None)
        if not it:
            return _json({"error": "条目不存在"}, 404)
        return _json({"ok": True, "item": it})

    @app.post("/api/evolution/items/{item_id}/hot-apply")
    async def evolution_hot_apply(item_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        try:
            res = evolution_probe.apply_hot_rule(item_id)
        except ValueError as e:
            return _json({"error": str(e)}, 400)
        return _json({"ok": True, **res})

    @app.post("/api/evolution/fix")
    async def evolution_enqueue_fix(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        ids = body.get("item_ids") if isinstance(body.get("item_ids"), list) else []
        queued = evolution_worker.enqueue_fix([str(x) for x in ids if str(x).strip()])
        return _json({"ok": True, "queued": queued})

    @app.post("/api/evolution/items/{item_id}/rebase")
    async def evolution_rebase(item_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        try:
            res = evolution_worker.rebase_item(item_id)
        except Exception as e:
            return _json({"error": str(e)}, 500)
        return _json(res)

    @app.post("/api/evolution/merge")
    async def evolution_merge(request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        ids = body.get("item_ids") if isinstance(body.get("item_ids"), list) else None
        force = bool(body.get("force"))
        restart = body.get("restart", True)
        res = evolution_release.merge_ready_items(
            [str(x) for x in ids] if ids is not None else None,
            force=force,
            restart=bool(restart),
        )
        return _json(res, 200 if res.get("ok") or res.get("needs_confirm") else 409)

    @app.get("/api/evolution/releases/{release_id}/detail")
    async def evolution_release_detail(release_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        detail = evolution_release.get_release_detail(release_id)
        if not detail:
            return _json({"error": "发布批次不存在"}, 404)
        return _json(detail)

    @app.post("/api/evolution/releases/{release_id}/rollback")
    async def evolution_rollback(release_id: str, request: Request):
        user, err = require_user(request)
        if err is not None:
            return err
        body = await _body_json(request)
        restart = body.get("restart", True)
        res = evolution_release.rollback_release(release_id, restart=bool(restart))
        return _json(res, 200 if res.get("ok") else 409)
