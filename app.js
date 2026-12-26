(function () {
  "use strict";

  const STORAGE_KEY = "wedding_plan_20270509_v2";
  const CLOUD_KEY = "wedding_plan_cloud_cfg_v1";
  const TASK_STATUS_CYCLE = ["待开始", "进行中", "已完成", "待确认"];
  const BUDGET_STATUS_CYCLE = ["已预订", "已确认", "暂估", "待定酒款", "待订", "变量", "预留", "已完成", "待定", "不适用"];
  const CHECK_STATUS_CYCLE = ["待采购", "已下单", "已完成", "待确认"];

  let state = loadState();
  let cloudCfg = loadCloudCfg();
  let uiState = {
    view: "overview",
    taskStatus: "ALL",
    taskOwner: "ALL",
    taskSearch: "",
    collapsedStages: new Set(),
    checkFilter: "ALL",
    dirtySinceSync: false
  };
  let pendingIncoming = null;
  let cloudPushTimer = null;

  // ---------- Utilities ----------
  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtMoney(n) {
    const num = Number(n) || 0;
    return num === 0 ? "0" : num.toLocaleString("zh-CN");
  }

  function fmtRange(low, high) {
    if (low === high) return `¥${fmtMoney(low)}`;
    return `¥${fmtMoney(low)} – ¥${fmtMoney(high)}`;
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function todayStr() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  // ---------- Storage ----------
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.stages && parsed.budget && parsed.checklist) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn("Failed to parse saved state", e);
    }
    return deepClone(window.WEDDING_DEFAULT_DATA);
  }

  function saveState(markDirty = true) {
    state.meta.lastUpdated = todayStr();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (markDirty) {
      uiState.dirtySinceSync = true;
      updateSyncIndicators();
      scheduleCloudPush();
    }
  }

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

  function updateSyncIndicators() {
    const dot = document.getElementById("syncDot");
    const badge = document.getElementById("cloudStatusBadge");
    if (dot) dot.classList.toggle("dirty", uiState.dirtySinceSync);
    if (badge) {
      if (cloudCfg.token && cloudCfg.gistId) {
        badge.textContent = uiState.dirtySinceSync ? "☁️ 云端同步中..." : "☁️ 云端已同步";
      } else {
        badge.textContent = uiState.dirtySinceSync ? "本地已改 · 点右上角同步" : "本地已自动保存";
      }
    }
  }

  // ---------- UTF-8 Safe Base64URL + Compact Delta Encoding ----------
  function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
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

  function buildCompactDelta(current) {
    const def = window.WEDDING_DEFAULT_DATA;
    const delta = { v: 1, u: current.meta.lastUpdated || todayStr() };

    // 1. Alerts done state
    const alertDiff = {};
    current.alerts.forEach((a) => {
      const d = def.alerts.find((x) => x.id === a.id);
      if (!d || d.done !== a.done) alertDiff[a.id] = a.done ? 1 : 0;
    });
    if (Object.keys(alertDiff).length) delta.al = alertDiff;

    // 2. Tasks diff & custom additions
    const taskMods = {};
    const taskAdds = [];
    const defTaskMap = new Map();
    def.stages.forEach((st) => st.items.forEach((it) => defTaskMap.set(it.id, it)));

    current.stages.forEach((st) => {
      st.items.forEach((it) => {
        const d = defTaskMap.get(it.id);
        if (!d) {
          taskAdds.push({ sid: st.id, ...it });
        } else {
          const patch = {};
          if (it.status !== d.status) patch.s = it.status;
          if (it.title !== d.title) patch.t = it.title;
          if (it.desc !== d.desc) patch.d = it.desc;
          if (it.owner !== d.owner) patch.o = it.owner;
          if (it.note !== d.note) patch.n = it.note;
          if (Object.keys(patch).length) taskMods[it.id] = patch;
        }
      });
    });
    if (Object.keys(taskMods).length) delta.tm = taskMods;
    if (taskAdds.length) delta.ta = taskAdds;

    // 3. Budget diff & custom items
    if (current.budget.buffer !== def.budget.buffer) delta.bf = current.budget.buffer;
    const budgetMods = {};
    const budgetAdds = [];
    const defBudgetMap = new Map();
    def.budget.mainItems.forEach((b) => defBudgetMap.set(b.id, { grp: "main", item: b }));
    def.budget.hometownItems.forEach((b) => defBudgetMap.set(b.id, { grp: "home", item: b }));

    const inspectBudget = (list, grp) => {
      list.forEach((b) => {
        const entry = defBudgetMap.get(b.id);
        if (!entry) {
          budgetAdds.push({ grp, ...b });
        } else {
          const d = entry.item;
          const patch = {};
          if (b.low !== d.low) patch.l = b.low;
          if (b.high !== d.high) patch.h = b.high;
          if (b.paid !== d.paid) patch.p = b.paid;
          if (b.status !== d.status) patch.s = b.status;
          if (b.detail !== d.detail) patch.d = b.detail;
          if (b.name !== d.name) patch.n = b.name;
          if (Object.keys(patch).length) budgetMods[b.id] = patch;
        }
      });
    };
    inspectBudget(current.budget.mainItems, "main");
    inspectBudget(current.budget.hometownItems, "home");
    if (Object.keys(budgetMods).length) delta.bm = budgetMods;
    if (budgetAdds.length) delta.ba = budgetAdds;

    // 4. Checklist diff & adds
    const chkMods = {};
    const chkAdds = [];
    const defChkMap = new Map(def.checklist.map((c) => [c.id, c]));
    current.checklist.forEach((c) => {
      const d = defChkMap.get(c.id);
      if (!d) {
        chkAdds.push(c);
      } else {
        const patch = {};
        if (c.status !== d.status) patch.s = c.status;
        if (c.qty !== d.qty) patch.q = c.qty;
        if (c.note !== d.note) patch.n = c.note;
        if (Object.keys(patch).length) chkMods[c.id] = patch;
      }
    });
    if (Object.keys(chkMods).length) delta.cm = chkMods;
    if (chkAdds.length) delta.ca = chkAdds;

    // 5. Couple notes (always small, include if changed)
    if (JSON.stringify(current.coupleNotes) !== JSON.stringify(def.coupleNotes)) {
      delta.cn = current.coupleNotes;
    }

    // 6. Run of show (include if changed)
    if (JSON.stringify(current.runOfShow) !== JSON.stringify(def.runOfShow)) {
      delta.rs = current.runOfShow;
    }

    return delta;
  }

  function applyCompactDelta(delta) {
    const next = deepClone(window.WEDDING_DEFAULT_DATA);
    if (delta.u) next.meta.lastUpdated = delta.u;

    if (delta.al) {
      next.alerts.forEach((a) => {
        if (delta.al[a.id] !== undefined) a.done = Boolean(delta.al[a.id]);
      });
    }

    if (delta.tm) {
      next.stages.forEach((st) => {
        st.items.forEach((it) => {
          const p = delta.tm[it.id];
          if (p) {
            if (p.s !== undefined) it.status = p.s;
            if (p.t !== undefined) it.title = p.t;
            if (p.d !== undefined) it.desc = p.d;
            if (p.o !== undefined) it.owner = p.o;
            if (p.n !== undefined) it.note = p.n;
          }
        });
      });
    }
    if (Array.isArray(delta.ta)) {
      delta.ta.forEach((added) => {
        const st = next.stages.find((x) => x.id === added.sid) || next.stages[1];
        const { sid, ...item } = added;
        st.items.push(item);
      });
    }

    if (delta.bf !== undefined) next.budget.buffer = Number(delta.bf) || 0;
    if (delta.bm) {
      const patchList = (list) => {
        list.forEach((b) => {
          const p = delta.bm[b.id];
          if (p) {
            if (p.l !== undefined) b.low = Number(p.l) || 0;
            if (p.h !== undefined) b.high = Number(p.h) || 0;
            if (p.p !== undefined) b.paid = Number(p.p) || 0;
            if (p.s !== undefined) b.status = p.s;
            if (p.d !== undefined) b.detail = p.d;
            if (p.n !== undefined) b.name = p.n;
          }
        });
      };
      patchList(next.budget.mainItems);
      patchList(next.budget.hometownItems);
    }
    if (Array.isArray(delta.ba)) {
      delta.ba.forEach((added) => {
        const { grp, ...item } = added;
        if (grp === "home") next.budget.hometownItems.push(item);
        else next.budget.mainItems.push(item);
      });
    }

    if (delta.cm) {
      next.checklist.forEach((c) => {
        const p = delta.cm[c.id];
        if (p) {
          if (p.s !== undefined) c.status = p.s;
          if (p.q !== undefined) c.qty = p.q;
          if (p.n !== undefined) c.note = p.n;
        }
      });
    }
    if (Array.isArray(delta.ca)) {
      next.checklist.push(...delta.ca);
    }

    if (Array.isArray(delta.cn)) next.coupleNotes = delta.cn;
    if (Array.isArray(delta.rs)) next.runOfShow = delta.rs;

    return next;
  }

  function summarizeDelta(delta) {
    const parts = [];
    const tCount = Object.keys(delta.tm || {}).length + (delta.ta ? delta.ta.length : 0);
    const bCount = Object.keys(delta.bm || {}).length + (delta.ba ? delta.ba.length : 0);
    const cCount = Object.keys(delta.cm || {}).length + (delta.ca ? delta.ca.length : 0);
    if (tCount) parts.push(`${tCount} 项筹备时间线`);
    if (bCount) parts.push(`${bCount} 项预算/定金`);
    if (cCount) parts.push(`${cCount} 项采购清单`);
    if (delta.cn) parts.push(`二人备忘录`);
    if (delta.rs) parts.push(`当天流程表`);
    return parts.length
      ? `包含更新：${parts.join("、")}（更新时间 ${delta.u || todayStr()}）。点击确认后将同步到你当前设备。`
      : `包含最新婚礼计划基线数据（更新时间 ${delta.u || todayStr()}）。点击确认即可同步。`;
  }

  // ---------- Cloud Sync (GitHub Gist) ----------
  function scheduleCloudPush() {
    if (!cloudCfg.token || !cloudCfg.gistId) return;
    clearTimeout(cloudPushTimer);
    cloudPushTimer = setTimeout(() => pushToGist(true), 1200);
  }

  async function pushToGist(silent = false) {
    if (!cloudCfg.token) return false;
    const payload = {
      description: "2027-05-09 南京青龙山庄园草坪婚礼同步数据",
      public: false,
      files: {
        "wedding-plan-state.json": {
          content: JSON.stringify(state, null, 2)
        }
      }
    };
    const isCreate = !cloudCfg.gistId;
    const url = isCreate
      ? "https://api.github.com/gists"
      : `https://api.github.com/gists/${encodeURIComponent(cloudCfg.gistId)}`;

    try {
      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        headers: {
          Authorization: `Bearer ${cloudCfg.token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (isCreate && data.id) {
        cloudCfg.gistId = data.id;
        saveCloudCfg();
        const idInput = document.getElementById("gistId");
        if (idInput) idInput.value = data.id;
      }
      uiState.dirtySinceSync = false;
      updateSyncIndicators();
      if (!silent) showToast("☁️ 已成功同步到云端 Gist！");
      return true;
    } catch (err) {
      console.error(err);
      if (!silent) showToast(`云端同步失败：${err.message}`);
      return false;
    }
  }

  async function pullFromGist(silent = false) {
    if (!cloudCfg.token || !cloudCfg.gistId) return false;
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(cloudCfg.gistId)}`, {
        headers: {
          Authorization: `Bearer ${cloudCfg.token}`,
          Accept: "application/vnd.github+json"
        },
        cache: "no-store"
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const file = data.files && data.files["wedding-plan-state.json"];
      if (!file || !file.content) throw new Error("未找到同步文件");
      const remote = JSON.parse(file.content);
      if (remote && remote.stages && remote.budget) {
        state = remote;
        saveState(false);
        uiState.dirtySinceSync = false;
        updateSyncIndicators();
        renderAll();
        if (!silent) showToast("☁️ 已从云端拉取最新进度！");
        return true;
      }
    } catch (err) {
      console.error(err);
      if (!silent) showToast(`拉取失败：${err.message}`);
    }
    return false;
  }

  // ---------- Computed Stats ----------
  function computeBudgetTotals() {
    const mainLow = state.budget.mainItems.reduce((s, b) => s + (Number(b.low) || 0), 0);
    const mainHigh = state.budget.mainItems.reduce((s, b) => s + (Number(b.high) || 0), 0);
    const mainPaid = state.budget.mainItems.reduce((s, b) => s + (Number(b.paid) || 0), 0);
    const buffer = Number(state.budget.buffer) || 0;
    const lawnLow = mainLow + buffer;
    const lawnHigh = mainHigh + buffer;

    const homeLow = state.budget.hometownItems.reduce((s, b) => s + (Number(b.low) || 0), 0);
    const homeHigh = state.budget.hometownItems.reduce((s, b) => s + (Number(b.high) || 0), 0);
    const homePaid = state.budget.hometownItems.reduce((s, b) => s + (Number(b.paid) || 0), 0);

    return {
      mainLow, mainHigh, mainPaid,
      buffer,
      lawnLow, lawnHigh,
      homeLow, homeHigh, homePaid,
      grandLow: lawnLow + homeLow,
      grandHigh: lawnHigh + homeHigh,
      totalPaid: mainPaid + homePaid
    };
  }

  function computeTaskStats() {
    const all = state.stages.flatMap((s) => s.items);
    const done = all.filter((i) => i.status === "已完成").length;
    const active = all.filter((i) => i.status === "进行中").length;
    return { total: all.length, done, active, pct: all.length ? Math.round((done / all.length) * 100) : 0 };
  }

  function computeCheckStats() {
    const total = state.checklist.length;
    const done = state.checklist.filter((c) => c.status === "已完成").length;
    return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  // ---------- Countdown ----------
  function updateCountdown() {
    const target = new Date(state.meta.weddingDate).getTime();
    const diff = Math.max(0, target - Date.now());
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    const mins = Math.floor((diff % 3600000) / 60000);
    const secs = Math.floor((diff % 60000) / 1000);
    document.getElementById("cdDays").textContent = String(days);
    document.getElementById("cdHours").textContent = String(hours).padStart(2, "0");
    document.getElementById("cdMins").textContent = String(mins).padStart(2, "0");
    document.getElementById("cdSecs").textContent = String(secs).padStart(2, "0");
  }

  // ---------- Render: Overview ----------
  function renderOverview() {
    const ts = computeTaskStats();
    const cs = computeCheckStats();
    const bt = computeBudgetTotals();

    document.getElementById("overviewKpis").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-top"><span>筹备进度</span><strong class="tabular">${ts.pct}%</strong></div>
        <div class="kpi-val tabular">${ts.done} / ${ts.total} 项</div>
        <div class="progress-track"><div class="progress-fill" style="width:${ts.pct}%"></div></div>
        <div class="kpi-sub">当前进行中 ${ts.active} 项</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>南京草坪婚礼（含机动）</span><span>4–5桌</span></div>
        <div class="kpi-val tabular">${fmtRange(bt.lawnLow, bt.lawnHigh)}</div>
        <div class="kpi-sub">明细 ${fmtRange(bt.mainLow, bt.mainHigh)} + ¥${fmtMoney(bt.buffer)} 机动</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>全案总预算（含老家酒席）</span><span>20桌老家</span></div>
        <div class="kpi-val tabular">${fmtRange(bt.grandLow, bt.grandHigh)}</div>
        <div class="kpi-sub">已记录定金/实付 <strong class="tabular">¥${fmtMoney(bt.totalPaid)}</strong></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span>物品采购进度</span><strong class="tabular">${cs.pct}%</strong></div>
        <div class="kpi-val tabular">${cs.done} / ${cs.total} 项</div>
        <div class="progress-track"><div class="progress-fill gold" style="width:${cs.pct}%"></div></div>
        <div class="kpi-sub">含接亲、婚车及草坪应急物料</div>
      </div>
    `;

    // Focus tasks: prioritize 进行中 & 待确认, then next 待开始 from st-dec/st-jan
    const priorityTasks = [];
    state.stages.forEach((st) => {
      st.items.forEach((it) => {
        if (it.status === "进行中" || it.status === "待确认") {
          priorityTasks.push({ stageName: st.name, ...it });
        }
      });
    });
    if (priorityTasks.length < 5) {
      state.stages.forEach((st) => {
        st.items.forEach((it) => {
          if (priorityTasks.length < 6 && it.status === "待开始") {
            priorityTasks.push({ stageName: st.name, ...it });
          }
        });
      });
    }

    const focusEl = document.getElementById("focusTaskList");
    if (!priorityTasks.length) {
      focusEl.innerHTML = `<div style="padding:18px;text-align:center;color:var(--sage-700);">🎉 太棒了，所有筹备事项已全部完成！</div>`;
    } else {
      focusEl.innerHTML = priorityTasks.slice(0, 6).map((t) => `
        <div class="focus-item">
          <button class="check-circle ${t.status === "已完成" ? "checked" : ""}" type="button" data-toggle-task="${t.id}" title="一键标为已完成">${t.status === "已完成" ? "✓" : ""}</button>
          <div class="focus-body">
            <strong>${escapeHtml(t.title)}</strong>
            <p>${escapeHtml(t.desc)}</p>
          </div>
          <button class="status-pill st-${t.status}" type="button" data-cycle-task="${t.id}">${t.status}</button>
        </div>
      `).join("");
    }

    // Alerts
    document.getElementById("alertsList").innerHTML = state.alerts.map((a) => `
      <div class="alert-item ${a.level} ${a.done ? "is-done" : ""}">
        <div class="alert-head">
          <strong>[${escapeHtml(a.tag)}] ${escapeHtml(a.title)}</strong>
          <button class="btn btn-ghost" style="padding:2px 8px;font-size:12px;" type="button" data-toggle-alert="${a.id}">
            ${a.done ? "已确认 ✓" : "知晓"}
          </button>
        </div>
        <p>${escapeHtml(a.desc)}</p>
      </div>
    `).join("");

    // Couple Notes
    const notesEl = document.getElementById("coupleNotesList");
    if (!state.coupleNotes.length) {
      notesEl.innerHTML = `<p style="font-size:12.5px;color:var(--ink-500);padding:8px 0;">暂无备忘，在上方记下你们的想法吧～</p>`;
    } else {
      notesEl.innerHTML = state.coupleNotes.map((n) => `
        <div class="note-item ${n.done ? "done" : ""}">
          <button class="check-circle ${n.done ? "checked" : ""}" type="button" data-toggle-note="${n.id}">${n.done ? "✓" : ""}</button>
          <div class="note-text">
            ${escapeHtml(n.text)}
            <span class="note-meta">${escapeHtml(n.author)} · ${escapeHtml(n.createdAt || "")}</span>
          </div>
          <button class="btn btn-ghost" type="button" data-del-note="${n.id}" title="删除">&times;</button>
        </div>
      `).join("");
    }
  }

  // ---------- Render: Timeline ----------
  function renderTimeline() {
    const q = uiState.taskSearch.trim().toLowerCase();
    const html = state.stages.map((st) => {
      const filtered = st.items.filter((it) => {
        if (uiState.taskStatus !== "ALL" && it.status !== uiState.taskStatus) return false;
        if (uiState.taskOwner !== "ALL" && it.owner !== uiState.taskOwner) return false;
        if (q) {
          const hay = `${it.title} ${it.desc} ${it.note} ${it.category} ${it.owner}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (!filtered.length && (uiState.taskStatus !== "ALL" || uiState.taskOwner !== "ALL" || q)) {
        return "";
      }

      const stageDone = st.items.filter((i) => i.status === "已完成").length;
      const collapsed = uiState.collapsedStages.has(st.id);

      return `
        <div class="stage-card ${collapsed ? "collapsed" : ""}">
          <button class="stage-header" type="button" data-toggle-stage="${st.id}">
            <div class="stage-header-left">
              <span class="stage-dot ${st.accent || ""}"></span>
              <div>
                <div class="stage-title">${escapeHtml(st.name)}</div>
                <div class="stage-period">${escapeHtml(st.period)}</div>
              </div>
            </div>
            <div class="stage-right">
              <span class="badge-soft tabular">${stageDone}/${st.items.length} 完成</span>
              <span style="color:var(--ink-500);font-size:12px;">${collapsed ? "展开 ▾" : "收起 ▴"}</span>
            </div>
          </button>
          <div class="stage-items">
            ${filtered.map((it) => `
              <div class="task-row ${it.status === "已完成" ? "is-done" : ""}">
                <button class="check-circle ${it.status === "已完成" ? "checked" : ""}" type="button" data-toggle-task="${it.id}" title="切换完成状态">${it.status === "已完成" ? "✓" : ""}</button>
                <div class="task-main">
                  <div class="task-title-line">
                    <span class="task-title">${escapeHtml(it.title)}</span>
                    <span class="cat-tag">${escapeHtml(it.category)}</span>
                    <span class="owner-tag">👤 ${escapeHtml(it.owner)}</span>
                  </div>
                  <div class="task-desc">${escapeHtml(it.desc)}</div>
                  ${it.note ? `<div class="task-note">💡 ${escapeHtml(it.note)}</div>` : ""}
                </div>
                <div class="task-controls">
                  <button class="status-pill st-${it.status}" type="button" data-cycle-task="${it.id}" title="点击切换状态">${it.status}</button>
                  <button class="btn btn-ghost" type="button" data-edit-task="${it.id}" title="编辑事项">✎</button>
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }).join("");

    document.getElementById("timelineContainer").innerHTML =
      html || `<div class="card" style="text-align:center;color:var(--ink-500);">没有匹配的筹备事项，试试清空筛选条件吧。</div>`;
  }

  // ---------- Render: Budget ----------
  function renderBudget() {
    const bt = computeBudgetTotals();
    const remainLow = Math.max(0, bt.grandLow - bt.totalPaid);
    const remainHigh = Math.max(0, bt.grandHigh - bt.totalPaid);

    document.getElementById("budgetSummaryStrip").innerHTML = `
      <div class="bs-box highlight">
        <div class="label">全案总预算（草坪 + 老家酒席 + 机动）</div>
        <div class="val tabular">${fmtRange(bt.grandLow, bt.grandHigh)}</div>
        <div class="hint">含老家酒席与机动预留</div>
      </div>
      <div class="bs-box">
        <div class="label">南京青龙山庄园草坪婚礼合计</div>
        <div class="val tabular">${fmtRange(bt.lawnLow, bt.lawnHigh)}</div>
        <div class="hint">明细 ${fmtRange(bt.mainLow, bt.mainHigh)} + ¥${fmtMoney(bt.buffer)} 机动</div>
      </div>
      <div class="bs-box">
        <div class="label">已付定金 / 实际已花</div>
        <div class="val tabular" style="color:var(--sage-700);">¥${fmtMoney(bt.totalPaid)}</div>
        <div class="hint">在下方“已付/定金”列直接填数字</div>
      </div>
      <div class="bs-box">
        <div class="label">预计剩余待付尾款</div>
        <div class="val tabular">${fmtRange(remainLow, remainHigh)}</div>
        <div class="hint">老家酒席礼金收入未计入</div>
      </div>
    `;

    // Category Breakdown Chart
    const catTotals = {};
    state.budget.mainItems.forEach((b) => {
      const val = Number(b.high) || 0;
      if (val > 0) catTotals[b.category] = (catTotals[b.category] || 0) + val;
    });
    if (bt.buffer > 0) catTotals["机动预留"] = bt.buffer;
    const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
    const maxVal = sortedCats.length ? sortedCats[0][1] : 1;

    document.getElementById("budgetChartBars").innerHTML = sortedCats.map(([cat, val]) => {
      const pct = bt.lawnHigh ? Math.round((val / bt.lawnHigh) * 100) : 0;
      const barW = Math.max(4, Math.round((val / maxVal) * 100));
      return `
        <div class="bar-row">
          <div class="bar-label">${escapeHtml(cat)}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${barW}%"></div></div>
          <div class="bar-val tabular">¥${fmtMoney(val)} <span style="color:var(--ink-500);font-weight:400;">(${pct}%)</span></div>
        </div>
      `;
    }).join("");

    const renderBudgetRow = (b, grp) => `
      <tr>
        <td><span class="cat-tag">${escapeHtml(b.category)}</span></td>
        <td><strong>${escapeHtml(b.name)}</strong></td>
        <td style="color:var(--ink-700);font-size:12.5px;">${escapeHtml(b.detail)}</td>
        <td class="num"><input class="inline-num" type="number" min="0" step="100" value="${b.low}" data-b-grp="${grp}" data-b-id="${b.id}" data-b-field="low" aria-label="${escapeHtml(b.name)}低值" /></td>
        <td class="num"><input class="inline-num" type="number" min="0" step="100" value="${b.high}" data-b-grp="${grp}" data-b-id="${b.id}" data-b-field="high" aria-label="${escapeHtml(b.name)}高值" /></td>
        <td class="num"><input class="inline-num paid-input" type="number" min="0" step="100" value="${b.paid || 0}" data-b-grp="${grp}" data-b-id="${b.id}" data-b-field="paid" aria-label="${escapeHtml(b.name)}已付" /></td>
        <td style="text-align:center;"><button class="status-pill st-${b.status}" type="button" data-cycle-budget="${grp}:${b.id}">${b.status}</button></td>
      </tr>
    `;

    document.getElementById("budgetMainBody").innerHTML = `
      ${state.budget.mainItems.map((b) => renderBudgetRow(b, "main")).join("")}
      <tr class="subtotal-row">
        <td colspan="3">草坪婚礼明细小计</td>
        <td class="num tabular">¥${fmtMoney(bt.mainLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainPaid)}</td>
        <td></td>
      </tr>
      <tr>
        <td><span class="cat-tag">机动</span></td>
        <td><strong>预留预算（机动）</strong></td>
        <td style="color:var(--ink-700);font-size:12.5px;">覆盖备用桌、伴郎伴娘服、花艺增项、婚纱照加片等</td>
        <td class="num"><input class="inline-num" type="number" min="0" step="500" value="${bt.buffer}" id="bufferInput" aria-label="机动预算" /></td>
        <td class="num tabular">¥${fmtMoney(bt.buffer)}</td>
        <td class="num tabular">-</td>
        <td style="text-align:center;"><span class="status-pill st-预留">机动预留</span></td>
      </tr>
      <tr class="subtotal-row">
        <td colspan="3">南京草坪婚礼合计（含机动）</td>
        <td class="num tabular">¥${fmtMoney(bt.lawnLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.lawnHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.mainPaid)}</td>
        <td></td>
      </tr>
    `;

    document.getElementById("budgetHomeBody").innerHTML = `
      ${state.budget.hometownItems.map((b) => renderBudgetRow(b, "home")).join("")}
      <tr class="subtotal-row">
        <td colspan="3">两边老家酒席小计</td>
        <td class="num tabular">¥${fmtMoney(bt.homeLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.homeHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.homePaid)}</td>
        <td></td>
      </tr>
      <tr class="total-row">
        <td colspan="3">💍 全案总预算（南京草坪婚礼 + 两边老家酒席 + 机动预留）</td>
        <td class="num tabular">¥${fmtMoney(bt.grandLow)}</td>
        <td class="num tabular">¥${fmtMoney(bt.grandHigh)}</td>
        <td class="num tabular">¥${fmtMoney(bt.totalPaid)}</td>
        <td></td>
      </tr>
    `;
  }

  // ---------- Render: Checklist ----------
  function renderChecklist() {
    const groups = {};
    state.checklist.forEach((c) => {
      if (uiState.checkFilter === "PENDING" && c.status === "已完成") return;
      if (uiState.checkFilter === "已完成" && c.status !== "已完成") return;
      if (!groups[c.category]) groups[c.category] = [];
      groups[c.category].push(c);
    });

    const entries = Object.entries(groups);
    const grid = document.getElementById("checklistGrid");
    if (!entries.length) {
      grid.innerHTML = `<div class="card" style="grid-column:1/-1;text-align:center;color:var(--ink-500);">当前筛选下没有物品。</div>`;
      return;
    }

    grid.innerHTML = entries.map(([cat, list]) => {
      const allInCat = state.checklist.filter((x) => x.category === cat);
      const doneInCat = allInCat.filter((x) => x.status === "已完成").length;
      return `
        <div class="chk-group">
          <div class="card-title-row">
            <h3>${escapeHtml(cat)}</h3>
            <span class="badge-soft tabular">${doneInCat}/${allInCat.length} 已备齐</span>
          </div>
          ${list.map((c) => `
            <div class="chk-row ${c.status === "已完成" ? "is-done" : ""}">
              <button class="check-circle ${c.status === "已完成" ? "checked" : ""}" type="button" data-toggle-check="${c.id}">${c.status === "已完成" ? "✓" : ""}</button>
              <div class="chk-body">
                <div class="chk-top">
                  <span class="chk-name">${escapeHtml(c.name)}</span>
                  <span class="chk-qty">${escapeHtml(c.qty)}</span>
                  ${c.when ? `<span class="chk-when">${escapeHtml(c.when)}</span>` : ""}
                </div>
                ${c.note ? `<div class="chk-note">${escapeHtml(c.note)}</div>` : ""}
              </div>
              <button class="status-pill st-${c.status}" type="button" data-cycle-check="${c.id}">${c.status}</button>
            </div>
          `).join("")}
        </div>
      `;
    }).join("");
  }

  // ---------- Render: Wedding Day Schedule ----------
  function renderSchedule() {
    const days = {};
    state.runOfShow.forEach((r) => {
      if (!days[r.day]) days[r.day] = [];
      days[r.day].push(r);
    });

    document.getElementById("scheduleContainer").innerHTML = Object.entries(days).map(([day, items]) => `
      <div class="schedule-day-title"><span>🌿</span><span>${escapeHtml(day)}</span></div>
      <div class="timeline-track">
        ${items.map((r) => `
          <div class="ros-item">
            <div class="ros-top">
              <span class="ros-time tabular">${escapeHtml(r.time)}</span>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="ros-owner">👤 ${escapeHtml(r.owner)}</span>
                <button class="btn btn-ghost" type="button" data-edit-ros="${r.id}" title="编辑此环节">✎</button>
              </div>
            </div>
            <div class="ros-title">${escapeHtml(r.title)}</div>
            <div class="ros-desc">${escapeHtml(r.desc)}</div>
          </div>
        `).join("")}
      </div>
    `).join("");
  }

  function renderStaticBlocks() {
    const chips = document.getElementById("heroChips");
    if (chips) chips.innerHTML = (state.meta.chips || []).map((c) => `<span class="hero-chip">${escapeHtml(c)}</span>`).join("");
    const qi = document.getElementById("quickInfoList");
    if (qi) qi.innerHTML = (window.WEDDING_DEFAULT_DATA.quickInfo || []).map((q) => `
      <div class="focus-item"><span>${q.icon}</span><div><strong>${escapeHtml(q.title)}</strong><p>${escapeHtml(q.text)}</p></div></div>`).join("");
    const bn = document.getElementById("budgetNotes");
    if (bn) bn.innerHTML = ((window.WEDDING_DEFAULT_DATA.budget || {}).notes || []).map((t) => `<p>• ${escapeHtml(t)}</p>`).join("");
  }

  function renderAll() {
    renderStaticBlocks();
    renderOverview();
    renderTimeline();
    renderBudget();
    renderChecklist();
    renderSchedule();
    updateSyncIndicators();
  }

  // ---------- Navigation ----------
  function switchView(viewName) {
    uiState.view = viewName;
    document.querySelectorAll(".view-section").forEach((s) => s.classList.toggle("active", s.id === `view-${viewName}`));
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---------- Modals ----------
  function openModal(id) {
    document.getElementById(id).classList.add("open");
  }

  function closeModal(id) {
    document.getElementById(id).classList.remove("open");
  }

  function openTaskEditor(taskId) {
    let found = null;
    let stageId = state.stages[1].id;
    if (taskId) {
      for (const st of state.stages) {
        const hit = st.items.find((x) => x.id === taskId);
        if (hit) {
          found = hit;
          stageId = st.id;
          break;
        }
      }
    }

    document.getElementById("editorModalTitle").textContent = found ? "编辑筹备事项" : "新增筹备事项";
    const form = document.getElementById("editorForm");
    form.innerHTML = `
      <div class="field">
        <label>所属阶段</label>
        <select name="stageId" class="select">
          ${state.stages.map((s) => `<option value="${s.id}" ${s.id === stageId ? "selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label>事项标题</label>
        <input name="title" class="input" required value="${escapeHtml(found ? found.title : "")}" placeholder="例如：确认草坪音响电源位置" />
      </div>
      <div class="form-row">
        <div class="field">
          <label>类别</label>
          <input name="category" class="input" value="${escapeHtml(found ? found.category : "其他准备")}" />
        </div>
        <div class="field">
          <label>负责人</label>
          <select name="owner" class="select">
            ${["新人共同", "新娘", "新郎", "策划/四大", "双方父母"].map((o) => `<option value="${o}" ${found && found.owner === o ? "selected" : ""}>${o}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="field">
        <label>具体说明</label>
        <textarea name="desc" class="input" rows="2">${escapeHtml(found ? found.desc : "")}</textarea>
      </div>
      <div class="field">
        <label>备注提醒</label>
        <input name="note" class="input" value="${escapeHtml(found ? found.note : "")}" placeholder="选填" />
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:8px;">
        ${found ? `<button type="button" class="btn btn-ghost" id="deleteEditorItem">删除此项</button>` : `<span></span>`}
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-soft" data-close-modal="editorModal">取消</button>
          <button type="submit" class="btn btn-primary">保存</button>
        </div>
      </div>
    `;

    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const targetStage = state.stages.find((s) => s.id === fd.get("stageId")) || state.stages[1];
      if (found) {
        // Move stage if changed
        if (targetStage.id !== stageId) {
          const oldStage = state.stages.find((s) => s.id === stageId);
          oldStage.items = oldStage.items.filter((x) => x.id !== found.id);
          targetStage.items.push(found);
        }
        found.title = String(fd.get("title")).trim();
        found.category = String(fd.get("category")).trim() || "其他";
        found.owner = String(fd.get("owner"));
        found.desc = String(fd.get("desc")).trim();
        found.note = String(fd.get("note")).trim();
      } else {
        targetStage.items.push({
          id: uid("t"),
          category: String(fd.get("category")).trim() || "其他",
          title: String(fd.get("title")).trim(),
          desc: String(fd.get("desc")).trim(),
          owner: String(fd.get("owner")),
          status: "待开始",
          note: String(fd.get("note")).trim()
        });
      }
      saveState();
      renderAll();
      closeModal("editorModal");
      showToast(found ? "已更新事项" : "已添加新筹备事项");
    };

    const delBtn = document.getElementById("deleteEditorItem");
    if (delBtn && found) {
      delBtn.onclick = () => {
        const st = state.stages.find((s) => s.id === stageId);
        st.items = st.items.filter((x) => x.id !== found.id);
        saveState();
        renderAll();
        closeModal("editorModal");
        showToast("已删除该事项");
      };
    }

    openModal("editorModal");
  }

  function openAddBudgetModal() {
    document.getElementById("editorModalTitle").textContent = "新增预算支出项";
    const form = document.getElementById("editorForm");
    form.innerHTML = `
      <div class="form-row">
        <div class="field">
          <label>归属</label>
          <select name="grp" class="select">
            <option value="main">南京草坪婚礼</option>
            <option value="home">两边老家酒席</option>
          </select>
        </div>
        <div class="field">
          <label>类别</label>
          <input name="category" class="input" value="其他" required />
        </div>
      </div>
      <div class="field">
        <label>项目名称</label>
        <input name="name" class="input" required placeholder="例如：鲜花升级 / 伴郎伴娘服" />
      </div>
      <div class="form-row">
        <div class="field"><label>低值（元）</label><input name="low" type="number" min="0" class="input" value="500" required /></div>
        <div class="field"><label>高值（元）</label><input name="high" type="number" min="0" class="input" value="500" required /></div>
      </div>
      <div class="field">
        <label>明细 / 备注</label>
        <input name="detail" class="input" placeholder="选填说明" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
        <button type="button" class="btn btn-soft" data-close-modal="editorModal">取消</button>
        <button type="submit" class="btn btn-primary">添加到账本</button>
      </div>
    `;
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const item = {
        id: uid("b"),
        category: String(fd.get("category")).trim() || "其他",
        name: String(fd.get("name")).trim(),
        detail: String(fd.get("detail")).trim(),
        low: Number(fd.get("low")) || 0,
        high: Number(fd.get("high")) || 0,
        paid: 0,
        status: "暂估"
      };
      if (fd.get("grp") === "home") state.budget.hometownItems.push(item);
      else state.budget.mainItems.push(item);
      saveState();
      renderAll();
      closeModal("editorModal");
      showToast("已新增预算项");
    };
    openModal("editorModal");
  }

  function openAddChecklistModal() {
    document.getElementById("editorModalTitle").textContent = "新增采购物品";
    const form = document.getElementById("editorForm");
    form.innerHTML = `
      <div class="form-row">
        <div class="field">
          <label>分类</label>
          <select name="category" class="select">
            <option>服装类</option><option>珠宝配饰</option><option>红包类</option>
            <option>婚品与餐饮</option><option>仪式物料</option><option>草坪应急</option>
          </select>
        </div>
        <div class="field">
          <label>计划采购时间</label>
          <input name="when" class="input" value="3–4月" />
        </div>
      </div>
      <div class="form-row">
        <div class="field"><label>物品名称</label><input name="name" class="input" required placeholder="例如：母亲节康乃馨手捧花" /></div>
        <div class="field"><label>数量</label><input name="qty" class="input" value="1份" required /></div>
      </div>
      <div class="field"><label>备注</label><input name="note" class="input" placeholder="选填" /></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
        <button type="button" class="btn btn-soft" data-close-modal="editorModal">取消</button>
        <button type="submit" class="btn btn-primary">添加到清单</button>
      </div>
    `;
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      state.checklist.push({
        id: uid("c"),
        category: String(fd.get("category")),
        name: String(fd.get("name")).trim(),
        qty: String(fd.get("qty")).trim(),
        when: String(fd.get("when")).trim(),
        status: "待采购",
        note: String(fd.get("note")).trim()
      });
      saveState();
      renderAll();
      closeModal("editorModal");
      showToast("已添加到采购清单");
    };
    openModal("editorModal");
  }

  function openRosEditor(rosId) {
    const found = rosId ? state.runOfShow.find((x) => x.id === rosId) : null;
    document.getElementById("editorModalTitle").textContent = found ? "编辑当天流程环节" : "新增流程环节";
    const form = document.getElementById("editorForm");
    form.innerHTML = `
      <div class="form-row">
        <div class="field">
          <label>日期分组</label>
          <select name="day" class="select">
            <option value="5月8日（婚前一晚）" ${found && found.day.includes("8日") ? "selected" : ""}>5月8日（婚前一晚）</option>
            <option value="5月9日（婚礼当天）" ${!found || found.day.includes("9日") ? "selected" : ""}>5月9日（婚礼当天）</option>
          </select>
        </div>
        <div class="field">
          <label>时间段</label>
          <input name="time" class="input" required value="${escapeHtml(found ? found.time : "10:30 – 11:00")}" />
        </div>
      </div>
      <div class="form-row">
        <div class="field"><label>环节名称</label><input name="title" class="input" required value="${escapeHtml(found ? found.title : "")}" /></div>
        <div class="field"><label>负责/参与人</label><input name="owner" class="input" value="${escapeHtml(found ? found.owner : "新人 + 策划总管")}" /></div>
      </div>
      <div class="field"><label>具体安排</label><textarea name="desc" class="input" rows="3">${escapeHtml(found ? found.desc : "")}</textarea></div>
      <div style="display:flex;justify-content:space-between;margin-top:8px;">
        ${found ? `<button type="button" class="btn btn-ghost" id="deleteRosBtn">删除环节</button>` : `<span></span>`}
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-soft" data-close-modal="editorModal">取消</button>
          <button type="submit" class="btn btn-primary">保存</button>
        </div>
      </div>
    `;
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      if (found) {
        found.day = String(fd.get("day"));
        found.time = String(fd.get("time")).trim();
        found.title = String(fd.get("title")).trim();
        found.owner = String(fd.get("owner")).trim();
        found.desc = String(fd.get("desc")).trim();
      } else {
        state.runOfShow.push({
          id: uid("r"),
          day: String(fd.get("day")),
          time: String(fd.get("time")).trim(),
          title: String(fd.get("title")).trim(),
          owner: String(fd.get("owner")).trim(),
          desc: String(fd.get("desc")).trim()
        });
      }
      saveState();
      renderSchedule();
      closeModal("editorModal");
      showToast("已更新当天流程");
    };
    const delBtn = document.getElementById("deleteRosBtn");
    if (delBtn && found) {
      delBtn.onclick = () => {
        state.runOfShow = state.runOfShow.filter((x) => x.id !== found.id);
        saveState();
        renderSchedule();
        closeModal("editorModal");
        showToast("已删除流程环节");
      };
    }
    openModal("editorModal");
  }

  // ---------- Table Preset Helper ----------
  function applyTablePreset(mode) {
    const find = (id) => state.budget.mainItems.find((b) => b.id === id);
    const meal = find("b01");
    const drink = find("b02");
    const candy = find("b11");
    const rooms = find("b20");
    if (mode === "4") {
      if (meal) { meal.low = 10800; meal.high = 10800; }
      if (drink) { drink.low = 2200; drink.high = 2600; }
      if (candy) { candy.low = 1000; candy.high = 1000; }
      if (rooms) { rooms.low = 2500; rooms.high = 2500; }
      showToast("已按 4 桌测算更新预算");
    } else if (mode === "5") {
      if (meal) { meal.low = 13500; meal.high = 13500; }
      if (drink) { drink.low = 2800; drink.high = 3200; }
      if (candy) { candy.low = 1200; candy.high = 1200; }
      if (rooms) { rooms.low = 3750; rooms.high = 3750; }
      showToast("已按 5 桌测算更新预算");
    } else {
      if (meal) { meal.low = 10800; meal.high = 13500; }
      if (drink) { drink.low = 2200; drink.high = 3200; }
      if (candy) { candy.low = 1000; candy.high = 1200; }
      if (rooms) { rooms.low = 2500; rooms.high = 3750; }
      showToast("已恢复 4–5 桌区间预算");
    }
    saveState();
    renderAll();
  }

  // ---------- URL Sync Handling ----------
  function checkIncomingHash() {
    const hash = window.location.hash || "";
    if (hash.startsWith("#sync=")) {
      try {
        const encoded = hash.slice(6);
        const delta = JSON.parse(fromBase64Url(encoded));
        pendingIncoming = { type: "delta", delta };
        document.getElementById("incomingSyncDesc").textContent = summarizeDelta(delta);
        openModal("incomingSyncModal");
      } catch (e) {
        console.error("Invalid sync link", e);
        showToast("同步链接解析失败，请让对方重新复制完整链接");
      }
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } else if (hash.startsWith("#cloud=")) {
      try {
        const cfg = JSON.parse(fromBase64Url(hash.slice(7)));
        if (cfg && cfg.token && cfg.gistId) {
          cloudCfg = { token: cfg.token, gistId: cfg.gistId };
          saveCloudCfg();
          history.replaceState(null, "", window.location.pathname + window.location.search);
          showToast("☁️ 已自动接入双人云端同步，正在拉取最新数据...");
          pullFromGist(false);
        }
      } catch (e) {
        console.error("Invalid cloud config link", e);
      }
    }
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

  // ---------- Event Delegation ----------
  document.addEventListener("click", (e) => {
    const navBtn = e.target.closest("[data-view]");
    if (navBtn) {
      switchView(navBtn.dataset.view);
      return;
    }

    const jumpBtn = e.target.closest("[data-jump]");
    if (jumpBtn) {
      switchView(jumpBtn.dataset.jump);
      return;
    }

    const closeBtn = e.target.closest("[data-close-modal]");
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }

    if (e.target.classList.contains("modal-backdrop")) {
      e.target.classList.remove("open");
      return;
    }

    const toggleStage = e.target.closest("[data-toggle-stage]");
    if (toggleStage) {
      const sid = toggleStage.dataset.toggleStage;
      if (uiState.collapsedStages.has(sid)) uiState.collapsedStages.delete(sid);
      else uiState.collapsedStages.add(sid);
      renderTimeline();
      return;
    }

    const toggleTask = e.target.closest("[data-toggle-task]");
    if (toggleTask) {
      const id = toggleTask.dataset.toggleTask;
      for (const st of state.stages) {
        const hit = st.items.find((x) => x.id === id);
        if (hit) {
          hit.status = hit.status === "已完成" ? "待开始" : "已完成";
          saveState();
          renderAll();
          showToast(hit.status === "已完成" ? `✓ 已完成：${hit.title}` : `已恢复待办：${hit.title}`);
          break;
        }
      }
      return;
    }

    const cycleTask = e.target.closest("[data-cycle-task]");
    if (cycleTask) {
      const id = cycleTask.dataset.cycleTask;
      for (const st of state.stages) {
        const hit = st.items.find((x) => x.id === id);
        if (hit) {
          const idx = TASK_STATUS_CYCLE.indexOf(hit.status);
          hit.status = TASK_STATUS_CYCLE[(idx + 1) % TASK_STATUS_CYCLE.length];
          saveState();
          renderAll();
          break;
        }
      }
      return;
    }

    const editTask = e.target.closest("[data-edit-task]");
    if (editTask) {
      openTaskEditor(editTask.dataset.editTask);
      return;
    }

    const toggleAlert = e.target.closest("[data-toggle-alert]");
    if (toggleAlert) {
      const a = state.alerts.find((x) => x.id === toggleAlert.dataset.toggleAlert);
      if (a) {
        a.done = !a.done;
        saveState();
        renderOverview();
      }
      return;
    }

    const toggleNote = e.target.closest("[data-toggle-note]");
    if (toggleNote) {
      const n = state.coupleNotes.find((x) => x.id === toggleNote.dataset.toggleNote);
      if (n) {
        n.done = !n.done;
        saveState();
        renderOverview();
      }
      return;
    }

    const delNote = e.target.closest("[data-del-note]");
    if (delNote) {
      state.coupleNotes = state.coupleNotes.filter((x) => x.id !== delNote.dataset.delNote);
      saveState();
      renderOverview();
      return;
    }

    const cycleBudget = e.target.closest("[data-cycle-budget]");
    if (cycleBudget) {
      const [grp, id] = cycleBudget.dataset.cycleBudget.split(":");
      const list = grp === "home" ? state.budget.hometownItems : state.budget.mainItems;
      const b = list.find((x) => x.id === id);
      if (b) {
        const idx = BUDGET_STATUS_CYCLE.indexOf(b.status);
        b.status = BUDGET_STATUS_CYCLE[(idx + 1) % BUDGET_STATUS_CYCLE.length];
        saveState();
        renderBudget();
      }
      return;
    }

    const presetBtn = e.target.closest("[data-preset]");
    if (presetBtn) {
      applyTablePreset(presetBtn.dataset.preset);
      return;
    }

    const toggleCheck = e.target.closest("[data-toggle-check]");
    if (toggleCheck) {
      const c = state.checklist.find((x) => x.id === toggleCheck.dataset.toggleCheck);
      if (c) {
        c.status = c.status === "已完成" ? "待采购" : "已完成";
        saveState();
        renderAll();
      }
      return;
    }

    const cycleCheck = e.target.closest("[data-cycle-check]");
    if (cycleCheck) {
      const c = state.checklist.find((x) => x.id === cycleCheck.dataset.cycleCheck);
      if (c) {
        const idx = CHECK_STATUS_CYCLE.indexOf(c.status);
        c.status = CHECK_STATUS_CYCLE[(idx + 1) % CHECK_STATUS_CYCLE.length];
        saveState();
        renderAll();
      }
      return;
    }

    const editRos = e.target.closest("[data-edit-ros]");
    if (editRos) {
      openRosEditor(editRos.dataset.editRos);
      return;
    }
  });

  // Inline budget edits
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.dataset.bId) {
      const list = t.dataset.bGrp === "home" ? state.budget.hometownItems : state.budget.mainItems;
      const b = list.find((x) => x.id === t.dataset.bId);
      if (b) {
        b[t.dataset.bField] = Math.max(0, Number(t.value) || 0);
        if (t.dataset.bField === "low" && b.high < b.low) b.high = b.low;
        saveState();
        renderOverview();
        renderBudget();
      }
    } else if (t.id === "bufferInput") {
      state.budget.buffer = Math.max(0, Number(t.value) || 0);
      saveState();
      renderOverview();
      renderBudget();
    }
  });

  // Filters & Forms
  document.getElementById("statusFilterGroup").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-status]");
    if (!btn) return;
    uiState.taskStatus = btn.dataset.status;
    document.querySelectorAll("#statusFilterGroup .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderTimeline();
  });

  document.getElementById("ownerFilter").addEventListener("change", (e) => {
    uiState.taskOwner = e.target.value;
    renderTimeline();
  });

  document.getElementById("taskSearch").addEventListener("input", (e) => {
    uiState.taskSearch = e.target.value;
    renderTimeline();
  });

  document.getElementById("checkFilterGroup").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-chk]");
    if (!btn) return;
    uiState.checkFilter = btn.dataset.chk;
    document.querySelectorAll("#checkFilterGroup .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderChecklist();
  });

  document.getElementById("noteForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = document.getElementById("noteInput");
    const author = document.getElementById("noteAuthor").value;
    const text = inp.value.trim();
    if (!text) return;
    state.coupleNotes.unshift({
      id: uid("n"),
      author,
      text,
      done: false,
      createdAt: todayStr()
    });
    inp.value = "";
    saveState();
    renderOverview();
    showToast("💌 已记入二人备忘录");
  });

  document.getElementById("addTaskBtn").onclick = () => openTaskEditor(null);
  document.getElementById("addBudgetBtn").onclick = openAddBudgetModal;
  document.getElementById("addCheckBtn").onclick = openAddChecklistModal;
  document.getElementById("addRosBtn").onclick = () => openRosEditor(null);
  document.getElementById("printBtn").onclick = () => window.print();

  // Sync modal wiring
  document.getElementById("openSyncBtn").onclick = () => {
    document.getElementById("gistToken").value = cloudCfg.token || "";
    document.getElementById("gistId").value = cloudCfg.gistId || "";
    openModal("syncModal");
  };

  document.getElementById("copySyncLinkBtn").onclick = async () => {
    const delta = buildCompactDelta(state);
    const encoded = toBase64Url(JSON.stringify(delta));
    const base = window.location.href.split("#")[0];
    const url = `${base}#sync=${encoded}`;
    try {
      await copyToClipboard(url);
      uiState.dirtySinceSync = false;
      updateSyncIndicators();
      showToast("✅ 已复制同步链接！直接粘贴到微信发给未婚妻即可");
    } catch {
      window.prompt("复制下方链接发给未婚妻：", url);
    }
  };

  document.getElementById("copySummaryTextBtn").onclick = async () => {
    const ts = computeTaskStats();
    const cs = computeCheckStats();
    const bt = computeBudgetTotals();
    const days = document.getElementById("cdDays").textContent;
    const activeItems = state.stages
      .flatMap((s) => s.items)
      .filter((i) => i.status === "进行中")
      .slice(0, 5)
      .map((i) => `• ${i.title}`)
      .join("\n");

    const text = [
      `💍 我们的草坪婚礼进度同步（2027.05.09 南京青龙山庄园）`,
      `⏳ 距婚礼还有 ${days} 天`,
      `✅ 筹备完成：${ts.done}/${ts.total} 项（${ts.pct}%）`,
      `📦 采购备齐：${cs.done}/${cs.total} 项`,
      `💰 南京草坪预算：${fmtRange(bt.lawnLow, bt.lawnHigh)}（全案总计 ${fmtRange(bt.grandLow, bt.grandHigh)}，已付 ¥${fmtMoney(bt.totalPaid)}）`,
      activeItems ? `\n🎯 当前进行中：\n${activeItems}` : ""
    ].filter(Boolean).join("\n");

    await copyToClipboard(text);
    showToast("💬 已复制微信进度简报！");
  };

  document.getElementById("saveCloudBtn").onclick = async () => {
    cloudCfg.token = document.getElementById("gistToken").value.trim();
    cloudCfg.gistId = document.getElementById("gistId").value.trim();
    if (!cloudCfg.token) {
      showToast("请先填写 GitHub Token");
      return;
    }
    saveCloudCfg();
    const fb = document.getElementById("cloudFeedback");
    fb.textContent = "正在连接 GitHub Gist...";
    const ok = await pushToGist(false);
    fb.textContent = ok
      ? `✅ 已连通！Gist ID: ${cloudCfg.gistId}，后续改动会自动同步。`
      : "❌ 同步失败，请检查 Token 是否勾选了 gist 权限。";
  };

  document.getElementById("pullCloudBtn").onclick = async () => {
    cloudCfg.token = document.getElementById("gistToken").value.trim();
    cloudCfg.gistId = document.getElementById("gistId").value.trim();
    saveCloudCfg();
    await pullFromGist(false);
  };

  document.getElementById("shareCloudLinkBtn").onclick = async () => {
    if (!cloudCfg.token || !cloudCfg.gistId) {
      showToast("请先保存并连通云端 Gist，再生成免配置链接");
      return;
    }
    const base = window.location.href.split("#")[0];
    const url = `${base}#cloud=${toBase64Url(JSON.stringify(cloudCfg))}`;
    await copyToClipboard(url);
    showToast("🔗 已复制云同步配置链接（含密钥，仅私发给未婚妻）");
  };

  document.getElementById("exportJsonBtn").onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `婚礼筹备备份_${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast("💾 已导出 JSON 备份文件");
  };

  document.getElementById("importJsonInput").onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed.stages || !parsed.budget) throw new Error("格式不对");
        state = parsed;
        saveState();
        renderAll();
        closeModal("syncModal");
        showToast("✅ 已成功导入备份数据");
      } catch {
        showToast("❌ 导入失败：不是有效的婚礼备份 JSON");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  document.getElementById("resetDataBtn").onclick = () => {
    if (!window.confirm("确定重置为 2026-12-26 初始数据吗？当前未备份的修改将被清空。")) return;
    state = deepClone(window.WEDDING_DEFAULT_DATA);
    saveState(false);
    uiState.dirtySinceSync = false;
    renderAll();
    closeModal("syncModal");
    showToast("已重置为初始版本");
  };

  document.getElementById("applyIncomingSyncBtn").onclick = () => {
    if (pendingIncoming && pendingIncoming.type === "delta") {
      state = applyCompactDelta(pendingIncoming.delta);
      saveState(false);
      uiState.dirtySinceSync = false;
      renderAll();
      showToast("💞 已同步最新婚礼进度！");
    }
    pendingIncoming = null;
    closeModal("incomingSyncModal");
  };

  // ---------- Boot ----------
  renderAll();
  updateCountdown();
  setInterval(updateCountdown, 1000);
  checkIncomingHash();
  window.addEventListener("hashchange", checkIncomingHash);
  if (cloudCfg.token && cloudCfg.gistId) {
    pullFromGist(true);
  }
})();
