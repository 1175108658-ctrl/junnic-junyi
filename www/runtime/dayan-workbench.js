(function () {
  "use strict";

  const PAGE_ID = "jiji-dayan-workbench";
  const ACTIVE_CLASS = "jiji-dayan-active";
  const HISTORY_KEY = "jiji.dayan.history.v1";
  const DRAFT_KEY = "jiji.dayan.draft.v1";
  const MAX_HISTORY = 50;
  const MAX_PINNED = 3;
  const state = {
    view: "ritual",
    question: safeGet(DRAFT_KEY, ""),
    splits: [],
    envelope: null,
    casting: false,
    busy: false,
    aiBusy: false,
    aiText: "",
    currentId: null,
    catalog: [],
    catalogQuery: "",
    phase: "idle",
    visualStalks: [],
    timers: [],
    pendingRecord: null,
  };
  let previousTitle = "";
  let previousIntro = "";

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]);
  }

  function safeGet(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  }

  function safeSet(key, value) {
    try { localStorage.setItem(key, value); } catch {}
  }

  function readHistory() {
    try {
      const value = JSON.parse(safeGet(HISTORY_KEY, "[]"));
      return Array.isArray(value) ? value : [];
    } catch { return []; }
  }

  function writeHistory(items) {
    safeSet(HISTORY_KEY, JSON.stringify(items.slice(0, MAX_HISTORY)));
  }

  function formatTime(value) {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? "" : new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(date);
  }

  function clearAnimationTimers() {
    state.timers.forEach((timer) => window.clearTimeout(timer));
    state.timers = [];
  }

  function later(callback, delay) {
    const timer = window.setTimeout(callback, delay);
    state.timers.push(timer);
    return timer;
  }

  function makeStalks() {
    return Array.from({ length: 50 }, (_, index) => ({ id: index + 1, group: "available", order: index }));
  }

  function regroup(groups) {
    const assignments = new Map();
    Object.entries(groups).forEach(([group, ids]) => ids.forEach((id, order) => assignments.set(id, { group, order })));
    state.visualStalks = state.visualStalks.map((stalk) => ({ ...stalk, ...(assignments.get(stalk.id) || {}) }));
  }

  function currentAvailable() {
    return state.visualStalks
      .filter((stalk) => ["available", "left", "right"].includes(stalk.group))
      .sort((a, b) => a.order - b.order || a.id - b.id)
      .map((stalk) => stalk.id);
  }

  function phaseTitle() {
    return ({
      reserveOne: "大衍之数五十，其用四十有九",
      chooseSplit: "请选择分草处",
      split: "分而为二",
      takeOne: "右取一，以象三才",
      countLeft: "左堆四四数之",
      countRight: "右堆四四数之",
      changeComplete: "一变已成",
      lineComplete: "三变成一爻",
      hexagramComplete: "卦已成",
    })[state.phase] || "请亲手分草";
  }

  function createPage() {
    const page = document.createElement("div");
    page.id = PAGE_ID;
    page.className = "workspace-scroll dayan-scroll";
    page.hidden = true;
    page.setAttribute("aria-hidden", "true");
    page.innerHTML = `
      <div class="dayan-shell">
        <header class="dayan-head">
          <div><span>独立确定性引擎</span><h2>大衍筮法</h2></div>
          <div class="dayan-head-meta"><i></i><strong>五十策 · 十八变</strong><small>本地演算</small></div>
        </header>
        <nav class="dayan-tabs" aria-label="大衍筮法视图">
          <button type="button" data-view="ritual">起卦</button>
          <button type="button" data-view="history">记录 <em data-history-count>0</em></button>
          <button type="button" data-view="catalog">六十四卦</button>
        </nav>
        <main class="dayan-stage" aria-live="polite"></main>
      </div>`;
    page.addEventListener("click", onPageClick);
    page.addEventListener("input", onPageInput);
    return page;
  }

  function normalizeMainWorkspaceExtensions(section) {
    [".dayan-nav-button", ".fusion-nav-button", ".det-nav-button"].forEach((selector) => {
      const button = section.querySelector(`:scope > ${selector}`);
      if (button) section.appendChild(button);
    });
  }

  function ensureNavigation(shell) {
    const nav = shell.querySelector(".sidebar > nav");
    if (!nav) return;
    const mainSection = [...nav.querySelectorAll(":scope > .nav-section")].find((item) =>
      item.querySelector(":scope > span")?.textContent?.trim() === "主工作区"
    );
    if (nav.querySelector("[data-jiji-dayan-nav]")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "dayan-nav-button";
    button.dataset.jijiDayanNav = "true";
    button.title = "大衍筮法";
    button.innerHTML = '<b aria-hidden="true">易</b><span>大衍筮法</span>';
    button.addEventListener("click", openPage);
    if (mainSection) {
      mainSection.appendChild(button);
      normalizeMainWorkspaceExtensions(mainSection);
    }
    else {
      const section = document.createElement("div");
      section.className = "nav-section dayan-nav-section";
      section.innerHTML = "<span>主工作区</span>";
      section.appendChild(button);
      nav.prepend(section);
    }
  }

  function ensurePage(shell) {
    const workspace = shell.querySelector(".workspace");
    if (!workspace || document.getElementById(PAGE_ID)) return;
    const page = createPage();
    const modal = workspace.querySelector(":scope > .jiji-modal-backdrop");
    if (modal) workspace.insertBefore(page, modal); else workspace.appendChild(page);
  }

  function bindExistingNavigation(shell) {
    shell.querySelectorAll(".sidebar nav button:not(.dayan-nav-button)").forEach((button) => {
      if (button.dataset.dayanBound) return;
      button.dataset.dayanBound = "true";
      button.addEventListener("click", leavePage, { capture: true });
    });
  }

  function openPage() {
    const shell = document.querySelector("main.shell");
    const page = document.getElementById(PAGE_ID);
    if (!shell || !page) return;
    shell.querySelectorAll(".workspace > .workspace-scroll").forEach((node) => {
      if (node === page) return;
      node.dataset.dayanWasHidden = String(node.hidden);
      node.hidden = true;
      node.setAttribute("aria-hidden", "true");
    });
    page.hidden = false;
    page.setAttribute("aria-hidden", "false");
    shell.classList.add(ACTIVE_CLASS);
    shell.querySelectorAll(".sidebar nav button").forEach((button) => {
      button.dataset.dayanWasActive = String(button.classList.contains("active"));
      button.classList.toggle("active", button.classList.contains("dayan-nav-button"));
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    previousTitle = title?.textContent || "";
    previousIntro = intro?.textContent || "";
    if (title) title.textContent = "大衍筮法";
    if (intro) intro.textContent = "手动分策十八变，卦象事实、取辞依据与计算指纹完整留痕。";
    render();
  }

  function leavePage() {
    const shell = document.querySelector("main.shell");
    if (!shell?.classList.contains(ACTIVE_CLASS)) return;
    const page = document.getElementById(PAGE_ID);
    if (page) {
      page.hidden = true;
      page.setAttribute("aria-hidden", "true");
    }
    shell.querySelectorAll(".workspace > .workspace-scroll:not(.dayan-scroll)").forEach((node) => {
      if (node.dataset.dayanWasHidden === undefined) return;
      node.hidden = node.dataset.dayanWasHidden === "true";
      node.setAttribute("aria-hidden", String(node.hidden));
      delete node.dataset.dayanWasHidden;
    });
    shell.querySelectorAll(".sidebar nav button").forEach((button) => {
      if (button.dataset.dayanWasActive === undefined) return;
      button.classList.toggle("active", button.dataset.dayanWasActive === "true");
      delete button.dataset.dayanWasActive;
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    if (title) title.textContent = previousTitle;
    if (intro) intro.textContent = previousIntro;
    shell.classList.remove(ACTIVE_CLASS);
  }

  async function calculate() {
    if (!window.jiji?.calculateDeterministic) throw new Error("确定性引擎尚未加载，请重启应用");
    return window.jiji.calculateDeterministic({
      engine: "dayan",
      input: { question: state.question, splits: state.splits },
    });
  }

  async function beginCast() {
    const input = document.querySelector("#dayan-question");
    state.question = String(input?.value || state.question).trim();
    if (!state.question) {
      input?.focus();
      input?.classList.add("invalid");
      return;
    }
    safeSet(DRAFT_KEY, state.question);
    clearAnimationTimers();
    state.splits = [];
    state.envelope = await calculate();
    state.casting = true;
    state.aiText = "";
    state.currentId = null;
    state.busy = true;
    state.phase = "reserveOne";
    state.visualStalks = makeStalks();
    state.pendingRecord = null;
    render();
    later(() => { regroup({ unusedOne: [50], available: Array.from({ length: 49 }, (_, index) => index + 1) }); render(); }, 180);
    later(() => { state.phase = "chooseSplit"; state.busy = false; render(); }, 1700);
  }

  async function performSplit(event) {
    if (state.busy || !state.envelope?.facts?.next) return;
    const board = event.target.closest("[data-dayan-board]");
    if (!board) return;
    const rect = board.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    const count = state.envelope.facts.next.availableCount;
    const splitIndex = Math.max(1, Math.min(count - 1, Math.round(ratio * count)));
    state.busy = true;
    state.splits.push(splitIndex);
    try {
      const nextEnvelope = await calculate();
      const record = nextEnvelope.facts.records[nextEnvelope.facts.records.length - 1];
      animateChange(nextEnvelope, record);
    } catch (error) {
      state.splits.pop();
      state.busy = false;
      showError(error);
    }
  }

  function animateChange(nextEnvelope, record) {
    const availableIds = currentAvailable();
    const left = availableIds.slice(0, record.splitIndex);
    const right = availableIds.slice(record.splitIndex);
    const taken = right[0];
    const rightAfter = right.slice(1);
    const leftRemainders = left.slice(-record.leftRemainder);
    const rightRemainders = rightAfter.slice(-record.rightRemainder);
    const leftCounted = left.slice(0, left.length - record.leftRemainder);
    const rightCounted = rightAfter.slice(0, rightAfter.length - record.rightRemainder);
    const leftGroups = Math.ceil(leftCounted.length / 4);
    const rightGroups = Math.ceil(rightCounted.length / 4);
    const splitDone = 520;
    const takeDone = splitDone + 360;
    const leftDone = takeDone + Math.max(1, leftGroups) * 115 + 40;
    const rightDone = leftDone + Math.max(1, rightGroups) * 115;
    state.pendingRecord = record;
    state.phase = "split";
    regroup({ left, right });
    render();
    later(() => { state.phase = "takeOne"; regroup({ takenOne: [taken] }); render(); }, splitDone);
    later(() => { state.phase = "countLeft"; render(); }, takeDone);
    for (let group = 1; group <= leftGroups; group += 1) {
      later(() => { regroup({ countedLeft: leftCounted.slice(0, group * 4) }); render(); }, takeDone + group * 115);
    }
    later(() => { state.phase = "countRight"; render(); }, leftDone);
    for (let group = 1; group <= rightGroups; group += 1) {
      later(() => { regroup({ countedRight: rightCounted.slice(0, group * 4) }); render(); }, leftDone + group * 115);
    }
    later(() => {
      state.phase = "changeComplete";
      regroup({ remainder: [...leftRemainders, ...rightRemainders], takenOne: [taken] });
      render();
    }, rightDone);
    later(() => {
      const removed = [taken, ...leftRemainders, ...rightRemainders];
      const active = availableIds.filter((id) => !removed.includes(id)).slice(0, record.availableAfter);
      const spentGroup = record.changeIndex === 1 ? "spentFirst" : "spentSecond";
      if (record.changeIndex === 3) {
        regroup({ unusedOne: [50], available: Array.from({ length: 49 }, (_, index) => index + 1) });
        state.phase = nextEnvelope.facts.result ? "hexagramComplete" : "lineComplete";
      } else {
        regroup({ [spentGroup]: removed, available: active });
        state.phase = "changeComplete";
      }
      state.envelope = nextEnvelope;
      state.pendingRecord = null;
      render();
      later(() => {
        state.phase = nextEnvelope.facts.result ? "hexagramComplete" : "chooseSplit";
        state.busy = false;
        if (nextEnvelope.facts.result) saveCompletedReading();
        render();
      }, 520);
    }, rightDone + 680);
  }

  async function undoChange() {
    if (!state.splits.length || state.busy) return;
    clearAnimationTimers();
    state.splits.pop();
    state.envelope = await calculate();
    state.pendingRecord = null;
    rebuildVisualFromEnvelope();
    state.currentId = null;
    state.aiText = "";
    render();
  }

  function rebuildVisualFromEnvelope() {
    state.visualStalks = makeStalks();
    regroup({ unusedOne: [50], available: Array.from({ length: 49 }, (_, index) => index + 1) });
    let active = Array.from({ length: 49 }, (_, index) => index + 1);
    (state.envelope?.facts?.records || []).forEach((record) => {
      const left = active.slice(0, record.splitIndex);
      const right = active.slice(record.splitIndex);
      const rightAfter = right.slice(1);
      const removed = [right[0], ...left.slice(-record.leftRemainder), ...rightAfter.slice(-record.rightRemainder)];
      active = active.filter((id) => !removed.includes(id)).slice(0, record.availableAfter);
      if (record.changeIndex === 3) {
        state.visualStalks = makeStalks();
        regroup({ unusedOne: [50], available: Array.from({ length: 49 }, (_, index) => index + 1) });
        active = Array.from({ length: 49 }, (_, index) => index + 1);
      } else {
        regroup({ [record.changeIndex === 1 ? "spentFirst" : "spentSecond"]: removed, available: active });
      }
    });
    state.phase = "chooseSplit";
  }

  function saveCompletedReading() {
    const result = state.envelope?.facts?.result;
    if (!result) return;
    const history = readHistory();
    const existing = history.find((item) => item.fingerprint === state.envelope.fingerprint);
    if (existing) {
      state.currentId = existing.id;
      return;
    }
    const record = {
      id: `dayan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date().toISOString(),
      question: state.question,
      splits: [...state.splits],
      envelope: state.envelope,
      fingerprint: state.envelope.fingerprint,
      pinned: false,
      note: "",
      aiText: "",
      followUps: [],
    };
    history.unshift(record);
    writeHistory(history);
    state.currentId = record.id;
  }

  function updateCurrentRecord(patch) {
    if (!state.currentId) return;
    const history = readHistory();
    const index = history.findIndex((item) => item.id === state.currentId);
    if (index < 0) return;
    history[index] = { ...history[index], ...patch };
    writeHistory(history);
  }

  function showError(error) {
    const stage = document.querySelector(`#${PAGE_ID} .dayan-stage`);
    if (!stage) return;
    const message = document.createElement("div");
    message.className = "dayan-toast";
    message.textContent = error?.message || String(error);
    stage.appendChild(message);
    setTimeout(() => message.remove(), 4200);
  }

  function lineGlyph(line, compact) {
    const movingClass = line.moving ? " moving" : "";
    const yin = line.polarity === "yin";
    return `<div class="dayan-line${movingClass}${compact ? " compact" : ""}" title="第${line.index}爻 ${line.name}">
      <span class="line-no">${line.index}</span>
      <i class="${yin ? "yin" : "yang"}">${yin ? "<b></b><b></b>" : "<b></b>"}</i>
      <span class="line-name">${line.name}</span>${line.moving ? '<em aria-label="动爻">动</em>' : ""}
    </div>`;
  }

  function renderStarter() {
    return `<section class="dayan-entry">
      <div class="dayan-entry-mark" aria-hidden="true"><span>大</span><span>衍</span></div>
      <form data-dayan-start>
        <label for="dayan-question">所问何事</label>
        <textarea id="dayan-question" maxlength="200" rows="3" placeholder="填写此刻要问的具体事项">${escapeHtml(state.question)}</textarea>
        <div><small>50 策 · 虚一不用 · 49 策四营成易</small><button type="submit" class="dayan-primary">起卦</button></div>
      </form>
      <dl class="dayan-entry-facts"><div><dt>18</dt><dd>手动分策</dd></div><div><dt>64</dt><dd>卦辞爻辞</dd></div><div><dt>1</dt><dd>演算指纹</dd></div></dl>
    </section>`;
  }

  function stalkPosition(group, order, id) {
    const jitter = (id % 7 - 3) * 0.75;
    const drift = (id * 17 % 9 - 4) * 0.55;
    if (group === "available") { const x = order - 24; return { x: 80 + order * 12.05, y: 262 + Math.abs(x) * .58, r: x * .55 + jitter }; }
    if (group === "unusedOne") return { x: 380, y: 100, r: 90 };
    if (group === "left") { const row = Math.floor(order / 9), col = order % 9, off = col - 4; return { x: 126 + col * 11.2 + row * 7 + drift, y: 186 + row * 15 + Math.abs(off) * 1.4 + id * 5 % 4, r: -16 + off * 1.1 + jitter }; }
    if (group === "right") { const row = Math.floor(order / 9), col = order % 9, off = col - 4; return { x: 496 + col * 11.2 - row * 7 + drift, y: 186 + row * 15 + Math.abs(off) * 1.4 + id * 3 % 4, r: 16 + off * 1.1 + jitter }; }
    if (group === "takenOne") return { x: 666 + drift, y: 126 + id * 7 % 5, r: 30 + jitter };
    if (group === "countedLeft") { const row = Math.floor(order / 4), col = order % 4; return { x: 78 + col * 8.2 + row % 5 * 47 + Math.floor(row / 5) * 9 + drift, y: 326 + Math.floor(row / 5) * 24 + row % 2 * 4 + col * 1.2, r: -18 + col * 2.6 + jitter }; }
    if (group === "countedRight") { const row = Math.floor(order / 4), col = order % 4; return { x: 468 + col * 8.2 + row % 5 * 47 - Math.floor(row / 5) * 9 + drift, y: 326 + Math.floor(row / 5) * 24 + row % 2 * 4 + col * 1.2, r: 18 - col * 2.6 + jitter }; }
    if (group === "remainder") { const row = Math.floor(order / 8), col = order % 8; return { x: 322 + col * 14.2 + row * 8 + drift, y: 354 + row * 11 + Math.abs(col - 3.5) * .9, r: -5 + col * 1.4 + jitter }; }
    if (group === "spentFirst" || group === "spentSecond") { const row = Math.floor(order / 5), col = order % 5; return { x: (group === "spentFirst" ? 246 : 414) + col * 12 + row * 4 + drift, y: 390 + row * 10 + id * 5 % 3, r: (group === "spentFirst" ? -5 : 5) + (col - 2) * 1.2 + jitter }; }
    const row = Math.floor(order / 11); return { x: 296 + order % 11 * 12.6 + row * 5 + drift, y: 392 + row * 7 + id * 5 % 3, r: -2 + jitter };
  }

  function renderStalks() {
    const colors = { available: "#c6b57a", unusedOne: "#d9c587", left: "#bdad72", right: "#b3a069", takenOne: "#dbc684", countedLeft: "#7c714e", countedRight: "#74694b", remainder: "#d8c381", spentFirst: "#605a44", spentSecond: "#605a44" };
    const stalks = state.visualStalks.map((stalk) => {
      const p = stalkPosition(stalk.group, stalk.order, stalk.id);
      return `<g class="dayan-svg-stalk group-${stalk.group}" style="transform:translate(${p.x}px,${p.y}px) rotate(${p.r}deg)"><line x1="0" y1="-34" x2="0" y2="34" stroke="${colors[stalk.group] || "#c6b57a"}" stroke-width="${stalk.group === "available" ? 5 : 4.5}" stroke-linecap="round"></line></g>`;
    }).join("");
    return `<svg class="dayan-yarrow-svg ${state.phase === "chooseSplit" ? "can-split" : ""} ${state.phase === "reserveOne" ? "is-reserving-one" : ""}" data-dayan-board viewBox="0 0 760 430" role="img" aria-label="可交互蓍草">${stalks}${state.phase === "chooseSplit" ? '<rect class="dayan-split-surface" x="48" y="160" width="664" height="175" fill="transparent"></rect>' : ""}</svg>`;
  }

  function renderProgress() {
    const completed = state.splits.length;
    return `<div class="dayan-progress" aria-label="十八变进度">
      ${Array.from({ length: 18 }, (_, index) => `<i class="${index < completed ? "done" : index === completed ? "current" : ""}" title="第${index + 1}变"></i>`).join("")}
    </div>`;
  }

  function renderAudit() {
    const records = [...(state.envelope?.facts?.records || [])];
    if (state.pendingRecord && !records.some((item) => item.ordinal === state.pendingRecord.ordinal)) records.push(state.pendingRecord);
    if (!records.length) return '<div class="dayan-audit-empty">首变待分</div>';
    return `<div class="dayan-audit-list">${[...records].reverse().slice(0, 6).map((item) => `
      <div><strong>${item.lineIndex}.${item.changeIndex}</strong><span>${item.availableBefore} → ${item.availableAfter}</span><small>左 ${item.leftCount} / 右 ${item.rightCount} / 挂一 / 余 ${item.leftRemainder}+${item.rightRemainder}</small></div>`).join("")}</div>`;
  }

  function renderCasting() {
    const next = state.envelope?.facts?.next;
    const records = [...(state.envelope?.facts?.records || [])];
    if (state.pendingRecord && !records.some((item) => item.ordinal === state.pendingRecord.ordinal)) records.push(state.pendingRecord);
    const last = records[records.length - 1];
    const completedLines = state.envelope?.facts?.completedLines || [];
    const provisionalLines = completedLines.map((value, index) => ({
      index: index + 1,
      value,
      name: ({ 6: "老阴", 7: "少阳", 8: "少阴", 9: "老阳" })[value],
      polarity: value === 7 || value === 9 ? "yang" : "yin",
      moving: value === 6 || value === 9,
    }));
    return `<section class="dayan-ritual dayan-immersive">
      <header class="dayan-ritual-bar">
        <div><span>${escapeHtml(state.question)}</span><strong>${phaseTitle()}</strong><small>${next ? `第 ${next.lineIndex} 爻 · 第 ${next.changeIndex} 变` : "六爻已成"}</small></div>
        <div class="dayan-toolbar"><button type="button" data-action="undo" ${state.splits.length ? "" : "disabled"} title="撤回一变">↶</button><button type="button" data-action="restart">重新起卦</button></div>
      </header>
      <section class="dayan-table-scene"><div class="dayan-wood-table">${renderStalks()}</div></section>
      <aside class="dayan-manual-records">
        <header><span>札记</span><strong>${records.length} / 18</strong></header>
        <div class="dayan-current-status"><span>当前：第 ${next?.lineIndex ?? 6} 爻 · 第 ${next?.changeIndex ?? 3} 变</span><strong>${phaseTitle()}</strong><small>${last ? `去 ${last.removedCount} 策，余 ${last.availableAfter}` : "五十策，虚一不用"}</small></div>
        <div class="dayan-lines provisional">${[...provisionalLines].reverse().map((line) => lineGlyph(line, true)).join("") || '<div class="dayan-line-placeholder">尚未成爻</div>'}</div>
        ${renderProgress()}
        ${renderAudit()}
      </aside>
    </section>`;
  }

  function hexagramBlock(gua, label, lines) {
    return `<article class="dayan-gua">
      <header><span>${label}</span><strong>${escapeHtml(gua.name)}</strong><small>${gua.upperTrigram}上${gua.lowerTrigram}下 · ${gua.nature}</small></header>
      <div class="dayan-lines">${[...lines].reverse().map((line) => lineGlyph(line, true)).join("")}</div>
      <p>${escapeHtml(gua.judgment)}</p>
    </article>`;
  }

  function renderResult() {
    const result = state.envelope.facts.result;
    const changedLines = result.lines.map((line) => ({
      ...line,
      polarity: line.moving ? (line.polarity === "yang" ? "yin" : "yang") : line.polarity,
      moving: false,
      name: line.moving ? (line.polarity === "yang" ? "少阴" : "少阳") : line.name,
    }));
    return `<section class="dayan-result">
      <header class="dayan-result-head">
        <div><span>${escapeHtml(result.question)}</span><h3>${escapeHtml(result.primary.name)}${result.movingLines.length ? ` · ${result.movingLines.join("、")}爻动` : " · 静卦"}</h3></div>
        <div class="dayan-toolbar"><button type="button" data-action="share" title="导出 PNG">⇩</button><button type="button" data-action="restart">再起一卦</button></div>
      </header>
      <div class="dayan-result-grid">
        ${hexagramBlock(result.primary, "本卦", result.lines)}
        <div class="dayan-change-mark" aria-hidden="true">之</div>
        ${hexagramBlock(result.changed, "之卦", changedLines)}
      </div>
      <div class="dayan-text-layout">
        <section class="dayan-selected"><header><span>朱熹动爻取辞法</span><strong>本次取辞</strong></header>${result.selectedTexts.map((item) => `
          <article class="${item.priority}"><span>${item.priority === "primary" ? "主断" : "参看"} · ${escapeHtml(item.label)}</span><p>${escapeHtml(item.text)}</p></article>`).join("")}</section>
        <aside class="dayan-related"><header><span>卦象关系</span><strong>互 · 错 · 综</strong></header>
          <dl><div><dt>互卦</dt><dd>${escapeHtml(result.nuclear.name)}</dd></div><div><dt>错卦</dt><dd>${escapeHtml(result.opposite.name)}</dd></div><div><dt>综卦</dt><dd>${escapeHtml(result.reversed.name)}</dd></div></dl>
          <small>${escapeHtml(state.envelope.fingerprint)}</small>
        </aside>
      </div>
      <section class="dayan-ai">
        <header><div><span>应用内六爻模型</span><strong>AI 解读</strong></div><button type="button" data-action="interpret" ${state.aiBusy ? "disabled" : ""}>${state.aiBusy ? "解读中…" : "生成解读"}</button></header>
        ${state.aiText ? `<div class="dayan-ai-text">${escapeHtml(state.aiText).replace(/\n/g, "<br>")}</div>
          <form data-dayan-follow><input name="followUp" maxlength="200" placeholder="继续追问"><button type="submit">追问</button></form>` : '<div class="dayan-ai-empty">确定性盘面已完成，AI 为可选解释层。</div>'}
      </section>
      <details class="dayan-ledger"><summary>十八变数据账本</summary><div>${state.envelope.facts.records.map((item) => `<p><b>${item.lineIndex}.${item.changeIndex}</b><span>${item.availableBefore} 策</span><span>分 ${item.leftCount}/${item.rightCount}</span><span>去 ${item.removedCount}</span><strong>余 ${item.availableAfter}</strong></p>`).join("")}</div></details>
    </section>`;
  }

  function renderRitual() {
    if (!state.casting) return renderStarter();
    if (state.envelope?.facts?.result) return renderResult();
    return renderCasting();
  }

  function sortHistory(items) {
    return [...items].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function renderHistory() {
    const items = sortHistory(readHistory());
    if (!items.length) return '<section class="dayan-empty-view"><strong>尚无筮例</strong><span>完成六爻十八变后自动留存。</span></section>';
    return `<section class="dayan-history"><header><div><span>本机数据</span><h3>筮例记录</h3></div><strong>${items.length} / ${MAX_HISTORY}</strong></header>
      <div class="dayan-history-list">${items.map((item) => {
        const result = item.envelope?.facts?.result;
        const due = Date.now() - new Date(item.createdAt).valueOf() >= 21 * 86400000;
        return `<article data-history-id="${escapeHtml(item.id)}" class="${item.pinned ? "pinned" : ""}">
          <button type="button" class="dayan-history-open" data-action="open-history">
            <span>${formatTime(item.createdAt)}${due ? " · 待复盘" : ""}</span><strong>${escapeHtml(item.question)}</strong><small>${escapeHtml(result?.primary?.name || "")} ${result?.movingLines?.length ? `→ ${escapeHtml(result.changed.name)}` : "· 静卦"}</small>
          </button>
          <div class="dayan-history-tools"><button type="button" data-action="pin" title="${item.pinned ? "取消置顶" : "置顶"}">${item.pinned ? "★" : "☆"}</button><button type="button" data-action="delete" title="删除">×</button></div>
          <textarea data-history-note maxlength="140" placeholder="复盘批注">${escapeHtml(item.note || "")}</textarea>
        </article>`;
      }).join("")}</div></section>`;
  }

  function renderCatalog() {
    const query = state.catalogQuery.trim().toLowerCase();
    const list = state.catalog.filter((gua) => !query || [gua.name, gua.code, gua.upperTrigram, gua.lowerTrigram, gua.nature, gua.judgment].join(" ").toLowerCase().includes(query));
    return `<section class="dayan-catalog"><header><div><span>taibu-core 3.5.0</span><h3>六十四卦资料库</h3></div><label><span>检索</span><input data-catalog-query value="${escapeHtml(state.catalogQuery)}" placeholder="卦名、卦象或卦辞"></label></header>
      <div class="dayan-catalog-grid">${list.map((gua) => `<details><summary><i>${gua.code.replace(/1/g, "⚊").replace(/0/g, "⚋")}</i><strong>${escapeHtml(gua.name)}</strong><span>${gua.upperTrigram}上${gua.lowerTrigram}下</span></summary><p>${escapeHtml(gua.judgment)}</p><p class="image">${escapeHtml(gua.image)}</p><ol>${gua.lineTexts.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ol></details>`).join("")}</div>
      ${list.length ? "" : '<div class="dayan-empty-view"><strong>未检索到卦象</strong></div>'}</section>`;
  }

  async function ensureCatalog() {
    if (state.catalog.length || !window.jiji?.getDeterministicCatalog) return;
    try { state.catalog = await window.jiji.getDeterministicCatalog({ catalog: "dayan" }); }
    catch (error) { showError(error); }
  }

  function render() {
    const page = document.getElementById(PAGE_ID);
    if (!page) return;
    page.querySelectorAll(".dayan-tabs [data-view]").forEach((button) => button.classList.toggle("active", button.dataset.view === state.view));
    const count = page.querySelector("[data-history-count]");
    if (count) count.textContent = String(readHistory().length);
    const stage = page.querySelector(".dayan-stage");
    if (!stage) return;
    const shell = page.querySelector(".dayan-shell");
    shell?.classList.toggle("is-entrance", state.view === "ritual" && !state.casting);
    shell?.classList.toggle("is-casting", state.view === "ritual" && state.casting && !state.envelope?.facts?.result);
    shell?.classList.toggle("is-result", state.view === "ritual" && Boolean(state.envelope?.facts?.result));
    stage.innerHTML = state.view === "history" ? renderHistory() : state.view === "catalog" ? renderCatalog() : renderRitual();
  }

  async function runInterpretation(followUpQuestion) {
    const result = state.envelope?.facts?.result;
    if (!result || state.aiBusy) return;
    state.aiBusy = true;
    render();
    try {
      if (!window.jiji?.interpretChart) throw new Error("应用内 AI 接口尚未加载");
      const response = await window.jiji.interpretChart({
        system: "liuyao",
        method: "dayan-yarrow",
        question: state.question,
        followUpQuestion: followUpQuestion || undefined,
        previousInterpretation: followUpQuestion ? state.aiText : undefined,
        chart: {
          method: "大衍筮法",
          primaryHexagram: result.primary,
          changedHexagram: result.changed,
          movingLines: result.movingLines,
          lines: result.lines,
          selectedTexts: result.selectedTexts,
          relatedHexagrams: { nuclear: result.nuclear, opposite: result.opposite, reversed: result.reversed },
          calculationFingerprint: state.envelope.fingerprint,
        },
      });
      const nextText = String(response?.content || "").trim();
      state.aiText = followUpQuestion ? `${state.aiText}\n\n追问：${followUpQuestion}\n${nextText}` : nextText;
      updateCurrentRecord({ aiText: state.aiText });
    } catch (error) {
      showError(error);
    } finally {
      state.aiBusy = false;
      render();
    }
  }

  function exportPoster() {
    const result = state.envelope?.facts?.result;
    if (!result) return;
    const canvas = document.createElement("canvas");
    canvas.width = 1080;
    canvas.height = 1440;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f2eee4";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#173f37";
    ctx.fillRect(0, 0, canvas.width, 24);
    ctx.font = "32px sans-serif";
    ctx.fillText("Jun易·源 · 大衍筮法", 72, 92);
    ctx.fillStyle = "#232824";
    ctx.font = "bold 54px serif";
    ctx.fillText(result.primary.name, 72, 190);
    ctx.font = "28px sans-serif";
    ctx.fillStyle = "#66706a";
    ctx.fillText(result.movingLines.length ? `${result.movingLines.join("、")}爻动 · 之 ${result.changed.name}` : "静卦", 72, 238);
    wrapCanvasText(ctx, result.question, 72, 320, 936, 44, "36px sans-serif", "#232824");
    drawCanvasHexagram(ctx, result.lines, 72, 470);
    ctx.font = "bold 28px sans-serif";
    ctx.fillStyle = "#9d4438";
    ctx.fillText("取辞", 72, 880);
    let y = 936;
    result.selectedTexts.forEach((item) => {
      ctx.font = "24px sans-serif";
      ctx.fillStyle = "#5c665f";
      ctx.fillText(item.label, 72, y);
      y = wrapCanvasText(ctx, item.text, 72, y + 42, 936, 38, "27px serif", "#232824") + 26;
    });
    ctx.font = "20px monospace";
    ctx.fillStyle = "#7e857f";
    ctx.fillText(state.envelope.fingerprint, 72, 1362);
    const anchor = document.createElement("a");
    anchor.download = `大衍筮法-${result.primary.name}-${new Date().toISOString().slice(0, 10)}.png`;
    anchor.href = canvas.toDataURL("image/png");
    anchor.click();
  }

  function wrapCanvasText(ctx, text, x, y, maxWidth, lineHeight, font, color) {
    ctx.font = font;
    ctx.fillStyle = color;
    let line = "";
    for (const char of String(text)) {
      if (ctx.measureText(line + char).width > maxWidth && line) {
        ctx.fillText(line, x, y);
        line = char;
        y += lineHeight;
      } else line += char;
    }
    if (line) ctx.fillText(line, x, y);
    return y;
  }

  function drawCanvasHexagram(ctx, lines, x, y) {
    [...lines].reverse().forEach((line, index) => {
      const top = y + index * 62;
      ctx.fillStyle = line.moving ? "#9d4438" : "#173f37";
      if (line.polarity === "yang") ctx.fillRect(x, top, 360, 22);
      else { ctx.fillRect(x, top, 158, 22); ctx.fillRect(x + 202, top, 158, 22); }
      ctx.font = "22px sans-serif";
      ctx.fillText(`${line.index} ${line.name}`, x + 400, top + 20);
    });
  }

  async function onPageClick(event) {
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      state.view = viewButton.dataset.view;
      if (state.view === "catalog") await ensureCatalog();
      render();
      return;
    }
    const historyArticle = event.target.closest("[data-history-id]");
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (event.target.closest("[data-dayan-board]")) return performSplit(event);
    if (!action) return;
    if (action === "undo") return undoChange();
    if (action === "restart") {
      clearAnimationTimers(); state.casting = false; state.splits = []; state.envelope = null; state.aiText = ""; state.currentId = null; state.phase = "idle"; state.visualStalks = []; state.pendingRecord = null; state.busy = false; render(); return;
    }
    if (action === "interpret") return runInterpretation();
    if (action === "share") return exportPoster();
    if (!historyArticle) return;
    const history = readHistory();
    const id = historyArticle.dataset.historyId;
    const item = history.find((entry) => entry.id === id);
    if (action === "open-history" && item) {
      state.question = item.question; state.splits = [...item.splits]; state.envelope = item.envelope; state.aiText = item.aiText || ""; state.currentId = item.id; state.casting = true; state.view = "ritual"; render();
    } else if (action === "pin" && item) {
      if (!item.pinned && history.filter((entry) => entry.pinned).length >= MAX_PINNED) { showError(new Error(`最多置顶 ${MAX_PINNED} 条记录`)); return; }
      item.pinned = !item.pinned; writeHistory(history); render();
    } else if (action === "delete") {
      writeHistory(history.filter((entry) => entry.id !== id)); render();
    }
  }

  function onPageInput(event) {
    if (event.target.id === "dayan-question") {
      state.question = event.target.value;
      safeSet(DRAFT_KEY, state.question);
      event.target.classList.remove("invalid");
    }
    if (event.target.matches("[data-catalog-query]")) {
      state.catalogQuery = event.target.value;
      const position = event.target.selectionStart;
      render();
      const next = document.querySelector("[data-catalog-query]");
      next?.focus();
      next?.setSelectionRange(position, position);
    }
    if (event.target.matches("[data-history-note]")) {
      const id = event.target.closest("[data-history-id]")?.dataset.historyId;
      const history = readHistory();
      const item = history.find((entry) => entry.id === id);
      if (item) { item.note = event.target.value.slice(0, 140); writeHistory(history); }
    }
  }

  document.addEventListener("submit", async (event) => {
    if (!event.target.closest(`#${PAGE_ID}`)) return;
    if (event.target.matches("[data-dayan-start]")) { event.preventDefault(); await beginCast(); }
    if (event.target.matches("[data-dayan-follow]")) {
      event.preventDefault();
      const input = event.target.elements.namedItem("followUp");
      const text = String(input?.value || "").trim();
      if (text) await runInterpretation(text);
    }
  });

  function install() {
    const shell = document.querySelector("main.shell");
    if (!shell) return false;
    ensureNavigation(shell);
    ensurePage(shell);
    bindExistingNavigation(shell);
    return true;
  }

  if (!install()) {
    const observer = new MutationObserver(() => { if (install()) observer.disconnect(); });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
