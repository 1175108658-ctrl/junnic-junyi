(function () {
  "use strict";

  const PAGE_ID = "jiji-fusion-hub";
  const ACTIVE_CLASS = "jiji-fusion-active";
  const DRAFT_KEY = "jiji.fusion.relationship.v1";
  const QUESTION_KEY = "jiji.fusion.question.v1";
  const MBTI_KEY = "jiji.fusion.mbti.v1";
  const FEATURE_KEY = "jiji.fusion.lastFeature.v1";
  let previousTitle = null;
  let previousIntro = null;

  const features = [
    ["daily", "今日卡片", "今日", "关键词、宜忌、颜色与方位"],
    ["lottery", "每日摇签", "签", "按本机日期固定当日签文"],
    ["relationship", "关系镜面", "关系", "事实、推测、需要与边界"],
    ["personality", "人格图谱", "人格", "24 题四维倾向观察"],
    ["dream", "梦境取象", "梦", "关键词联想与现实核对"],
    ["solar", "节气时令", "时", "当前节气与下一节点"],
    ["classics", "典籍检索", "典", "检索本地古籍与知识条目"],
    ["hecan", "问事合参", "参", "同一问题连接多个工作台"]
  ];

  const mbtiQuestions = [
    ["连续开会后，我更想独处恢复精力。", "I", "E"],
    ["遇到陌生团队，我通常会主动开启话题。", "E", "I"],
    ["重要想法成形前，我更习惯先在心里推演。", "I", "E"],
    ["我通过边说边想更容易理清问题。", "E", "I"],
    ["周末临时多出空档，我倾向联系别人一起活动。", "E", "I"],
    ["被很多人关注时，我会明显消耗精力。", "I", "E"],
    ["做判断时，我首先注意可核实的细节。", "S", "N"],
    ["我常从零散信息里联想到长期趋势。", "N", "S"],
    ["说明一件事时，我偏好实例而不是比喻。", "S", "N"],
    ["我容易被尚未发生的可能性吸引。", "N", "S"],
    ["我信任经过反复验证的做法。", "S", "N"],
    ["面对熟悉流程，我常会设想完全不同的路径。", "N", "S"],
    ["意见冲突时，我会先检查论证是否成立。", "T", "F"],
    ["一个决定若会伤害关系，我会重新衡量它。", "F", "T"],
    ["给反馈时，我更在意准确而非听起来舒服。", "T", "F"],
    ["我很快能察觉别人语气里的情绪变化。", "F", "T"],
    ["规则对所有人一致，会让我觉得更公平。", "T", "F"],
    ["我愿意为具体处境保留例外。", "F", "T"],
    ["开始一天前，我希望先知道主要安排。", "J", "P"],
    ["旅行中临时改计划通常让我兴奋。", "P", "J"],
    ["任务提前完成会让我比压线完成更轻松。", "J", "P"],
    ["我常保留多个选项，直到必须决定。", "P", "J"],
    ["混乱的桌面或清单会持续占用我的注意力。", "J", "P"],
    ["探索过程中改变目标，对我来说很自然。", "P", "J"]
  ];

  const dreamLexicon = {
    水: ["情绪流动", "近期情绪是否积压，现实里有哪些事正在失去控制感"],
    海: ["辽阔与未知", "面对长期选择时，你更期待自由还是担心失去边界"],
    雨: ["释放与恢复", "最近是否经历压力后的松动，或需要允许自己停下来"],
    火: ["驱动力与冲突", "哪件事正在快速升温，行动前需要确认什么边界"],
    蛇: ["警觉与转变", "现实中是否有让你保持戒备的人或正在变化的关系"],
    龙: ["力量与期待", "你是否正在承担更高期待，资源是否匹配目标"],
    猫: ["敏感与自主", "你是否需要更清楚地保留个人空间"],
    狗: ["信任与守护", "近期哪段关系最需要稳定回应或忠诚信号"],
    鸟: ["消息与自由", "是否在等待消息，或想摆脱某种限制"],
    飞: ["突破与失重", "新的自由是否伴随准备不足或落地焦虑"],
    跑: ["追赶与回避", "你是在追一个目标，还是避开一件尚未处理的事"],
    掉: ["失控与落差", "现实中哪个环节让你担心失去支撑"],
    牙: ["表达与自我形象", "近期是否担心说错、失去影响力或被评价"],
    血: ["消耗与生命力", "先核对睡眠、压力与身体感受，不把梦境当作诊断"],
    死: ["阶段结束", "有哪些旧身份、关系或计划正在退出生活"],
    婚: ["承诺与结合", "你如何看待当前关系、责任或长期选择"],
    孩子: ["新生与脆弱", "哪件新事物需要耐心照料而不是立即见效"],
    房子: ["自我边界", "梦里的房间对应了哪些被忽略的生活领域"],
    门: ["机会与界限", "你正准备进入什么，也在拒绝什么"],
    路: ["方向与进程", "目前最需要确认的是终点、路径还是同行者"],
    山: ["目标与阻力", "眼前挑战需要更多体力、时间还是外部支持"],
    钱: ["价值与资源", "现实中对资源、安全感或自我价值的担心是什么"],
    考试: ["评价压力", "最近有哪些事情让你感觉正在被检验"],
    工作: ["责任与效能", "任务边界、优先级和可用资源是否清楚"],
    前任: ["未完成感", "梦境触发的是那个人，还是当时的自己与未说完的话"],
    迷路: ["方向不明", "先缩小到下一步可验证行动，而不是一次决定全部"],
    追赶: ["压力逼近", "哪项延期任务或关系问题需要明确处理时点"],
    高处: ["成就与风险", "当前目标的收益、代价和退路是否都已看见"],
    黑暗: ["信息不足", "在采取行动前还缺哪一条关键事实"],
    光: ["澄清与希望", "最近出现了什么新线索，怎样把它变成具体行动"]
  };

  const lotteryTexts = [
    ["上上", "云开见月", "先完成最重要的一步，清晰会在行动中出现。"],
    ["上吉", "水到渠成", "沿用已经验证的方法，今天适合稳步推进。"],
    ["中吉", "守正待时", "先补足信息与资源，再决定是否加速。"],
    ["小吉", "微光可循", "把目标缩小到今天能完成的范围。"],
    ["平", "静水照心", "减少外部噪声，区分事实、推测与情绪。"],
    ["中平", "山路回转", "遇到阻力时检查路径，不急着否定目标。"],
    ["平", "收束枝节", "先处理积压与承诺，新的空间会自然出现。"],
    ["小吉", "同人相助", "把需求说具体，支持更容易到达。"],
    ["中吉", "风行有信", "适合沟通确认，但重要约定仍需留痕。"],
    ["上吉", "薪火相传", "复用旧经验，并为下一次留下清楚记录。"],
    ["中平", "雾里听泉", "信息尚少，先观察一个周期再下结论。"],
    ["小吉", "一叶知秋", "关注反复出现的小信号，它比单次波动更可靠。"]
  ];

  const solarTerms = [
    ["小寒", 0, 5], ["大寒", 0, 20], ["立春", 1, 4], ["雨水", 1, 19],
    ["惊蛰", 2, 6], ["春分", 2, 21], ["清明", 3, 5], ["谷雨", 3, 20],
    ["立夏", 4, 6], ["小满", 4, 21], ["芒种", 5, 6], ["夏至", 5, 21],
    ["小暑", 6, 7], ["大暑", 6, 23], ["立秋", 7, 8], ["处暑", 7, 23],
    ["白露", 8, 8], ["秋分", 8, 23], ["寒露", 9, 8], ["霜降", 9, 23],
    ["立冬", 10, 7], ["小雪", 10, 22], ["大雪", 11, 7], ["冬至", 11, 22]
  ];

  function safeStorageGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }

  function safeStorageSet(key, value) {
    try { localStorage.setItem(key, value); } catch {}
  }

  function hashText(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function pick(list, seed, offset) {
    return list[((seed + offset * 2654435761) >>> 0) % list.length];
  }

  function localDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
  }

  function createHub() {
    const page = document.createElement("div");
    page.id = PAGE_ID;
    page.className = "workspace-scroll jiji-fusion-scroll";
    page.hidden = true;
    page.setAttribute("aria-hidden", "true");
    page.innerHTML = `
      <div class="fusion-shell">
        <header class="fusion-hero">
          <div><span class="fusion-eyebrow">本地融合工具</span><h2>万象匣</h2><p>轻量观察、关系复盘与知识检索集中在同一处。结果保存在本机，正式排盘仍以原工作台为准。</p></div>
          <div class="fusion-hero-meta"><strong>8</strong><span>项可用功能</span></div>
        </header>
        <nav class="fusion-tabs" aria-label="万象匣功能"></nav>
        <main class="fusion-stage" aria-live="polite"></main>
      </div>`;
    const tabs = page.querySelector(".fusion-tabs");
    features.forEach(([key, label, mark, description]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.feature = key;
      button.innerHTML = `<span aria-hidden="true">${mark}</span><strong>${label}</strong><small>${description}</small>`;
      button.addEventListener("click", () => renderFeature(key));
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
    if (nav.querySelector("[data-jiji-fusion-nav]")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.title = "万象匣";
    button.className = "fusion-nav-button";
    button.dataset.jijiFusionNav = "true";
    button.innerHTML = '<b class="fusion-nav-glyph" aria-hidden="true">匣</b><span>万象匣</span>';
    button.addEventListener("click", openHub);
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

  function ensureHub(shell) {
    const workspace = shell.querySelector(".workspace");
    if (!workspace || document.getElementById(PAGE_ID)) return;
    const page = createHub();
    const firstModal = workspace.querySelector(":scope > .jiji-modal-backdrop");
    if (firstModal) workspace.insertBefore(page, firstModal); else workspace.appendChild(page);
  }

  function openHub() {
    const shell = document.querySelector("main.shell");
    const page = document.getElementById(PAGE_ID);
    if (!shell || !page) return;
    shell.querySelectorAll(".workspace > .workspace-scroll").forEach((node) => {
      if (node !== page) {
        node.dataset.fusionWasHidden = String(node.hidden);
        node.hidden = true;
        node.setAttribute("aria-hidden", "true");
      }
    });
    page.hidden = false;
    page.setAttribute("aria-hidden", "false");
    shell.classList.add(ACTIVE_CLASS);
    shell.querySelectorAll(".sidebar nav button").forEach((node) => {
      node.dataset.fusionWasActive = String(node.classList.contains("active"));
      node.classList.toggle("active", node.classList.contains("fusion-nav-button"));
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    if (previousTitle === null) previousTitle = title?.textContent || "";
    if (previousIntro === null) previousIntro = intro?.textContent || "";
    if (title) title.textContent = "万象匣";
    if (intro) intro.textContent = "每日观察、关系复盘、人格测评、节气与本地典籍检索。";
    renderFeature(safeStorageGet(FEATURE_KEY, "daily"));
  }

  function leaveHub() {
    const shell = document.querySelector("main.shell");
    if (!shell?.classList.contains(ACTIVE_CLASS)) return;
    const page = document.getElementById(PAGE_ID);
    if (page) {
      page.hidden = true;
      page.setAttribute("aria-hidden", "true");
    }
    shell.querySelectorAll(".workspace > .workspace-scroll:not(.jiji-fusion-scroll)").forEach((node) => {
      if (node.dataset.fusionWasHidden === undefined) return;
      node.hidden = node.dataset.fusionWasHidden === "true";
      node.setAttribute("aria-hidden", String(node.hidden));
      delete node.dataset.fusionWasHidden;
    });
    shell.querySelectorAll(".sidebar nav button").forEach((node) => {
      if (node.dataset.fusionWasActive !== undefined) {
        node.classList.toggle("active", node.dataset.fusionWasActive === "true");
        delete node.dataset.fusionWasActive;
      }
    });
    const title = shell.querySelector(".topbar h1");
    const intro = shell.querySelector(".topbar p");
    if (title && previousTitle !== null) title.textContent = previousTitle;
    if (intro && previousIntro !== null) intro.textContent = previousIntro;
    shell.classList.remove(ACTIVE_CLASS);
    previousTitle = null;
    previousIntro = null;
  }

  function bindExistingNavigation(shell) {
    shell.querySelectorAll(".sidebar nav button:not(.fusion-nav-button)").forEach((button) => {
      if (button.dataset.fusionBound) return;
      button.dataset.fusionBound = "true";
      button.addEventListener("click", leaveHub, { capture: true });
    });
  }

  function renderFeature(key) {
    const stage = document.querySelector(`#${PAGE_ID} .fusion-stage`);
    if (!stage) return;
    safeStorageSet(FEATURE_KEY, key);
    document.querySelectorAll(`#${PAGE_ID} .fusion-tabs button`).forEach((button) => button.classList.toggle("active", button.dataset.feature === key));
    const renderers = { daily: renderDaily, lottery: renderLottery, relationship: renderRelationship, personality: renderPersonality, dream: renderDream, solar: renderSolar, classics: renderClassics, hecan: renderHecan };
    (renderers[key] || renderDaily)(stage);
  }

  function panelHeader(title, eyebrow, description) {
    return `<header class="fusion-panel-head"><div><span>${eyebrow}</span><h3>${title}</h3><p>${description}</p></div></header>`;
  }

  function renderDaily(stage) {
    const now = new Date();
    const key = localDateKey(now);
    const seed = hashText(key);
    const keywords = ["收束", "沟通", "验证", "耐心", "行动", "复盘", "边界", "协作", "专注", "整理"];
    const actions = ["完成一件拖延的小事", "确认一项重要约定", "整理下一周的三项优先级", "给关键关系一次明确回应", "为重要判断补一条证据", "留出一段不被打断的时间"];
    const avoids = ["在信息不足时做最终判断", "替别人猜测动机", "同时开启太多新任务", "用一次波动否定长期趋势", "把情绪当作已经发生的事实"];
    const colors = [["青碧", "#2f8583"], ["朱砂", "#b45443"], ["秋金", "#a8843f"], ["松绿", "#4c7c5a"], ["月白", "#dce7e2"]];
    const directions = ["东", "东南", "南", "西南", "西", "西北", "北", "东北"];
    const keyword = pick(keywords, seed, 1);
    const color = pick(colors, seed, 2);
    stage.innerHTML = `${panelHeader("今日命理卡", key, "基于本机日期生成的固定日卡，用作行动整理，不替代正式历法与排盘。")}
      <section class="daily-card">
        <div class="daily-date"><span>${now.toLocaleDateString("zh-CN", { weekday: "long" })}</span><strong>${String(now.getDate()).padStart(2, "0")}</strong><small>${now.getFullYear()} / ${String(now.getMonth() + 1).padStart(2, "0")}</small></div>
        <div class="daily-focus"><span>今日关键词</span><h4>${keyword}</h4><p>${pick(actions, seed, 3)}</p></div>
        <div class="daily-grid"><div><span>宜</span><strong>${pick(actions, seed, 4)}</strong></div><div><span>慎</span><strong>${pick(avoids, seed, 5)}</strong></div><div><span>幸运色</span><i style="background:${color[1]}"></i><strong>${color[0]}</strong></div><div><span>关注方位</span><strong>${pick(directions, seed, 6)}</strong></div></div>
      </section>`;
  }

  function renderLottery(stage) {
    const key = localDateKey(new Date());
    const item = lotteryTexts[hashText(key + "lottery") % lotteryTexts.length];
    stage.innerHTML = `${panelHeader("每日摇签", "一天一签", "同一台电脑在同一天得到同一签文，重点是把提示转成一个可执行动作。")}
      <section class="lottery-card"><div class="lottery-seal">${item[0]}</div><span>${key}</span><h4>${item[1]}</h4><p>${item[2]}</p><div class="lottery-action"><strong>今日行动</strong><span>写下一个 30 分钟内能完成的下一步，并在完成后记录现实反馈。</span></div></section>`;
  }

  function relationshipFormHtml(draft) {
    const value = (key) => escapeHtml(draft[key] || "");
    return `<div class="fusion-form-grid relationship-form">
      <label>关系类型<select name="relation"><option>暧昧</option><option>恋爱</option><option>伴侣</option><option>婚姻</option><option>前任</option><option>朋友</option><option>家庭</option><option>职场</option><option>其他</option></select></label>
      <label>当前场景<select name="scene"><option>回复变慢</option><option>冲突之后</option><option>计划改变</option><option>边界问题</option><option>冷热反复</option><option>要不要继续</option><option>其他场景</option></select></label>
      <label class="span-2">现实里发生了什么？<textarea name="facts" maxlength="800" placeholder="只写看见、听见或已经发生的事">${value("facts")}</textarea></label>
      <label class="span-2">我现在担心的是…<textarea name="worry" maxlength="800" placeholder="写下你的解释和担忧">${value("worry")}</textarea></label>
      <label>这次想达成什么？<textarea name="goal" maxlength="400">${value("goal")}</textarea></label>
      <label>希望回应语气<select name="tone"><option>温和确认</option><option>直接沟通</option><option>边界清楚</option></select></label>
      <div class="form-actions span-2"><button type="button" class="primary" data-action="relationship-analyze">整理这一刻</button><button type="button" data-action="relationship-clear">清空草稿</button><span>草稿只保存在当前设备</span></div>
    </div>`;
  }

  function renderRelationship(stage) {
    let draft = {};
    try { draft = JSON.parse(safeStorageGet(DRAFT_KEY, "{}")); } catch {}
    stage.innerHTML = `${panelHeader("关系镜面", "关系实验室", "先区分事实与推测，再形成需要、边界和下一句话。")}
      <section class="fusion-two-column"><div class="fusion-surface">${relationshipFormHtml(draft)}</div><div class="fusion-surface relationship-output" data-output><div class="fusion-empty"><strong>等待整理</strong><span>填写左侧信息后生成本地复盘。</span></div></div></section>`;
    const form = stage.querySelector(".relationship-form");
    ["relation", "scene", "tone"].forEach((name) => { if (draft[name]) form.elements[name].value = draft[name]; });
    form.addEventListener("input", () => safeStorageSet(DRAFT_KEY, JSON.stringify(Object.fromEntries(new FormData(form)))));
    form.querySelector("[data-action='relationship-analyze']").addEventListener("click", () => analyzeRelationship(form, stage.querySelector("[data-output]")));
    form.querySelector("[data-action='relationship-clear']").addEventListener("click", () => { safeStorageSet(DRAFT_KEY, "{}"); renderRelationship(stage); });
  }

  function analyzeRelationship(form, output) {
    const data = Object.fromEntries(new FormData(form));
    if (!data.facts.trim() || !data.worry.trim() || !data.goal.trim()) {
      output.innerHTML = '<div class="fusion-empty is-warning"><strong>还差关键信息</strong><span>请补充事实、担心和目标。</span></div>';
      return;
    }
    const toneLead = data.tone === "直接沟通" ? "我想直接确认一件事" : data.tone === "边界清楚" ? "我需要把自己的边界说清楚" : "我想温和地确认一下";
    const reply = `${toneLead}：关于“${data.facts.trim().slice(0, 80)}”，我现在有些担心，但不想替你下结论。我希望${data.goal.trim().slice(0, 80)}。你愿意告诉我你的真实想法和接下来打算吗？`;
    output.innerHTML = `<article class="mirror-result"><div><span>事实</span><p>${escapeHtml(data.facts)}</p></div><div><span>推测</span><p>${escapeHtml(data.worry)}。这仍是需要核实的解释，不是已经确认的事实。</p></div><div><span>需要</span><p>${escapeHtml(data.goal)}</p></div><div><span>边界</span><p>若对方持续回避、贬低或打断沟通，先暂停追问，明确可接受的沟通时点与方式。</p></div><div class="reply-draft"><span>可发送表达</span><p>${escapeHtml(reply)}</p></div></article>`;
  }

  function renderPersonality(stage) {
    const saved = safeStorageGet(MBTI_KEY, "");
    stage.innerHTML = `${panelHeader("人格图谱", "24 题倾向观察", "这不是临床量表；结果用于描述偏好，不用于给人贴固定标签。")}
      <section class="personality-layout"><form class="personality-form">${mbtiQuestions.map((item, index) => `<fieldset><legend><span>${String(index + 1).padStart(2, "0")}</span>${item[0]}</legend><label><input type="radio" name="q${index}" value="${item[1]}">符合</label><label><input type="radio" name="q${index}" value="${item[2]}">不符合</label></fieldset>`).join("")}<div class="form-actions"><button class="primary" type="submit">生成人格图谱</button><span>请完成全部 24 题</span></div></form><aside class="personality-result"><div class="fusion-empty"><strong>${saved || "等待作答"}</strong><span>${saved ? "上次结果保存在本机，可重新作答更新。" : "结果会显示四组偏好强度。"}</span></div></aside></section>`;
    stage.querySelector(".personality-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      if ([...data.keys()].length !== mbtiQuestions.length) {
        stage.querySelector(".personality-result").innerHTML = '<div class="fusion-empty is-warning"><strong>还有题目未完成</strong><span>每题选择一项后再生成。</span></div>';
        return;
      }
      const score = { E: 0, I: 0, S: 0, N: 0, T: 0, F: 0, J: 0, P: 0 };
      for (const value of data.values()) score[value] += 1;
      const pairs = [["E", "I"], ["S", "N"], ["T", "F"], ["J", "P"]];
      const type = pairs.map(([a, b]) => score[a] >= score[b] ? a : b).join("");
      safeStorageSet(MBTI_KEY, type);
      stage.querySelector(".personality-result").innerHTML = `<div class="type-mark">${type}</div><h4>当前偏好图谱</h4>${pairs.map(([a, b]) => { const total = score[a] + score[b]; const left = Math.round(score[a] / total * 100); return `<div class="trait-row"><span>${a}</span><div><i style="width:${left}%"></i></div><span>${b}</span><small>${left}% / ${100-left}%</small></div>`; }).join("")}<p>接近 50% 的维度更容易随情境变化。用具体行为验证结果，比只记四个字母更有价值。</p>`;
    });
  }

  function renderDream(stage) {
    stage.innerHTML = `${panelHeader("梦境取象", "关键词联想", "只做自我观察提示，不把梦境当作预言、医学判断或现实证据。")}
      <section class="fusion-two-column"><div class="fusion-surface dream-form"><label>梦境片段<textarea maxlength="800" placeholder="例如：在一条陌生的路上迷路，远处有水和光"></textarea></label><div class="form-actions"><button class="primary" type="button">提取线索</button></div></div><div class="fusion-surface dream-output"><div class="fusion-empty"><strong>等待梦境片段</strong><span>系统会匹配本地关键词并给出现实核对问题。</span></div></div></section>`;
    stage.querySelector(".dream-form button").addEventListener("click", () => {
      const text = stage.querySelector(".dream-form textarea").value.trim();
      const matches = Object.entries(dreamLexicon).filter(([keyword]) => text.includes(keyword)).slice(0, 6);
      const output = stage.querySelector(".dream-output");
      if (!text) { output.innerHTML = '<div class="fusion-empty is-warning"><strong>请先写下梦境</strong><span>两三句话就够，保留人物、地点、动作和感受。</span></div>'; return; }
      if (!matches.length) { output.innerHTML = '<div class="fusion-empty"><strong>没有匹配到固定象意</strong><span>先问自己：梦里最强的感受是什么？它和最近哪件现实事件相似？</span></div>'; return; }
      output.innerHTML = `<div class="dream-results">${matches.map(([keyword, item]) => `<article><span>${keyword}</span><strong>${item[0]}</strong><p>${item[1]}</p></article>`).join("")}</div>`;
    });
  }

  function nearestTerms(now) {
    const years = [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1];
    const all = years.flatMap((year) => solarTerms.map(([name, month, day]) => ({ name, date: new Date(year, month, day, 12) }))).sort((a, b) => a.date - b.date);
    let previous = all[0];
    let next = all[all.length - 1];
    all.forEach((term) => { if (term.date <= now) previous = term; if (term.date > now && next.date > term.date) next = term; });
    return { previous, next };
  }

  function renderSolar(stage) {
    const now = new Date();
    const { previous, next } = nearestTerms(now);
    const days = Math.max(0, Math.ceil((next.date - now) / 86400000));
    const progress = Math.max(0, Math.min(100, Math.round((now - previous.date) / (next.date - previous.date) * 100)));
    stage.innerHTML = `${panelHeader("节气时令", "本机日期估算", "以常用公历日期近似展示；精确交节时刻仍以排盘引擎和天文历算为准。")}
      <section class="solar-panel"><div class="solar-current"><span>当前节令</span><strong>${previous.name}</strong><p>${localDateKey(previous.date)} 之后</p></div><div class="solar-track"><i style="width:${progress}%"></i><span>${progress}%</span></div><div class="solar-next"><span>下一节令</span><strong>${next.name}</strong><p>${localDateKey(next.date)} · 约 ${days} 天后</p></div></section>
      <div class="solar-list">${solarTerms.map(([name, month, day]) => `<span class="${name === previous.name ? "active" : name === next.name ? "next" : ""}"><strong>${name}</strong><small>${month + 1}/${day}</small></span>`).join("")}</div>`;
  }

  async function renderClassics(stage) {
    stage.innerHTML = `${panelHeader("典籍检索", "本地知识目录", "只搜索应用随包知识文件，结果带文件名和章节，便于继续核对。")}
      <section class="classics-toolbar"><input type="search" maxlength="80" placeholder="搜索书名、章节或关键词"><button class="primary" type="button">检索</button><span data-status>正在读取本地目录…</span></section><section class="classics-summary"></section><section class="classics-results"></section>`;
    const status = stage.querySelector("[data-status]");
    const summary = stage.querySelector(".classics-summary");
    const results = stage.querySelector(".classics-results");
    try {
      const catalogue = await window.jiji?.listFusionClassics?.();
      if (!catalogue) throw new Error("当前运行桥接尚未部署");
      status.textContent = `已读取 ${catalogue.fileCount} 个知识文件、${catalogue.entryCount} 条记录`;
      summary.innerHTML = catalogue.books.slice(0, 18).map((book) => `<span><strong>${escapeHtml(book.book)}</strong><small>${book.entryCount} 条</small></span>`).join("");
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "目录读取失败";
    }
    async function search() {
      const query = stage.querySelector("input").value.trim();
      if (!query) { results.innerHTML = '<div class="fusion-empty is-warning"><strong>请输入关键词</strong><span>例如：黄金策、格局、四课、关系。</span></div>'; return; }
      status.textContent = "正在检索…";
      try {
        const payload = await window.jiji?.searchFusionClassics?.({ query, limit: 36 });
        if (!payload) throw new Error("检索桥接尚未部署");
        status.textContent = `“${query}”找到 ${payload.total} 条，显示前 ${payload.items.length} 条`;
        results.replaceChildren();
        if (!payload.items.length) { results.innerHTML = '<div class="fusion-empty"><strong>没有匹配记录</strong><span>缩短关键词或改用书名、章节名。</span></div>'; return; }
        payload.items.forEach((item) => {
          const article = document.createElement("article");
          const head = document.createElement("header");
          const title = document.createElement("strong");
          const file = document.createElement("small");
          const chapter = document.createElement("span");
          const snippet = document.createElement("p");
          title.textContent = item.book || "未题名";
          file.textContent = item.fileName;
          chapter.textContent = item.chapter || "未标章节";
          snippet.textContent = item.snippet;
          head.append(title, file);
          article.append(head, chapter, snippet);
          results.appendChild(article);
        });
      } catch (error) { status.textContent = error instanceof Error ? error.message : "检索失败"; }
    }
    stage.querySelector("button").addEventListener("click", search);
    stage.querySelector("input").addEventListener("keydown", (event) => { if (event.key === "Enter") void search(); });
  }

  function jumpToNav(label) {
    safeStorageSet(QUESTION_KEY, document.querySelector(".hecan-question")?.value.trim() || "");
    const button = [...document.querySelectorAll(".sidebar nav button")].find((item) => item.textContent.trim().includes(label));
    if (button) button.click();
  }

  function renderHecan(stage) {
    const saved = escapeHtml(safeStorageGet(QUESTION_KEY, ""));
    stage.innerHTML = `${panelHeader("问事合参", "同题多盘", "先固定同一个问题、时间与现实背景，再分别进入现有工作台，避免不同问题被混在一起。")}
      <section class="hecan-layout"><div class="fusion-surface"><label>本次核心问题<textarea class="hecan-question" maxlength="500" placeholder="把问题写成可验证的具体事项">${saved}</textarea></label><label>现实背景<textarea class="hecan-context" maxlength="800" placeholder="已发生事实、时间限制、参与者和你能控制的部分"></textarea></label><div class="form-actions"><button type="button" class="primary" data-save>保存本次问事</button><span data-note>只保存在当前设备</span></div></div><div class="hecan-paths"><button type="button" data-target="六爻"><span>01</span><strong>六爻</strong><small>围绕明确问题起卦，记录动爻与变卦。</small></button><button type="button" data-target="大六壬"><span>02</span><strong>大六壬</strong><small>以同一问事时刻落课，观察四课三传。</small></button><button type="button" data-target="八字"><span>03</span><strong>八字</strong><small>仅在问题涉及长期个人节奏时补充命局背景。</small></button></div></section><section class="hecan-checklist"><strong>合参记录规则</strong><span>问题措辞保持一致</span><span>分别保存每套盘的原始结果</span><span>先记录同向证据，再记录冲突证据</span><span>最终结论写明现实验证点和截止时间</span></section>`;
    stage.querySelector("[data-save]").addEventListener("click", () => { safeStorageSet(QUESTION_KEY, stage.querySelector(".hecan-question").value.trim()); stage.querySelector("[data-note]").textContent = "已保存本次问题"; });
    stage.querySelectorAll("[data-target]").forEach((button) => button.addEventListener("click", () => jumpToNav(button.dataset.target)));
  }

  function decorate() {
    const shell = document.querySelector("main.shell");
    if (!shell) return;
    ensureNavigation(shell);
    ensureHub(shell);
    bindExistingNavigation(shell);
  }

  const observer = new MutationObserver(decorate);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("DOMContentLoaded", decorate, { once: true });
  decorate();
})();
