/* Turn supplements and user-owned quote snapshots; no synthetic task completion. */
window.ConversationInputsUI = (() => {
  let references = [], target = null, revision = 0, selected = null;
  const tray = document.createElement("div"); tray.className = "reference-tray hidden"; tray.id = "reference-tray";
  document.getElementById("input").before(tray);

  // 1. 待注入插话托盘（Steer Dock）：永远固定在输入框正上方，运行中发了中途插话立即可见
  const steerDock = document.createElement("div");
  steerDock.id = "steer-dock";
  steerDock.className = "steer-dock hidden";
  const queueBarEl = document.getElementById("queue-bar");
  (queueBarEl || document.getElementById("input")).before(steerDock);

  // 2. 运行中默认回车行为切换条：仅当会话正在运行（streaming）时显示，未开始或结束后隐藏
  const MID_MODE_KEY = "mid_turn_default_mode";
  let defaultMidMode = "queue";
  try {
    const saved = localStorage.getItem(MID_MODE_KEY);
    if (saved === "steer" || saved === "queue") defaultMidMode = saved;
  } catch {}
  const modeBar = document.createElement("div");
  modeBar.id = "mid-turn-mode-bar";
  modeBar.className = "mid-turn-mode-bar hidden";
  modeBar.innerHTML =
    '<div class="mtm-left"><span class="mtm-label">默认回车：</span>' +
    '<div class="mtm-seg" role="radiogroup" aria-label="运行中默认回车行为">' +
    '<button type="button" class="mtm-opt" data-mode="queue">排队 (本轮后)</button>' +
    '<button type="button" class="mtm-opt" data-mode="steer">插话 (下个边界)</button>' +
    '</div></div>' +
    '<span class="mtm-hint">⌥+↵ 临时切换另一模式</span>';
  document.getElementById("input").before(modeBar);

  function renderModeBar() {
    modeBar.classList.toggle("hidden", !running);
    for (const btn of modeBar.querySelectorAll(".mtm-opt")) {
      btn.classList.toggle("active", btn.dataset.mode === defaultMidMode);
    }
    const inp = document.getElementById("input");
    if (inp && running) {
      inp.placeholder = defaultMidMode === "steer"
        ? "运行中：Enter 下个安全边界插话纠偏 · ⌥+Enter 排队等待本轮结束…"
        : "运行中：Enter 排队等待本轮结束 · ⌥+Enter 下个安全边界插话纠偏…";
    }
    if (typeof window.syncMidTurnButtons === "function") window.syncMidTurnButtons();
  }
  modeBar.querySelectorAll(".mtm-opt").forEach(btn => {
    btn.addEventListener("click", () => {
      defaultMidMode = btn.dataset.mode === "steer" ? "steer" : "queue";
      try { localStorage.setItem(MID_MODE_KEY, defaultMidMode); } catch {}
      applyWanted();
      renderModeBar();
    });
  });

  // 隐形兼容占位：保留旧读写路径不改签名
  const mode = document.createElement("select"); mode.id = "delivery-mode"; mode.className = "chip hidden";
  mode.setAttribute("aria-label","发送方式");
  for (const [value,label] of [["queue","下一项任务"],["steer","补充当前任务"]]) {
    const option=document.createElement("option");option.value=value;option.textContent=label;mode.append(option);
  }
  const quote = document.createElement("button");quote.type="button";quote.className="quote-selection-action hidden";
  quote.textContent="引用提问";document.body.append(quote);
  const dialog=document.createElement("dialog");dialog.className="reference-view-dialog";
  const title=document.createElement("h3");title.textContent="引用片段";
  const snapshot=document.createElement("blockquote");
  const close=document.createElement("button");close.textContent="关闭";close.onclick=()=>dialog.close();
  const jump=document.createElement("button");jump.textContent="定位原文";
  dialog.append(title,snapshot,jump,close);document.body.append(dialog);
  const draftKey=sid=>`conversation-input_${who}_${sid || "new"}`;
  let running=false;
  let knownAcceptedIds = new Set();
  function wanted(overrideMode) {
    if (!running || !activeTurnMid) return "queue";
    if (overrideMode === "steer" || overrideMode === "queue") return overrideMode;
    return defaultMidMode;
  }
  function applyWanted(overrideMode) {
    const value=wanted(overrideMode);
    mode.value=value;
    target=value==="steer" ? activeTurnMid : null;
  }
  function save(sid) {
    const value={references,delivery:mode.value,target};
    if (references.length || mode.value==="steer") localStorage.setItem(draftKey(sid),JSON.stringify(value));
    else localStorage.removeItem(draftKey(sid));
  }
  function renderSteerDock(pendingItems) {
    steerDock.replaceChildren();
    const list = Array.isArray(pendingItems) ? pendingItems : [];
    steerDock.classList.toggle("hidden", !list.length);
    if (list.length) {
      const head = document.createElement("div");
      head.className = "steer-dock-head";
      head.innerHTML = `<span class="sd-dot"></span><strong>待注入插话 (${list.length})</strong><span class="sd-sub">当前工具返回后立即注入本回合</span>`;
      steerDock.append(head);
      for (const item of list) {
        const row = document.createElement("div");
        row.className = "steer-dock-item";
        const pill = document.createElement("span");
        pill.className = "sd-pill";
        pill.textContent = "下个边界插话";
        const txt = document.createElement("span");
        txt.className = "sd-text";
        txt.textContent = (item.text || "").replace(/\s+/g, " ").trim();
        txt.title = item.text || "";
        const st = document.createElement("span");
        st.className = "sd-wait";
        st.textContent = "等待纳入…";
        row.append(pill, txt, st);
        steerDock.append(row);
      }
    }
  }
  function sync(isRunning=!!streaming) {
    running=!!isRunning;
    applyWanted();
    mode.classList.add("hidden");
    renderModeBar();
    if (!running) {
      renderSteerDock([]);
      knownAcceptedIds.clear();
    }
  }
  function drawTray() {
    tray.replaceChildren();tray.classList.toggle("hidden",!references.length);
    references.forEach((reference,index)=>{
      const pill=document.createElement("span");pill.className="reference-pill";
      const preview=document.createElement("button");preview.type="button";
      preview.textContent="引用 · "+reference.text.slice(0,32);preview.title=reference.text;
      preview.onclick=()=>showReference(reference);
      const remove=document.createElement("button");remove.type="button";remove.textContent="×";remove.setAttribute("aria-label","移除引用");
      remove.onclick=()=>{references.splice(index,1);drawTray();save(currentSession);};
      pill.append(preview,remove);tray.append(pill);
    });
  }
  function restore(sid) {
    revision++;quote.classList.add("hidden");selected=null;if(dialog.open)dialog.close();
    let stored={};try {stored=JSON.parse(localStorage.getItem(draftKey(sid))) || {};} catch {}
    references=Array.isArray(stored.references) ? stored.references.filter(r=>typeof r.mid==="string" && typeof r.text==="string").slice(0,5) : [];
    // 草稿里的 delivery 只作留痕（曾经手动选过），不再回填：发送方式此刻由
    // 回合状态决定，见 applyWanted()。
    drawTray();sync();
  }
  async function showReference(reference) {
    const sid=currentSession,view=sessionViewVersion;
    snapshot.textContent=reference.text;dialog.showModal();
    jump.onclick=async()=>{
      try {
        let node=document.querySelector(`#chat [data-mid="${CSS.escape(reference.mid)}"]`);
        if (!node) {
          const data=await api(`/api/sessions/${encodeURIComponent(sid)}/messages?mid=${encodeURIComponent(reference.mid)}`);
          const message=data.messages.find(m=>m.mid===reference.mid);
          if (!message) throw new Error("原消息已不存在，引用快照仍可查看");
          if(sid!==currentSession || view!==sessionViewVersion)return;
          await loadWindowAround(message.ord);
          node=document.querySelector(`#chat [data-mid="${CSS.escape(reference.mid)}"]`);
        }
        if(sid!==currentSession || view!==sessionViewVersion)return;
        if(!node)throw new Error("原文暂未加载，引用快照仍可查看");
        dialog.close();stickBottom=false;node.scrollIntoView({block:"center"});node.classList.add("quote-source-highlight");
        setTimeout(()=>node.classList.remove("quote-source-highlight"),1500);
      } catch(error) { if(sid===currentSession)toast(error.message); }
    };
  }
  function referenceButton(reference) {
    const button=document.createElement("button");button.type="button";button.className="ub-reference";
    button.textContent="引用"+(reference.source_role==="assistant" ? "回复" : "需求");
    button.title=reference.text;button.onclick=()=>showReference(reference);return button;
  }
  function detectSelection(event) {
    if(event.target===quote)return;
    const selection=getSelection();quote.classList.add("hidden");selected=null;
    if(!selection || selection.isCollapsed || !selection.rangeCount || !currentSession)return;
    const element=node=>node?.nodeType===1 ? node : node?.parentElement;
    const start=element(selection.anchorNode)?.closest("#chat .bubble");
    const end=element(selection.focusNode)?.closest("#chat .bubble");
    if(!start || start!==end)return;
    const source=start.dataset.mid ? start : start.closest("[data-mid]");
    if(!source || !["user","assistant"].includes(source.dataset.role))return;
    if(start.classList.contains("assistant") && !start.dataset.persisted)return;
    const text=selection.toString().trim();if(!text)return;
    selected={mid:source.dataset.mid,text};
    const rect=selection.getRangeAt(0).getBoundingClientRect();
    quote.style.left=Math.max(8,Math.min(rect.right-90,innerWidth-100))+"px";
    quote.style.top=Math.max(8,Math.min(rect.bottom+6,innerHeight-44))+"px";
    quote.classList.remove("hidden");
  }
  document.addEventListener("mouseup",detectSelection);
  document.addEventListener("selectionchange",detectSelection);
  quote.onmousedown=event=>event.preventDefault();
  quote.onclick=()=>{
    if(!selected)return;
    const next=[...references,selected];
    if(next.length>5 || new TextEncoder().encode(JSON.stringify(next)).length>7000) {toast("引用最多5条，请缩小到约7KB以内，为来源信息预留空间");return;}
    references=next;drawTray();save(currentSession);quote.classList.add("hidden");inputEl.focus();
  };
  function decorate(node,message) {
    const user=node.matches?.('[data-role="user"]') ? node : node.querySelector?.('[data-role="user"]');
    if(!user || !message.supplements?.length)return;
    renderSupplements(user,message.supplements);
  }
  function parseSupplementContent(item) {
    if (window.SupplementParser && typeof window.SupplementParser.parseSupplementContent === "function") {
      return window.SupplementParser.parseSupplementContent(item);
    }
    return { text: String(item?.text || "").trim(), atts: [] };
  }

  async function openSuppAttachment(att) {
    if (typeof loadAttachments === "function") await loadAttachments();
    const pop = document.getElementById("attach-pop");
    if (pop && pop.classList.contains("hidden") && typeof toggleAttachPop === "function") {
      toggleAttachPop();
    } else if (typeof renderAttachList === "function") {
      renderAttachList();
    }
    if (att.kind === "folder") {
      if (att.path && typeof openFolderAttachment === "function") openFolderAttachment(att.path);
    } else {
      if (typeof openAttachment === "function") openAttachment(att.name);
    }
  }

  function renderSupplements(user,items) {
    const group=user.closest(".msg-group") || user;
    // user 气泡本身就是 .msg-group（还没包动作条）：组上的 is-user 决定对齐，
    // 补上后时间线里它和常规用户消息一样靠右。
    group.classList.add("is-user");
    let list=group.querySelector(".turn-input-list");
    if(!list){list=document.createElement("div");list.className="turn-input-list";group.append(list);}
    const expanded=new Set([...list.querySelectorAll(".supplement-item.is-expanded")].map(node=>node.dataset.supplementId));
    list.replaceChildren();
    const iconSvg=(name,size)=>(typeof Icons!=="undefined" && Icons.svg && Icons.has(name) ? Icons.svg(name,size) : "");

    for(const item of items){
      const parsed=parseSupplementContent(item);
      const card=document.createElement("div");
      card.dataset.supplementId=item.id;
      card.className=`supplement-item st-${item.state}`+(expanded.has(item.id) ? " is-expanded" : "");

      // 头部：↳ 补充 + 状态徽标 + 悬停图标复制按钮（仅纯文本/带正文补充显示）
      const head=document.createElement("div");head.className="supp-head";
      const headL=document.createElement("div");headL.className="supp-head-l";
      const tag=document.createElement("span");tag.className="supp-tag";tag.textContent="↳ 补充";
      const state=document.createElement("span");state.className="supp-state";
      state.textContent={accepted:"等待纳入",applied:"已纳入",expired:"未纳入"}[item.state] || item.state;
      state.title={accepted:"已收到，将在下一次模型请求前纳入",applied:"已纳入本次任务的上下文",
        expired:"任务结束或中断，本条补充未被采用"}[item.state] || "";
      headL.append(tag,state);
      head.append(headL);

      if(parsed.text){
        const copy=document.createElement("button");copy.type="button";copy.className="supp-copy-btn";
        copy.title="复制补充内容";copy.setAttribute("aria-label","复制补充内容");
        const copyIco=iconSvg("copy",13);
        if(copyIco) copy.innerHTML=copyIco; else copy.textContent="复制";
        copy.onclick=async(e)=>{
          e.stopPropagation();
          toast(await copyText(parsed.text) ? "已复制补充内容" : "复制失败");
        };
        head.append(copy);
      }
      card.append(head);

      // 正文（长文本自动折叠至 5 行，可展开全文）
      if(parsed.text){
        const prose=document.createElement("div");
        prose.className="supp-prose";
        prose.textContent=parsed.text;
        const needClamp=parsed.text.length>240 || parsed.text.split("\n").length>6;
        if(needClamp && !expanded.has(item.id)) prose.classList.add("is-clamped");
        card.append(prose);
        if(needClamp){
          const more=document.createElement("button");more.type="button";more.className="supp-more-btn";
          more.textContent=expanded.has(item.id) ? "收起" : "展开全文";
          more.onclick=(e)=>{
            e.stopPropagation();
            const isExp=card.classList.toggle("is-expanded");
            prose.classList.toggle("is-clamped",!isExp);
            more.textContent=isExp ? "收起" : "展开全文";
          };
          card.append(more);
        }
      }

      // 图片缩略图（点击进灯箱大图预览）
      const imgs=parsed.atts.filter(a=>a.kind==="image" && a.preview);
      if(imgs.length){
        const sources=imgs.map(a=>a.preview);
        const media=document.createElement("div");media.className="supp-media";
        imgs.forEach((a,idx)=>{
          const img=document.createElement("img");
          img.className="supp-img clickable";
          img.src=a.preview;
          img.alt="补充图片";
          img.loading="lazy";
          img.onclick=(e)=>{
            e.stopPropagation();
            if(typeof openLightbox==="function") openLightbox(a.preview,sources,idx);
          };
          media.append(img);
        });
        card.append(media);
      }

      // 文件与文件夹芯片（点击直接打开会话附件浮窗预览）
      const fileAtts=parsed.atts.filter(a=>a.kind!=="image");
      if(fileAtts.length){
        const attBox=document.createElement("div");attBox.className="supp-atts";
        for(const a of fileAtts){
          const btn=document.createElement("button");
          btn.type="button";
          btn.className="att-file clickable supp-att-chip";
          const ico=iconSvg(a.kind==="folder" ? "folder" : "file-text",13);
          const lbl=document.createElement("span");lbl.textContent=a.name;
          if(ico) btn.innerHTML=ico;
          btn.append(lbl);
          if(a.kind==="folder"){
            btn.title=a.path ? `点击查看文件夹：${a.path}` : "点击查看文件夹";
          } else {
            btn.title="点击查看附件";
          }
          btn.onclick=(e)=>{
            e.stopPropagation();
            void openSuppAttachment(a);
          };
          attBox.append(btn);
        }
        card.append(attBox);
      }

      if(item.references?.length){
        const refs=document.createElement("div");refs.className="supp-refs";
        for(const reference of item.references) refs.append(referenceButton(reference));
        card.append(refs);
      }
      list.append(card);
    }
  }
  async function refresh() {
    const sid=currentSession,view=sessionViewVersion,token=authToken,seq=++revision;
    if(!sid || !token)return;
    try {
      const query=activeTurnMid ? "?user_mid="+encodeURIComponent(activeTurnMid) : "";
      const data=await api(`/api/sessions/${encodeURIComponent(sid)}/inputs`+query);
      if(seq!==revision || sid!==currentSession || view!==sessionViewVersion || token!==authToken)return;
      const grouped=new Map();
      const pendingSteers=[];
      let newlyApplied=0;
      for(const item of data.items){
        if(!grouped.has(item.user_mid))grouped.set(item.user_mid,[]);
        grouped.get(item.user_mid).push(item);
        if(item.state==="accepted"){
          pendingSteers.push(item);
          knownAcceptedIds.add(item.id);
        } else if(item.state==="applied" && knownAcceptedIds.has(item.id)){
          knownAcceptedIds.delete(item.id);
          newlyApplied++;
        }
      }
      for(const [mid,items] of grouped){const node=railFindNode(mid);if(node)renderSupplements(node,items);}
      renderSteerDock(pendingSteers);
      if(newlyApplied>0 && typeof toast==="function") toast("✓ 插话已注入当前回合");
    } catch { /* A failed send preserves its original outbox identity and reports separately. */ }
  }
  setInterval(()=>{if(!document.hidden && streaming)void refresh();},5000);
  return {save,restore,sync,refresh,decorate,referenceButton,
    selection:()=>references.map(r=>({...r})),
    defaultMode:()=>defaultMidMode,
    altMode:()=>defaultMidMode==="steer" ? "queue" : "steer",
    // 发送时按【此刻】的回合状态与可选覆盖模式现算一次
    delivery:(overrideMode)=>{applyWanted(overrideMode);return {delivery:mode.value,targetMid:target};},
    // 清空只清引用；发送方式由回合状态即时决定（applyWanted），不在这里写死
    clear(){references=[];applyWanted();drawTray();sync();},
    fromItem(item){references=item.references || [];applyWanted();drawTray();sync();}
  };
})();
