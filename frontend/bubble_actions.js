// ---------- 气泡动作条：📋 复制 / ✏️ 回退编辑 ----------
// R2 拆文件第 1 步：从 app.js 原样搬出（工具 frontend/view_sections.mjs 生成）。
// $ / toast / copyText / currentSession / document 全部由 createBubbleActions(deps)
// 注入——注入的 copyText 优先，未注入时才用文件内的兜底实现。模块自身不读任何
// 外部全局；装配根 app.js 启动时调用一次，并把返回的函数挂回原名字，其余引用点
// （技能补充条 / 文档栏 / 附件卡）一行都不用改。

function createBubbleActions(deps) {
  const { $, toast, currentSession } = deps;

  // 气泡 + 动作条打包成一组：悬停组内任意位置（包括气泡与按钮之间的空隙）
  // 动作条都保持可见，不会在鼠标从气泡移向下排按钮的半路消失。组是普通
  // 纵向容器，内部元素各自的 align-self 不受影响，布局与气泡直挂等价。
  function wrapWithActions(bubbleEl, actionsEl) {
    const doc = typeof document !== "undefined" ? document : deps.document;
    const group = doc.createElement("div");
    group.classList.add("msg-group");
    // 对齐方向记在组上（用户消息的动作条靠右、助手靠左），CSS 不必用 :has 反查。
    // 统一走 classList（不要直接赋值 className，否则两个 class 会互相覆盖）
    if (bubbleEl.classList.contains("user")) group.classList.add("is-user");
    group.appendChild(bubbleEl);
    group.appendChild(actionsEl);
    return group;
  }

  // 剪贴板：优先 async API；非 https 环境（局域网手机访问 http://ip:端口）
  // 没有 navigator.clipboard，退回 execCommand——两条路都失败才算失败。
  // 局部兜底实现：只有装配根没注入 copyText 时才会用到（正常由 app.js 注入）。
  async function localCopyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      try {
        const ta = (typeof document !== "undefined" ? document : deps.document).createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
        (typeof document !== "undefined" ? document : deps.document).body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
      } catch (e2) {
        return false;
      }
    }
  }

  async function copyIdentifier(label, id) {
    if (!id) { toast("这条需求尚未获得 ID，请在发送开始后重试"); return; }
    const ok = await (deps.copyText || localCopyText)(id);
    toast(ok ? `已复制${label}` : "复制失败：浏览器拒绝了剪贴板访问", ok ? "success" : "error");
  }

  // 会话 ID 复制：绑定在 index.html 的静态按钮上，所以本模块必须晚于 DOM 解析加载
  // （index.html 里排在 app.js 之前，此时 <body> 已解析完）。
  $("copy-session-id").addEventListener("click", () => {
    const sid = currentSession();
    if (sid) void copyIdentifier("会话 ID", sid);
  });

  // 图标走 Lucide 雪碧图；Icons 不可用（如测试环境）时为空串，按钮仍可凭 title 使用
  const ico = (name) => (typeof Icons !== "undefined" && Icons.svg && Icons.has(name) ? Icons.svg(name) : "");
  // 📋 复制按钮：复制一条消息的原文（助手=Markdown 源码，用户=输入原文）。
  // 点击后短暂变 ✅/❌ 给个反馈，再弹 toast 兜底说明。
  function makeCopyBtn(rawText) {
    const btn = (typeof document !== "undefined" ? document : deps.document).createElement("button");
    btn.className = "msg-copy";
    btn.innerHTML = ico("copy");
    btn.title = "复制原文";
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await (deps.copyText || localCopyText)(rawText);
      btn.innerHTML = ico(ok ? "check" : "x");
      setTimeout(() => { btn.innerHTML = ico("copy"); }, 1200);
      toast(ok ? "已复制到剪贴板" : "复制失败：浏览器拒绝了剪贴板访问", ok ? "success" : "error");
    });
    return btn;
  }

  // copyText 导出的是"最终生效的实现"（注入优先，否则局部兜底），app.js 拿到的是同一个。
  return { wrapWithActions, copyText: deps.copyText || localCopyText, copyIdentifier, makeCopyBtn };
}

if (typeof module === "object" && module.exports) module.exports = { createBubbleActions };
else if (typeof self !== "undefined") self.createBubbleActions = createBubbleActions;
