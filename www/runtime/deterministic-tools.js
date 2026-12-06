(function () {
  "use strict";

  const PAGE_ID = "jiji-deterministic-tools";
  const ACTIVE_CLASS = "jiji-deterministic-active";
  const LAST_TOOL_KEY = "jiji.deterministic.lastTool.v1";
  const tools = [
    ["ziwei", "紫微", "十二宫"],
    ["qimen", "奇门", "九宫局"],
    ["taiyi", "太乙", "六计四法"],
    ["qizheng", "七政四余", "星体躔度"],
    ["tarot", "塔罗", "78 张牌"],
    ["yangzhai", "阳宅", "户型九宫"],
    ["almanac", "黄历择日", "日课筛选"]
  ];
  const evidenceStatus = {
    ziwei: ["规则引擎", "待金盘对照", "十二宫与星曜来自锁定规则库；经度与流派口径会影响结果。"],
    qimen: ["规则引擎", "待金盘对照", "转盘、拆补与茅山按锁定规则计算；须按同一流派样本验收。"],
    taiyi: ["固定版本", "待金盘对照", "固定提交与兼容修复均可追踪；古法组合须按同一版本样本验收。"],
    qizheng: ["星历计算", "七曜 ±1′", "日月五星使用 Astronomy Engine；七曜目标精度为一角分内，四余另受历元口径影响。"],
    tarot: ["种子抽牌", "非精度项", "完整 78 张牌按种子洗牌；相同输入复现相同牌序。"],
    yangzhai: ["结构规则", "人工标注", "九宫计算使用人工确认的方向、入口与房间坐标。"],
    almanac: ["历法对照", "宜忌分流派", "公农历日期可独立核对；宜忌与择日评分属于锁定规则口径。"]
  };
  let previousTitle = "";
  let previousIntro = "";
  let activeTool = "ziwei";

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
  }

  function today() {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function nowTime() {
    const date = new Date();
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  function addDays(dateText, days) {
    const date = new Date(`${dateText}T00:00:00`);
    date.setDate(date.getDate() + days);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function safeStorageGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }

  function safeStorageSet(key, value) {
    try { localStorage.setItem(key, value); } catch {}
  }

  function formStorageKey(tool) {
    return `jiji.deterministic.form.${tool}.v1`;
  }

  function restoreForm(form, tool) {
    let values = {};
    try { values = JSON.parse(safeStorageGet(formStorageKey(tool), "{}")); } catch {}
    Object.entries(values).forEach(([name, value]) => {
      const field = form.elements.namedItem(name);
      if (!field || field.type === "file") return;
      if (field.type === "checkbox") field.checked = Boolean(value);
      else field.value = value;
    });
    form.addEventListener("input", () => {
      const next = {};
      form.querySelectorAll("input[name],select[name],textarea[name]").forEach((field) => {
        if (field.type === "file") return;
        next[field.name] = field.type === "checkbox" ? field.checked : field.value;
      });
      safeStorageSet(formStorageKey(tool), JSON.stringify(next));
    });
  }

  function createPage() {
    const page = document.createElement("div");
    page.id = PAGE_ID;
    page.className = "workspace-scroll deterministic-scroll";
    page.hidden = true;
    page.setAttribute("aria-hidden", "true");
    page.innerHTML = `
      <div class="det-shell">
        <header class="det-header">
          <div><span class="det-kicker">确定性排盘内核</span><h2>玄学工具</h2></div>
          <div class="det-status"><i></i><span>规则引擎</span><strong>证据分级</strong></div>
        </header>
        <nav class="det-tabs" aria-label="玄学工具分类"></nav>
        <main class="det-stage"></main>
      </div>`;
    const tabs = page.querySelector(".det-tabs");
    tools.forEach(([key, label, meta]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.tool = key;
      button.innerHTML = `<strong>${label}</strong><small>${meta}</small>`;
      button.addEventListener("click", () => renderTool(key));
      tabs.appendChild(button);
    });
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
    if (nav.querySelector("[data-jiji-deterministic-nav]")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "det-nav-button";
    button.dataset.jijiDeterministicNav = "true";
    button.title = "玄学工具";
    button.innerHTML = '<b aria-hidden="true">盘</b><span>玄学工具</span>';
    button.addEventListener("click", openPage);
    if (mainSection) {
      mainSection.appendChild(button);
      normalizeMainWorkspaceExtensions(mainSection);
    } else {
      const section = document.createElement("div");
      section.className = "nav-section";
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

  function openPage() {
    const shell = document.querySelector("main.shell");
    const page = document.getElementById(PAGE_ID);
    if (!shell || !page) return;
    shell.querySelectorAll(".workspace > .workspace-scroll").forEach((node) => {
      if (node !== page) {
        node.dataset.detWasHidden = String(node.hidden);
        node.hidden = true;
        node.setAttribute("aria-hidden", "true");
      }
    });
    page.hidden = false;
    page.setAttribute("aria-hidden", "false");
    shell.classList.add(ACTIVE_CLASS);
    shell.querySelectorAll(".sidebar nav button").forEach((button) => {
      button.dataset.detWasActive = String(button.classList.contains("active"));
      button.classList.toggle("active", button.classList.contains("det-nav-button"));
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    previousTitle = title?.textContent || "";
    previousIntro = intro?.textContent || "";
    if (title) title.textContent = "玄学工具";
    if (intro) intro.textContent = "紫微、奇门、太乙、七政四余、塔罗、阳宅与黄历择日。";
    renderTool(safeStorageGet(LAST_TOOL_KEY, "ziwei"));
  }

  function leavePage() {
    const shell = document.querySelector("main.shell");
    if (!shell?.classList.contains(ACTIVE_CLASS)) return;
    const page = document.getElementById(PAGE_ID);
    if (page) {
      page.hidden = true;
      page.setAttribute("aria-hidden", "true");
    }
    shell.querySelectorAll(".workspace > .workspace-scroll:not(.deterministic-scroll)").forEach((node) => {
      if (node.dataset.detWasHidden === undefined) return;
      node.hidden = node.dataset.detWasHidden === "true";
      node.setAttribute("aria-hidden", String(node.hidden));
      delete node.dataset.detWasHidden;
    });
    shell.querySelectorAll(".sidebar nav button").forEach((button) => {
      if (button.dataset.detWasActive === undefined) return;
      button.classList.toggle("active", button.dataset.detWasActive === "true");
      delete button.dataset.detWasActive;
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    if (title) title.textContent = previousTitle;
    if (intro) intro.textContent = previousIntro;
    shell.classList.remove(ACTIVE_CLASS);
  }

  function bindExistingNavigation(shell) {
    shell.querySelectorAll(".sidebar nav button:not(.det-nav-button)").forEach((button) => {
      if (button.dataset.detBound) return;
      button.dataset.detBound = "true";
      button.addEventListener("click", leavePage, { capture: true });
    });
  }

  function field(label, control, wide) {
    return `<label class="det-field${wide ? " det-wide" : ""}"><span>${label}</span>${control}</label>`;
  }

  function frame(title, meta, formHtml) {
    return `<section class="det-workbench">
      <aside class="det-input"><header><span>${meta}</span><h3>${title}</h3></header>${formHtml}</aside>
      <section class="det-output" data-det-output><div class="det-empty"><strong>等待起盘</strong><span>填写参数后开始计算</span></div></section>
    </section>`;
  }

  function actions(label) {
    return `<div class="det-actions"><button type="submit" class="det-primary">${label}</button><button type="reset">重置</button></div>`;
  }

  function bindForm(tool, handler) {
    const form = document.querySelector(`#${PAGE_ID} form[data-tool="${tool}"]`);
    if (!form) return;
    restoreForm(form, tool);
    form.addEventListener("reset", () => setTimeout(() => safeStorageSet(formStorageKey(tool), "{}"), 0));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const output = document.querySelector(`#${PAGE_ID} [data-det-output]`);
      output.innerHTML = '<div class="det-loading"><i></i><strong>正在计算盘面</strong></div>';
      try {
        if (!window.jiji?.calculateDeterministic) throw new Error("确定性 IPC 尚未加载，请重启软件");
        const result = await handler(form, event.submitter);
        output.innerHTML = renderResult(tool, result);
      } catch (error) {
        output.innerHTML = `<div class="det-error"><strong>计算中断</strong><span>${escapeHtml(error?.message || error)}</span></div>`;
      }
    });
  }

  function calculate(engine, input) {
    return window.jiji.calculateDeterministic({ engine, input });
  }

  function renderTool(key) {
    if (!tools.some(([tool]) => tool === key)) key = "ziwei";
    activeTool = key;
    safeStorageSet(LAST_TOOL_KEY, key);
    document.querySelectorAll(`#${PAGE_ID} .det-tabs button`).forEach((button) => button.classList.toggle("active", button.dataset.tool === key));
    const status = document.querySelector(`#${PAGE_ID} .det-status`);
    if (status) {
      const [source, evidence, detail] = evidenceStatus[key];
      status.querySelector("span").textContent = source;
      status.querySelector("strong").textContent = evidence;
      status.title = detail;
      status.setAttribute("aria-label", `${source}，${evidence}。${detail}`);
    }
    const stage = document.querySelector(`#${PAGE_ID} .det-stage`);
    if (!stage) return;
    const renderers = { ziwei: renderZiwei, qimen: renderQimen, taiyi: renderTaiyi, qizheng: renderQizheng, tarot: renderTarot, yangzhai: renderYangzhai, almanac: renderAlmanac };
    renderers[key](stage);
  }

  function renderZiwei(stage) {
    stage.innerHTML = frame("紫微斗数", "十二宫命盘", `<form class="det-form" data-tool="ziwei">
      ${field("出生日期", `<input name="birthDate" type="date" value="1990-01-01" required>`)}
      ${field("出生时间", `<input name="birthTime" type="time" value="08:00" required>`)}
      ${field("性别", `<select name="gender"><option value="male">男</option><option value="female">女</option></select>`)}
      ${field("历法", `<select name="calendarType"><option value="solar">公历</option><option value="lunar">农历</option></select>`)}
      ${field("出生经度", `<input name="longitude" type="number" min="-180" max="180" step="0.0001" placeholder="121.4737">`)}
      ${field("闰月", `<label class="det-check"><input name="isLeapMonth" type="checkbox"><span>按农历闰月</span></label>`)}
      ${actions("排紫微盘")}</form>`);
    bindForm("ziwei", (form) => {
      const data = new FormData(form);
      const longitude = data.get("longitude");
      return calculate("ziwei", {
        birthDate: data.get("birthDate"), birthTime: data.get("birthTime"), gender: data.get("gender"),
        calendarType: data.get("calendarType"), isLeapMonth: data.get("isLeapMonth") === "on",
        ...(longitude ? { longitude: Number(longitude) } : {})
      });
    });
  }

  function renderQimen(stage) {
    stage.innerHTML = frame("奇门遁甲", "转盘九宫", `<form class="det-form" data-tool="qimen">
      ${field("起局日期", `<input name="date" type="date" value="${today()}" required>`)}
      ${field("当地时间", `<input name="time" type="time" value="${nowTime()}" required>`)}
      ${field("定局法", `<select name="juMethod"><option value="chaibu">拆补</option><option value="maoshan">茅山</option></select>`)}
      ${field("值符寄宫", `<select name="zhiFuJiGong"><option value="ji_wugong">寄五宫</option><option value="ji_liuyi">寄坤二宫</option></select>`)}
      ${field("所问事项", `<textarea name="question" maxlength="300" placeholder="事业、财运、关系、出行等"></textarea>`, true)}
      ${actions("起奇门局")}</form>`);
    bindForm("qimen", (form) => {
      const data = new FormData(form);
      return calculate("qimen", Object.fromEntries(data));
    });
  }

  function renderTaiyi(stage) {
    stage.innerHTML = frame("太乙神数", "六计四法", `<form class="det-form" data-tool="taiyi">
      ${field("起局日期", `<input name="date" type="date" value="${today()}" required>`)}
      ${field("当地时间", `<input name="time" type="time" value="${nowTime()}" required>`)}
      ${field("计式", `<select name="mode"><option value="year">年计</option><option value="month">月计</option><option value="day" selected>日计</option><option value="hour">時計</option><option value="minute">分计</option><option value="life">命法</option></select>`)}
      ${field("积年法", `<select name="method"><option value="tongzong">统宗宝鉴</option><option value="jinjing">金镜式经</option><option value="taojin">淘金歌</option><option value="taiyiju">太乙局</option></select>`)}
      ${field("命法性别", `<select name="gender"><option value="male">男</option><option value="female">女</option></select>`)}
      ${field("命法落宫", `<select name="lifePlate"><option value="hour">正统時計</option><option value="minute">分计扩展</option></select>`)}
      ${actions("起太乙盘")}</form>`);
    bindForm("taiyi", (form) => {
      const data = Object.fromEntries(new FormData(form));
      if (data.mode !== "life") { delete data.gender; delete data.lifePlate; }
      return calculate("taiyi", data);
    });
  }

  function renderQizheng(stage) {
    stage.innerHTML = frame("七政四余", "地心真黄道", `<form class="det-form" data-tool="qizheng">
      ${field("日期", `<input name="date" type="date" value="${today()}" required>`)}
      ${field("当地时间", `<input name="time" type="time" value="${nowTime()}" required>`)}
      ${field("时区分钟", `<input name="timezoneOffsetMinutes" type="number" min="-840" max="840" value="480" required>`)}
      ${field("经度", `<input name="longitude" type="number" min="-180" max="180" step="0.0001" value="121.4737" required>`)}
      ${field("纬度", `<input name="latitude" type="number" min="-90" max="90" step="0.0001" value="31.2304" required>`)}
      ${field("紫气历元日期", `<input name="ziqiDate" type="date">`)}
      ${field("紫气历元黄经", `<input name="ziqiLongitude" type="number" step="0.0001" value="0">`)}
      ${field("紫气周期年", `<input name="ziqiCycle" type="number" min="1" step="0.01" value="28">`)}
      ${actions("计算躔度")}</form>`);
    bindForm("qizheng", (form) => {
      const data = Object.fromEntries(new FormData(form));
      const input = {
        date: data.date, time: data.time, timezoneOffsetMinutes: Number(data.timezoneOffsetMinutes),
        longitude: Number(data.longitude), latitude: Number(data.latitude)
      };
      if (data.ziqiDate) input.ziqiEpoch = { date: data.ziqiDate, longitude: Number(data.ziqiLongitude), tropicalYearsPerCycle: Number(data.ziqiCycle) };
      return calculate("qizheng", input);
    });
  }

  function renderTarot(stage) {
    stage.innerHTML = frame("完整塔罗", "RWS 78 张", `<form class="det-form" data-tool="tarot">
      ${field("牌阵", `<select name="spread"><option value="single">单张</option><option value="three" selected>三张时间流</option><option value="decision">决策</option><option value="celtic-cross">凯尔特十字</option><option value="relationship">关系</option><option value="career">事业</option><option value="horseshoe">马蹄</option><option value="year-ahead">年度</option><option value="chakra">七脉轮</option><option value="custom">自定义</option></select>`)}
      ${field("种子", `<input name="seed" value="${Date.now().toString(36)}" required>`)}
      ${field("所问事项", `<textarea name="question" maxlength="500" placeholder="写下一件具体事情"></textarea>`, true)}
      ${field("自定义位置", `<input name="customPositions" placeholder="现状,阻力,行动">`, true)}
      ${field("正逆位", `<label class="det-check"><input name="allowReversed" type="checkbox" checked><span>启用逆位</span></label>`)}
      ${actions("洗牌抽牌")}</form>`);
    bindForm("tarot", (form) => {
      const data = new FormData(form);
      return calculate("tarot", {
        spread: data.get("spread"), seed: data.get("seed"), question: data.get("question"),
        allowReversed: data.get("allowReversed") === "on",
        customPositions: String(data.get("customPositions") || "").split(/[,，]/).map((item) => item.trim()).filter(Boolean)
      });
    });
  }

  function renderYangzhai(stage) {
    stage.innerHTML = frame("阳宅户型", "方向与九宫", `<form class="det-form det-plan-form" data-tool="yangzhai">
      ${field("户型图", `<input name="planImage" type="file" accept="image/png,image/jpeg,image/webp">`, true)}
      <div class="det-plan-board det-wide"><canvas width="720" height="480"></canvas><div class="det-plan-tools">
        <button type="button" data-mark="northFrom">北线起点</button><button type="button" data-mark="northTo">北线终点</button><button type="button" data-mark="entrance">入户门</button><button type="button" data-mark="kitchen">厨房</button><button type="button" data-mark="master-bedroom">主卧</button><button type="button" data-mark="bathroom">卫生间</button><button type="button" data-mark="balcony">阳台</button><button type="button" data-clear>清除标记</button>
      </div><small data-plan-status>正北朝上</small></div>
      ${field("页面上方", `<select name="topDirection"><option value="north">北</option><option value="northeast">东北</option><option value="east">东</option><option value="southeast">东南</option><option value="south">南</option><option value="southwest">西南</option><option value="west">西</option><option value="northwest">西北</option></select>`)}
      ${field("房屋坐向", `<select name="facing"><option value="south">坐北朝南</option><option value="north">坐南朝北</option><option value="east">坐西朝东</option><option value="west">坐东朝西</option><option value="southeast">朝东南</option><option value="southwest">朝西南</option><option value="northeast">朝东北</option><option value="northwest">朝西北</option></select>`)}
      ${field("建造年份", `<input name="constructionYear" type="number" min="1800" max="2199" placeholder="2024">`)}
      ${field("分析年份", `<input name="analysisYear" type="number" min="1900" max="2199" value="${new Date().getFullYear()}" required>`)}
      ${field("房屋用途", `<select name="dwellingUse"><option value="home">住宅</option><option value="office">办公</option><option value="shop">店铺</option><option value="other">其他</option></select>`)}
      ${actions("计算空间九宫")}</form>`);
    const form = document.querySelector(`#${PAGE_ID} form[data-tool="yangzhai"]`);
    const canvas = form.querySelector("canvas");
    const context = canvas.getContext("2d");
    const state = { image: null, active: "entrance", northFrom: null, northTo: null, entrance: null, landmarks: [] };
    const colors = { northFrom: "#208a83", northTo: "#208a83", entrance: "#c94e40", kitchen: "#d18b32", "master-bedroom": "#4f6fb2", bathroom: "#558e9e", balcony: "#6f8e45" };
    function draw() {
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#eef1ee";
      context.fillRect(0, 0, canvas.width, canvas.height);
      if (state.image) {
        const scale = Math.min(canvas.width / state.image.width, canvas.height / state.image.height);
        const width = state.image.width * scale;
        const height = state.image.height * scale;
        context.drawImage(state.image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
      }
      context.strokeStyle = "rgba(50,70,66,.18)";
      context.lineWidth = 1;
      for (let i = 1; i < 3; i += 1) {
        context.beginPath(); context.moveTo(canvas.width * i / 3, 0); context.lineTo(canvas.width * i / 3, canvas.height); context.stroke();
        context.beginPath(); context.moveTo(0, canvas.height * i / 3); context.lineTo(canvas.width, canvas.height * i / 3); context.stroke();
      }
      if (state.northFrom && state.northTo) {
        context.strokeStyle = colors.northFrom; context.lineWidth = 3; context.beginPath();
        context.moveTo(state.northFrom.x * canvas.width, state.northFrom.y * canvas.height);
        context.lineTo(state.northTo.x * canvas.width, state.northTo.y * canvas.height); context.stroke();
      }
      const points = [state.northFrom && ["northFrom", state.northFrom], state.northTo && ["northTo", state.northTo], state.entrance && ["entrance", state.entrance], ...state.landmarks.map((item) => [item.kind, item.point])].filter(Boolean);
      points.forEach(([kind, point]) => {
        context.fillStyle = colors[kind] || "#273d38"; context.beginPath(); context.arc(point.x * canvas.width, point.y * canvas.height, 7, 0, Math.PI * 2); context.fill();
      });
    }
    form.querySelectorAll("[data-mark]").forEach((button) => button.addEventListener("click", () => {
      state.active = button.dataset.mark;
      form.querySelectorAll("[data-mark]").forEach((item) => item.classList.toggle("active", item === button));
      form.querySelector("[data-plan-status]").textContent = `当前标记：${button.textContent}`;
    }));
    form.querySelector("[data-clear]").addEventListener("click", () => { state.northFrom = state.northTo = state.entrance = null; state.landmarks = []; draw(); });
    canvas.addEventListener("click", (event) => {
      const rect = canvas.getBoundingClientRect();
      const point = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
      if (["northFrom", "northTo", "entrance"].includes(state.active)) state[state.active] = point;
      else {
        const index = state.landmarks.findIndex((item) => item.kind === state.active);
        const item = { kind: state.active, point };
        if (index >= 0) state.landmarks[index] = item; else state.landmarks.push(item);
      }
      draw();
    });
    form.elements.planImage.addEventListener("change", () => {
      const file = form.elements.planImage.files?.[0];
      if (!file) return;
      const image = new Image();
      image.onload = () => { state.image = image; draw(); URL.revokeObjectURL(image.src); };
      image.src = URL.createObjectURL(file);
    });
    draw();
    restoreForm(form, "yangzhai");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const output = document.querySelector(`#${PAGE_ID} [data-det-output]`);
      output.innerHTML = '<div class="det-loading"><i></i><strong>正在计算盘面</strong></div>';
      try {
        const data = Object.fromEntries(new FormData(form));
        delete data.planImage;
        const input = {
          mode: "plan", topDirection: data.topDirection, facing: data.facing,
          analysisYear: Number(data.analysisYear), dwellingUse: data.dwellingUse,
          landmarks: state.landmarks,
          ...(data.constructionYear ? { constructionYear: Number(data.constructionYear) } : {}),
          ...(state.entrance ? { entrance: state.entrance } : {}),
          ...(state.northFrom && state.northTo ? { northLine: { from: state.northFrom, to: state.northTo } } : {})
        };
        output.innerHTML = renderResult("yangzhai", await calculate("yangzhai", input));
      } catch (error) {
        output.innerHTML = `<div class="det-error"><strong>计算中断</strong><span>${escapeHtml(error?.message || error)}</span></div>`;
      }
    });
  }

  function renderAlmanac(stage) {
    stage.innerHTML = frame("黄历与择日", "逐日证据评分", `<form class="det-form" data-tool="almanac">
      ${field("单日黄历", `<input name="date" type="date" value="${today()}" required>`)}
      ${field("出生日期", `<input name="birthDate" type="date">`)}
      <div class="det-actions det-wide"><button type="submit" class="det-primary" data-mode="almanac">查看黄历</button></div>
      <div class="det-divider det-wide"><span>择日范围</span></div>
      ${field("开始日期", `<input name="startDate" type="date" value="${today()}" required>`)}
      ${field("结束日期", `<input name="endDate" type="date" value="${addDays(today(), 14)}" required>`)}
      ${field("事项", `<select name="activity"><option value="wedding">嫁娶</option><option value="move">入宅搬家</option><option value="renovation">修造动土</option><option value="opening">开业交易</option><option value="travel">出行赴任</option><option value="signing">签约纳财</option><option value="burial">安葬</option><option value="medical">求医</option></select>`)}
      ${field("出生年份", `<input name="birthYear" type="number" min="1900" max="2199" placeholder="1990">`)}
      ${field("候选数量", `<input name="top" type="number" min="1" max="31" value="10">`)}
      <div class="det-actions det-wide"><button type="submit" class="det-primary" data-mode="date-selection">开始择日</button><button type="reset">重置</button></div>
    </form>`);
    bindForm("almanac", (form, submitter) => {
      const data = Object.fromEntries(new FormData(form));
      if (submitter?.dataset.mode === "date-selection") {
        return calculate("date-selection", {
          startDate: data.startDate, endDate: data.endDate, activity: data.activity,
          ...(data.birthYear ? { birthYear: Number(data.birthYear) } : {}), top: Number(data.top)
        });
      }
      return calculate("almanac", { date: data.date, ...(data.birthDate ? { birthDate: data.birthDate } : {}) });
    });
  }

  function resultHeader(result, title) {
    const audits = (result.audits || []).map((audit) => `<span class="det-audit ${audit.level}">${escapeHtml(audit.message)}</span>`).join("");
    return `<header class="det-result-head"><div><span>${escapeHtml(result.algorithmVersion)}</span><h3>${title}</h3></div><code>${escapeHtml(result.fingerprint)}</code></header>${audits ? `<div class="det-audits">${audits}</div>` : ""}`;
  }

  function rawDetails(result) {
    let text = JSON.stringify(result, null, 2);
    if (text.length > 80000) text = `${text.slice(0, 80000)}\n...`;
    return `<details class="det-raw"><summary>结构化事实</summary><pre>${escapeHtml(text)}</pre></details>`;
  }

  function renderResult(tool, result) {
    const facts = result.facts || {};
    if (tool === "ziwei") {
      const palaces = (facts.palaces || []).map((palace) => `<article class="det-palace"><header><strong>${escapeHtml(palace.name)}宫</strong><span>${escapeHtml(palace.heavenlyStem)}${escapeHtml(palace.earthlyBranch)}</span></header><b>${escapeHtml((palace.majorStars || []).map((star) => `${star.name}${star.mutagen || ""}`).join(" · ") || "无主星")}</b><small>${escapeHtml((palace.minorStars || []).map((star) => star.name).join("、"))}</small><em>${palace.decadalRange?.join(" - ") || ""}</em></article>`).join("");
      return `${resultHeader(result, "紫微十二宫")}<div class="det-fact-strip"><span>命主<strong>${escapeHtml(facts.lifeMasterStar)}</strong></span><span>身主<strong>${escapeHtml(facts.bodyMasterStar)}</strong></span><span>五行局<strong>${escapeHtml(facts.fiveElement)}</strong></span><span>命宫<strong>${escapeHtml(facts.earthlyBranchOfSoulPalace)}</strong></span></div><div class="det-palace-grid">${palaces}</div>${rawDetails(result)}`;
    }
    if (tool === "qimen") {
      const palaces = [...(facts.palaces || [])].sort((a, b) => a.palaceIndex - b.palaceIndex).map((palace) => `<article class="det-qimen-palace${palace.isKongWang ? " kong" : ""}"><header><strong>${palace.palaceName}宫</strong><span>${palace.direction}</span></header><div><b>${palace.gate}</b><b>${palace.star}</b><b>${palace.deity}</b></div><small>${palace.heavenStem}/${palace.earthStem} · ${(palace.formations || []).join("、")}</small></article>`).join("");
      const dunLabel = facts.dunType === "yin" ? "阴遁" : facts.dunType === "yang" ? "阳遁" : facts.dunType;
      const zhiFuText = facts.zhiFu && typeof facts.zhiFu === "object" ? `${facts.zhiFu.star} · ${facts.zhiFu.palace}宫` : facts.zhiFu;
      const zhiShiText = facts.zhiShi && typeof facts.zhiShi === "object" ? `${facts.zhiShi.gate} · ${facts.zhiShi.palace}宫` : facts.zhiShi;
      return `${resultHeader(result, "奇门九宫")}<div class="det-fact-strip"><span>遁局<strong>${escapeHtml(`${dunLabel}${facts.juNumber}局`)}</strong></span><span>值符<strong>${escapeHtml(zhiFuText)}</strong></span><span>值使<strong>${escapeHtml(zhiShiText)}</strong></span><span>旬首<strong>${escapeHtml(facts.xunShou)}</strong></span></div><div class="det-nine-grid">${palaces}</div>${rawDetails(result)}`;
    }
    if (tool === "taiyi") {
      const summary = ["太乙計", "太乙公式類別", "公元日期", "農曆", "局式", "太乙落宮", "文昌", "始擊", "主算", "客算", "定算", "八門值事"].map((key) => `<div><span>${key}</span><strong>${escapeHtml(typeof facts[key] === "object" ? JSON.stringify(facts[key]) : facts[key])}</strong></div>`).join("");
      const distribution = Object.entries(facts["十六宮分佈"] || {}).map(([palace, items]) => `<article><strong>${escapeHtml(palace)}</strong><span>${escapeHtml(Array.isArray(items) ? items.join("、") : items)}</span></article>`).join("");
      return `${resultHeader(result, "太乙盘面")}<div class="det-summary-grid">${summary}</div>${distribution ? `<div class="det-sixteen-grid">${distribution}</div>` : ""}${rawDetails(result)}`;
    }
    if (tool === "qizheng") {
      const bodies = [...(facts.sevenLuminaries || []), ...Object.values(facts.fourRemainders || {}).filter(Boolean)].map((body) => `<article class="det-body"><b>${escapeHtml(body.name)}</b><strong>${escapeHtml(body.sign)} ${Number(body.degreeInSign).toFixed(2)}°</strong><small>黄经 ${Number(body.longitude).toFixed(4)}°</small></article>`).join("");
      return `${resultHeader(result, "七政四余躔度")}<div class="det-body-grid">${bodies}</div>${rawDetails(result)}`;
    }
    if (tool === "tarot") {
      const cards = (facts.cards || []).map((item, index) => `<article class="det-tarot-card"><span>${String(index + 1).padStart(2, "0")} · ${escapeHtml(item.position)}</span><div aria-hidden="true">${item.orientation === "reversed" ? "逆" : "正"}</div><h4>${escapeHtml(item.card?.nameChinese)}</h4><small>${escapeHtml(item.card?.name)}</small><p>${escapeHtml(item.meaning)}</p></article>`).join("");
      return `${resultHeader(result, escapeHtml(facts.spreadName || "塔罗牌阵"))}<div class="det-tarot-grid">${cards}</div>${rawDetails(result)}`;
    }
    if (tool === "yangzhai") {
      const zones = (facts.zones || []).map((zone) => `<article class="det-zone ${zone.tone}"><header><strong>${escapeHtml(zone.palace)}</strong><span>流年 ${zone.annualStar} · 宅运 ${zone.periodStar ?? "-"}</span></header><b>优先级 ${zone.priority}</b><p>${escapeHtml((zone.factors || []).join("；"))}</p></article>`).join("");
      return `${resultHeader(result, "阳宅九宫")}<div class="det-fact-strip"><span>正北角度<strong>${facts.northAngle}°</strong></span><span>入户宫位<strong>${escapeHtml(facts.entranceZone || "待标记")}</strong></span><span>流年中星<strong>${facts.annualCenterStar}</strong></span><span>宅运<strong>${escapeHtml(facts.period?.label)}</strong></span></div><div class="det-zone-grid">${zones}</div>${rawDetails(result)}`;
    }
    if (result.engine === "date-selection") {
      const candidates = (facts.candidates || []).map((item, index) => `<article class="det-date-row"><div><span>${index + 1}</span><strong>${escapeHtml(item.date)}</strong><small>${escapeHtml(item.lunarDate)} · ${escapeHtml(item.dayGanZhi)}</small></div><b class="${item.score >= 0 ? "good" : "bad"}">${item.score}</b><p>${escapeHtml((item.reasons || []).map((reason) => `${reason.evidence} ${reason.score > 0 ? "+" : ""}${reason.score}`).join("；") || "基础分")}</p><small>宜：${escapeHtml((item.suitable || []).slice(0, 8).join("、"))}</small><small>忌：${escapeHtml((item.avoid || []).slice(0, 8).join("、"))}</small></article>`).join("");
      return `${resultHeader(result, `择日候选 · 已扫描 ${facts.evaluatedDays} 天`)}<div class="det-date-list">${candidates}</div>${rawDetails(result)}`;
    }
    const almanac = facts.almanac || {};
    return `${resultHeader(result, `${escapeHtml(facts.date)} 黄历`)}<div class="det-fact-strip"><span>农历<strong>${escapeHtml(almanac.lunarDate)}</strong></span><span>日柱<strong>${escapeHtml(facts.dayInfo?.ganZhi)}</strong></span><span>冲煞<strong>${escapeHtml(almanac.chongSha)}</strong></span><span>值神<strong>${escapeHtml(`${almanac.tianShen}·${almanac.tianShenLuck}`)}</strong></span></div><div class="det-almanac-lists"><section class="good"><h4>宜</h4><p>${escapeHtml((almanac.suitable || []).join("、"))}</p></section><section class="bad"><h4>忌</h4><p>${escapeHtml((almanac.avoid || []).join("、"))}</p></section></div>${rawDetails(result)}`;
  }

  function initialize() {
    const shell = document.querySelector("main.shell");
    if (!shell) return false;
    ensureNavigation(shell);
    ensurePage(shell);
    bindExistingNavigation(shell);
    return true;
  }

  if (!initialize()) {
    const observer = new MutationObserver(() => { if (initialize()) observer.disconnect(); });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
