(function () {
  "use strict";

  const STORAGE_KEY = "wedding_plan_20270509_v3";
  const CLOUD_KEY = "wedding_plan_cloud_cfg_v2";
  const GIST_FILE = "wedding.enc.json";
  const UNDO_MAX = 30;

  const TASK_STATUSES = ["待开始", "进行中", "已完成", "待确认"];
  const BUDGET_STATUSES = ["已预订", "已确认", "暂估", "待定酒款", "待订", "变量", "预留", "已完成", "待定", "不适用"];
  const CHECK_STATUSES = ["待采购", "已下单", "已完成", "待确认"];
  const OWNERS = ["新人共同", "新娘", "新郎", "策划/四大", "双方父母"];
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

  const DEFAULTS = window.WEDDING_DEFAULT_DATA;

  // ---------- Utilities ----------
  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fmtMoney(n) {
    const num = Number(n) || 0;
    return num === 0 ? "0" : num.toLocaleString("zh-CN");
  }

  function fmtRange(low, high) {
    return low === high ? `¥${fmtMoney(low)}` : `¥${fmtMoney(low)} – ¥${fmtMoney(high)}`;
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function parseYMD(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }

  function daysUntil(s) {
    const d = parseYMD(s);
    if (!d) return null;
    const n = new Date();
    const today = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    return Math.round((d - today) / 86400000);
  }

  function fmtYMD(s) {
    const d = parseYMD(s);
    if (!d) return "";
    const y = d.getFullYear() !== new Date().getFullYear() ? `${String(d.getFullYear()).slice(2)}年` : "";
    return `${y}${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`;
  }

  function dueInfo(t) {
    if (!t.due) return null;
    const n = daysUntil(t.due);
    let cls = "";
    let rel = "";
    if (t.status === "已完成") cls = "done";
    else if (n < 0) { cls = "over"; rel = `已逾期${-n}天`; }
    else if (n === 0) { cls = "soon"; rel = "今天"; }
    else if (n <= 14) { cls = "soon"; rel = `还剩${n}天`; }
    else rel = `${n}天后`;
    return { label: fmtYMD(t.due), rel, cls };
  }

  function dueChip(t) {
    const info = dueInfo(t);
    if (!info) return "";
    return `<span class="due-chip ${info.cls}">📅 ${esc(info.label)}${info.rel ? " · " + info.rel : ""}</span>`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
  }

  function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromBase64Url(b64url) {
    let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  }

  // ---------- State ----------
  function ensureShape(s) {
    const d = DEFAULTS;
    s.meta = Object.assign({}, d.meta, s.meta || {});
    if (!Array.isArray(s.meta.chips)) s.meta.chips = [];
    ["alerts", "stages", "checklist", "runOfShow", "coupleNotes", "quickInfo"].forEach((k) => {
      if (!Array.isArray(s[k])) s[k] = clone(d[k] || []);
    });
    s.budget = s.budget || {};
    if (!Array.isArray(s.budget.mainItems)) s.budget.mainItems = clone(d.budget.mainItems);
    if (!Array.isArray(s.budget.hometownItems)) s.budget.hometownItems = clone(d.budget.hometownItems);
    if (!Array.isArray(s.budget.notes)) s.budget.notes = clone(d.budget.notes || []);
    if (typeof s.budget.buffer !== "number") s.budget.buffer = Number(d.budget.buffer) || 0;
    return s;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.stages && parsed.budget) return ensureShape(parsed);
      }
    } catch (e) {
      console.warn("Failed to parse saved state", e);
    }
    return ensureShape(clone(DEFAULTS));
  }

  let state = loadState();
  let cloudCfg = loadCloudCfg();
  let cloudStatus = { state: cloudCfg.token && cloudCfg.gistId ? "idle" : "off", at: null };
  let dirty = false;
  let localRev = 0;
  let cloudPushTimer = null;
  let undoStack = [];
  const ui = {
    view: "overview",
    taskStatus: "ALL",
    taskOwner: "ALL",
    taskSearch: "",
    collapsed: new Set(),
    checkFilter: "ALL"
  };

  function persist(touch) {
    if (touch) {
      state.meta.updatedAt = Date.now();
      state.meta.lastUpdated = todayStr();
      localRev++;
      dirty = true;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    updateSyncIndicators();
    if (touch) scheduleCloudPush();
  }

  // 所有修改都走这里：自动存档、可撤销、重绘
  function mutate(fn, msg) {
    const snap = JSON.stringify(state);
    fn();
    undoStack.push(snap);
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    persist(true);
    renderAll();
    updateUndoBtn();
    if (msg) showToast(msg);
  }

  function undo() {
    if (!undoStack.length) return;
    state = ensureShape(JSON.parse(undoStack.pop()));
    persist(true);
    renderAll();
    updateUndoBtn();
    showToast("已撤销上一步");
  }

  function updateUndoBtn() {
    $("undoBtn").hidden = undoStack.length === 0;
  }

  // ---------- Cloud (encrypted GitHub Gist) ----------
  function loadCloudCfg() {
    try {
      const raw = localStorage.getItem(CLOUD_KEY);
      return raw ? JSON.parse(raw) : { token: "", gistId: "" };
    } catch {
      return { token: "", gistId: "" };
    }
  }

  function saveCloudCfg() {
    localStorage.setItem(CLOUD_KEY, JSON.stringify(cloudCfg));
    updateSyncIndicators();
  }

  const cloudOn = () => Boolean(cloudCfg.token && cloudCfg.gistId);

  function setCloud(stateName) {
    cloudStatus = { state: stateName, at: stateName === "ok" ? new Date() : cloudStatus.at };
    updateSyncIndicators();
  }

  function updateSyncIndicators() {
    const dot = $("syncDot");
    const badge = $("cloudStatusBadge");
    const label = $("syncBtnLabel");
    if (!dot) return;
    const on = cloudOn();
    dot.classList.toggle("dirty", on ? cloudStatus.state === "busy" || cloudStatus.state === "err" || dirty : dirty);
    label.textContent = on ? "云同步" : "设置同步";
    if (!on) {
      badge.textContent = dirty ? "仅保存在本机 · 点右上角设置同步" : "仅保存在本机";
    } else if (cloudStatus.state === "busy") {
      badge.textContent = "☁️ 同步中…";
    } else if (cloudStatus.state === "err") {
      badge.textContent = "☁️ 同步失败，稍后自动重试";
    } else if (dirty) {
      badge.textContent = "☁️ 等待同步…";
    } else {
      const t = cloudStatus.at;
      badge.textContent = t ? `☁️ 已同步 ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}` : "☁️ 云同步已开启";
    }
  }

  const gistHeaders = () => ({
    Authorization: `Bearer ${cloudCfg.token}`,
    Accept: "application/vnd.github+json"
  });

  function scheduleCloudPush() {
    if (!cloudOn()) return;
    clearTimeout(cloudPushTimer);
    cloudPushTimer = setTimeout(() => pushToGist(true), 1500);
  }

  async function pushToGist(silent) {
    if (!cloudCfg.token) return false;
    const startRev = localRev;
    setCloud("busy");
    try {
      const wrap = await window.WEDDING_CRYPTO.encrypt(state);
      const content = JSON.stringify({ v: 1, updatedAt: state.meta.updatedAt || 0, iv: wrap.iv, ct: wrap.ct });
      const create = !cloudCfg.gistId;
      const body = { description: "wedding-sync (encrypted)", files: { [GIST_FILE]: { content } } };
      if (create) body.public = false;
      const res = await fetch(create ? "https://api.github.com/gists" : `https://api.github.com/gists/${encodeURIComponent(cloudCfg.gistId)}`, {
        method: create ? "POST" : "PATCH",
        headers: Object.assign({ "Content-Type": "application/json" }, gistHeaders()),
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (create && data.id) {
        cloudCfg.gistId = data.id;
        saveCloudCfg();
      }
      if (localRev === startRev) dirty = false;
      setCloud("ok");
      if (!silent) showToast("☁️ 已同步到云端");
      return true;
    } catch (err) {
      console.error(err);
      setCloud("err");
      if (!silent) showToast(`云端同步失败：${err.message}`);
      return false;
    }
  }

  function anyModalOpen() {
    return $("editorModal").classList.contains("open");
  }

  async function pullFromGist(opts) {
    const { silent = true, force = false } = opts || {};
    if (!cloudOn()) return false;
    setCloud("busy");
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(cloudCfg.gistId)}`, {
        headers: gistHeaders(),
        cache: "no-store"
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const file = data.files && data.files[GIST_FILE];
      if (!file || !file.content) throw new Error("云端还没有数据");
      const wrap = JSON.parse(file.content);
      const remote = await window.WEDDING_CRYPTO.decrypt(wrap);
      const ru = (remote.meta && remote.meta.updatedAt) || 0;
      const lu = state.meta.updatedAt || 0;
      if (force || ru > lu) {
        if (!force && anyModalOpen()) { setCloud("ok"); return false; }
        undoStack.push(JSON.stringify(state));
        if (undoStack.length > UNDO_MAX) undoStack.shift();
        state = ensureShape(remote);
        dirty = false;
        persist(false);
        renderAll();
        updateUndoBtn();
        setCloud("ok");
        showToast(force ? "☁️ 已接入云同步，并载入最新数据" : "☁️ 已同步对方的最新修改");
        return true;
      }
      if (lu > ru) {
        dirty = true;
        await pushToGist(true);
        return false;
      }
      setCloud("ok");
      return false;
    } catch (err) {
      console.error(err);
      setCloud("err");
      if (!silent) showToast(`拉取失败：${err.message}`);
      return false;
    }
  }

  // ---------- Computed ----------
  function computeBudgetTotals() {
    const sum = (list, k) => list.reduce((s, b) => s + (Number(b[k]) || 0), 0);
    const mainLow = sum(state.budget.mainItems, "low");
    const mainHigh = sum(state.budget.mainItems, "high");
    const mainPaid = sum(state.budget.mainItems, "paid");
    const buffer = Number(state.budget.buffer) || 0;
    const homeLow = sum(state.budget.hometownItems, "low");
    const homeHigh = sum(state.budget.hometownItems, "high");
    const homePaid = sum(state.budget.hometownItems, "paid");
    return {
      mainLow, mainHigh, mainPaid, buffer,
      lawnLow: mainLow + buffer, lawnHigh: mainHigh + buffer,
      homeLow, homeHigh, homePaid,
      grandLow: mainLow + buffer + homeLow, grandHigh: mainHigh + buffer + homeHigh,
      totalPaid: mainPaid + homePaid
    };
  }

  function allTasks() {
    return state.stages.flatMap((s) => s.items.map((it) => Object.assign({ stageName: s.name }, it)));
  }

  function computeTaskStats() {
    const all = allTasks();
    const done = all.filter((i) => i.status === "已完成").length;
    return { total: all.length, done, active: all.filter((i) => i.status === "进行中").length, pct: all.length ? Math.round((done / all.length) * 100) : 0 };
  }

  function computeCheckStats() {
    const total = state.checklist.length;
    const done = state.checklist.filter((c) => c.status === "已完成").length;
    return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function weddingDays() {
    const t = new Date(state.meta.weddingDate).getTime();
    return Number.isFinite(t) ? Math.max(0, Math.floor((t - Date.now()) / 86400000)) : 0;
  }

  function updateCountdown() {
    const target = new Date(state.meta.weddingDate).getTime();
    const diff = Number.isFinite(target) ? Math.max(0, target - Date.now()) : 0;
    $("cdDays").textContent = String(Math.floor(diff / 86400000));
    $("cdHours").textContent = String(Math.floor((diff % 86400000) / 3600000)).padStart(2, "0");
    $("cdMins").textContent = String(Math.floor((diff % 3600000) / 60000)).padStart(2, "0");
    $("cdSecs").textContent = String(Math.floor((diff % 60000) / 1000)).padStart(2, "0");
  }

  const statusPill = (status, attr) => `<button class="status-pill st-${esc(status)}" type="button" ${attr}>${esc(status)}</button>`;
  const editBtn = (attr, title) => `<button class="btn btn-ghost" type="button" ${attr} title="${title || "编辑"}">✎</button>`;

  // ---------- Render: Header ----------
  function renderHeader() {
    const m = state.meta;
    $("brandTitle").textContent = m.brandTitle || "我们的婚礼";
    $("brandSub").textContent = m.brandSub || "";
    $("heroTitle").textContent = m.heroTitle || "";
    const d = parseYMD(m.weddingDate);
    $("heroEyebrow").textContent = d
      ? `💍 ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · 星期${WEEK[d.getDay()]}${m.dayTag ? " · " + m.dayTag : ""}`
      : "💍 请设置婚期";
    $("heroChips").innerHTML = (m.chips || []).map((c) => `<span class="hero-chip">${esc(c)}</span>`).join("");
  }

  // ---------- Render: Overview ----------
  function renderOverview() {
    const ts = computeTaskStats();
    const cs = computeCheckStats();
    const bt = computeBudgetTotals();

    $("overviewKpis").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-top"><span>筹备进度</span><strong class="tabular">${ts.pct}%</strong></div>
        <div class="kpi-val tabular">${ts.done} / ${ts.total} 项</div>
        <div class="progress-track"><div class="progress-fill" style="width:${ts.pct}%"></div></div>
        <div class="kpi-sub">当前进行中 ${ts.active} 项</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>草坪婚礼（含机动）</span><span>南京</span></div>
        <div class="kpi-val tabular">${fmtRange(bt.lawnLow, bt.lawnHigh)}</div>
        <div class="kpi-sub">明细 ${fmtRange(bt.mainLow, bt.mainHigh)} + ¥${fmtMoney(bt.buffer)} 机动</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>全案总预算</span><span>含老家酒席</span></div>
        <div class="kpi-val tabular">${fmtRange(bt.grandLow, bt.grandHigh)}</div>
        <div class="kpi-sub">已记录定金/实付 <strong class="tabular">¥${fmtMoney(bt.totalPaid)}</strong></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>物品采购进度</span><strong class="tabular">${cs.pct}%</strong></div>
        <div class="kpi-val tabular">${cs.done} / ${cs.total} 项</div>
        <div class="progress-track"><div class="progress-fill gold" style="width:${cs.pct}%"></div></div>
        <div class="kpi-sub">打勾即记录</div>
      </div>`;

    // 接下来要做的事：未完成里，进行中/待确认/45天内到期/已逾期，按日期排序
    const open = allTasks().filter((t) => t.status !== "已完成");
    const rank = (t) => (t.due ? t.due : "9999-12-31");
    open.sort((a, b) => rank(a).localeCompare(rank(b)));
    const urgent = (t) => {
      if (t.status === "进行中" || t.status === "待确认") return true;
      const n = daysUntil(t.due);
      return n !== null && n <= 45;
    };
    let focus = open.filter(urgent).slice(0, 6);
    if (focus.length < 5) {
      open.forEach((t) => { if (focus.length < 5 && !focus.includes(t)) focus.push(t); });
      focus.sort((a, b) => rank(a).localeCompare(rank(b)));
    }
    $("focusTaskList").innerHTML = focus.length
      ? focus.map((t) => `
        <div class="focus-item">
          <button class="check-circle" type="button" data-toggle-task="${t.id}" title="标为已完成"></button>
          <div class="focus-body">
            <strong>${esc(t.title)}</strong>
            <p>${dueChip(t)} ${esc(t.desc)}</p>
          </div>
          ${statusPill(t.status, `data-cycle-task="${t.id}"`)}
          ${editBtn(`data-edit-task="${t.id}"`)}
        </div>`).join("")
      : `<div style="padding:18px;text-align:center;color:var(--sage-700);">🎉 所有筹备事项都已完成！</div>`;

    $("alertsList").innerHTML = state.alerts.length
      ? state.alerts.map((a) => `
        <div class="alert-item ${esc(a.level)} ${a.done ? "is-done" : ""}">
          <div class="alert-head">
            <strong>[${esc(a.tag)}] ${esc(a.title)}</strong>
            <span style="display:flex;gap:2px;flex-shrink:0;">
              <button class="btn btn-ghost" style="font-size:12px;" type="button" data-toggle-alert="${a.id}">${a.done ? "已确认 ✓" : "知晓"}</button>
              ${editBtn(`data-edit-alert="${a.id}"`)}
            </span>
          </div>
          <p>${esc(a.desc)}</p>
        </div>`).join("")
      : `<p style="font-size:12.5px;color:var(--ink-500);">暂无提醒。</p>`;

    $("quickInfoList").innerHTML = state.quickInfo.length
      ? state.quickInfo.map((q) => `
        <div class="focus-item">
          <span>${esc(q.icon)}</span>
          <div class="focus-body"><strong>${esc(q.title)}</strong><p>${esc(q.text)}</p></div>
          ${editBtn(`data-edit-quick="${q.id}"`)}
        </div>`).join("")
      : `<p style="font-size:12.5px;color:var(--ink-500);">点右上角“新增”添加要随时查看的信息。</p>`;

    $("coupleNotesList").innerHTML = state.coupleNotes.length
      ? state.coupleNotes.map((n) => `
        <div class="note-item ${n.done ? "done" : ""}">
          <button class="check-circle ${n.done ? "checked" : ""}" type="button" data-toggle-note="${n.id}">${n.done ? "✓" : ""}</button>
          <div class="note-text">${esc(n.text)}<span class="note-meta">${esc(n.author)} · ${esc(n.createdAt || "")}</span></div>
          ${editBtn(`data-edit-note="${n.id}"`)}
          <button class="btn btn-ghost" type="button" data-del-note="${n.id}" title="删除">&times;</button>
        </div>`).join("")
      : `<p style="font-size:12.5px;color:var(--ink-500);padding:8px 0;">暂无备忘，在上方记下想法吧～</p>`;
  }

  // ---------- Render: Timeline ----------
  function renderOwnerFilter() {
    const owners = Array.from(new Set(OWNERS.concat(allTasks().map((t) => t.owner).filter(Boolean))));
    const sel = $("ownerFilter");
    sel.innerHTML = `<option value="ALL">全部负责人</option>` + owners.map((o) => `<option value="${esc(o)}" ${ui.taskOwner === o ? "selected" : ""}>${esc(o)}</option>`).join("");
  }

  function renderTimeline() {
    const q = ui.taskSearch.trim().toLowerCase();
    const filtering = ui.taskStatus !== "ALL" || ui.taskOwner !== "ALL" || q;
    const html = state.stages.map((st) => {
      const sorted = st.items.slice().sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
      const filtered = sorted.filter((it) => {
        if (ui.taskStatus !== "ALL" && it.status !== ui.taskStatus) return false;
        if (ui.taskOwner !== "ALL" && it.owner !== ui.taskOwner) return false;
        if (q && !`${it.title} ${it.desc} ${it.note} ${it.category} ${it.owner}`.toLowerCase().includes(q)) return false;
        return true;
      });
      if (!filtered.length && filtering) return "";
      const done = st.items.filter((i) => i.status === "已完成").length;
      const collapsed = ui.collapsed.has(st.id);
      return `
        <div class="stage-card ${collapsed ? "collapsed" : ""}">
          <div class="stage-header" role="button" tabindex="0" data-toggle-stage="${st.id}">
            <div class="stage-header-left">
              <span class="stage-dot ${esc(st.accent || "")}"></span>
              <div>
                <div class="stage-title">${esc(st.name)}</div>
                <div class="stage-period">${esc(st.period)}</div>
              </div>
            </div>
            <div class="stage-right">
              <span class="badge-soft tabular">${done}/${st.items.length} 完成</span>
              ${editBtn(`data-edit-stage="${st.id}"`, "编辑/排序此阶段")}
              <span style="color:var(--ink-500);font-size:12px;">${collapsed ? "展开 ▾" : "收起 ▴"}</span>
            </div>
          </div>
          <div class="stage-items">
            ${filtered.map((it) => `
              <div class="task-row ${it.status === "已完成" ? "is-done" : ""}">
                <button class="check-circle ${it.status === "已完成" ? "checked" : ""}" type="button" data-toggle-task="${it.id}" title="切换完成状态">${it.status === "已完成" ? "✓" : ""}</button>
                <div class="task-main">
                  <div class="task-title-line">
                    <span class="task-title">${esc(it.title)}</span>
                    <span class="cat-tag">${esc(it.category)}</span>
                    <span class="owner-tag">👤 ${esc(it.owner)}</span>
                    ${dueChip(it)}
                  </div>
                  <div class="task-desc">${esc(it.desc)}</div>
                  ${it.note ? `<div class="task-note">💡 ${esc(it.note)}</div>` : ""}
                </div>
                <div class="task-controls">
                  ${statusPill(it.status, `data-cycle-task="${it.id}" title="点击切换状态"`)}
                  ${editBtn(`data-edit-task="${it.id}"`, "编辑事项")}
                </div>
              </div>`).join("")}
            ${!st.items.length ? `<p style="padding:10px;font-size:12.5px;color:var(--ink-500);">这个阶段还没有事项，点上方“+ 新增事项”添加。</p>` : ""}
          </div>
        </div>`;
    }).join("");
    $("timelineContainer").innerHTML = html || `<div class="card" style="text-align:center;color:var(--ink-500);">没有匹配的事项，试试清空筛选条件。</div>`;
  }

  // ---------- Render: Budget ----------
  function budgetRow(b, grp) {
    const num = (field) => `<input class="inline-num ${field === "paid" ? "paid-input" : ""}" type="number" min="0" step="100" value="${Number(b[field]) || 0}" data-b-grp="${grp}" data-b-id="${b.id}" data-b-field="${field}" aria-label="${esc(b.name)}" />`;
    return `
      <tr>
        <td><span class="cat-tag">${esc(b.category)}</span></td>
        <td><strong>${esc(b.name)}</strong></td>
        <td class="detail-cell">${esc(b.detail)}</td>
        <td class="num">${num("low")}</td>
        <td class="num">${num("high")}</td>
        <td class="num">${num("paid")}</td>
        <td style="text-align:center;">${statusPill(b.status, `data-cycle-budget="${grp}:${b.id}"`)}</td>
        <td>${editBtn(`data-edit-budget="${grp}:${b.id}"`)}</td>
      </tr>`;
  }

  function renderBudget() {
    const bt = computeBudgetTotals();
    const remainLow = Math.max(0, bt.grandLow - bt.totalPaid);
    const remainHigh = Math.max(0, bt.grandHigh - bt.totalPaid);

    $("budgetSummaryStrip").innerHTML = `
      <div class="bs-box highlight">
        <div class="label">全案总预算（草坪 + 老家酒席 + 机动）</div>
        <div class="val tabular">${fmtRange(bt.grandLow, bt.grandHigh)}</div>
        <div class="hint">随下方明细实时重算</div>
      </div>
      <div class="bs-box">
        <div class="label">草坪婚礼合计（含机动）</div>
        <div class="val tabular">${fmtRange(bt.lawnLow, bt.lawnHigh)}</div>
        <div class="hint">明细 ${fmtRange(bt.mainLow, bt.mainHigh)} + ¥${fmtMoney(bt.buffer)} 机动</div>
      </div>
      <div class="bs-box">
        <div class="label">已付定金 / 实际已花</div>
        <div class="val tabular" style="color:var(--sage-700);">¥${fmtMoney(bt.totalPaid)}</div>
        <div class="hint">在“已付/定金”列填数字</div>
      </div>
      <div class="bs-box">
        <div class="label">预计剩余待付</div>
        <div class="val tabular">${fmtRange(remainLow, remainHigh)}</div>
        <div class="hint">老家酒席礼金收入未计入</div>
      </div>`;

    const catTotals = {};
    state.budget.mainItems.forEach((b) => {
      const v = Number(b.high) || 0;
      if (v > 0) catTotals[b.category] = (catTotals[b.category] || 0) + v;
    });
    if (bt.buffer > 0) catTotals["机动预留"] = bt.buffer;
    const cats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
    const maxVal = cats.length ? cats[0][1] : 1;
    $("budgetChartBars").innerHTML = cats.map(([cat, val]) => {
      const pct = bt.lawnHigh ? Math.round((val / bt.lawnHigh) * 100) : 0;
      return `
        <div class="bar-row">
          <div class="bar-label">${esc(cat)}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(4, Math.round((val / maxVal) * 100))}%"></div></div>
          <div class="bar-val tabular">¥${fmtMoney(val)} <span style="color:var(--ink-500);font-weight:400;">(${pct}%)</span></div>
        </div>`;
    }).join("");

    $("budgetMainBody").innerHTML = `
      ${state.budget.mainItems.map((b) => budgetRow(b, "main")).join("")}
      <tr class="subtotal-row">
        <td colspan="3">明细小计</td>
        <td class="num tabular">¥${fmtMoney(bt.mainLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainPaid)}</td>
        <td colspan="2"></td>
      </tr>
      <tr>
        <td><span class="cat-tag">机动</span></td>
        <td><strong>预留预算（机动）</strong></td>
        <td class="detail-cell">覆盖备用桌、服装、花艺增项、加片等突发项</td>
        <td class="num"><input class="inline-num" type="number" min="0" step="500" value="${bt.buffer}" id="bufferInput" aria-label="机动预算" /></td>
        <td class="num tabular">¥${fmtMoney(bt.buffer)}</td>
        <td class="num tabular">-</td>
        <td colspan="2" style="text-align:center;"><span class="status-pill st-预留">机动预留</span></td>
      </tr>
      <tr class="subtotal-row">
        <td colspan="3">草坪婚礼合计（含机动）</td>
        <td class="num tabular">¥${fmtMoney(bt.lawnLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.lawnHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainPaid)}</td>
        <td colspan="2"></td>
      </tr>`;

    $("budgetHomeBody").innerHTML = `
      ${state.budget.hometownItems.map((b) => budgetRow(b, "home")).join("")}
      <tr class="subtotal-row">
        <td colspan="3">老家酒席小计</td>
        <td class="num tabular">¥${fmtMoney(bt.homeLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.homeHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.homePaid)}</td>
        <td colspan="2"></td>
      </tr>
      <tr class="total-row">
        <td colspan="3">💍 全案总预算</td>
        <td class="num tabular">¥${fmtMoney(bt.grandLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.grandHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.totalPaid)}</td>
        <td colspan="2"></td>
      </tr>`;

    $("budgetNotes").innerHTML = state.budget.notes.map((t) => `<p>• ${esc(t)}</p>`).join("");
  }

  // ---------- Render: Checklist ----------
  function renderChecklist() {
    const groups = {};
    state.checklist.forEach((c) => {
      if (ui.checkFilter === "PENDING" && c.status === "已完成") return;
      if (ui.checkFilter === "已完成" && c.status !== "已完成") return;
      (groups[c.category] = groups[c.category] || []).push(c);
    });
    const entries = Object.entries(groups);
    $("checklistGrid").innerHTML = entries.length
      ? entries.map(([cat, list]) => {
        const all = state.checklist.filter((x) => x.category === cat);
        const done = all.filter((x) => x.status === "已完成").length;
        return `
          <div class="chk-group">
            <div class="card-title-row"><h3>${esc(cat)}</h3><span class="badge-soft tabular">${done}/${all.length} 已备齐</span></div>
            ${list.map((c) => `
              <div class="chk-row ${c.status === "已完成" ? "is-done" : ""}">
                <button class="check-circle ${c.status === "已完成" ? "checked" : ""}" type="button" data-toggle-check="${c.id}">${c.status === "已完成" ? "✓" : ""}</button>
                <div class="chk-body">
                  <div class="chk-top">
                    <span class="chk-name">${esc(c.name)}</span>
                    <span class="chk-qty">${esc(c.qty)}</span>
                    ${c.when ? `<span class="chk-when">${esc(c.when)}</span>` : ""}
                  </div>
                  ${c.note ? `<div class="chk-note">${esc(c.note)}</div>` : ""}
                </div>
                ${statusPill(c.status, `data-cycle-check="${c.id}"`)}
                ${editBtn(`data-edit-check="${c.id}"`)}
              </div>`).join("")}
          </div>`;
      }).join("")
      : `<div class="card" style="grid-column:1/-1;text-align:center;color:var(--ink-500);">当前筛选下没有物品。</div>`;
  }

  // ---------- Render: Schedule ----------
  function renderSchedule() {
    const days = [];
    const map = {};
    state.runOfShow.forEach((r) => {
      if (!map[r.day]) { map[r.day] = []; days.push(r.day); }
      map[r.day].push(r);
    });
    $("scheduleContainer").innerHTML = days.length
      ? days.map((day) => {
        const items = map[day].slice().sort((a, b) => String(a.time).localeCompare(String(b.time)));
        return `
          <div class="schedule-day-title"><span>🌿</span><span>${esc(day)}</span></div>
          <div class="timeline-track">
            ${items.map((r) => `
              <div class="ros-item">
                <div class="ros-top">
                  <span class="ros-time tabular">${esc(r.time)}</span>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <span class="ros-owner">👤 ${esc(r.owner)}</span>
                    ${editBtn(`data-edit-ros="${r.id}"`, "编辑此环节")}
                  </div>
                </div>
                <div class="ros-title">${esc(r.title)}</div>
                <div class="ros-desc">${esc(r.desc)}</div>
              </div>`).join("")}
          </div>`;
      }).join("")
      : `<div class="card" style="text-align:center;color:var(--ink-500);">还没有流程，点右上角“+ 新增环节”。</div>`;
  }

  function renderAll() {
    renderHeader();
    renderOverview();
    renderOwnerFilter();
    renderTimeline();
    renderBudget();
    renderChecklist();
    renderSchedule();
    updateSyncIndicators();
    updateCountdown();
  }

  // ---------- Navigation / Modals ----------
  function switchView(name) {
    ui.view = name;
    document.querySelectorAll(".view-section").forEach((s) => s.classList.toggle("active", s.id === `view-${name}`));
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const openModal = (id) => $(id).classList.add("open");
  const closeModal = (id) => $(id).classList.remove("open");

  // ---------- Generic form dialog ----------
  function openForm(cfg) {
    $("editorModalTitle").textContent = cfg.title;
    const form = $("editorForm");
    const lists = [];
    const fieldsHtml = cfg.fields.map((f) => {
      const id = `f_${f.name}`;
      const val = f.value == null ? "" : f.value;
      let ctl;
      if (f.type === "textarea") {
        ctl = `<textarea id="${id}" name="${f.name}" class="input" rows="${f.rows || 3}" ${f.required ? "required" : ""}>${esc(val)}</textarea>`;
      } else if (f.type === "select") {
        ctl = `<select id="${id}" name="${f.name}" class="select">${f.options.map((o) => {
          const [v, l] = Array.isArray(o) ? o : [o, o];
          return `<option value="${esc(v)}" ${String(v) === String(val) ? "selected" : ""}>${esc(l)}</option>`;
        }).join("")}</select>`;
      } else {
        const t = f.type || "text";
        let extra = "";
        if (t === "number") extra += ' min="0" step="any" inputmode="decimal"';
        if (f.list) {
          lists.push(`<datalist id="dl_${f.name}">${f.list.map((o) => `<option value="${esc(o)}"></option>`).join("")}</datalist>`);
          extra += ` list="dl_${f.name}"`;
        }
        ctl = `<input id="${id}" name="${f.name}" type="${t}" class="input" value="${esc(val)}" ${f.required ? "required" : ""} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ""} ${extra} />`;
      }
      return `<div class="field ${f.half ? "" : "full"}"><label for="${id}">${esc(f.label)}</label>${ctl}</div>`;
    }).join("");

    const extras = (cfg.extra || []).map((x, i) => `<button type="button" class="btn btn-soft" data-extra="${i}">${esc(x.label)}</button>`).join("");
    form.innerHTML = `${fieldsHtml}${lists.join("")}
      <div class="form-actions">
        <div class="left">
          ${cfg.onDelete ? `<button type="button" class="btn btn-ghost" id="formDeleteBtn">🗑 删除</button>` : ""}
          ${extras}
        </div>
        <div class="right">
          <button type="button" class="btn btn-soft" data-close-modal="editorModal">取消</button>
          <button type="submit" class="btn btn-primary">保存</button>
        </div>
      </div>`;

    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const v = {};
      cfg.fields.forEach((f) => { v[f.name] = String(fd.get(f.name) == null ? "" : fd.get(f.name)).trim(); });
      if (cfg.onSubmit(v) === false) return;
      closeModal("editorModal");
    };
    const del = $("formDeleteBtn");
    if (del) {
      del.onclick = () => {
        if (!window.confirm("确定删除吗？（删除后可点右上角“撤销”找回）")) return;
        cfg.onDelete();
        closeModal("editorModal");
      };
    }
    (cfg.extra || []).forEach((x, i) => {
      const b = form.querySelector(`[data-extra="${i}"]`);
      if (b) b.onclick = () => { x.fn(); closeModal("editorModal"); };
    });
    openModal("editorModal");
  }

  const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));

  // ---------- Editors ----------
  function openMetaEditor() {
    const m = state.meta;
    openForm({
      title: "修改婚期 / 标题 / 标签",
      fields: [
        { name: "weddingDate", label: "婚礼日期与仪式开始时间（倒计时按此计算）", type: "datetime-local", value: (m.weddingDate || "").slice(0, 16), required: true },
        { name: "dayTag", label: "日期标签（如 母亲节，可留空）", value: m.dayTag || "", half: true },
        { name: "brandTitle", label: "顶部标题", value: m.brandTitle || "", half: true },
        { name: "brandSub", label: "顶部副标题", value: m.brandSub || "" },
        { name: "heroTitle", label: "首页大标题", value: m.heroTitle || "" },
        { name: "chips", label: "首页小标签（每行一个）", type: "textarea", rows: 5, value: (m.chips || []).join("\n") }
      ],
      onSubmit: (v) => {
        mutate(() => {
          if (v.weddingDate) state.meta.weddingDate = `${v.weddingDate}:00+08:00`;
          state.meta.dayTag = v.dayTag;
          state.meta.brandTitle = v.brandTitle;
          state.meta.brandSub = v.brandSub;
          state.meta.heroTitle = v.heroTitle;
          state.meta.chips = v.chips.split("\n").map((s) => s.trim()).filter(Boolean);
        }, "已更新基本信息");
      }
    });
  }

  function findTask(id) {
    for (const st of state.stages) {
      const i = st.items.findIndex((x) => x.id === id);
      if (i >= 0) return { stage: st, index: i, item: st.items[i] };
    }
    return null;
  }

  function openTaskEditor(taskId) {
    if (!state.stages.length) { showToast("请先新增一个阶段"); return; }
    const found = taskId ? findTask(taskId) : null;
    const it = found ? found.item : {};
    const stageId = found ? found.stage.id : state.stages[0].id;
    openForm({
      title: found ? "编辑筹备事项" : "新增筹备事项",
      fields: [
        { name: "title", label: "事项标题", value: it.title || "", required: true },
        { name: "stageId", label: "所属阶段", type: "select", options: state.stages.map((s) => [s.id, s.name]), value: stageId, half: true },
        { name: "due", label: "计划完成日期（可留空）", type: "date", value: it.due || "", half: true },
        { name: "status", label: "状态", type: "select", options: TASK_STATUSES, value: it.status || "待开始", half: true },
        { name: "owner", label: "负责人", value: it.owner || "新人共同", list: uniq(OWNERS.concat(allTasks().map((t) => t.owner))), half: true },
        { name: "category", label: "类别", value: it.category || "其他", list: uniq(allTasks().map((t) => t.category)), half: true },
        { name: "desc", label: "具体说明", type: "textarea", value: it.desc || "" },
        { name: "note", label: "备注提醒", value: it.note || "" }
      ],
      onSubmit: (v) => {
        mutate(() => {
          const target = state.stages.find((s) => s.id === v.stageId) || state.stages[0];
          const patch = { title: v.title, due: v.due, status: v.status, owner: v.owner || "新人共同", category: v.category || "其他", desc: v.desc, note: v.note };
          if (found) {
            Object.assign(found.item, patch);
            if (target.id !== found.stage.id) {
              found.stage.items.splice(found.index, 1);
              target.items.push(found.item);
            }
          } else {
            target.items.push(Object.assign({ id: uid("t") }, patch));
          }
        }, found ? "已更新事项" : "已添加事项");
      },
      onDelete: found ? () => mutate(() => found.stage.items.splice(found.index, 1), "已删除事项") : null
    });
  }

  function openStageEditor(stageId) {
    const idx = stageId ? state.stages.findIndex((s) => s.id === stageId) : -1;
    const st = idx >= 0 ? state.stages[idx] : null;
    const move = (delta) => () => mutate(() => {
      const j = idx + delta;
      if (j < 0 || j >= state.stages.length) return;
      const [x] = state.stages.splice(idx, 1);
      state.stages.splice(j, 0, x);
    }, "已调整阶段顺序");
    openForm({
      title: st ? "编辑阶段" : "新增阶段",
      fields: [
        { name: "name", label: "阶段名称", value: st ? st.name : "", required: true },
        { name: "period", label: "时间/说明（如 2027年3月 · 婚纱照）", value: st ? st.period : "" },
        { name: "accent", label: "颜色", type: "select", options: [["sage", "绿"], ["gold", "金"], ["rose", "粉"]], value: st ? st.accent : "sage", half: true }
      ],
      onSubmit: (v) => {
        mutate(() => {
          if (st) Object.assign(st, { name: v.name, period: v.period, accent: v.accent });
          else state.stages.push({ id: uid("st"), name: v.name, period: v.period, accent: v.accent, items: [] });
        }, st ? "已更新阶段" : "已新增阶段");
      },
      onDelete: st ? () => mutate(() => state.stages.splice(idx, 1), `已删除阶段（含 ${st.items.length} 个事项）`) : null,
      extra: st ? [{ label: "↑ 上移", fn: move(-1) }, { label: "↓ 下移", fn: move(1) }] : []
    });
  }

  function openAlertEditor(id) {
    const a = id ? state.alerts.find((x) => x.id === id) : null;
    openForm({
      title: a ? "编辑提醒" : "新增提醒",
      fields: [
        { name: "tag", label: "标签（如 档期预警）", value: a ? a.tag : "", half: true },
        { name: "level", label: "级别", type: "select", options: [["urgent", "紧急"], ["warn", "注意"], ["info", "提示"]], value: a ? a.level : "warn", half: true },
        { name: "title", label: "标题", value: a ? a.title : "", required: true },
        { name: "desc", label: "说明", type: "textarea", rows: 4, value: a ? a.desc : "" }
      ],
      onSubmit: (v) => mutate(() => {
        if (a) Object.assign(a, { tag: v.tag, level: v.level, title: v.title, desc: v.desc });
        else state.alerts.push({ id: uid("al"), tag: v.tag, level: v.level, title: v.title, desc: v.desc, done: false });
      }, "已保存提醒"),
      onDelete: a ? () => mutate(() => { state.alerts = state.alerts.filter((x) => x.id !== a.id); }, "已删除提醒") : null
    });
  }

  function openQuickEditor(id) {
    const q = id ? state.quickInfo.find((x) => x.id === id) : null;
    openForm({
      title: q ? "编辑速查信息" : "新增速查信息",
      fields: [
        { name: "icon", label: "图标（一个表情）", value: q ? q.icon : "📌", half: true },
        { name: "title", label: "标题", value: q ? q.title : "", required: true, half: true },
        { name: "text", label: "内容", type: "textarea", rows: 3, value: q ? q.text : "" }
      ],
      onSubmit: (v) => mutate(() => {
        if (q) Object.assign(q, { icon: v.icon, title: v.title, text: v.text });
        else state.quickInfo.push({ id: uid("q"), icon: v.icon || "📌", title: v.title, text: v.text });
      }, "已保存"),
      onDelete: q ? () => mutate(() => { state.quickInfo = state.quickInfo.filter((x) => x.id !== q.id); }, "已删除") : null
    });
  }

  function openNoteEditor(id) {
    const n = state.coupleNotes.find((x) => x.id === id);
    if (!n) return;
    openForm({
      title: "编辑备忘",
      fields: [{ name: "text", label: "内容", type: "textarea", rows: 4, value: n.text, required: true }],
      onSubmit: (v) => mutate(() => { n.text = v.text; }, "已更新备忘")
    });
  }

  function findBudget(ref) {
    const [grp, id] = ref.split(":");
    const list = grp === "home" ? state.budget.hometownItems : state.budget.mainItems;
    const index = list.findIndex((x) => x.id === id);
    return index >= 0 ? { grp, list, index, item: list[index] } : null;
  }

  function openBudgetEditor(ref) {
    const found = ref ? findBudget(ref) : null;
    const b = found ? found.item : {};
    const cats = uniq(state.budget.mainItems.concat(state.budget.hometownItems).map((x) => x.category));
    openForm({
      title: found ? "编辑预算项" : "新增预算项",
      fields: [
        { name: "name", label: "项目名称", value: b.name || "", required: true },
        { name: "grp", label: "归属", type: "select", options: [["main", "南京草坪婚礼"], ["home", "两边老家酒席"]], value: found ? found.grp : "main", half: true },
        { name: "category", label: "类别", value: b.category || "其他", list: cats, half: true },
        { name: "low", label: "低值（元）", type: "number", value: b.low == null ? 0 : b.low, half: true },
        { name: "high", label: "高值（元）", type: "number", value: b.high == null ? 0 : b.high, half: true },
        { name: "paid", label: "已付 / 定金（元）", type: "number", value: b.paid == null ? 0 : b.paid, half: true },
        { name: "status", label: "状态", type: "select", options: uniq(BUDGET_STATUSES.concat(b.status)), value: b.status || "暂估", half: true },
        { name: "detail", label: "明细 / 备注", type: "textarea", rows: 2, value: b.detail || "" }
      ],
      onSubmit: (v) => mutate(() => {
        const low = Number(v.low) || 0;
        const patch = { name: v.name, category: v.category || "其他", low, high: Math.max(low, Number(v.high) || 0), paid: Number(v.paid) || 0, status: v.status, detail: v.detail };
        if (found) {
          Object.assign(found.item, patch);
          if (v.grp !== found.grp) {
            found.list.splice(found.index, 1);
            (v.grp === "home" ? state.budget.hometownItems : state.budget.mainItems).push(found.item);
          }
        } else {
          (v.grp === "home" ? state.budget.hometownItems : state.budget.mainItems).push(Object.assign({ id: uid("b") }, patch));
        }
      }, found ? "已更新预算项" : "已新增预算项"),
      onDelete: found ? () => mutate(() => found.list.splice(found.index, 1), "已删除预算项") : null
    });
  }

  function openMealCalc() {
    const item = state.budget.mainItems.find((b) => /餐费/.test(b.name));
    if (!item) { showToast("没找到名称含“餐费”的预算项，先新增一项"); return; }
    openForm({
      title: "桌数 / 餐标测算",
      fields: [
        { name: "price", label: "餐标（元/桌）", type: "number", value: item.price || "", half: true, required: true },
        { name: "tl", label: "桌数（最少）", type: "number", value: item.tablesLow || "", half: true, required: true },
        { name: "th", label: "桌数（最多）", type: "number", value: item.tablesHigh || "", half: true, required: true }
      ],
      onSubmit: (v) => {
        const price = Number(v.price) || 0;
        const tl = Math.max(0, Math.round(Number(v.tl) || 0));
        const th = Math.max(tl, Math.round(Number(v.th) || 0));
        mutate(() => {
          item.price = price; item.tablesLow = tl; item.tablesHigh = th;
          item.low = price * tl; item.high = price * th;
          item.detail = `餐标${fmtMoney(price)}元/桌 × ${tl}${th !== tl ? "–" + th : ""}桌；不含酒水`;
        }, `餐费已按 ${tl}${th !== tl ? "–" + th : ""} 桌重算`);
      }
    });
  }

  function openBudgetNotesEditor() {
    openForm({
      title: "编辑预算备注",
      fields: [{ name: "notes", label: "每行一条", type: "textarea", rows: 6, value: state.budget.notes.join("\n") }],
      onSubmit: (v) => mutate(() => { state.budget.notes = v.notes.split("\n").map((s) => s.trim()).filter(Boolean); }, "已更新备注")
    });
  }

  function openCheckEditor(id) {
    const c = id ? state.checklist.find((x) => x.id === id) : null;
    openForm({
      title: c ? "编辑采购物品" : "新增采购物品",
      fields: [
        { name: "name", label: "物品名称", value: c ? c.name : "", required: true },
        { name: "category", label: "分类", value: c ? c.category : "其他", list: uniq(state.checklist.map((x) => x.category)), half: true },
        { name: "qty", label: "数量", value: c ? c.qty : "1", half: true },
        { name: "when", label: "计划采购时间", value: c ? c.when : "", half: true },
        { name: "status", label: "状态", type: "select", options: uniq(CHECK_STATUSES.concat(c && c.status)), value: c ? c.status : "待采购", half: true },
        { name: "note", label: "备注", type: "textarea", rows: 2, value: c ? c.note : "" }
      ],
      onSubmit: (v) => mutate(() => {
        const patch = { name: v.name, category: v.category || "其他", qty: v.qty, when: v.when, status: v.status, note: v.note };
        if (c) Object.assign(c, patch);
        else state.checklist.push(Object.assign({ id: uid("c") }, patch));
      }, c ? "已更新物品" : "已添加物品"),
      onDelete: c ? () => mutate(() => { state.checklist = state.checklist.filter((x) => x.id !== c.id); }, "已删除物品") : null
    });
  }

  function openRosEditor(id) {
    const r = id ? state.runOfShow.find((x) => x.id === id) : null;
    const days = uniq(state.runOfShow.map((x) => x.day));
    openForm({
      title: r ? "编辑流程环节" : "新增流程环节",
      fields: [
        { name: "title", label: "环节名称", value: r ? r.title : "", required: true },
        { name: "day", label: "日期分组", value: r ? r.day : (days[days.length - 1] || ""), list: days, half: true, required: true },
        { name: "time", label: "时间段（如 08:30 – 09:30）", value: r ? r.time : "", half: true, required: true },
        { name: "owner", label: "负责 / 参与人", value: r ? r.owner : "新人 + 策划总管" },
        { name: "desc", label: "具体安排", type: "textarea", rows: 3, value: r ? r.desc : "" }
      ],
      onSubmit: (v) => mutate(() => {
        const patch = { day: v.day, time: v.time, title: v.title, owner: v.owner, desc: v.desc };
        if (r) Object.assign(r, patch);
        else state.runOfShow.push(Object.assign({ id: uid("r") }, patch));
      }, "已更新流程"),
      onDelete: r ? () => mutate(() => { state.runOfShow = state.runOfShow.filter((x) => x.id !== r.id); }, "已删除环节") : null
    });
  }

  // ---------- Incoming cloud-link ----------
  async function checkIncomingHash() {
    const h = window.location.hash || "";
    if (!h) return;
    const clean = () => history.replaceState(null, "", window.location.pathname + window.location.search);
    if (h.startsWith("#cloud=")) {
      const payload = h.slice(7);
      clean();
      try {
        const cfg = await window.WEDDING_CRYPTO.decrypt(JSON.parse(fromBase64Url(payload)));
        if (!cfg || !cfg.token || !cfg.gistId) throw new Error("bad cfg");
        cloudCfg = { token: cfg.token, gistId: cfg.gistId };
        saveCloudCfg();
        showToast("☁️ 正在接入云同步…");
        await pullFromGist({ silent: false, force: true });
      } catch (e) {
        console.error(e);
        showToast("连接链接无效，请让对方重新复制");
      }
    } else if (h.startsWith("#sync=")) {
      clean();
      showToast("旧版同步链接已停用，请改用“云端实时同步”");
    }
  }

  // ---------- Events ----------
  document.addEventListener("click", (e) => {
    const t = e.target;
    const hit = (sel) => t.closest(sel);
    let el;

    if ((el = hit("[data-view]"))) return switchView(el.dataset.view);
    if ((el = hit("[data-jump]"))) return switchView(el.dataset.jump);
    if ((el = hit("[data-close-modal]"))) return closeModal(el.dataset.closeModal);
    if (t.classList && t.classList.contains("modal-backdrop")) return t.classList.remove("open");

    if ((el = hit("[data-edit-stage]"))) return openStageEditor(el.dataset.editStage);
    if ((el = hit("[data-toggle-stage]"))) {
      const sid = el.dataset.toggleStage;
      if (ui.collapsed.has(sid)) ui.collapsed.delete(sid); else ui.collapsed.add(sid);
      return renderTimeline();
    }

    if ((el = hit("[data-toggle-task]"))) {
      const f = findTask(el.dataset.toggleTask);
      if (f) mutate(() => { f.item.status = f.item.status === "已完成" ? "待开始" : "已完成"; });
      return;
    }
    if ((el = hit("[data-cycle-task]"))) {
      const f = findTask(el.dataset.cycleTask);
      if (f) mutate(() => { f.item.status = TASK_STATUSES[(TASK_STATUSES.indexOf(f.item.status) + 1) % TASK_STATUSES.length]; });
      return;
    }
    if ((el = hit("[data-edit-task]"))) return openTaskEditor(el.dataset.editTask);

    if ((el = hit("[data-toggle-alert]"))) {
      const a = state.alerts.find((x) => x.id === el.dataset.toggleAlert);
      if (a) mutate(() => { a.done = !a.done; });
      return;
    }
    if ((el = hit("[data-edit-alert]"))) return openAlertEditor(el.dataset.editAlert);
    if ((el = hit("[data-edit-quick]"))) return openQuickEditor(el.dataset.editQuick);
    if ((el = hit("[data-toggle-note]"))) {
      const n = state.coupleNotes.find((x) => x.id === el.dataset.toggleNote);
      if (n) mutate(() => { n.done = !n.done; });
      return;
    }
    if ((el = hit("[data-edit-note]"))) return openNoteEditor(el.dataset.editNote);
    if ((el = hit("[data-del-note]"))) {
      mutate(() => { state.coupleNotes = state.coupleNotes.filter((x) => x.id !== el.dataset.delNote); }, "已删除备忘");
      return;
    }

    if ((el = hit("[data-cycle-budget]"))) {
      const f = findBudget(el.dataset.cycleBudget);
      if (f) mutate(() => {
        const i = BUDGET_STATUSES.indexOf(f.item.status);
        f.item.status = BUDGET_STATUSES[(i + 1) % BUDGET_STATUSES.length];
      });
      return;
    }
    if ((el = hit("[data-edit-budget]"))) return openBudgetEditor(el.dataset.editBudget);

    if ((el = hit("[data-toggle-check]"))) {
      const c = state.checklist.find((x) => x.id === el.dataset.toggleCheck);
      if (c) mutate(() => { c.status = c.status === "已完成" ? "待采购" : "已完成"; });
      return;
    }
    if ((el = hit("[data-cycle-check]"))) {
      const c = state.checklist.find((x) => x.id === el.dataset.cycleCheck);
      if (c) mutate(() => { c.status = CHECK_STATUSES[(CHECK_STATUSES.indexOf(c.status) + 1) % CHECK_STATUSES.length]; });
      return;
    }
    if ((el = hit("[data-edit-check]"))) return openCheckEditor(el.dataset.editCheck);
    if ((el = hit("[data-edit-ros]"))) return openRosEditor(el.dataset.editRos);
  });

  // 键盘可操作阶段标题
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches(".stage-header")) {
      e.preventDefault();
      e.target.click();
    }
  });

  // 预算格子内联修改
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.bId) {
      const list = t.dataset.bGrp === "home" ? state.budget.hometownItems : state.budget.mainItems;
      const b = list.find((x) => x.id === t.dataset.bId);
      if (b) {
        mutate(() => {
          b[t.dataset.bField] = Math.max(0, Number(t.value) || 0);
          if (t.dataset.bField === "low" && b.high < b.low) b.high = b.low;
        });
      }
    } else if (t.id === "bufferInput") {
      mutate(() => { state.budget.buffer = Math.max(0, Number(t.value) || 0); });
    }
  });

  $("statusFilterGroup").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-status]");
    if (!btn) return;
    ui.taskStatus = btn.dataset.status;
    document.querySelectorAll("#statusFilterGroup .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderTimeline();
  });
  $("ownerFilter").addEventListener("change", (e) => { ui.taskOwner = e.target.value; renderTimeline(); });
  $("taskSearch").addEventListener("input", (e) => { ui.taskSearch = e.target.value; renderTimeline(); });
  $("checkFilterGroup").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-chk]");
    if (!btn) return;
    ui.checkFilter = btn.dataset.chk;
    document.querySelectorAll("#checkFilterGroup .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderChecklist();
  });

  $("noteForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = $("noteInput");
    const text = inp.value.trim();
    if (!text) return;
    mutate(() => {
      state.coupleNotes.unshift({ id: uid("n"), author: $("noteAuthor").value, text, done: false, createdAt: todayStr() });
    }, "💌 已记入二人备忘录");
    inp.value = "";
  });

  $("editMetaBtn").onclick = openMetaEditor;
  $("addTaskBtn").onclick = () => openTaskEditor(null);
  $("addStageBtn").onclick = () => openStageEditor(null);
  $("addAlertBtn").onclick = () => openAlertEditor(null);
  $("addQuickBtn").onclick = () => openQuickEditor(null);
  $("addBudgetBtn").onclick = () => openBudgetEditor(null);
  $("mealCalcBtn").onclick = openMealCalc;
  $("editNotesBtn").onclick = openBudgetNotesEditor;
  $("addCheckBtn").onclick = () => openCheckEditor(null);
  $("addRosBtn").onclick = () => openRosEditor(null);
  $("printBtn").onclick = () => window.print();
  $("undoBtn").onclick = undo;

  // ---------- Sync modal ----------
  $("openSyncBtn").onclick = () => {
    $("gistToken").value = "";
    $("gistToken").placeholder = cloudCfg.token ? "已保存令牌（重新粘贴可更换）" : "ghp_xxxxxxxxxxxx";
    $("gistId").value = cloudCfg.gistId || "";
    $("cloudFeedback").textContent = cloudOn() ? "✅ 云同步已开启，你们的修改会自动互通。" : "";
    openModal("syncModal");
  };

  $("connectCloudBtn").onclick = async () => {
    const token = $("gistToken").value.trim() || cloudCfg.token;
    const gistId = $("gistId").value.trim();
    const fb = $("cloudFeedback");
    if (!token) { showToast("请先粘贴 GitHub 令牌"); return; }
    cloudCfg = { token, gistId };
    saveCloudCfg();
    fb.textContent = "正在连接…";
    let ok;
    if (gistId) ok = await pullFromGist({ silent: false });
    else ok = await pushToGist(false);
    if (cloudCfg.gistId && cloudStatus.state === "ok") {
      $("gistId").value = cloudCfg.gistId;
      $("gistToken").value = "";
      fb.textContent = "✅ 已连通！现在点“复制给未婚妻的连接链接”发给她。";
    } else {
      fb.textContent = "❌ 连接失败：请确认令牌已勾选 gist 权限，且复制完整。";
    }
    return ok;
  };

  $("syncNowBtn").onclick = async () => {
    if (!cloudOn()) { showToast("还没开启云同步"); return; }
    await pullFromGist({ silent: false });
    if (dirty) await pushToGist(false); else showToast("☁️ 已是最新");
  };

  $("shareCloudLinkBtn").onclick = async () => {
    if (!cloudOn()) { showToast("请先点“连接并上传”"); return; }
    const wrap = await window.WEDDING_CRYPTO.encrypt({ token: cloudCfg.token, gistId: cloudCfg.gistId });
    const url = `${window.location.href.split("#")[0]}#cloud=${toBase64Url(JSON.stringify(wrap))}`;
    try {
      await copyToClipboard(url);
      showToast("🔗 已复制！发给未婚妻，她点开并登录即自动接入");
    } catch {
      window.prompt("复制下方链接发给未婚妻：", url);
    }
  };

  $("disconnectCloudBtn").onclick = () => {
    if (!window.confirm("断开云同步？本机数据会保留，之后不再与对方互通。")) return;
    cloudCfg = { token: "", gistId: "" };
    saveCloudCfg();
    cloudStatus = { state: "off", at: null };
    updateSyncIndicators();
    $("gistId").value = "";
    $("cloudFeedback").textContent = "已断开。";
  };

  $("copySummaryTextBtn").onclick = async () => {
    const ts = computeTaskStats();
    const cs = computeCheckStats();
    const bt = computeBudgetTotals();
    const next = allTasks().filter((t) => t.status !== "已完成" && t.due).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 5)
      .map((t) => `• ${fmtYMD(t.due)}  ${t.title}`).join("\n");
    const text = [
      `💍 ${state.meta.heroTitle || "婚礼"} 进度同步`,
      `⏳ 距婚礼还有 ${weddingDays()} 天`,
      `✅ 筹备完成：${ts.done}/${ts.total} 项（${ts.pct}%）`,
      `📦 采购备齐：${cs.done}/${cs.total} 项`,
      `💰 草坪婚礼：${fmtRange(bt.lawnLow, bt.lawnHigh)}（全案 ${fmtRange(bt.grandLow, bt.grandHigh)}，已付 ¥${fmtMoney(bt.totalPaid)}）`,
      next ? `\n📅 最近要做：\n${next}` : ""
    ].filter(Boolean).join("\n");
    await copyToClipboard(text);
    showToast("💬 已复制进度简报");
  };

  $("exportJsonBtn").onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `婚礼筹备备份_${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast("💾 已导出备份");
  };

  $("importJsonInput").onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed.stages || !parsed.budget) throw new Error("格式不对");
        closeModal("syncModal");
        mutate(() => { state = ensureShape(parsed); }, "✅ 已导入备份");
      } catch {
        showToast("❌ 导入失败：不是有效的备份文件");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  $("resetDataBtn").onclick = () => {
    if (!window.confirm("恢复为出厂内容？你们已做的所有修改都会被覆盖（可点“撤销”找回）。")) return;
    closeModal("syncModal");
    mutate(() => { state = ensureShape(clone(DEFAULTS)); }, "已恢复为出厂内容");
  };

  // ---------- Boot ----------
  renderAll();
  updateUndoBtn();
  setInterval(updateCountdown, 1000);
  checkIncomingHash();
  window.addEventListener("hashchange", checkIncomingHash);
  if (cloudOn()) pullFromGist({ silent: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && cloudOn()) pullFromGist({ silent: true });
  });
  setInterval(() => {
    if (document.visibilityState === "visible" && cloudOn() && !dirty) pullFromGist({ silent: true });
  }, 45000);
  window.addEventListener("online", () => { if (cloudOn() && dirty) scheduleCloudPush(); });
})();
