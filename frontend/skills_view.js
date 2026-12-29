/* Skill picker and editor. Skill content is always rendered as plain text. */
(() => {
  const el = id => document.getElementById(id);
  const dialog = el('skills-dialog'), picker = el('skill-picker');
  const state = window.SkillState;
  // 图标走 Lucide 雪碧图（icons.js 先加载）；不可用时为空串，文本仍照常显示
  const ico = (name, size) => (typeof Icons !== 'undefined' && Icons.svg && Icons.has(name) ? Icons.svg(name, size) : '');
  const icoText = (name, text, size) => ico(name, size) + '<span>' + esc(text) + '</span>';
  let catalog = [], selected = [], favorites = [], editing = null, dirty = false;
  let owner = who, epoch = 0, detailId = null, completion = null, activeIndex = -1;
  let context = null, request = 0, editVersion = null, detailScope = 'once';
  let defaultIds = [], draftProject = '', defaultsReady = true;
  const tabDraftKey = () => 'skill_project_draft_' + who;
  function rememberProjectDraft() {
    if (!who || currentSession) return;
    try {
      if (draftProject) sessionStorage.setItem(tabDraftKey(), JSON.stringify({project:draftProject, ready:defaultsReady, selected}));
      else sessionStorage.removeItem(tabDraftKey());
    } catch { toast('当前标签页无法保存项目草稿'); }
  }
  function startProject(project) {
    context = null;
    draftProject = project || '';
    defaultsReady = !draftProject;
    selected = selected.filter(s => !s.fromDefault && !s.id.startsWith('project:'));
    saveDraft(null);
  }
  function resumeProject() {
    restoreDraft(null);
    let draft;
    try { draft = JSON.parse(sessionStorage.getItem(tabDraftKey())); } catch {}
    draftProject = draft?.project || '';
    defaultsReady = !draftProject || !!draft.ready;
    if (draftProject) selected = state.normalize(draft.selected);
    return draftProject || null;
  }
  const projectPath = () => wsCustom ? el('ws-pick').title : '';
  function skillUrl(extra = {}) {
    const q = new URLSearchParams(extra);
    if (currentSession) q.set('session_id', currentSession);
    if (projectPath()) q.set('workspace', projectPath());
    return '/api/skills?' + q;
  }
  function changeContext() {
    if (!currentSession && draftProject !== projectPath()) startProject(projectPath());
    const next = JSON.stringify([who, currentSession, projectPath(), workspacePending]);
    if (next === context) return;
    context = next; epoch++; catalog = []; detailId = null; editing = null;
    closePicker(); dialog.close(); dirty = false;
    el('sk-form').hidden = true; el('sk-empty').hidden = false;
    renderSelection(); renderList();
    if (!workspacePending) refresh();
  }
  async function withBody(skill, action) {
    const stamp = epoch;
    try {
      if (skill.body === undefined) {
        const {skill: full} = await api(skillUrl({id:skill.id}));
        if (stamp !== epoch) return;
        Object.assign(skill, full);
      }
      if (stamp === epoch) action(skill);
    } catch(e) { if (stamp === epoch) toast(e.message, 'error'); }
  }
  const key = sid => `skill_draft_${who || 'user'}_${sid || 'new'}`;
  const favoriteKey = () => `skill_favorites_${who || 'user'}`;
  const status = text => { el('sk-status').textContent = text; };
  const note = text => { el('sp-status').textContent = text; };
  function readJSON(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } }
  function persist(k, value) { try { localStorage.setItem(k, JSON.stringify(value)); } catch { toast('浏览器存储空间不足，技能选择仅保留在当前页面', 'error'); } }
  const button = (text, action, label) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = text;
    if (label) b.setAttribute('aria-label', label);
    b.onclick = action; return b;
  };
  function favoriteButton(skill) {
    const saved = favorites.includes(skill.id);
    const b = button('', () => favorite(skill.id), `${saved ? '取消收藏' : '收藏'} ${skill.name}`);
    b.className = 'sk-favorite'; b.setAttribute('aria-pressed', String(saved));
    b.title = saved ? '取消收藏' : '收藏到常用技能';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'm12 3 2.78 5.63L21 9.54l-4.5 4.39 1.06 6.2L12 17.2l-5.56 2.93 1.06-6.2L3 9.54l6.22-.91Z');
    svg.append(path); b.append(svg); return b;
  }
  function saveDraft(sid) { persist(key(sid), selected); if (!sid) rememberProjectDraft(); }
  function restoreDraft(sid) {
    selected = state.normalize(readJSON(key(sid), []));
    renderSelection();
  }
  function setSelection(items) {
    selected = state.normalize(items); saveDraft(currentSession); renderSelection();
  }
  function selection() { return state.snapshot(selected); }
  function renderSelection() {
    const tray = el('skill-tray'); tray.replaceChildren(); tray.classList.toggle('hidden', !selected.length);
    for (const s of selected) {
      const tag = document.createElement('span'); tag.className = 'skill-tag';
      const fresh = catalog.find(x => x.id === s.id);
      const changed = fresh && fresh.version !== s.version;
      const open = button('', () => openDetail(s.id));
      open.innerHTML = icoText('sparkles', `${s.name || s.id}${s.fromDefault ? ' · 项目默认' : s.scope === 'session' ? ' · 本会话' : ' · 本次'}${changed ? ' · 有更新' : ''}`, 13);
      const remove = button('', () => setSelection(selected.filter(x => x.id !== s.id)), `取消选择 ${s.name || s.id}`);
      remove.innerHTML = ico('x', 12); remove.classList.add('skill-tag-remove');
      tag.append(open, remove);
      tray.append(tag);
    }
    el('skills-count').textContent = selected.length || '';
    renderFavorites();
    if (picker.matches(':popover-open')) renderPicker();
  }
  function renderFavorites() {
    const box = el('skill-favorites'); if (!box) return; box.replaceChildren();
    const items = favorites.map(id => catalog.find(s => s.id === id)).filter(Boolean);
    if (!items.length) { box.classList.add('hidden'); box.dataset.expanded = ''; return; }
    box.classList.remove('hidden');
    // 收起态：只剩一个「常用」小按钮，点开才展开常用技能列表。
    // 之前常驻一整行，把输入框区域顶得很挤；需要时才展开。
    const expanded = box.dataset.expanded === '1';
    const toggleBtn = button('', () => {
      box.dataset.expanded = expanded ? '' : '1';
      renderFavorites();
    });
    toggleBtn.innerHTML = icoText(expanded ? 'chevron-down' : 'chevron-right', '常用', 13);
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    toggleBtn.title = '常用技能';
    box.append(toggleBtn);
    if (!expanded) return;
    for (const s of items.slice(0, 3)) {
      const chosen = selected.some(x => x.id === s.id);
      const b = button('', () => toggle(s));
      b.innerHTML = icoText(chosen ? 'check' : 'sparkles', s.name, 13);
      b.setAttribute('aria-pressed', String(chosen)); b.title = s.description || s.name; box.append(b);
    }
    if (items.length > 3) { const more = button('', () => openPicker()); more.innerHTML = icoText('chevron-right', `更多 ${items.length - 3}`, 13); box.append(more); }
  }
  async function refresh() {
    const stamp = epoch, user = who, seq = ++request;
    if (!authToken || !user || workspacePending) return false;
    try {
      const initialize = !currentSession && !defaultsReady && draftProject === projectPath();
      const data = await api(skillUrl({summary:'1', ...(initialize ? {initialize:'1'} : {})}));
      if (stamp !== epoch || user !== who || seq !== request) return false;
      note((data.diagnostics || []).join('；'));
      catalog = data.skills.map(s => catalog.find(old => old.id === s.id && old.version === s.version && old.body !== undefined) || s);
      defaultIds = data.defaults || [];
      const compatible = selected.filter(s => !s.id.startsWith('project:') || (data.project_prefix && s.id.startsWith(data.project_prefix)));
      if (compatible.length !== selected.length) { selected = compatible; saveDraft(currentSession); }
      if (initialize && !defaultsReady) {
        const defaults = defaultIds.map(id => catalog.find(s => s.id === id)).filter(Boolean)
          .map(s => ({...s, scope:'session', fromDefault:true}));
        defaultsReady = true;
        setSelection([...compatible, ...defaults]);
      }
      favorites = readJSON(favoriteKey(), []);
      if (!Array.isArray(favorites)) favorites = [];
      if (owner !== who) { owner = who; restoreDraft(currentSession); }
      renderSelection(); renderList(); return true;
    } catch(e) { if (stamp === epoch && user === who) note(e.message); return false; }
  }
  function favorite(id) {
    favorites = favorites.includes(id) ? favorites.filter(x => x !== id) : [...favorites, id];
    persist(favoriteKey(), favorites); renderFavorites(); renderPicker(); renderList();
  }
  function choose(skill, scope = 'once') {
    if (!selected.some(s => s.id === skill.id) && selected.length >= 6) { note('每条消息最多选择6个技能'); toast('每条消息最多选择6个技能', 'error'); return false; }
    setSelection(selected.some(s => s.id === skill.id) ? state.update(selected, skill) : [...selected, {...skill, scope}]);
    return true;
  }
  function toggle(skill) {
    if (skill.body === undefined) {
      const completing = completion;
      const input = inputEl.value;
      return withBody(skill, full => {
        if (completion === completing && (!completing || inputEl.value === input)) toggle(full);
      });
    }
    if (completion) { if (!choose(skill)) return; }
    else if (selected.some(s => s.id === skill.id)) setSelection(selected.filter(s => s.id !== skill.id));
    else if (!choose(skill)) return;
    if (completion) {
      const {start, end} = completion;
      inputEl.setRangeText('', start, end, 'end');
      if (!inputEl.value.trim()) inputEl.value = '';
      inputEl.dispatchEvent(new Event('input', {bubbles:true}));
      closePicker(); inputEl.focus();
    }
  }
  let activeCat = 'all';
  let previewId = null;
  let detailReaderMode = false;
  let skmShowGlobal = false;

  function positionPicker() {
    const rect = el('skills-chip').getBoundingClientRect();
    const w = Math.min(900, innerWidth - 28);
    picker.style.width = `${w}px`;
    const idealLeft = rect.left - 120;
    picker.style.left = `${Math.max(12, Math.min(idealLeft, innerWidth - w - 12))}px`;
    picker.style.bottom = `${Math.max(12, innerHeight - rect.top + 10)}px`;
    const h = Math.max(360, Math.min(640, rect.top - 20));
    picker.style.height = `${h}px`;
    picker.style.maxHeight = `${h}px`;
  }
  function closePicker() { if (picker.matches(':popover-open')) picker.hidePopover(); completion = null; }
  async function openPicker(query = '', keepInput = false) {
    detailId = null; detailReaderMode = false; activeIndex = -1; el('sp-search').value = query; note('');
    positionPicker(); if (!picker.matches(':popover-open')) picker.showPopover(); renderPicker();
    requestAnimationFrame(() => el('sp-list')?.querySelector('.sp-row.is-focused')?.scrollIntoView({ block: 'nearest' }));
    if (!keepInput) el('sp-search').focus();
    if (!keepInput || !catalog.length) await refresh();
  }
  function shortSkillSummary(desc, fallback) {
    let s = String(desc || '').replace(/\r?\n/g, ' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
    if (!s) return fallback || '';
    // 截掉面向 LLM 的触发词与约束长尾巴，只留简洁的核心作用
    const cutMarkers = [
      '当用户说', '当用户', '触发词', '适用场景：', '适用场景:',
      'Use when', 'Triggers:', 'Trigger:', '不做：', '不做:', 'Do NOT', '不要',
    ];
    for (const mk of cutMarkers) {
      const idx = s.indexOf(mk);
      if (idx > 6) { s = s.slice(0, idx).trim(); break; }
    }
    // 优先取第一句（避免多句堆砌）
    const zhEnd = s.indexOf('。');
    if (zhEnd >= 8 && zhEnd <= 60) {
      s = s.slice(0, zhEnd);
    } else {
      const enEnd = s.indexOf('. ');
      if (enEnd >= 10 && enEnd <= 64) s = s.slice(0, enEnd);
    }
    s = s.replace(/[，,；;：:、.\s]+$/g, '').trim();
    if (s.length > 56) s = s.slice(0, 55).trim() + '…';
    return s || fallback || '';
  }

  function filteredPickerItems() {
    const query = el('sp-search').value.trim().toLowerCase();
    const sourceRank = s => s.source === 'project' ? 0 : s.source === 'personal' ? 1 : 2;
    return catalog
      .filter(s => {
        if (activeCat === 'project' && s.source !== 'project') return false;
        if (activeCat === 'personal' && s.source !== 'personal') return false;
        if (activeCat === 'global' && s.source !== 'global') return false;
        if (activeCat === 'fav' && !favorites.includes(s.id)) return false;
        if (!query) return true;
        return `${s.name} ${s.description} ${s.id}`.toLowerCase().includes(query);
      })
      .sort((a, b) => sourceRank(a) - sourceRank(b) || Number(favorites.includes(b.id)) - Number(favorites.includes(a.id)));
  }

  function renderCats() {
    const catsBox = el('sp-cats');
    if (!catsBox) return;
    catsBox.replaceChildren();
    const defs = [
      ['all', '全部', catalog.length],
    ];
    const projCnt = catalog.filter(s => s.source === 'project').length;
    const persCnt = catalog.filter(s => s.source === 'personal').length;
    const globCnt = catalog.filter(s => s.source === 'global').length;
    const favCnt = catalog.filter(s => favorites.includes(s.id)).length;
    if (projCnt || projectPath()) defs.push(['project', '当前项目', projCnt]);
    if (persCnt) defs.push(['personal', '个人通用', persCnt]);
    if (globCnt) defs.push(['global', '本机全局', globCnt]);
    defs.push(['fav', '已收藏', favCnt]);
    for (const [key, label, cnt] of defs) {
      const b = button(`${label} (${cnt})`, () => { activeCat = key; activeIndex = -1; renderPicker(); });
      b.className = 'sp-cat-btn' + (activeCat === key ? ' active' : '');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(activeCat === key));
      catsBox.append(b);
    }
    const stat = el('sp-stat');
    if (stat) {
      stat.textContent = selected.length ? `已锁定 ${selected.length} 个技能` : '未锁定（内置 Agent 自动按需调用）';
    }
  }

  function srcBadgeText(s) {
    if (s.source === 'project') return '项目';
    if (s.source === 'global') return '全局';
    return '个人';
  }

  function renderPicker() {
    const list = el('sp-list'), detail = el('sp-detail');
    const narrow = innerWidth <= 680;
    picker.classList.toggle('detail-mode', narrow && !!detailId);
    list.replaceChildren(); detail.replaceChildren();
    list.hidden = narrow && !!detailId;
    detail.hidden = narrow && !detailId;
    renderCats();

    const sorted = filteredPickerItems();
    if (!sorted.length) {
      const empty = document.createElement('p'); empty.className = 'sk-muted';
      empty.textContent = catalog.length ? '没有匹配的技能' : '还没有技能，点击下方“新建技能”开始。';
      list.append(empty);
    }
    for (const id of defaultIds.filter(id => !catalog.some(s => s.id === id))) {
      const remove = button('移除失效的默认技能 · ' + id.split(':').pop(), () => changeDefault(id, false, remove));
      list.append(remove);
    }

    // 决定右栏当前预览项
    const targetId = detailId || previewId;
    if (sorted.length && (!targetId || !sorted.some(s => s.id === targetId))) {
      previewId = sorted[0].id;
    } else if (targetId && sorted.some(s => s.id === targetId)) {
      previewId = targetId;
    } else if (!selected.some(s => s.id === targetId)) {
      previewId = null;
    }

    sorted.forEach((s, idx) => {
      const chosen = selected.some(x => x.id === s.id);
      const isFocused = (narrow ? detailId : previewId) === s.id;
      const row = document.createElement('div');
      row.className = 'sp-row' + (isFocused ? ' is-focused' : '');

      const checkBtn = button('', () => toggle(s), chosen ? `取消选择 ${s.name}` : `选择 ${s.name}`);
      checkBtn.className = 'sp-check-btn' + (chosen ? ' is-on' : '');
      checkBtn.setAttribute('aria-pressed', String(chosen));
      checkBtn.innerHTML = chosen ? ico('check', 11) : '';
      checkBtn.onclick = e => { e.stopPropagation(); previewId = s.id; toggle(s); };

      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'sp-pick' + (idx === activeIndex ? ' keyboard-active' : '');
      pick.setAttribute('aria-pressed', String(chosen));
      pick.dataset.skid = s.id;
      pick.title = s.description || s.name;
      pick.onclick = () => {
        if (narrow) { openDetail(s.id); return; }
        if (previewId !== s.id) detailReaderMode = false;
        previewId = s.id;
        detailScope = selected.find(x => x.id === s.id)?.scope || 'once';
        renderPicker();
        if (s.body === undefined) {
          withBody(s, () => { if (previewId === s.id && picker.matches(':popover-open')) renderDetail(); });
        }
      };
      const top = document.createElement('div'); top.className = 'sp-pick-top';
      const title = document.createElement('strong'); title.textContent = s.name;
      const badge = document.createElement('span'); badge.className = 'sp-src-tag src-' + s.source; badge.textContent = srcBadgeText(s);
      top.append(title, badge);
      const desc = document.createElement('span'); desc.className = 'sp-pick-desc';
      desc.textContent = shortSkillSummary(s.description, s.slug);
      pick.append(top, desc);

      row.append(checkBtn, pick);
      list.append(row);
    });

    if (!narrow || detailId) {
      renderDetail(narrow ? detailId : previewId);
    }
    // 自动懒加载当前预览技能正文（不阻塞列表渲染）
    const activeSkill = catalog.find(s => s.id === (narrow ? detailId : previewId));
    if (activeSkill && activeSkill.body === undefined && picker.matches(':popover-open')) {
      withBody(activeSkill, () => {
        if ((narrow ? detailId : previewId) === activeSkill.id && picker.matches(':popover-open')) {
          renderDetail(activeSkill.id);
        }
      });
    }
    positionPicker();
  }
  async function changeDefault(id, enabled, control) {
    const stamp = epoch;
    control.disabled = true;
    try {
      const data = await api(skillUrl({defaults:'1'}), {method:'POST', body:JSON.stringify({id, enabled})});
      if (stamp !== epoch) return;
      request++; defaultIds = data.defaults; renderPicker();
      note(enabled ? '已设为此项目新任务的默认技能' : '已取消项目默认');
    } catch(e) {
      if (stamp === epoch) { renderPicker(); note(e.message); }
    }
  }
  function renderDetail(idArg) {
    const box = el('sp-detail');
    box.replaceChildren();
    box.classList.toggle('reader-mode', detailReaderMode);
    const tid = idArg !== undefined ? idArg : (detailId || previewId);
    const chosen = selected.find(s => s.id === tid), fresh = catalog.find(s => s.id === tid), s = chosen || fresh;
    if (!s) {
      const empty = document.createElement('div'); empty.className = 'spd-empty';
      empty.textContent = '从左侧选择一个技能查看说明与生效范围';
      box.append(empty);
      return;
    }
    const narrow = innerWidth <= 680;
    const curScope = chosen ? (chosen.scope || 'once') : 'off';

    // 窄屏返回行
    if (narrow && detailId) {
      const topBack = document.createElement('div'); topBack.className = 'spd-top';
      const back = button('', () => { detailId = null; renderPicker(); el('sp-search').focus(); });
      back.innerHTML = icoText('arrow-left', '全部技能', 14);
      back.className = 'sp-back'; topBack.append(back);
      box.append(topBack);
    }

    // 行 1：标题 + 来源微标同行 + 右侧收藏星标（省下约 26px）
    const head = document.createElement('div'); head.className = 'spd-head-row spd-meta-collapse';
    const titleWrap = document.createElement('div'); titleWrap.className = 'spd-title-wrap';
    const title = document.createElement('h3'); title.textContent = s.name || s.id;
    const srcBadge = document.createElement('span'); srcBadge.className = 'spd-src-pill src-' + (s.source || 'personal');
    srcBadge.textContent = s.source === 'global' ? `本机全局 · 只读${s.origin ? ' (' + s.origin + ')' : ''}` : s.source === 'project' ? '当前项目' : '个人通用';
    titleWrap.append(title, srcBadge);
    head.append(titleWrap);
    if (fresh) {
      const star = favoriteButton(fresh);
      star.classList.add('spd-star');
      head.append(star);
    }
    box.append(head);

    // 行 2：无框静默核心作用（去掉多余灰框，减少视觉噪点与高度）
    const purposeText = shortSkillSummary(s.description, '') || s.description || '';
    if (purposeText && purposeText !== s.name) {
      const desc = document.createElement('p'); desc.className = 'spd-purpose-text spd-meta-collapse';
      desc.textContent = purposeText;
      desc.title = s.description || '';
      box.append(desc);
    }

    // 行 3：生效范围三段 + 项目默认勾选合并为紧凑单行（一次性省下约 52px！）
    if (fresh) {
      const bar = document.createElement('div'); bar.className = 'spd-ctrl-bar spd-meta-collapse';
      const left = document.createElement('div'); left.className = 'spd-ctrl-left';
      const lab = document.createElement('span'); lab.className = 'spd-label'; lab.textContent = '生效范围';
      const seg = document.createElement('div'); seg.className = 'spd-seg'; seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', '生效范围');
      for (const [sc, text] of [['off', '不锁定'], ['once', '仅下一条'], ['session', '当前会话']]) {
        const b = button(text, () => {
          if (sc === 'off') {
            if (chosen) setSelection(selected.filter(x => x.id !== s.id));
            return;
          }
          detailScope = sc;
          if (!chosen) {
            withBody(s, full => choose(full, sc));
          } else {
            withBody(s, () => {
              setSelection(selected.map(x => x.id === s.id ? {...x, scope: sc, fromDefault: false} : x));
            });
          }
        });
        b.className = 'spd-seg-btn'; b.dataset.scope = sc; b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(curScope === sc));
        seg.append(b);
      }
      left.append(lab, seg);
      bar.append(left);
      if (projectPath()) {
        const label = document.createElement('label'); label.className = 'spd-check';
        label.title = '在此项目的新任务中默认使用';
        const check = document.createElement('input'); check.type = 'checkbox'; check.checked = defaultIds.includes(s.id);
        check.onchange = () => changeDefault(s.id, check.checked, check);
        const txt = document.createElement('span'); txt.textContent = '项目新任务默认使用';
        label.append(check, txt); bar.append(label);
      }
      box.append(bar);
    }

    // 版本更新 / 删除提示
    if (!fresh) {
      const n = document.createElement('p'); n.className = 'spd-update-note'; n.textContent = '技能已删除，可取消选择或重新创建。'; box.append(n);
    } else if (chosen && chosen.version !== fresh.version) {
      const n = document.createElement('div'); n.className = 'spd-update-bar';
      const txt = document.createElement('span'); txt.textContent = '技能库有新版本';
      const upd = button('应用新版', () => { withBody(fresh, full => { setSelection(state.update(selected, full)); note('已应用新版本'); }); });
      upd.className = 'spd-btn-mini';
      n.append(txt, upd); box.append(n);
    }

    // 行 4：flex:1 超宽敞指令预览区 + 一键放大阅读切换
    const content = document.createElement('section'); content.className = 'sp-instruction';
    const heading = document.createElement('div'); heading.className = 'sp-instruction-heading';
    const headLeft = document.createElement('div'); headLeft.className = 'sp-inst-head-l';
    const label = document.createElement('strong'); label.textContent = '完整指令（SKILL.md）';
    const source = document.createElement('span'); source.textContent = chosen ? '已选版本' : '只读预览';
    headLeft.append(label, source);
    const expandBtn = button(detailReaderMode ? '↙ 还原布局' : '⤢ 放大阅读', () => {
      detailReaderMode = !detailReaderMode;
      renderDetail(tid);
    });
    expandBtn.className = 'spd-expand-btn';
    heading.append(headLeft, expandBtn);
    const pre = document.createElement('pre'); pre.tabIndex = 0; pre.setAttribute('aria-label', '技能指令');
    pre.textContent = s.body !== undefined ? (s.body || '（内容为空）') : '正在加载指令内容…';
    content.append(heading, pre); box.append(content);

    // 行 5：底部操作条
    if (fresh) {
      const actions = document.createElement('div'); actions.className = 'sp-detail-actions';
      const hint = document.createElement('span'); hint.className = 'spd-ro-hint';
      hint.textContent = fresh.source === 'global' ? '全局技能请在原目录修改' : '支持编辑并实时保存';
      const btns = document.createElement('div'); btns.className = 'spd-act-btns';
      const copyBtn = button('复制指令', async () => {
        withBody(fresh, async full => {
          try { await navigator.clipboard.writeText(full.body || ''); toast(`已复制「${full.name}」指令`); }
          catch { note('复制失败，请手动选中复制'); }
        });
      });
      btns.append(copyBtn);
      if (fresh.source !== 'global') {
        const editBtn = button('编辑', () => openManager(fresh.id));
        editBtn.className = 'spd-btn-edit';
        btns.append(editBtn);
      }
      actions.append(hint, btns);
      box.append(actions);
    }
  }
  async function openDetail(id) {
    completion = null; detailId = id; note(''); positionPicker();
    detailScope = selected.find(s => s.id === id)?.scope || 'once';
    if (!picker.matches(':popover-open')) picker.showPopover();
    renderPicker();
    await refresh();
    const fresh = catalog.find(s => s.id === id);
    if (detailId === id && fresh) await withBody(fresh, () => { if (detailId === id) renderPicker(); });
  }
  function canLeave() { return !dirty || confirm('有未保存的技能修改，放弃这些修改吗？'); }
  function edit(skill, isNew = false) {
    editing = !isNew && skill && catalog.some(s => s.id === skill.id) ? skill.id : null;
    el('sk-empty').hidden = true; el('sk-form').hidden = false;
    editVersion = editing ? skill.version : '';
    const isGlobal = skill?.source === 'global';
    el('sk-source').value = isGlobal ? 'personal' : (editing ? skill.source : (projectPath() ? 'project' : 'personal'));
    el('sk-source').disabled = !!editing || !projectPath() || isGlobal;
    el('sk-id').value = isNew ? '' : skill?.slug || skill?.id || ''; el('sk-id').readOnly = !!editing || isGlobal;
    el('sk-name').value = skill?.name || ''; el('sk-desc').value = skill?.description || ''; el('sk-body').value = skill?.body || '';
    el('sk-advanced').open = false; el('sk-delete').hidden = !editing || isGlobal; el('sk-select').disabled = isGlobal;
    dirty = !!skill && !editing;
    status(isGlobal ? `本机全局技能（只读，来源：${skill?.origin || 'global'}），内置 Agent 已自动发现，可直接使用或在原目录编辑。`
      : (skill?.editable === false ? '此技能有扩展元数据，请在项目原文件中编辑。' : '')); renderList();
  }
  function renderList() {
    const list = el('sk-list'); list.replaceChildren(); const query = el('sk-search').value.trim().toLowerCase();
    const items = catalog.filter(s => `${s.name} ${s.description} ${s.id}`.toLowerCase().includes(query));
    const own = items.filter(s => s.source !== 'global');
    const globals = items.filter(s => s.source === 'global');

    const ownHead = document.createElement('div'); ownHead.className = 'skm-grp-hd';
    ownHead.textContent = `我的自建技能 (${own.length})`;
    list.append(ownHead);
    if (!own.length) {
      const p = document.createElement('p'); p.className = 'sk-muted skm-grp-empty';
      p.textContent = query ? '没有匹配的自建技能' : '暂无自建技能，点击上方「＋ 新建」创建。';
      list.append(p);
    }
    const appendRow = (s, isGlobal) => {
      const row = document.createElement('div'); row.className = 'sk-manage-row' + (editing === s.id ? ' active' : '');
      const item = button('', () => { if (canLeave()) withBody(s, edit); }); item.className = 'sk-row' + (editing === s.id ? ' active' : '');
      const top = document.createElement('div'); top.className = 'skm-row-top';
      const name = document.createElement('strong'); name.textContent = s.name;
      const badge = document.createElement('span'); badge.className = 'sp-src-tag src-' + s.source;
      badge.textContent = isGlobal ? '只读' : (s.source === 'project' ? '项目' : '个人');
      top.append(name, badge);
      const desc = document.createElement('span'); desc.className = 'skm-row-desc';
      desc.textContent = shortSkillSummary(s.description, '') || (isGlobal ? `来源：${s.origin || 'global'}` : '');
      item.title = s.description || s.name;
      item.append(top, desc);
      if (isGlobal) row.append(item);
      else row.append(item, favoriteButton(s));
      list.append(row);
    };
    for (const s of own) appendRow(s, false);

    if (globals.length) {
      const expanded = skmShowGlobal || !!query;
      const toggle = button(`${expanded ? '▾' : '▸'} 本机全局 · 只读 (${globals.length})`, () => {
        skmShowGlobal = !skmShowGlobal;
        renderList();
      });
      toggle.className = 'skm-grp-hd toggle';
      list.append(toggle);
      if (expanded) {
        for (const s of globals) appendRow(s, true);
      }
    }
  }
  async function openManager(id, draft) {
    closePicker();
    status('');
    // Prepare the form before exposing it: a slow refresh must not overwrite typing.
    const stamp = epoch;
    if (!await refresh() || stamp !== epoch) { if (stamp === epoch) toast('加载失败，请重试。', 'error'); return; }
    if ((draft || id !== undefined) && !canLeave()) return;
    if (draft) edit(draft, true);
    else if (id) { const s = catalog.find(s => s.id === id); if (s) await withBody(s, edit); }
    else if (id === null) edit(null);
    if (stamp === epoch && !dialog.open) dialog.showModal();
  }
  async function save(use) {
    if (!el('sk-form').reportValidity()) return;
    const stamp = epoch;
    el('sk-select').disabled = true;
    try {
      const source = el('sk-source').value;
      const slugs = catalog.filter(s => s.source === source).map(s => s.slug);
      const id = el('sk-id').value.trim() || state.autoId(el('sk-name').value, slugs);
      if (!editing && slugs.includes(id)) throw new Error('这个标识已经存在，请更换标识或从列表打开它进行编辑');
      const data = await api(skillUrl(), {method:'POST', body:JSON.stringify({id:editing || id,source,expected_version:editVersion,name:el('sk-name').value,description:el('sk-desc').value,body:el('sk-body').value})});
      if (stamp !== epoch) return;
      request++;
      catalog = catalog.filter(s => s.id !== data.skill.id).concat(data.skill);
      edit(data.skill); renderSelection();
      const old = selected.find(s => s.id === data.skill.id);
      status(old && old.version !== data.skill.version ? '已保存到技能库。当前选择保持原版本，可在技能标签中应用新版。' : '已保存到技能库');
      if (use && choose(data.skill)) { dialog.close(); inputEl.focus(); }
    } catch(e) { if (stamp === epoch) status(e.message); }
    finally { if (stamp === epoch) el('sk-select').disabled = false; }
  }
  el('skills-chip').onclick = () => picker.matches(':popover-open') ? closePicker() : openPicker();
  el('sp-close').onclick = closePicker;
  if (el('sp-done')) el('sp-done').onclick = closePicker;
  picker.addEventListener('toggle', e => {
    el('skills-chip').setAttribute('aria-expanded', String(e.newState === 'open'));
    if (e.newState === 'closed') completion = null;
  });
  el('sp-search').oninput = () => { activeIndex = -1; renderPicker(); };
  el('sp-new').onclick = () => openManager(null);
  el('sp-manage').onclick = () => openManager();
  el('sk-close').onclick = () => { if (canLeave()) { dirty = false; dialog.close(); } };
  dialog.addEventListener('cancel', e => { if (!canLeave()) e.preventDefault(); else dirty = false; });
  el('sk-new').onclick = () => { if (canLeave()) edit(null); };
  el('sk-example').onclick = () => edit({name:'代码审查', description:'检查代码中的正确性、边界条件和可维护性问题。', body:'阅读相关代码和上下文，优先找出会影响实际行为的问题。\n逐项说明问题、触发条件、影响和修改建议，并标注文件位置。\n按严重程度排序，不编造未运行的测试结果。如果没有发现问题，明确说明检查范围与验证限制。'}, true);
  el('sk-search').oninput = renderList;
  el('sk-form').oninput = () => { dirty = true; status('有未保存的修改'); };
  el('sk-form').onsubmit = e => { e.preventDefault(); save(false); };
  el('sk-select').onclick = () => save(true);
  el('sk-delete').onclick = async () => {
    if (!editing || !confirm('删除这个技能？历史消息中保存的版本仍会保留。')) return;
    try {
      const id = editing, stamp = epoch; await api(skillUrl({id,expected_version:editVersion}), {method:'DELETE'});
      if (stamp !== epoch) return;
      request++;
      catalog = catalog.filter(s => s.id !== id); favorites = favorites.filter(x => x !== id); persist(favoriteKey(), favorites);
      setSelection(selected.filter(s => s.id !== id)); editing = null; dirty = false;
      el('sk-form').hidden = true; el('sk-empty').hidden = false; status(''); toast('技能已删除'); renderList();
    } catch(e) { status(e.message); }
  };
  el('sk-import').onclick = () => { if (canLeave()) el('sk-file').click(); };
  el('sk-file').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      if (file.size > 48000) throw new Error('文件超过48KB');
      let body = await file.text(), name = file.name.replace(/\.md$/i,''), description = '';
      const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
      if (match) {
        for (const line of match[1].split(/\r?\n/)) {
          const m = line.match(/^(name|description):\s*(.*)$/); if (!m) continue;
          let value = m[2]; try { value = JSON.parse(value); } catch { value = value.replace(/^['"]|['"]$/g,''); }
          if (m[1] === 'name') name = String(value); else description = String(value);
        }
        body = body.slice(match[0].length);
      }
      edit({name,description,body:body.trim()}, true); status('已导入草稿，检查后保存即可。当前支持单个 SKILL.md 指令文件。');
    } catch(err) { status(err.message); }
    e.target.value = '';
  };
  inputEl.addEventListener('input', e => {
    if (e.isComposing) return;
    const end = inputEl.selectionStart, before = inputEl.value.slice(0, end), match = before.match(/(?:^|\s)([$/])([^\s$/]*)$/);
    if (!match) { if (completion) closePicker(); return; }
    completion = {start:end - match[2].length - 1, end}; openPicker(match[2], true);
  });
  function navigation(e) {
    if (e.isComposing || e.keyCode === 229 || !picker.matches(':popover-open') || (innerWidth <= 680 && detailId)) return;
    const items = [...el('sp-list').querySelectorAll('.sp-pick')];
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closePicker(); inputEl.focus(); }
    else if (['ArrowDown','ArrowUp'].includes(e.key) && items.length) {
      e.preventDefault(); e.stopImmediatePropagation(); activeIndex = (activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      const pickedBtn = items[activeIndex];
      previewId = pickedBtn?.dataset?.skid || previewId;
      renderPicker();
      el('sp-list').querySelectorAll('.sp-pick')[activeIndex]?.scrollIntoView({block:'nearest'});
    } else if (e.key === 'Enter' && !e.shiftKey && (completion || activeIndex >= 0)) {
      e.preventDefault(); e.stopImmediatePropagation();
      const idx = Math.max(0, activeIndex);
      const rowBtn = items[idx];
      const checkBtn = rowBtn?.closest('.sp-row')?.querySelector('.sp-check-btn');
      if (checkBtn) checkBtn.click(); else rowBtn?.click();
    }
  }
  inputEl.addEventListener('keydown', navigation, true); el('sp-search').addEventListener('keydown', navigation);
  window.addEventListener('resize', () => { if (picker.matches(':popover-open')) positionPicker(); });
  window.SkillUI = {
    selection, setSelection, saveDraft, restoreDraft, refresh, changeContext, startProject, resumeProject,
    readyToSend() {
      if (currentSession || defaultsReady) return true;
      toast('正在确认项目默认技能，请稍后发送');
      refresh();
      return false;
    },
    fromMessage(body) { return openManager(null, {body}); },
    afterSend() { setSelection(state.afterSend(selected)); closePicker(); },
    adoptSession(sid) { saveDraft(sid); draftProject = ''; defaultsReady = true; try { localStorage.removeItem(key(null)); sessionStorage.removeItem(tabDraftKey()); } catch {} },
    reset() {
      epoch++; owner = ''; defaultIds = []; draftProject = ''; defaultsReady = true; selected = []; catalog = []; favorites = []; editing = null; dirty = false;
      closePicker(); dialog.close(); el('sk-form').reset(); el('sk-form').hidden = true; el('sk-empty').hidden = false; renderSelection();
    }
  };
  if (!currentSession) pendingProjectPath = resumeProject();
  if (!el('layout').classList.contains('hidden')) loadWorkspace();
})();
