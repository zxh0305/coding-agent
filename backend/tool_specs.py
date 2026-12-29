"""统一工具规格表（ToolSpec）：一个工具的模型侧 / 调度侧 / 权限侧元数据只在这里声明。

背景：此前三类信息散在三处——给模型的 schema 与描述在 tools.py 及各 *_tools.py，
调度用的只读标记在 tools.py 的 TOOL_READ_ONLY（再由 agent.py 分组），权限用的
只读/写工具集合在 permissions.py 的 READONLY_TOOLS / _WRITE_TOOLS。加一个工具要
改三个文件，漏一处就出现「调度按只读并行、权限却按写工具确认」这类不一致。

本表是唯一事实来源（参照 Claude Code 的 Tool 注册表标志位设计，只借字段设计，
不抄任何提示词文本）：
  - read_only / concurrent_safe：给调度器（连续可并行的只读组）
  - destructive / side_effect_scope：给策略与提示（影响范围）
  - permission：给权限闸门（read=只读默认放行且只读模式也放行；
    allow=默认放行但只读模式要确认；write=工作区写入；rules=按规则/逐次确认）
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class ToolSpec:
    name: str
    read_only: bool = False                 # 对工作区与会话状态零写入
    destructive: bool = False               # 可能造成不可逆改动（覆盖/删除/执行命令）
    concurrent_safe: bool = True            # 允许与同组只读调用并行
    side_effect_scope: str = "workspace"    # none | session | workspace | external
    permission: str = "allow"               # read | allow | write | rules


# 名称清单与 tools.TOOL_SCHEMAS 保持一一对应（tests/test_tool_specs.py 锁覆盖面）。
TOOL_SPECS: dict[str, ToolSpec] = {
    # 只读工具：可并行
    "read_file": ToolSpec("read_file", True, False, True, "workspace", "read"),
    "list_dir": ToolSpec("list_dir", True, False, True, "workspace", "read"),
    "grep": ToolSpec("grep", True, False, True, "workspace", "read"),
    "analyze_image": ToolSpec("analyze_image", False, False, False, "external", "read"),
    "todo_write": ToolSpec("todo_write", True, False, True, "none", "read"),
    "create_doc": ToolSpec("create_doc", False, False, False, "session", "read"),
    "read_tool_result": ToolSpec("read_tool_result", True, False, True, "session", "allow"),
    "read_skill": ToolSpec("read_skill", True, False, True, "session", "allow"),
    "list_attachments": ToolSpec("list_attachments", True, False, True, "session", "allow"),
    "read_attachment": ToolSpec("read_attachment", True, False, True, "session", "allow"),
    "extract_attachment": ToolSpec("extract_attachment", False, False, False, "workspace", "allow"),
    # 写工作区工具
    "write_file": ToolSpec("write_file", False, True, False, "workspace", "write"),
    "apply_patch": ToolSpec("apply_patch", False, False, False, "workspace", "write"),
    # 命令：具体命令走 permissions 的规则表 / 语义判定
    "run_bash": ToolSpec("run_bash", False, True, False, "external", "rules"),
    # 子代理：只读扇出但会调模型，串行执行
    "spawn_subagent": ToolSpec("spawn_subagent", False, False, False, "external", "allow"),
    # 浏览器 / 数据库：操作真实外部会话，逐次确认（confirm 模式整工具 ask）
    "browser_open": ToolSpec("browser_open", False, True, False, "external", "rules"),
    "browser_click": ToolSpec("browser_click", False, True, False, "external", "rules"),
    "browser_type": ToolSpec("browser_type", False, True, False, "external", "rules"),
    "browser_screenshot": ToolSpec("browser_screenshot", False, False, False, "external", "rules"),
    "browser_snapshot": ToolSpec("browser_snapshot", False, False, False, "external", "rules"),
    "browser_press": ToolSpec("browser_press", False, True, False, "external", "rules"),
    "browser_eval": ToolSpec("browser_eval", False, True, False, "external", "rules"),
    "browser_network": ToolSpec("browser_network", False, False, False, "external", "rules"),
    "browser_console": ToolSpec("browser_console", False, False, False, "external", "rules"),
    "browser_wait": ToolSpec("browser_wait", False, False, False, "external", "rules"),
    "browser_scroll": ToolSpec("browser_scroll", False, True, False, "external", "rules"),
    "browser_drag": ToolSpec("browser_drag", False, True, False, "external", "rules"),
    "browser_request_takeover": ToolSpec("browser_request_takeover", False, False, False, "external", "rules"),
    "database_execute": ToolSpec("database_execute", False, True, False, "external", "rules"),
    "database_save_connection": ToolSpec("database_save_connection", False, True, False, "external", "rules"),
    "database_connections": ToolSpec("database_connections", True, False, True, "external", "rules"),
    "database_schema": ToolSpec("database_schema", True, False, True, "external", "rules"),
    "database_query": ToolSpec("database_query", True, False, True, "external", "rules"),
}

_READ_ONLY_PERMISSIONS = frozenset({"read"})
_WRITE_PERMISSIONS = frozenset({"write"})


def spec_for(name: str) -> ToolSpec:
    """按名字取规格；未知工具退回安全侧（非只读、不并行、写作用域）。"""
    return TOOL_SPECS.get(name) or ToolSpec(name, False, True, False, "workspace", "rules")


def read_only_names() -> frozenset[str]:
    return frozenset(n for n, s in TOOL_SPECS.items() if s.permission in _READ_ONLY_PERMISSIONS)


def write_tool_names() -> frozenset[str]:
    return frozenset(n for n, s in TOOL_SPECS.items() if s.permission in _WRITE_PERMISSIONS)