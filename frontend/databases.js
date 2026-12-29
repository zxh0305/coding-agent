/* 数据库工作台 2.0：环境染色顶栏 + 多标签（表数据/表结构+DDL/SQL控制台/Agent审计）+ 常用 SQL 与历史查询 */
(() => {
  const icon = (name, size = 15) => (typeof Icons === 'undefined' || !Icons.has(name) ? '' : Icons.svg(name, size));
  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const fmtRows = n => {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '';
    const v = Number(n);
    if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return String(v);
  };
  const fmtTime = ts => {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  };
  const envLabel = e => e === 'prod' ? 'PROD 生产' : e === 'stg' ? 'STG 测试' : 'DEV 本地';
  const policyLabel = p => p === 'ro' ? 'Agent: 仅只读查询' : p === 'deny' ? 'Agent: 禁止访问' : 'Agent: 读写(写需确认)';

  // 侧边栏入口按钮（保持既有位置与 ID）
  const chip = document.createElement('button');
  chip.className = 'new-task database-nav';
  chip.id = 'database-chip';
  chip.type = 'button';
  chip.title = '数据库工作台';
  chip.setAttribute('aria-label', '数据库工作台');
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.innerHTML = icon('database', 15) + '<span class="chip-label">数据库工作台</span>';
  document.getElementById('exp-open')?.before(chip);

  // 主工作台弹窗（完全独立的 db2-dialog 命名空间，避免与旧版 style.css 冲突）
  const dialog = document.createElement('dialog');
  dialog.className = 'db2-dialog';
  dialog.setAttribute('aria-label', '数据库工作台');
  dialog.innerHTML = `
    <header id="db2-topbar" class="db2-topbar env-dev">
      <div class="db2-top-left">
        <span class="db2-brand">${icon('database', 16)}<strong>数据库工作台</strong></span>
        <span class="db2-slash">/</span>
        <span id="db2-env-badge" class="db2-badge env-dev">DEV 本地</span>
        <span id="db2-conn-name" class="db2-conn-name">未选择连接</span>
        <span id="db2-conn-meta" class="db2-conn-meta"></span>
      </div>
      <div class="db2-top-right">
        <button id="db2-policy-btn" class="db2-pill-btn db2-ai-pill" type="button" title="点击切换该连接对 Agent 的访问权限">Agent: 读写(写需确认)</button>
        <button id="db2-power-btn" class="db2-pill-btn" type="button" title="点击连接或断开"><i id="db2-power-dot" class="db2-dot"></i><span id="db2-power-text">未连接</span></button>
        <button id="db2-conn-settings" class="db2-pill-btn" type="button">连接设置</button>
        <button id="db-close" class="db2-close" type="button" aria-label="关闭数据库工作台">${icon('x', 16)}</button>
      </div>
    </header>
    <div class="db2-body">
      <aside class="db2-sidebar">
        <div class="db2-side-sec db2-conn-sec">
          <select id="db-list" hidden aria-label="数据库连接"></select>
          <div class="db2-sw-row">
            <button id="db2-switcher-btn" class="db2-switcher-btn" type="button" aria-haspopup="listbox" aria-expanded="false" title="点击切换数据库连接">
              <span class="db2-sw-main">
                <span class="db2-sw-top">
                  <i id="db2-sw-dot" class="db2-dot"></i>
                  <span id="db2-sw-name" class="db2-sw-name">未选择连接</span>
                  <span id="db2-sw-env" class="db2-mini-badge env-dev">DEV</span>
                </span>
                <span id="db2-sw-sub" class="db2-sw-sub">点击添加或切换连接</span>
              </span>
              <span class="db2-sw-caret" aria-hidden="true">${icon('chevrons-up-down', 14)}</span>
            </button>
            <button id="db2-add-conn" class="db2-sw-add" type="button" title="新建数据库连接" aria-label="新建数据库连接">${icon('plus', 15)}</button>
          </div>
        </div>
        <div class="db2-side-sec db2-tree-sec">
          <div class="db2-side-head">
            <span id="db2-tree-title">表与视图</span>
            <div class="db2-tree-tools">
              <div class="db2-tree-seg" role="group" aria-label="筛选表">
                <button id="db2-tf-all" class="db2-tf-btn active" type="button">全部</button>
                <button id="db2-tf-fav" class="db2-tf-btn" type="button">常用</button>
              </div>
              <button id="db2-refresh-tables" class="db2-icon-btn" type="button" title="刷新表列表" aria-label="刷新表列表">${icon('refresh-cw', 13)}</button>
            </div>
          </div>
          <div class="db2-search-wrap">${icon('search', 13)}<input id="db-search" type="text" placeholder="搜索表名或注释…" aria-label="搜索表名"></div>
          <div id="db-table-list" class="db2-table-list"></div>
          <div id="db2-pager-wrap" class="db2-pager" hidden>
            <button id="db-table-prev" type="button">上一页</button>
            <span id="db-table-page"></span>
            <button id="db-table-next" type="button">加载更多</button>
          </div>
        </div>
      </aside>
      <main class="db2-main">
        <div class="db2-tabbar">
          <div class="db2-tabs">
            <button type="button" class="db2-tab" data-tab="data" id="db2-tab-data">表数据</button>
            <button type="button" class="db2-tab" data-tab="schema" id="db2-tab-schema">表结构</button>
            <button type="button" class="db2-tab active" data-tab="sql" id="db2-tab-sql">SQL 控制台</button>
            <button type="button" class="db2-tab" data-tab="audit" id="db2-tab-audit">Agent 查询记录 <span id="db2-audit-badge" class="db2-count">0</span></button>
          </div>
          <button id="db2-toggle-side" class="db2-tab-aux" type="button" title="展开/收起常用 SQL 与历史记录栏">常用 / 历史</button>
        </div>

        <!-- TAB 1: 表数据 -->
        <section id="db2-pane-data" class="db2-pane hidden">
          <div class="db2-toolbar">
            <span class="db2-mono-label">WHERE</span>
            <input id="db2-where" class="db2-where-input" type="text" placeholder="输入过滤条件，例如 status = 'failed'（回车筛选）" spellcheck="false">
            <button id="db2-where-run" class="db2-btn primary" type="button">筛选</button>
            <button id="db2-where-reset" class="db2-btn" type="button">重置</button>
            <div class="db2-toolbar-right">
              <button id="db-wrap" class="db2-btn" type="button" aria-pressed="false">换行</button>
              <button id="db-cell-open" class="db2-btn" type="button" disabled>${icon('eye', 13)} 单元格详情</button>
              <button id="db2-export-csv" class="db2-btn" type="button">导出 CSV</button>
              <button id="db2-ask-table" class="db2-btn ai" type="button">✨ 发给 Agent</button>
            </div>
          </div>
          <p id="db-state" class="db2-status" role="status"></p>
          <div id="db-result" class="db2-grid-wrap"></div>
          <div class="db2-foot">
            <span id="db-row-page" class="db2-muted"></span>
            <div class="db2-foot-acts">
              <button id="db-row-prev" class="db2-btn" type="button">上一页</button>
              <button id="db-row-next" class="db2-btn" type="button">下一页</button>
            </div>
          </div>
        </section>

        <!-- TAB 2: 表结构 + DDL -->
        <section id="db2-pane-schema" class="db2-pane hidden">
          <div class="db2-toolbar">
            <strong id="db2-schema-title" class="db2-mono">未选择表</strong>
            <div class="db2-toolbar-right">
              <button id="db2-copy-ddl" class="db2-btn" type="button">${icon('copy', 13)} 复制 DDL</button>
            </div>
          </div>
          <div id="db2-schema-grid" class="db2-grid-wrap"></div>
          <div class="db2-ddl-box">
            <div class="db2-ddl-head">DDL 建表语句</div>
            <pre id="db2-ddl-text" class="db2-ddl-pre"></pre>
          </div>
        </section>

        <!-- TAB 3: SQL 控制台（左：AI写SQL + 编辑器 + 结果；右：常用 SQL + 历史查询） -->
        <section id="db2-pane-sql" class="db2-pane db2-sql-layout">
          <div class="db2-sql-left">
            <div class="db2-ai-bar">
              <span class="db2-ai-label">✨ AI 写 SQL</span>
              <input id="db2-ai-input" class="db2-ai-input" type="text" placeholder="用自然语言描述查询意图，例如：统计今天各状态订单数与总金额（回车生成）">
              <button id="db2-ai-gen" class="db2-btn ai" type="button">生成 SQL</button>
            </div>
            <div class="db2-toolbar">
              <button id="db-run" class="db2-btn primary" type="button">▶ 运行 (⌘+Enter)</button>
              <button id="db2-save-snippet-btn" class="db2-btn" type="button">★ 存为常用</button>
              <button id="db2-format-sql" class="db2-btn" type="button">格式化</button>
              <button id="db2-clear-sql" class="db2-btn" type="button">清空</button>
              <div class="db2-toolbar-right">
                <span id="db2-sql-guard" class="db2-muted">选中语句优先执行 · Tab/Enter 补全</span>
              </div>
            </div>
            <div class="db2-editor-wrap" id="db-sql-editor">
              <textarea id="db-sql" class="db2-sql-textarea" aria-label="SQL 查询" spellcheck="false" placeholder="输入 SQL（按 ⌘+Enter 执行，支持表名/字段自动补全）"></textarea>
            </div>
            <div id="db2-sql-resizer" class="db2-sql-resizer" title="上下拖动调整 SQL 编辑器与结果区高度" role="separator" aria-orientation="horizontal"></div>
            <div class="db2-sql-res-head">
              <span id="db2-sql-status" class="db2-muted" role="status">按 ⌘+Enter 或点击「运行」执行查询</span>
              <div class="db2-foot-acts">
                <button id="db2-copy-json" class="db2-btn" type="button">复制 JSON</button>
                <button id="db2-send-res-agent" class="db2-btn ai" type="button">✨ 发给 Agent</button>
              </div>
            </div>
            <div id="db2-sql-result" class="db2-grid-wrap"></div>
          </div>

          <aside id="db2-sql-side" class="db2-sql-side">
            <div class="db2-sql-side-top">
              <div class="db2-seg">
                <button type="button" class="db2-seg-btn active" data-sub="snippets">★ 常用 SQL (<span id="db2-sn-count">0</span>)</button>
                <button type="button" class="db2-seg-btn" data-sub="history">🕒 历史 (<span id="db2-hi-count">0</span>)</button>
              </div>
              <div class="db2-sql-side-bar">
                <input id="db2-side-search" type="text" placeholder="搜索名称或 SQL…">
                <button id="db2-new-snippet" class="db2-btn primary" type="button">＋ 添加</button>
                <button id="db2-clear-history" class="db2-btn hidden" type="button">清空</button>
              </div>
            </div>
            <div id="db2-side-list" class="db2-side-list"></div>
          </aside>
        </section>

        <!-- TAB 4: Agent 查询记录 -->
        <section id="db2-pane-audit" class="db2-pane hidden">
          <div class="db2-toolbar">
            <strong>Agent 查询审计</strong>
            <select id="db2-audit-filter" class="db2-select">
              <option value="all">全部记录</option>
              <option value="ok">仅已执行</option>
              <option value="blocked">仅已拦截</option>
              <option value="error">仅失败</option>
            </select>
            <div class="db2-toolbar-right">
              <button id="db2-audit-refresh" class="db2-btn" type="button">刷新</button>
            </div>
          </div>
          <div id="db2-audit-list" class="db2-audit-list"></div>
        </section>
      </main>
    </div>
    <div id="db2-conn-pop" class="db2-conn-pop hidden" role="listbox" aria-label="切换数据库连接">
      <div class="db2-conn-pop-search">
        ${icon('search', 13)}
        <input id="db2-conn-search" type="text" placeholder="搜索连接名、库名或主机…" autocomplete="off">
      </div>
      <div id="db2-conn-list" class="db2-conn-list"></div>
      <div class="db2-conn-pop-foot">
        <span id="db2-conn-count" class="db2-muted">共 0 个连接</span>
        <button id="db2-conn-pop-add" class="db2-link-btn" type="button">＋ 新建连接</button>
      </div>
    </div>
    <div id="db2-toast" class="db2-toast hidden" role="alert">
      <span id="db2-toast-msg"></span>
      <button id="db2-toast-x" type="button" aria-label="关闭提示">×</button>
    </div>
  `;
  document.body.append(dialog);

  // 弹窗 1：连接配置（新建 / 编辑）
  const connModal = document.createElement('dialog');
  connModal.className = 'db2-modal';
  connModal.innerHTML = `
    <form id="db-connect">
      <div class="db2-modal-head"><h3 id="db2-cm-title">数据库连接配置</h3><button type="button" id="db2-cm-close" aria-label="关闭">${icon('x', 15)}</button></div>
      <input type="hidden" name="id">
      <div class="db2-form-grid">
        <label>连接名称<input name="name" placeholder="例如：麦芽生产主库" required maxlength="100"></label>
        <label>环境标签<select name="env"><option value="prod">🔴 生产环境 (PROD)</option><option value="stg">🟡 测试/预发 (STG)</option><option value="dev" selected>🟢 本地/开发 (DEV)</option></select></label>
      </div>
      <div class="db2-form-grid">
        <label>数据库类型<select name="kind"><option value="sqlite">SQLite</option><option value="mysql">MySQL</option><option value="postgresql">PostgreSQL</option></select></label>
        <label>Agent 访问权限<select name="agent_policy"><option value="ro">仅只读查询（生产推荐）</option><option value="rw_confirm" selected>允许读写（增删改查）</option><option value="deny">禁止 Agent 访问</option></select></label>
      </div>
      <label>别名 / 备注（帮 Agent 识别“查生产库”“查测试库”等口语）<input name="aliases" placeholder="例如：生产库, prod, 订单主库" maxlength="200"></label>
      <div id="db-sqlite"><label>SQLite 文件绝对路径<input name="path" placeholder="/Users/me/data/demo.db"></label><p class="db-help">不会创建新文件，请填写已存在的数据库绝对路径。</p></div>
      <div id="db-mysql" hidden>
        <div class="db2-form-grid db2-host-grid"><label>主机地址<input name="host" placeholder="127.0.0.1" spellcheck="false"></label><label>端口<input name="port" type="number" value="3306"></label></div>
        <label>数据库名称<input name="database" placeholder="数据库名" spellcheck="false"></label>
        <div class="db2-form-grid"><label>用户名<input name="user" placeholder="数据库用户名" autocomplete="off"></label><label>密码<div class="db2-pw-wrap"><input id="db2-pw-input" name="password" type="password" placeholder="输入连接密码" autocomplete="new-password"><button type="button" id="db2-pw-toggle" class="db2-pw-eye" title="显示/隐藏密码" aria-label="显示/隐藏密码">${icon('eye', 14)}</button></div></label></div>
        <div class="db2-ssh-box">
          <label class="db2-ssh-toggle"><input type="checkbox" id="db2-ssh-enabled" name="ssh_enabled"> 使用 SSH 隧道（跳板机转发）</label>
          <div id="db2-ssh-fields" hidden>
            <div class="db2-form-grid db2-host-grid"><label>SSH 主机<input name="ssh_host" placeholder="跳板机 IP 或域名" spellcheck="false"></label><label>SSH 端口<input name="ssh_port" type="number" value="22"></label></div>
            <div class="db2-form-grid"><label>SSH 用户名<input name="ssh_user" placeholder="deploy / root" autocomplete="off"></label><label>SSH 密码<div class="db2-pw-wrap"><input id="db2-ssh-pw-input" name="ssh_password" type="password" placeholder="输入 SSH 密码" autocomplete="new-password"><button type="button" id="db2-ssh-pw-toggle" class="db2-pw-eye" title="显示/隐藏 SSH 密码" aria-label="显示/隐藏 SSH 密码">${icon('eye', 14)}</button></div></label></div>
            <label>SSH 私钥路径（可选，留空则用密码认证）<input name="ssh_key_path" placeholder="例如：~/.ssh/id_rsa" spellcheck="false"></label>
          </div>
        </div>
      </div>
      <p id="db2-cm-status" class="db-help" role="status"></p>
      <footer class="db2-modal-foot">
        <div class="db2-modal-foot-left">
          <button type="button" id="db-test">测试连接</button>
          <button type="button" id="db-remove" class="db-danger">删除连接</button>
        </div>
        <div class="db2-modal-foot-right">
          <button type="button" id="db2-cm-cancel">取消</button>
          <button type="submit" class="db-primary">保存连接</button>
        </div>
      </footer>
    </form>
  `;
  document.body.append(connModal);

  // 弹窗 2：新建 / 编辑常用 SQL
  const snippetModal = document.createElement('dialog');
  snippetModal.className = 'db2-modal';
  snippetModal.innerHTML = `
    <form id="db2-snippet-form">
      <div class="db2-modal-head"><h3 id="db2-sm-title">保存常用 SQL</h3><button type="button" id="db2-sm-close" aria-label="关闭">${icon('x', 15)}</button></div>
      <input type="hidden" name="snippet_id">
      <div class="db2-form-grid">
        <label>名称<input name="name" placeholder="例如：今日失败订单排查" required maxlength="100"></label>
        <label>归属范围<select name="scope"><option value="current">仅当前连接</option><option value="global">全局通用（所有连接可见）</option></select></label>
      </div>
      <label>标签（可选）<input name="tag" placeholder="例如：巡检、排查、统计" maxlength="40"></label>
      <label>SQL 语句<textarea name="sql" rows="6" spellcheck="false" required placeholder="SELECT ..."></textarea></label>
      <footer class="db2-modal-foot">
        <div></div>
        <div class="db2-modal-foot-right">
          <button type="button" id="db2-sm-cancel">取消</button>
          <button type="submit" class="db-primary">保存</button>
        </div>
      </footer>
    </form>
  `;
  document.body.append(snippetModal);

  // 弹窗 3：单元格详情与安全单格修改（保留全部原有安全编辑能力）
  const inspector = document.createElement('dialog');
  inspector.className = 'db-cell-dialog';
  inspector.setAttribute('aria-label', '单元格详情');
  inspector.innerHTML =
    '<header><div><span class="db-card-caption" id="db-cell-caption">单元格内容</span><h3 id="db-cell-title"></h3></div><button id="db-cell-close" aria-label="关闭单元格详情">' + icon('x') + '</button></header>' +
    '<div class="db-cell-caption"><span id="db-cell-type"></span><button id="db-cell-copy">' + icon('copy') + '复制原值</button></div><pre id="db-cell-value"></pre>' +
    '<section id="db-cell-edit" hidden><div class="db-cell-edit-head"><h4>修改这一格</h4><span id="db-cell-target"></span></div><textarea id="db-cell-input" spellcheck="false" aria-label="修改后的值"></textarea><div class="db-cell-edit-options"><label><input type="checkbox" id="db-cell-null">设为 NULL</label><span class="db-help">只修改这一行的一列；保存前请确认下方语句。</span></div>' +
    '<div id="db-cell-sql-box" class="db-cell-sql"><div class="db-cell-sql-head"><span><strong>对应的修改语句</strong><small>可直接交给运维执行</small></span><button id="db-cell-sql-copy">' + icon('copy') + '复制语句</button></div><pre id="db-cell-sql-text"></pre><p id="db-cell-sql-state" class="db-help" role="status"></p></div>' +
    '<footer class="db-cell-edit-actions"><button id="db-cell-reset">还原</button><button id="db-cell-save" class="db-primary">执行修改</button></footer></section>';
  document.body.append(inspector);

  const el = id => dialog.querySelector('#' + id);
  const cmEl = sel => connModal.querySelector(sel);
  const smEl = sel => snippetModal.querySelector(sel);
  const cellEl = id => inspector.querySelector('#' + id);

  let context = null, generation = 0, saving = false, executing = false;
  let connectionStates = {}, connectingIds = new Set(), statusRevision = 0, preferredConnection = null;
  let connections = [], snippets = [], userHistory = [], agentAudits = [];
  let selectedTable = null, tablePage = 0, rowPage = 0, hasTables = false, hasRows = false;
  let activeTab = 'sql', sqlSubTab = 'snippets', search = '', searchTimer = null;
  let lastGridData = null, lastSqlData = null, lastDdl = '', selectedCell = null;
  let lastSqlMeta = { sql: '', title: '' };
  let sqlSideUserToggled = false;

  const key = () => JSON.stringify([typeof authToken !== 'undefined' ? authToken : '']);
  const valid = v => dialog.open && context && context.key === key() && (v === undefined || v === generation);
  const activeConn = () => connections.find(x => x.id === el('db-list').value) || null;

  let toastTimer = null;
  function db2Notify(msg, tone = 'info') {
    const box = el('db2-toast');
    if (!box) return;
    box.className = 'db2-toast ' + tone;
    el('db2-toast-msg').textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.add('hidden'), tone === 'error' ? 5000 : 2800);
  }
  el('db2-toast-x').onclick = () => el('db2-toast').classList.add('hidden');

  function setStatus(text, isErr = false) {
    const s = el('db-state');
    if (s) { s.textContent = text; s.dataset.tone = isErr ? 'error' : ''; }
  }
  function setSqlStatus(text, isErr = false) {
    const s = el('db2-sql-status');
    if (s) { s.textContent = text; s.dataset.tone = isErr ? 'error' : ''; }
  }

  async function request(body, version) {
    if (!valid(version)) throw new Error('工作台状态已变化，请重新打开');
    const data = await api('/api/databases', {
      method: 'POST',
      body: JSON.stringify({ global: true, id: el('db-list').value, ...body }),
    });
    if (!valid(version)) throw new Error('工作台状态已变化');
    return data;
  }

  async function run(fn, statusSetter = setStatus) {
    const version = ++generation;
    if (!valid()) return;
    statusSetter('处理中…');
    try { await fn(version); }
    catch (err) { if (valid(version)) statusSetter(err.message || '操作失败', true); }
  }

  // ---------- 单元格详情与安全编辑 ----------
  function resetCell() {
    if (selectedCell) selectedCell.node.classList.remove('db-cell-selected');
    selectedCell = null;
    el('db-cell-open').disabled = true;
    if (inspector.open) inspector.removeAttribute('open');
  }
  function selectCell(node, value, column, identity) {
    if (selectedCell) { selectedCell.node.classList.remove('db-cell-selected'); selectedCell.node.tabIndex = -1; }
    selectedCell = { node, value, column, identity };
    node.classList.add('db-cell-selected');
    node.tabIndex = 0;
    el('db-cell-open').disabled = false;
  }
  function valueKind(value) {
    if (value === null) return 'null';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'string' && /^[{[]/.test(value.trim())) {
      try { const p = JSON.parse(value); if (p !== null && typeof p === 'object') return 'json'; } catch {}
    }
    return 'text';
  }
  function formatJson(source) {
    try { return JSON.stringify(JSON.parse(source), null, 2); } catch { return source; }
  }
  function renderJson(pre, text) {
    const rx = /("(?:[^"\\]|\\.)*"(?=\s*:))|("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
    let last = 0;
    for (const m of text.matchAll(rx)) {
      pre.append(document.createTextNode(text.slice(last, m.index)));
      const sp = document.createElement('span');
      sp.className = 'db-json-' + (m[1] ? 'key' : m[2] ? 'string' : m[3] ? 'number' : 'literal');
      sp.textContent = m[0];
      pre.append(sp);
      last = m.index + m[0].length;
    }
    pre.append(document.createTextNode(text.slice(last)));
  }
  let editInfo = null, editTable = null, previewRevision = 0, savingCell = false;
  const editInput = () => cellEl('db-cell-input');
  const previewEl = () => cellEl('db-cell-sql-text');
  function sameValue() { return selectedCell && (cellEl('db-cell-null').checked ? selectedCell.value === null : editInput().value === (selectedCell.value === null ? '' : String(selectedCell.value))); }
  function keyFor(info) {
    if (!info || !selectedCell || !selectedCell.identity) return null;
    const row = selectedCell.identity();
    const primary = info.primary?.length ? info.primary : (info.unique?.[0] || []);
    if (!primary.length) return null;
    const k = {};
    for (const n of primary) { const raw = row[n]; k[n] = raw === null || raw === undefined ? null : String(raw); }
    return k;
  }
  function renderPreview(sql, error) {
    previewEl().textContent = sql || '';
    const note = cellEl('db-cell-sql-state');
    note.textContent = error || (sql ? '未执行 · 仅在点击“执行修改”后写入' : '改写内容后自动生成对应语句');
    note.dataset.tone = error ? 'error' : '';
  }
  async function refreshPreview() {
    if (!selectedCell) return;
    const cell = selectedCell, rev = ++previewRevision;
    if (sameValue()) { renderPreview(''); cellEl('db-cell-reset').disabled = true; cellEl('db-cell-save').disabled = true; return; }
    cellEl('db-cell-reset').disabled = false; cellEl('db-cell-save').disabled = true;
    if (!editTable || !editInfo?.editable) { renderPreview('', editInfo?.reason || '当前表不支持在页面内修改'); return; }
    const k = keyFor(editInfo);
    if (!k) { renderPreview('', '无法确定这一行的主键或唯一值'); return; }
    const value = cellEl('db-cell-null').checked ? null : editInput().value;
    renderPreview('', '正在生成语句…');
    try {
      const data = await request({ action: 'update_preview', table: editTable, column: cell.column, key: k, value }, generation);
      if (rev !== previewRevision || !valid() || cell !== selectedCell) return;
      renderPreview(data.sql);
      cellEl('db-cell-save').disabled = false;
    } catch (err) { if (rev === previewRevision) renderPreview('', err.message); }
  }
  function paintCell(node, value) {
    const kind = valueKind(value);
    node.className = 'db-value-' + kind;
    node.title = value === null ? 'NULL' : String(value);
    node.replaceChildren();
    if (kind === 'json') { const sp = document.createElement('span'); sp.className = 'db-json-preview'; sp.textContent = value; node.append(sp); }
    else { const sp = document.createElement('span'); sp.textContent = value === null ? 'NULL' : String(value); if (kind === 'null' || kind === 'boolean') sp.className = 'db-value-tag'; node.append(sp); }
  }
  async function inspectCell() {
    if (!selectedCell) return;
    const { value, column } = selectedCell;
    const kind = valueKind(value);
    cellEl('db-cell-title').textContent = column;
    cellEl('db-cell-type').textContent = kind.toUpperCase();
    const pre = cellEl('db-cell-value');
    pre.replaceChildren();
    if (kind === 'json') renderJson(pre, formatJson(value));
    else pre.textContent = value === null ? 'NULL' : String(value);
    editTable = selectedTable || null; editInfo = null; previewRevision++;
    editInput().value = value === null ? '' : String(value);
    cellEl('db-cell-null').checked = false;
    renderPreview('');
    if (!inspector.open) inspector.showModal();
    if (activeTab !== 'data' || !editTable) {
      cellEl('db-cell-caption').textContent = '单元格内容';
      cellEl('db-cell-edit').hidden = true;
      return;
    }
    cellEl('db-cell-caption').textContent = '单元格内容 · 可安全修改';
    cellEl('db-cell-edit').hidden = false;
    cellEl('db-cell-target').textContent = editTable + ' · ' + column;
    cellEl('db-cell-save').disabled = true; cellEl('db-cell-reset').disabled = true;
    try {
      const info = await request({ action: 'edit_info', table: editTable }, generation);
      if (column !== selectedCell?.column || editTable !== selectedTable || !inspector.open) return;
      editInfo = info;
      editInput().disabled = !info.editable;
      cellEl('db-cell-null').disabled = !info.editable;
      if (!info.editable) renderPreview('', info.reason || '当前表不支持在页面内修改');
      else if (!sameValue()) void refreshPreview();
    } catch (err) { renderPreview('', err.message); }
  }
  cellEl('db-cell-close').onclick = () => inspector.close();
  cellEl('db-cell-copy').onclick = async () => {
    if (!selectedCell) return;
    const ok = await copyText(selectedCell.value === null ? 'NULL' : String(selectedCell.value));
    cellEl('db-cell-copy').textContent = ok ? '已复制' : '复制失败';
  };
  cellEl('db-cell-sql-copy').onclick = async () => {
    const sql = previewEl().textContent;
    if (!sql) return;
    const ok = await copyText(sql);
    cellEl('db-cell-sql-copy').textContent = ok ? '已复制语句' : '复制失败';
  };
  editInput().addEventListener('input', () => { cellEl('db-cell-null').checked = false; void refreshPreview(); });
  cellEl('db-cell-null').onchange = () => { if (cellEl('db-cell-null').checked) editInput().value = ''; void refreshPreview(); };
  cellEl('db-cell-reset').onclick = () => { if (!selectedCell) return; editInput().value = selectedCell.value === null ? '' : String(selectedCell.value); cellEl('db-cell-null').checked = false; void refreshPreview(); };
  cellEl('db-cell-save').onclick = async () => {
    if (savingCell || !selectedCell || !editInfo?.editable) return;
    const cell = selectedCell, k = keyFor(editInfo);
    if (!k) return;
    const value = cellEl('db-cell-null').checked ? null : editInput().value;
    if (!confirm('确认执行以下修改语句？\n\n' + (previewEl().textContent || ''))) return;
    savingCell = true; cellEl('db-cell-save').disabled = true;
    try {
      const data = await request({ action: 'update', table: editTable, column: cell.column, key: k, value }, generation);
      paintCell(cell.node, value); cell.value = value;
      renderPreview(data.sql);
      cellEl('db-cell-sql-state').textContent = '已执行 · 影响 ' + data.affected_rows + ' 行 · 已提交';
      cellEl('db-cell-sql-state').dataset.tone = '';
    } catch (err) {
      cellEl('db-cell-sql-state').textContent = '修改失败：' + err.message;
      cellEl('db-cell-sql-state').dataset.tone = 'error';
    } finally { savingCell = false; }
  };

  // ---------- 渲染表格通用函数 ----------
  function renderGrid(container, data, { selectable = false, rowOffset = 0 } = {}) {
    if (selectable) resetCell();
    container.replaceChildren();
    if (!data) {
      container.innerHTML = '<div class="db2-empty">选择左侧的表或执行 SQL 查看结果</div>';
      return;
    }
    if (!data.columns?.length && data.affected_rows !== null && data.affected_rows !== undefined) {
      container.innerHTML = `<div class="db2-exec-ok"><strong>SQL 执行成功</strong><p>影响 ${data.affected_rows} 行 · 已提交 · ${data.elapsed_ms || 0} ms</p></div>`;
      return;
    }
    const table = document.createElement('table');
    table.className = 'db2-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    const nh = document.createElement('th'); nh.className = 'db-row-number'; nh.textContent = '#'; hr.append(nh);
    for (const name of data.columns || []) {
      const th = document.createElement('th');
      th.textContent = name;
      hr.append(th);
    }
    thead.append(hr); table.append(thead);
    const tbody = document.createElement('tbody');
    const rows = data.rows || [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const tr = document.createElement('tr');
      const num = document.createElement('td'); num.className = 'db-row-number'; num.textContent = rowOffset + i + 1; tr.append(num);
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        const td = document.createElement('td');
        paintCell(td, val);
        if (selectable) {
          const identity = () => Object.fromEntries(data.columns.map((col, idx) => [col, row[idx] ?? null]));
          td.onclick = () => selectCell(td, val, data.columns[c], identity);
          td.ondblclick = () => { selectCell(td, val, data.columns[c], identity); void inspectCell(); };
        }
        tr.append(td);
      }
      tbody.append(tr);
    }
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = (data.columns?.length || 0) + 1;
      td.className = 'db-no-rows';
      td.textContent = '没有返回记录';
      tr.append(td); tbody.append(tr);
    }
    table.append(tbody);
    container.append(table);
  }

  // ---------- 顶栏 & 左侧连接列表 ----------
  function renderTopbar() {
    const c = activeConn();
    const env = c?.env || 'dev';
    const top = el('db2-topbar');
    top.className = 'db2-topbar env-' + env;
    const badge = el('db2-env-badge');
    badge.className = 'db2-badge env-' + env;
    badge.textContent = envLabel(env);
    el('db2-conn-name').textContent = c ? c.name : '尚未添加连接';
    const kindLabel = k => (k === 'postgresql' ? 'PostgreSQL' : k === 'mysql' ? 'MySQL' : 'SQLite');
    el('db2-conn-meta').textContent = c
      ? (c.kind === 'sqlite'
        ? 'SQLite · ' + (c.path || '').split(/[\\/]/).pop()
        : `${kindLabel(c.kind)} · ${c.host}:${c.port} / ${c.database}${c.ssh_enabled ? ' · SSH 隧道' : ''}`)
      : '点击左侧「＋ 新建」添加数据库';
    const pol = c?.agent_policy || 'rw_confirm';
    const polBtn = el('db2-policy-btn');
    polBtn.disabled = !c;
    polBtn.textContent = (pol === 'deny' ? '🔒 ' : '🤖 ') + policyLabel(pol);
    const connected = c && connectionStates[c.id] === true;
    const isConnecting = c && connectingIds.has(c.id);
    el('db2-power-dot').className = 'db2-dot' + (isConnecting ? ' busy' : connected ? ' on' : '');
    el('db2-power-text').textContent = isConnecting ? '连接中…' : connected ? '已连接 · 断开' : '未连接 · 点击连接';
    el('db2-power-btn').disabled = !c || executing || isConnecting;
    el('db2-conn-settings').disabled = !c;
    el('db-run').disabled = !c || executing;
    el('db2-sql-guard').textContent = c
      ? (env === 'prod' ? 'PROD 环境 · 执行前请核对语句' : `${env.toUpperCase()} 环境 · 选中语句优先执行`)
      : '请先添加数据库连接';
  }

  const FAV_KEY = 'db2_fav_tables_v1';
  let tableFilterMode = 'all';
  let catalogItems = [];
  function readFavMap() {
    try { const obj = JSON.parse(localStorage.getItem(FAV_KEY) || '{}'); return obj && typeof obj === 'object' ? obj : {}; } catch { return {}; }
  }
  function isFavTable(connId, name) {
    const arr = readFavMap()[connId];
    return Array.isArray(arr) && arr.includes(name);
  }
  function toggleFavTable(connId, name) {
    const map = readFavMap();
    const arr = Array.isArray(map[connId]) ? map[connId].slice() : [];
    const idx = arr.indexOf(name);
    if (idx >= 0) arr.splice(idx, 1); else arr.push(name);
    map[connId] = arr;
    try { localStorage.setItem(FAV_KEY, JSON.stringify(map)); } catch {}
  }
  function closeConnPop() {
    const pop = el('db2-conn-pop');
    if (pop) pop.classList.add('hidden');
    el('db2-switcher-btn')?.setAttribute('aria-expanded', 'false');
  }
  function positionConnPop() {
    const pop = el('db2-conn-pop');
    const btn = el('db2-switcher-btn');
    const side = dialog.querySelector('.db2-sidebar');
    if (!pop || !btn || pop.classList.contains('hidden')) return;
    const dlgRect = dialog.getBoundingClientRect();
    const swRect = btn.getBoundingClientRect();
    const sideW = side ? side.getBoundingClientRect().width : 268;
    const popW = Math.min(Math.max(228, Math.round(sideW - 20)), Math.max(220, dlgRect.width - 20));
    pop.style.width = `${popW}px`;
    const left = Math.max(10, Math.min(swRect.left - dlgRect.left, dlgRect.width - popW - 10));
    const top = Math.max(10, swRect.bottom - dlgRect.top + 6);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  function renderConnections() {
    const cur = activeConn();
    const swName = el('db2-sw-name'), swEnv = el('db2-sw-env'), swSub = el('db2-sw-sub'), swDot = el('db2-sw-dot');
    if (cur) {
      const env = String(cur.env || 'dev').toLowerCase();
      const kind = String(cur.kind || 'db').toLowerCase() === 'postgresql' ? 'PG' : String(cur.kind || 'db').toUpperCase();
      const dbSub = (cur.database || (cur.path || '').split(/[\\/]/).pop() || '') + (cur.ssh_enabled ? ' · SSH' : '');
      const connected = connectionStates[cur.id] === true;
      const isConnecting = connectingIds.has(cur.id);
      if (swName) swName.textContent = cur.name || '未命名连接';
      if (swEnv) { swEnv.textContent = env.toUpperCase(); swEnv.className = `db2-mini-badge env-${env}`; }
      if (swSub) swSub.textContent = `${kind} · ${dbSub}` + (isConnecting ? ' · 连接中…' : connected ? '' : ' · 未连接');
      if (swDot) swDot.className = `db2-dot ${isConnecting ? 'busy' : connected ? 'on' : env === 'prod' ? 'env-prod' : ''}`;
    } else {
      if (swName) swName.textContent = '未选择连接';
      if (swEnv) { swEnv.textContent = 'DEV'; swEnv.className = 'db2-mini-badge env-dev'; }
      if (swSub) swSub.textContent = '点击右侧 + 添加连接';
      if (swDot) swDot.className = 'db2-dot';
    }

    const list = el('db2-conn-list');
    const countEl = el('db2-conn-count');
    if (countEl) countEl.textContent = `共 ${connections.length} 个连接`;
    list.replaceChildren();
    if (!connections.length) {
      list.innerHTML = '<div class="db2-side-empty">暂无连接，点击「＋ 新建连接」</div>';
      renderTopbar();
      return;
    }
    const q = (el('db2-conn-search')?.value || '').trim().toLowerCase();
    const groups = [
      ['prod', '生产环境 (PROD)'],
      ['stg', '测试 / 预发 (STG)'],
      ['dev', '本地 / 开发 (DEV)'],
    ];
    let rendered = 0;
    for (const [envKey, envTitle] of groups) {
      const items = connections.filter(item => {
        const e = String(item.env || 'dev').toLowerCase();
        if (e !== envKey) return false;
        if (!q) return true;
        return `${item.name || ''} ${item.database || ''} ${item.host || ''} ${item.path || ''} ${item.aliases || ''}`.toLowerCase().includes(q);
      });
      if (!items.length) continue;
      const hd = document.createElement('div');
      hd.className = 'db2-conn-grp-hd';
      hd.textContent = envTitle;
      list.append(hd);
      for (const item of items) {
        rendered++;
        const card = document.createElement('button');
        card.type = 'button';
        const isActive = item.id === el('db-list').value;
        card.className = 'db2-conn-card' + (isActive ? ' active' : '');
        const env = String(item.env || 'dev').toLowerCase();
        const kind = String(item.kind || 'db').toLowerCase() === 'postgresql' ? 'PG' : String(item.kind || 'db').toUpperCase();
        const connected = connectionStates[item.id] === true;
        const isConnecting = connectingIds.has(item.id);
        const stCls = isConnecting ? 'busy' : connected ? 'on' : 'off';
        const stTxt = isActive ? '当前' : (isConnecting ? '连接中…' : connected ? '已连接' : '未连接');
        const dbSub = (item.database || (item.path || '').split(/[\\/]/).pop() || '') + (item.ssh_enabled ? ' (SSH)' : '');
        card.innerHTML = `
          <div class="db2-cc-top">
            <span class="db2-cc-left"><i class="db2-dot ${isConnecting ? 'busy' : connected ? 'on' : 'env-' + env}"></i><span class="db2-cc-name" title="${escHtml(item.name)}">${escHtml(item.name)}</span></span>
            <span class="db2-cc-status ${stCls}">${stTxt}</span>
          </div>
          <div class="db2-cc-sub">
            <span class="db2-cc-db" title="${escHtml(kind + ' · ' + dbSub)}">${escHtml(kind)} · ${escHtml(dbSub)}</span>
            <span class="db2-mini-badge env-${env}">${env.toUpperCase()}</span>
          </div>`;
        card.onclick = () => {
          closeConnPop();
          if (executing || item.id === el('db-list').value) return;
          el('db-list').value = item.id;
          el('db-list').dispatchEvent(new Event('change'));
        };
        list.append(card);
      }
    }
    if (!rendered) list.innerHTML = '<div class="db2-side-empty">没有匹配的连接</div>';
    renderTopbar();
  }

  function renderTableRows() {
    const id = el('db-list').value;
    const list = el('db-table-list');
    list.replaceChildren();
    const visible = catalogItems.filter(item => tableFilterMode === 'all' || isFavTable(id, item.name));
    visible.sort((a, b) => Number(isFavTable(id, b.name)) - Number(isFavTable(id, a.name)));
    el('db2-tree-title').textContent = tableFilterMode === 'fav'
      ? `常用表 (${visible.length})`
      : `表与视图 (${catalogItems.length}${hasTables ? '+' : ''})`;
    for (const item of visible) {
      const row = document.createElement('div');
      row.className = 'db2-table-item' + (selectedTable === item.name ? ' active' : '');
      row.title = item.comment || item.name;
      const fav = isFavTable(id, item.name);
      const rowsTxt = fmtRows(item.rows);
      row.innerHTML = `
        <button type="button" class="db2-ti-star ${fav ? 'is-fav' : ''}" title="${fav ? '取消常用' : '设为常用'}" aria-label="${fav ? '取消常用' : '设为常用'}">${fav ? '★' : '☆'}</button>
        <span class="db2-ti-name">${escHtml(item.name)}</span>
        ${rowsTxt ? `<span class="db2-ti-rows">${rowsTxt}</span>` : ''}`;
      row.querySelector('.db2-ti-star').onclick = e => {
        e.stopPropagation();
        toggleFavTable(id, item.name);
        renderTableRows();
      };
      row.onclick = () => {
        selectedTable = item.name;
        rowPage = 0; lastGridData = null; el('db2-where').value = '';
        syncTabLabels();
        for (const n of list.children) n.classList.toggle('active', n === row);
        if (activeTab === 'schema') void run(viewSchema);
        else { switchTab('data'); void run(viewData); }
      };
      list.append(row);
    }
    if (!visible.length) {
      list.innerHTML = `<div class="db2-side-empty">${tableFilterMode === 'fav' ? '还没有常用表，悬停表名点 ☆ 收藏' : '没有匹配的表'}</div>`;
    }
    // 平时 <= 100 张表直接整栏滚动直览，不显示丑分页条；超过 100 张才露出精致加载更多按钮
    const pager = el('db2-pager-wrap');
    if (pager) pager.hidden = true;
    if (hasTables) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'db2-load-more';
      more.textContent = `加载更多表（已显示 ${catalogItems.length} 张）…`;
      more.onclick = () => { tablePage++; void run(v => loadCatalog(v, true)); };
      list.append(more);
    }
  }

  // ---------- 表目录 & 表视图 ----------
  function syncTabLabels() {
    el('db2-tab-data').textContent = selectedTable ? `表数据 · ${selectedTable}` : '表数据';
    el('db2-tab-schema').textContent = selectedTable ? `表结构 · ${selectedTable}` : '表结构';
  }

  function switchTab(tab) {
    activeTab = tab;
    dialog.querySelectorAll('.db2-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    ['data', 'schema', 'sql', 'audit'].forEach(k => el('db2-pane-' + k).classList.toggle('hidden', k !== tab));
    el('db2-toggle-side').classList.toggle('hidden', tab !== 'sql');
    if (tab === 'audit') void loadAudit();
    if (tab === 'data' && selectedTable && !lastGridData) void run(viewData);
    if (tab === 'schema' && selectedTable) void run(viewSchema);
  }

  async function loadCatalog(version, append = false) {
    const id = el('db-list').value;
    if (!append) {
      catalogItems = [];
      el('db-table-list').replaceChildren();
    }
    if (!id) { el('db2-tree-title').textContent = '表与视图'; return; }
    if (connectionStates[id] === false) {
      el('db-table-list').innerHTML = '<div class="db2-side-empty">连接已断开，点击右上角「未连接 · 点击连接」</div>';
      return;
    }
    if (!append) {
      connectingIds.add(id);
      renderConnections();
      try {
        await request({ action: 'connect', id }, version);
        connectionStates[id] = true;
      } catch (err) {
        connectionStates[id] = false;
        el('db-table-list').innerHTML = `<div class="db2-side-empty err">连接失败：${escHtml(err.message || '请检查配置')}</div>`;
        db2Notify('连接失败：' + (err.message || '请检查配置'), 'error');
        throw err;
      } finally {
        connectingIds.delete(id);
        renderConnections();
      }
    }
    const data = await request({ action: 'catalog', id, page: tablePage, search }, version);
    hasTables = !!data.has_more;
    if (append) {
      const seen = new Set(catalogItems.map(x => x.name));
      for (const it of data.items) { if (!seen.has(it.name)) catalogItems.push(it); }
    } else {
      catalogItems = data.items || [];
    }
    renderTableRows();
  }

  async function viewData(version) {
    if (!selectedTable) { renderGrid(el('db-result'), null); setStatus('点击左侧任意表查看数据'); return; }
    const where = el('db2-where').value.trim();
    const data = await request({ action: 'rows', table: selectedTable, page: rowPage, where }, version);
    lastGridData = data;
    hasRows = !!data.has_more;
    renderGrid(el('db-result'), data, { selectable: true, rowOffset: rowPage * 100 });
    setStatus(`${selectedTable} · 本页 ${data.rows.length} 行 · ${data.columns.length} 列` + (where ? ` · WHERE ${where}` : '') + '（双击单元格可查看/安全修改）');
    el('db-row-page').textContent = `第 ${rowPage + 1} 页 · 每页 100 行`;
    el('db-row-prev').disabled = !rowPage;
    el('db-row-next').disabled = !hasRows;
  }

  async function viewSchema(version) {
    if (!selectedTable) {
      el('db2-schema-title').textContent = '未选择表';
      renderGrid(el('db2-schema-grid'), null);
      el('db2-ddl-text').textContent = '';
      return;
    }
    el('db2-schema-title').textContent = selectedTable;
    const [schema, ddl] = await Promise.all([
      request({ action: 'schema', table: selectedTable }, version),
      request({ action: 'ddl', table: selectedTable }, version).catch(() => ({ ddl: '' })),
    ]);
    renderGrid(el('db2-schema-grid'), schema);
    lastDdl = ddl.ddl || '';
    el('db2-ddl-text').textContent = lastDdl || '（该连接未返回 DDL）';
  }

  // ---------- 常用 SQL & 历史查询 & Agent 审计 ----------
  async function loadSnippets(version) {
    if (!el('db-list').value) { snippets = []; renderSqlSide(); return; }
    const data = await request({ action: 'snippets' }, version);
    snippets = data.items || [];
    renderSqlSide();
  }

  async function loadHistory(version) {
    const cid = el('db-list').value;
    if (!cid) { userHistory = []; renderSqlSide(); return; }
    const data = await api('/api/databases', {
      method: 'POST',
      body: JSON.stringify({ global: true, action: 'history', source: 'user', conn_id: cid, limit: 100 }),
    });
    if (version !== undefined && !valid(version)) return;
    userHistory = data.items || [];
    renderSqlSide();
  }

  async function loadAudit() {
    try {
      const data = await api('/api/databases', {
        method: 'POST',
        body: JSON.stringify({ global: true, action: 'history', source: 'agent', limit: 100 }),
      });
      agentAudits = data.items || [];
      renderAudit();
    } catch {}
  }

  function renderSqlSide() {
    const q = (el('db2-side-search').value || '').trim().toLowerCase();
    el('db2-sn-count').textContent = snippets.length;
    el('db2-hi-count').textContent = userHistory.length;
    el('db2-toggle-side').textContent = `★ 常用 / 历史 (${snippets.length + userHistory.length})`;
    if (!sqlSideUserToggled) {
      el('db2-sql-side').classList.toggle('hidden', snippets.length === 0 && userHistory.length === 0);
    }
    el('db2-new-snippet').classList.toggle('hidden', sqlSubTab !== 'snippets');
    el('db2-clear-history').classList.toggle('hidden', sqlSubTab !== 'history');

    const box = el('db2-side-list');
    box.replaceChildren();

    if (sqlSubTab === 'snippets') {
      const list = snippets.filter(s => !q || (s.name || '').toLowerCase().includes(q) || (s.tag || '').toLowerCase().includes(q) || (s.sql || '').toLowerCase().includes(q));
      if (!list.length) {
        box.innerHTML = '<div class="db2-side-empty">暂无常用 SQL，点击「＋ 添加」或「★ 存为常用」</div>';
        return;
      }
      for (const s of list) {
        const card = document.createElement('div');
        card.className = 'db2-sn-card';
        card.innerHTML = `
          <div class="db2-sn-head">
            <strong title="${escHtml(s.name)}">${escHtml(s.name)}</strong>
            <span class="db2-sn-meta">${s.tag ? `<em class="db2-tag">${escHtml(s.tag)}</em>` : ''}${s.scope === 'global' ? '全局' : '本库'}</span>
          </div>
          <pre class="db2-sn-sql">${escHtml(s.sql)}</pre>
          <div class="db2-sn-acts">
            <div><button type="button" class="act-fill">填入</button><button type="button" class="act-run primary">▶ 运行</button></div>
            <div><button type="button" class="act-edit">编辑</button><button type="button" class="act-del danger">删除</button></div>
          </div>`;
        card.querySelector('.act-fill').onclick = () => { el('db-sql').value = s.sql; lastSqlMeta = { sql: s.sql.trim(), title: s.name || '' }; saveSqlDraft(); el('db-sql').focus(); };
        card.querySelector('.act-run').onclick = () => { el('db-sql').value = s.sql; lastSqlMeta = { sql: s.sql.trim(), title: s.name || '' }; saveSqlDraft(); el('db-run').click(); };
        card.querySelector('.act-edit').onclick = () => openSnippetModal(s);
        card.querySelector('.act-del').onclick = () => void run(async v => {
          await request({ action: 'snippet_remove', snippet_id: s.id }, v);
          await loadSnippets(v);
        }, setSqlStatus);
        box.append(card);
      }
    } else {
      const list = userHistory.filter(h => !q || (h.title || '').toLowerCase().includes(q) || (h.sql || '').toLowerCase().includes(q) || (h.conn_name || '').toLowerCase().includes(q));
      if (!list.length) {
        box.innerHTML = '<div class="db2-side-empty">暂无历史查询记录</div>';
        return;
      }
      for (const h of list) {
        const card = document.createElement('div');
        card.className = 'db2-sn-card';
        const titleTxt = h.title || 'SQL 查询';
        const okTxt = h.status === 'ok'
          ? `<span class="db2-ok">✓ ${h.elapsed_ms || 0}ms · ${h.affected_rows !== null && h.affected_rows !== undefined ? '影响 ' + h.affected_rows + ' 行' : (h.rows || 0) + ' 行'}</span>`
          : `<span class="db2-err">✕ ${escHtml(h.error || '执行失败')}</span>`;
        card.innerHTML = `
          <div class="db2-sn-head">
            <strong title="${escHtml(titleTxt)}">${escHtml(titleTxt)}</strong>
            <span class="db2-sn-meta">${fmtTime(h.ts)}</span>
          </div>
          <pre class="db2-sn-sql">${escHtml(h.sql)}</pre>
          <div class="db2-sn-acts">
            ${okTxt}
            <div><button type="button" class="act-fill">填入</button><button type="button" class="act-star">★ 收藏</button></div>
          </div>`;
        card.querySelector('.act-fill').onclick = () => { el('db-sql').value = h.sql; lastSqlMeta = { sql: (h.sql || '').trim(), title: titleTxt }; saveSqlDraft(); el('db-sql').focus(); };
        card.querySelector('.act-star').onclick = () => openSnippetModal({ name: titleTxt, sql: h.sql });
        box.append(card);
      }
    }
  }

  function renderAudit() {
    el('db2-audit-badge').textContent = agentAudits.length;
    const f = el('db2-audit-filter').value;
    const list = agentAudits.filter(a => f === 'all' || a.status === f);
    const box = el('db2-audit-list');
    box.replaceChildren();
    if (!list.length) {
      box.innerHTML = '<div class="db2-empty">暂无 Agent 数据库查询记录（在对话中让 Agent 查库后会自动记录在此）</div>';
      return;
    }
    for (const a of list) {
      const card = document.createElement('div');
      card.className = 'db2-audit-card';
      const stCls = a.status === 'ok' ? 'ok' : a.status === 'blocked' ? 'blocked' : 'error';
      const stTxt = a.status === 'ok' ? '已执行' : a.status === 'blocked' ? '已拦截' : '失败';
      const stat = a.status === 'ok'
        ? `${a.elapsed_ms || 0}ms · ${a.affected_rows !== null && a.affected_rows !== undefined ? '影响 ' + a.affected_rows + ' 行' : (a.rows || 0) + ' 行'}`
        : (a.error || '');
      card.innerHTML = `
        <div class="db2-audit-head">
          <div class="db2-audit-meta">
            <span class="db2-st-badge ${stCls}">${stTxt}</span>
            <span class="db2-mini-badge env-${a.env || 'dev'}">${(a.env || 'dev').toUpperCase()}</span>
            <strong>${escHtml(a.conn_name || '')}</strong>
            <span class="db2-muted">${fmtTime(a.ts)} · ${escHtml(stat)}</span>
          </div>
          <div class="db2-foot-acts">
            <button type="button" class="db2-btn act-open">在 SQL 控制台打开</button>
            <button type="button" class="db2-btn act-star">★ 存为常用</button>
          </div>
        </div>
        <pre class="db2-audit-sql">${escHtml(a.sql)}</pre>`;
      card.querySelector('.act-open').onclick = () => {
        if (a.conn_id && connections.some(x => x.id === a.conn_id) && el('db-list').value !== a.conn_id) {
          el('db-list').value = a.conn_id;
          el('db-list').dispatchEvent(new Event('change'));
        }
        el('db-sql').value = a.sql;
        saveSqlDraft();
        switchTab('sql');
      };
      card.querySelector('.act-star').onclick = () => openSnippetModal({ tag: 'Agent', sql: a.sql });
      box.append(card);
    }
  }

  // ---------- 弹窗操作 ----------
  function setConnKind() {
    const k = cmEl('[name=kind]').value;
    const isRemote = k === 'mysql' || k === 'postgresql';
    cmEl('#db-sqlite').hidden = k !== 'sqlite';
    cmEl('#db-mysql').hidden = !isRemote;
    const portInp = cmEl('[name=port]');
    if (!cmEl('[name=id]').value && portInp) {
      if (k === 'postgresql' && (!portInp.value || portInp.value === '3306')) portInp.value = '5432';
      if (k === 'mysql' && (!portInp.value || portInp.value === '5432')) portInp.value = '3306';
    }
    syncSshFields();
  }
  function syncSshFields() {
    const box = cmEl('#db2-ssh-fields');
    const chk = cmEl('#db2-ssh-enabled');
    if (box && chk) box.hidden = !chk.checked;
  }
  let pwLoadedForId = null, pwMaskedSentinel = false;
  let sshPwLoadedForId = null, sshPwMaskedSentinel = false;
  function resetPwField(isEditRemote, isEditSsh) {
    const inp = cmEl('#db2-pw-input');
    const eye = cmEl('#db2-pw-toggle');
    if (inp) {
      pwLoadedForId = null;
      pwMaskedSentinel = !!isEditRemote;
      inp.type = 'password';
      inp.value = isEditRemote ? '••••••••' : '';
      inp.placeholder = isEditRemote ? '点击右侧眼睛查看或直接输入新密码' : '输入连接密码';
      if (eye) eye.innerHTML = icon('eye', 14);
    }
    const sinp = cmEl('#db2-ssh-pw-input');
    const seye = cmEl('#db2-ssh-pw-toggle');
    if (sinp) {
      sshPwLoadedForId = null;
      sshPwMaskedSentinel = !!isEditSsh;
      sinp.type = 'password';
      sinp.value = isEditSsh ? '••••••••' : '';
      sinp.placeholder = isEditSsh ? '点击右侧眼睛查看或直接输入新 SSH 密码' : '输入 SSH 密码';
      if (seye) seye.innerHTML = icon('eye', 14);
    }
  }
  cmEl('#db2-pw-input').addEventListener('input', () => { pwMaskedSentinel = false; });
  cmEl('#db2-ssh-pw-input').addEventListener('input', () => { sshPwMaskedSentinel = false; });
  cmEl('#db2-ssh-enabled').addEventListener('change', syncSshFields);
  cmEl('#db2-ssh-pw-toggle').onclick = async () => {
    const inp = cmEl('#db2-ssh-pw-input');
    const eye = cmEl('#db2-ssh-pw-toggle');
    const id = cmEl('[name=id]').value;
    if (inp.type === 'password') {
      if (id && sshPwMaskedSentinel && sshPwLoadedForId !== id) {
        try {
          const r = await api('/api/databases', {
            method: 'POST',
            body: JSON.stringify({ global: true, id, action: 'reveal_password' }),
          });
          inp.value = r.ssh_password || '';
          sshPwLoadedForId = id;
          sshPwMaskedSentinel = false;
        } catch (err) {
          cmEl('#db2-cm-status').textContent = '读取 SSH 密码失败：' + err.message;
          cmEl('#db2-cm-status').dataset.tone = 'error';
          return;
        }
      }
      inp.type = 'text';
      if (eye) eye.innerHTML = icon('eye-off', 14) || icon('eye', 14);
    } else {
      inp.type = 'password';
      if (eye) eye.innerHTML = icon('eye', 14);
    }
  };
  cmEl('#db2-pw-toggle').onclick = async () => {
    const inp = cmEl('#db2-pw-input');
    const eye = cmEl('#db2-pw-toggle');
    const id = cmEl('[name=id]').value;
    if (inp.type === 'password') {
      if (id && pwMaskedSentinel && pwLoadedForId !== id) {
        try {
          const r = await api('/api/databases', {
            method: 'POST',
            body: JSON.stringify({ global: true, id, action: 'reveal_password' }),
          });
          inp.value = r.password || '';
          pwLoadedForId = id;
          pwMaskedSentinel = false;
        } catch (err) {
          cmEl('#db2-cm-status').textContent = '读取密码失败：' + err.message;
          cmEl('#db2-cm-status').dataset.tone = 'error';
          return;
        }
      }
      inp.type = 'text';
      if (eye) eye.innerHTML = icon('eye-off', 14) || icon('eye', 14);
    } else {
      inp.type = 'password';
      if (eye) eye.innerHTML = icon('eye', 14);
    }
  };

  function openConnModal(item) {
    const form = cmEl('#db-connect');
    form.reset();
    cmEl('#db2-cm-status').textContent = '';
    if (item) {
      cmEl('#db2-cm-title').textContent = '编辑数据库连接';
      const env = item.env || 'dev';
      const policy = item.agent_policy || (env === 'prod' ? 'ro' : 'rw_confirm');
      const defPort = item.kind === 'postgresql' ? '5432' : '3306';
      const defaults = { env, agent_policy: policy, port: defPort, ssh_port: '22', kind: 'sqlite' };
      for (const f of ['id', 'name', 'kind', 'env', 'agent_policy', 'aliases', 'path', 'host', 'port', 'database', 'user', 'ssh_host', 'ssh_port', 'ssh_user', 'ssh_key_path']) {
        const inp = cmEl('[name=' + f + ']');
        if (inp) inp.value = (item[f] !== undefined && item[f] !== null && item[f] !== '') ? item[f] : (defaults[f] ?? '');
      }
      cmEl('#db2-ssh-enabled').checked = !!item.ssh_enabled;
      resetPwField(item.kind === 'mysql' || item.kind === 'postgresql', !!item.ssh_enabled);
      cmEl('#db-test').hidden = false;
      cmEl('#db-remove').hidden = false;
    } else {
      cmEl('#db2-cm-title').textContent = '新建数据库连接';
      cmEl('[name=id]').value = '';
      cmEl('[name=env]').value = 'dev';
      cmEl('[name=agent_policy]').value = 'rw_confirm';
      cmEl('#db2-ssh-enabled').checked = false;
      cmEl('[name=ssh_port]').value = '22';
      resetPwField(false, false);
      cmEl('#db-test').hidden = true;
      cmEl('#db-remove').hidden = true;
    }
    setConnKind();
    connModal.showModal();
  }
  function openSnippetModal(sn) {
    const form = smEl('#db2-snippet-form');
    form.reset();
    smEl('#db2-sm-title').textContent = sn?.id ? '编辑常用 SQL' : '保存常用 SQL';
    smEl('[name=snippet_id]').value = sn?.id || '';
    smEl('[name=name]').value = sn?.name || '';
    smEl('[name=tag]').value = sn?.tag || '';
    smEl('[name=scope]').value = sn?.scope || 'current';
    smEl('[name=sql]').value = sn?.sql ?? el('db-sql').value;
    snippetModal.showModal();
    smEl('[name=name]').focus();
  }

  // ---------- 加载与状态同步 ----------
  const draftKey = () => context ? 'database-sql-connection-' + (typeof who !== 'undefined' ? who : 'u') + '-' + el('db-list').value : null;
  function saveSqlDraft() {
    const k = draftKey();
    if (!k) return;
    try { localStorage.setItem(k, JSON.stringify({ sql: el('db-sql').value, connection: el('db-list').value })); } catch {}
  }
  function restoreSqlDraft() {
    el('db-sql').value = '';
    try {
      const d = JSON.parse(localStorage.getItem(draftKey()) || 'null');
      if (d?.sql) el('db-sql').value = d.sql;
    } catch {}
    try { localStorage.setItem('database-last-' + (typeof who !== 'undefined' ? who : 'u'), el('db-list').value); } catch {}
  }

  async function refreshStatuses() {
    if (!valid()) return;
    const stamp = statusRevision;
    try {
      const r = await request({ action: 'status' });
      if (!valid() || stamp !== statusRevision) return;
      for (const item of connections) connectionStates[item.id] = r.statuses?.[item.id]?.connected === true;
      renderConnections();
    } catch {}
  }

  async function loadAll(version, selectedId) {
    const data = await api('/api/databases?global=1');
    if (!valid(version)) return;
    connections = data.connections || [];
    const sel = el('db-list');
    sel.replaceChildren();
    for (const item of connections) {
      const opt = document.createElement('option');
      opt.value = item.id; opt.textContent = item.name;
      sel.append(opt);
    }
    const pref = selectedId || preferredConnection;
    if (pref && connections.some(x => x.id === pref)) sel.value = pref;
    preferredConnection = sel.value;
    selectedTable = null; tablePage = 0; rowPage = 0; search = ''; lastGridData = null;
    el('db-search').value = '';
    el('db2-ai-input').value = '';
    el('db2-sql-result').replaceChildren();
    syncTabLabels();
    restoreSqlDraft();
    renderConnections();
    await Promise.all([loadHistory(version), loadAudit()]);
    if (connections.length) {
      await Promise.all([loadSnippets(version), loadCatalog(version)]);
      setSqlStatus('按 ⌘+Enter 或点击「运行」执行查询');
    } else {
      snippets = []; renderSqlSide();
      el('db-table-list').innerHTML = '<div class="db2-side-empty">请先新建数据库连接</div>';
      setSqlStatus('请先点击左侧「＋ 新建」添加数据库连接');
    }
    void refreshStatuses();
  }

  function open() {
    generation++; statusRevision++; connectionStates = {};
    sqlSideUserToggled = false;
    context = { key: key(), workspace: 'global' };
    try { preferredConnection = localStorage.getItem('database-last-' + (typeof who !== 'undefined' ? who : 'u')); } catch {}
    sqlCatalog.clear(); sqlColumnCache.clear(); sqlColumnPending.clear();
    switchTab('sql');
    if (!dialog.open) dialog.showModal();
    void run(v => loadAll(v), setSqlStatus);
  }

  // ---------- SQL 自动补全（复用 SqlCompletionUI） ----------
  const sqlCatalog = new Map(), sqlColumnCache = new Map(), sqlColumnPending = new Map();
  const pendingTables = Object.freeze([]);
  function sqlTables(cid) {
    if (!cid) return [];
    if (sqlCatalog.has(cid)) return sqlCatalog.get(cid) || [];
    sqlCatalog.set(cid, pendingTables);
    const names = []; let page = 0;
    const next = () => request({ action: 'catalog', id: cid, page, search: '' }, generation).then(d => {
      for (const it of d.items) if (!names.includes(it.name)) names.push(it.name);
      if (d.has_more && ++page < 3) return next();
    });
    next().then(() => { sqlCatalog.set(cid, names); el('db-sql').dispatchEvent(new Event('sql-context')); })
      .catch(() => sqlCatalog.set(cid, []));
    return [];
  }
  function sqlColumns(cid, table) {
    if (!cid || !table) return [];
    const k = cid + '\u0000' + table;
    if (sqlColumnCache.has(k)) return sqlColumnCache.get(k);
    if (!sqlColumnPending.has(k)) {
      sqlColumnPending.set(k, true);
      request({ action: 'columns', id: cid, table }, generation)
        .then(d => sqlColumnCache.set(k, d.columns || []))
        .catch(() => {}).finally(() => sqlColumnPending.delete(k));
    }
    return [];
  }
  function sqlCompletionContext() {
    const cid = el('db-list').value;
    const before = typeof SqlCompletion !== 'undefined' ? SqlCompletion.strip(el('db-sql').value.slice(0, el('db-sql').selectionStart)) : '';
    const match = [...before.matchAll(/(?:from|join|update|into)\s+[`"]?([\p{L}\p{N}_.$]+)/giu)].pop();
    const table = match ? match[1].replace(/^[`"]|[`"]$/g, '') : '';
    const tables = sqlTables(cid);
    const columns = sqlColumns(cid, table);
    const pending = Boolean(cid) && (tables === pendingTables || (table && !sqlColumnCache.has(cid + '\u0000' + table)));
    return { columns, tables: pending ? [] : tables, notReady: pending };
  }
  if (window.SqlCompletionUI) SqlCompletionUI.attach(el('db-sql'), { getContext: sqlCompletionContext });
  window.__dbSqlHints = sqlCompletionContext;

  // ---------- 发给 Agent 分析 ----------
  function sendToAgent(promptText) {
    const inp = document.getElementById('input');
    if (!inp) return;
    inp.value = inp.value ? (inp.value.trimEnd() + '\n' + promptText) : promptText;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    dialog.close();
    inp.focus();
    if (typeof toast === 'function') toast('已填入对话框，按 Enter 发送给 Agent');
  }

  // ---------- 事件绑定 ----------
  chip.onclick = open;
  window.DatabaseWorkbench = { projectPickerClosed() {}, projectChanged() {}, open };
  el('db-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { resetCell(); generation++; context = null; clearTimeout(searchTimer); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !dialog.open) return;
    const top = [inspector, connModal, snippetModal].find(d => d.open);
    if (!top) return;
    e.preventDefault(); e.stopPropagation(); top.close();
  }, true);

  dialog.querySelectorAll('.db2-tab').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  dialog.querySelectorAll('.db2-seg-btn').forEach(b => b.addEventListener('click', () => {
    sqlSubTab = b.dataset.sub;
    dialog.querySelectorAll('.db2-seg-btn').forEach(x => x.classList.toggle('active', x.dataset.sub === sqlSubTab));
    renderSqlSide();
  }));
  el('db2-toggle-side').onclick = () => {
    sqlSideUserToggled = true;
    el('db2-sql-side').classList.toggle('hidden');
  };
  // SQL 编辑器高度拖拽（持久化到 localStorage）
  const SQL_H_KEY = 'db2_sql_editor_h_v1';
  const sqlEditorBox = el('db-sql-editor');
  const sqlResizer = el('db2-sql-resizer');
  try {
    const savedH = Number(localStorage.getItem(SQL_H_KEY));
    if (savedH >= 110 && savedH <= 440 && sqlEditorBox) sqlEditorBox.style.height = `${savedH}px`;
  } catch {}
  if (sqlResizer && sqlEditorBox) {
    let draggingSql = false, sqlStartY = 0, sqlStartH = 0;
    sqlResizer.addEventListener('pointerdown', e => {
      draggingSql = true;
      sqlStartY = e.clientY;
      sqlStartH = sqlEditorBox.getBoundingClientRect().height;
      sqlResizer.setPointerCapture?.(e.pointerId);
      document.body.style.cursor = 'row-resize';
      e.preventDefault();
    });
    sqlResizer.addEventListener('pointermove', e => {
      if (!draggingSql) return;
      const paneH = el('db2-pane-sql')?.getBoundingClientRect().height || 560;
      const maxH = Math.min(440, Math.max(220, Math.round(paneH - 180)));
      const nextH = Math.max(110, Math.min(maxH, Math.round(sqlStartH + (e.clientY - sqlStartY))));
      sqlEditorBox.style.height = `${nextH}px`;
    });
    const endSqlDrag = () => {
      if (!draggingSql) return;
      draggingSql = false;
      document.body.style.cursor = '';
      try { localStorage.setItem(SQL_H_KEY, String(Math.round(sqlEditorBox.getBoundingClientRect().height))); } catch {}
    };
    sqlResizer.addEventListener('pointerup', endSqlDrag);
    sqlResizer.addEventListener('pointercancel', endSqlDrag);
  }
  el('db2-side-search').oninput = renderSqlSide;

  el('db-list').onchange = () => {
    if (executing) return;
    statusRevision++;
    preferredConnection = el('db-list').value;
    sqlCatalog.clear(); sqlColumnCache.clear(); sqlColumnPending.clear();
    selectedTable = null; tablePage = 0; rowPage = 0; lastGridData = null; search = '';
    el('db-search').value = '';
    el('db2-ai-input').value = '';
    el('db2-sql-result').replaceChildren();
    syncTabLabels();
    restoreSqlDraft();
    renderConnections();
    void run(async v => { await Promise.all([loadSnippets(v), loadHistory(v), loadCatalog(v)]); }, setSqlStatus);
  };

  el('db2-policy-btn').onclick = () => {
    const c = activeConn();
    if (!c) return;
    const order = ['ro', 'rw_confirm', 'deny'];
    const next = order[(order.indexOf(c.agent_policy || 'rw_confirm') + 1) % order.length];
    void run(async v => {
      await request({ action: 'set_policy', id: c.id, agent_policy: next }, v);
      c.agent_policy = next;
      renderConnections();
      db2Notify(`已切换「${c.name}」为 ${policyLabel(next)}`, 'ok');
    }, (msg, err) => { setSqlStatus(msg, err); if (err) db2Notify(msg, 'error'); });
  };

  el('db2-power-btn').onclick = () => {
    const c = activeConn();
    if (!c || executing || connectingIds.has(c.id)) return;
    statusRevision++;
    const wasConnected = connectionStates[c.id] === true;
    connectingIds.add(c.id);
    renderConnections();
    void run(async v => {
      try {
        const r = await request({ action: wasConnected ? 'disconnect' : 'connect', id: c.id }, v);
        connectionStates[c.id] = r.connected === true;
        connectingIds.delete(c.id);
        renderConnections();
        if (r.connected) {
          db2Notify(`已连接到「${c.name}」`, 'ok');
          await loadCatalog(v);
        } else {
          db2Notify(`已断开「${c.name}」`, 'info');
          el('db-table-list').innerHTML = '<div class="db2-side-empty">已断开，点击右上角「未连接 · 点击连接」</div>';
        }
      } catch (err) {
        connectionStates[c.id] = false;
        connectingIds.delete(c.id);
        renderConnections();
        el('db-table-list').innerHTML = `<div class="db2-side-empty err">连接失败：${escHtml(err.message || '请检查地址、端口、账号与网络')}</div>`;
        db2Notify(`连接「${c.name}」失败：${err.message || '请检查地址、端口与网络'}`, 'error');
        throw err;
      }
    }, setSqlStatus);
  };

  el('db2-add-conn').onclick = () => openConnModal(null);
  el('db2-conn-settings').onclick = () => { const c = activeConn(); if (c) openConnModal(c); };
  cmEl('#db2-cm-close').onclick = () => connModal.close();
  cmEl('#db2-cm-cancel').onclick = () => connModal.close();
  cmEl('[name=kind]').onchange = setConnKind;
  cmEl('[name=env]').onchange = () => {
    if (!cmEl('[name=id]').value && cmEl('[name=env]').value === 'prod') cmEl('[name=agent_policy]').value = 'ro';
  };
  cmEl('#db-connect').onsubmit = async e => {
    e.preventDefault();
    if (saving) return;
    saving = true;
    const body = Object.fromEntries(new FormData(e.target));
    body.ssh_enabled = !!cmEl('#db2-ssh-enabled')?.checked;
    // 未改动掩码占位时传空串，后端自动保留原密码
    if (pwMaskedSentinel) body.password = '';
    if (sshPwMaskedSentinel) body.ssh_password = '';
    try {
      await run(async v => {
        const saved = await request({ action: 'save', ...body }, v);
        connModal.close();
        await loadAll(v, saved.id);
        db2Notify('数据库连接已保存', 'ok');
      }, (msg, err) => { cmEl('#db2-cm-status').textContent = msg; cmEl('#db2-cm-status').dataset.tone = err ? 'error' : ''; });
    } finally { saving = false; }
  };
  cmEl('#db-test').onclick = () => void run(async v => {
    await request({ action: 'test', id: cmEl('[name=id]').value }, v);
    cmEl('#db2-cm-status').textContent = '✓ 连接测试成功，只读查询可用';
    cmEl('#db2-cm-status').dataset.tone = '';
  }, (msg, err) => { cmEl('#db2-cm-status').textContent = msg; cmEl('#db2-cm-status').dataset.tone = err ? 'error' : ''; });
  cmEl('#db-remove').onclick = () => {
    if (!confirm('仅删除保存的连接配置，实际数据库和数据不会被删除。继续吗？')) return;
    const id = cmEl('[name=id]').value;
    void run(async v => {
      await request({ action: 'remove', id }, v);
      connModal.close();
      await loadAll(v);
    }, setSqlStatus);
  };

  // 常用 SQL 弹窗
  el('db2-save-snippet-btn').onclick = () => openSnippetModal({ sql: el('db-sql').value });
  el('db2-new-snippet').onclick = () => openSnippetModal({ sql: '' });
  smEl('#db2-sm-close').onclick = () => snippetModal.close();
  smEl('#db2-sm-cancel').onclick = () => snippetModal.close();
  smEl('#db2-snippet-form').onsubmit = e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    void run(async v => {
      await request({ action: 'snippet_save', ...body }, v);
      snippetModal.close();
      sqlSubTab = 'snippets';
      dialog.querySelectorAll('.db2-seg-btn').forEach(x => x.classList.toggle('active', x.dataset.sub === 'snippets'));
      await loadSnippets(v);
      if (typeof toast === 'function') toast('常用 SQL 已保存');
    }, setSqlStatus);
  };
  el('db2-clear-history').onclick = () => {
    const cid = el('db-list').value;
    if (!cid || !confirm('确认清空当前数据库的 SQL 查询历史？')) return;
    void run(async v => {
      await api('/api/databases', { method: 'POST', body: JSON.stringify({ global: true, action: 'history_clear', source: 'user', conn_id: cid }) });
      await loadHistory(v);
    }, setSqlStatus);
  };

  // 连接切换器浮层与新建入口
  el('db2-switcher-btn').onclick = e => {
    e.stopPropagation();
    const pop = el('db2-conn-pop');
    const willOpen = pop.classList.contains('hidden');
    if (willOpen) {
      pop.classList.remove('hidden');
      el('db2-switcher-btn').setAttribute('aria-expanded', 'true');
      positionConnPop();
      if (el('db2-conn-search')) { el('db2-conn-search').value = ''; el('db2-conn-search').focus(); }
      renderConnections();
    } else {
      closeConnPop();
    }
  };
  window.addEventListener('resize', () => { if (dialog.open) positionConnPop(); });
  el('db2-conn-search').oninput = renderConnections;
  el('db2-conn-pop-add').onclick = () => { closeConnPop(); el('db2-add-conn').click(); };
  dialog.addEventListener('click', e => {
    const pop = el('db2-conn-pop');
    if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target) && !e.target.closest('#db2-switcher-btn')) {
      closeConnPop();
    }
  });
  dialog.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !el('db2-conn-pop').classList.contains('hidden')) {
      e.preventDefault(); e.stopPropagation(); closeConnPop();
    }
  }, true);

  // 表筛选（全部 / 常用）与搜索
  el('db2-tf-all').onclick = () => {
    tableFilterMode = 'all';
    el('db2-tf-all').classList.add('active'); el('db2-tf-fav').classList.remove('active');
    renderTableRows();
  };
  el('db2-tf-fav').onclick = () => {
    tableFilterMode = 'fav';
    el('db2-tf-fav').classList.add('active'); el('db2-tf-all').classList.remove('active');
    renderTableRows();
  };
  el('db2-refresh-tables').onclick = () => { tablePage = 0; void run(loadCatalog); };
  el('db-search').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { search = el('db-search').value; tablePage = 0; void run(loadCatalog); }, 220);
  };
  el('db-table-prev').onclick = () => { if (tablePage) { tablePage--; void run(loadCatalog); } };
  el('db-table-next').onclick = () => { if (hasTables) { tablePage++; void run(v => loadCatalog(v, true)); } };
  el('db2-where-run').onclick = () => { rowPage = 0; void run(viewData); };
  const isImeComposing = e => !!(e.isComposing || e.keyCode === 229);
  el('db2-where').addEventListener('keydown', e => { if (e.key === 'Enter' && !isImeComposing(e)) { rowPage = 0; void run(viewData); } });
  el('db2-where-reset').onclick = () => { el('db2-where').value = ''; rowPage = 0; void run(viewData); };
  el('db-row-prev').onclick = () => { if (rowPage) { rowPage--; void run(viewData); } };
  el('db-row-next').onclick = () => { if (hasRows) { rowPage++; void run(viewData); } };
  el('db-wrap').onclick = () => {
    const w = el('db-wrap').getAttribute('aria-pressed') !== 'true';
    el('db-wrap').setAttribute('aria-pressed', String(w));
    el('db-result').classList.toggle('db-wrap-values', w);
  };
  el('db-cell-open').onclick = () => { void inspectCell(); el('db-cell-open').blur(); };
  el('db2-copy-ddl').onclick = async () => { if (lastDdl) { await copyText(lastDdl); if (typeof toast === 'function') toast('已复制 DDL'); } };
  el('db2-export-csv').onclick = () => {
    if (!lastGridData?.columns?.length) return;
    const csv = [lastGridData.columns, ...(lastGridData.rows || [])]
      .map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = (selectedTable || 'query') + '.csv';
    a.click();
  };
  el('db2-ask-table').onclick = () => {
    const c = activeConn();
    if (!c || !selectedTable) return;
    sendToAgent(`请帮我分析数据库「${c.name}」中的表 \`${selectedTable}\` 的数据结构与最近记录，指出潜在异常。`);
  };

  // SQL 格式化 & AI 写 SQL
  function formatSqlText(sql) {
    return String(sql || '').trim()
      .replace(/\s+/g, ' ')
      .replace(/\b(SELECT|FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|UNION ALL|UNION|SET|VALUES|INSERT INTO|UPDATE|DELETE FROM)\b/gi, m => '\n' + m.toUpperCase())
      .replace(/\b(AND|OR)\b/gi, m => '\n  ' + m.toUpperCase())
      .replace(/^\n+/, '');
  }
  el('db2-format-sql').onclick = () => {
    const v = el('db-sql').value;
    if (!v.trim()) return;
    el('db-sql').value = formatSqlText(v);
    saveSqlDraft();
  };
  async function generateAiSql() {
    const prompt = el('db2-ai-input').value.trim();
    if (!prompt) { setSqlStatus('请先输入想查询的中文描述', true); el('db2-ai-input').focus(); return; }
    if (!el('db-list').value) { setSqlStatus('请先选择一个数据库连接', true); return; }
    const btn = el('db2-ai-gen');
    btn.disabled = true; btn.textContent = '生成中…';
    setSqlStatus('正在结合表结构生成 SQL…');
    try {
      const msid = typeof currentSession !== 'undefined' ? currentSession : null;
      const data = await request({ action: 'ai_sql', prompt, table: selectedTable || '', model_session_id: msid }, generation);
      el('db-sql').value = data.sql || '';
      lastSqlMeta = { sql: (data.sql || '').trim(), title: prompt };
      saveSqlDraft();
      const label = data.provider ? `${data.provider} / ${data.model || 'AI'}` : (data.model || 'AI');
      setSqlStatus(`✓ 已生成 SQL（${label}），按 ⌘+Enter 执行`);
      db2Notify(`已生成 SQL（${label}）`, 'ok');
      el('db-sql').focus();
    } catch (err) {
      const msg = err.message || 'AI 生成 SQL 失败';
      setSqlStatus(msg, true);
      db2Notify(msg, 'error');
    } finally {
      btn.disabled = false; btn.textContent = '生成 SQL';
    }
  }
  el('db2-ai-gen').onclick = () => void generateAiSql();
  el('db2-ai-input').addEventListener('keydown', e => { if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); void generateAiSql(); } });

  // SQL 执行
  el('db-sql').addEventListener('input', saveSqlDraft);
  el('db-sql').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isImeComposing(e)) { e.preventDefault(); el('db-run').click(); } });
  el('db2-clear-sql').onclick = () => { el('db-sql').value = ''; saveSqlDraft(); el('db-sql').focus(); };
  el('db-run').onclick = async () => {
    if (executing) return;
    const editor = el('db-sql');
    const sql = editor.selectionEnd > editor.selectionStart ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : editor.value;
    if (!sql.trim()) { setSqlStatus('请先输入 SQL', true); return; }
    executing = true; renderTopbar();
    try {
      await run(async v => {
        statusRevision++;
        const trimmed = sql.trim();
        const title = lastSqlMeta.sql && lastSqlMeta.sql === trimmed ? lastSqlMeta.title : '';
        const data = await request({ action: 'execute', sql, title }, v);
        lastSqlData = data;
        connectionStates[el('db-list').value] = data.connected === true;
        renderConnections();
        renderGrid(el('db2-sql-result'), data);
        setSqlStatus(
          data.affected_rows !== null && data.affected_rows !== undefined
            ? `✓ 执行成功 · 影响 ${data.affected_rows} 行 · ${data.elapsed_ms || 0} ms`
            : `✓ 返回 ${data.rows.length} 行 · ${data.columns.length} 列 · ${data.elapsed_ms || 0} ms` + (data.limited ? '（已达 200 行上限）' : '')
        );
        if (data.affected_rows !== null && data.affected_rows !== undefined) await loadCatalog(v);
        await loadHistory(v);
      }, (msg, err) => {
        if (err) { lastSqlData = null; el('db2-sql-result').replaceChildren(); }
        setSqlStatus(msg, err);
      });
    } finally { executing = false; renderTopbar(); void loadHistory(); }
  };
  el('db2-copy-json').onclick = async () => {
    if (!lastSqlData?.columns?.length) return;
    const objs = (lastSqlData.rows || []).map(r => Object.fromEntries(lastSqlData.columns.map((c, i) => [c, r[i]])));
    await copyText(JSON.stringify(objs, null, 2));
    if (typeof toast === 'function') toast('已复制 JSON 结果');
  };
  el('db2-send-res-agent').onclick = () => {
    const c = activeConn();
    const sql = el('db-sql').value.trim();
    if (!c || !sql) return;
    sendToAgent(`请帮我分析在数据库「${c.name}」上执行这条 SQL 的结果并给出建议：\n\`\`\`sql\n${sql}\n\`\`\``);
  };
  el('db2-audit-filter').onchange = renderAudit;
  el('db2-audit-refresh').onclick = () => void loadAudit();

  setInterval(() => { if (!document.hidden && dialog.open) void refreshStatuses(); }, 12000);
})();
