/* Jun易·源 手机版桥接层 (mobile-shim)
 * 作用：在没有 Electron preload 的 WebView/浏览器里，为渲染层提供桌面主进程才有的能力：
 *  - AI 解读（interpretBazi / interpretChart / testAiSettings）：提示词组装与报告流程
 *    直接移植自桌面主进程原版（2026-07-19 pre-bazi-v2 的 main.js），请求改发 jun 的
 *    kldai 中转（OpenAI 兼容），请求体保持原版形态（model + temperature + messages，
 *    不带任何 thinking 字段），超时沿用原版 AI_TIMEOUTS（默认 240 秒）。
 *  - 本地已授权状态（自用版）：复刻 PC 副本 redteam-auth-hook 的做法，本地短路
 *    账号/激活/报告计费校验，不出现登录墙。
 *  - 确定性引擎（calculateDeterministic / getDeterministicCatalog）：见 det bundle。
 *  - 万象匣典籍检索（listFusionClassics / searchFusionClassics）：按桌面主进程
 *    utility:fusion-classics-* 的原始逻辑，用打包的 knowledge/books JSON 在本地实现。
 * 本文件不含任何 API Key；Key 由用户在 AI 设置里填写，存本机 localStorage。
 */
(function () {
  "use strict";

  var DEFAULT_BASE_URL = "https://www.kldai.cc/v1";
  var DEFAULT_MODEL = "gpt-6.2-sol";
  var STORE_KEY = "jiji-yuan-local-store-v1";

  // ---------- v10：启动时解除上次页面遗留的运行态 ----------
  // 三套工作台（八字/六爻/大六壬）的自动保存都会把 actionState/actionHint
  // 原样写进 jiji.workflow.<chartId>，并同步一份到主 store 的
  // chartWorkspaces。渲染层恢复时只特判正式报告 reportStatus="generating"，
  // 其余会恢复 running_three_pass；但新页面里并没有对应 Promise，按钮遂被
  // 永久禁用并一直转圈。本脚本是 body 末尾的经典脚本，渲染层是 module：
  // module 默认 defer，所以这里在渲染层执行/恢复前运行。只在每次页面启动
  // 同步清理一次；页面运行后自动保存的新 running_* 不会被本函数回头修改，
  // 因而不会打断当前页面真实请求。无法解析或无关的 localStorage 原样保留，
  // 未变化的 JSON 也不重写。
  function isProvablyEmptyThreePassShell(item, index) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (item.id !== "tp_" + index || item.statement !== "验证点 " + (index + 1)) return false;
    if (item.verdict !== "pending" || (item.correction != null && String(item.correction).trim())) return false;
    var allowed = {
      id: true, statement: true, anchorFields: true, evidence: true, timeWindow: true,
      domain: true, people: true, confidence: true, whyThisIsNotGeneric: true,
      ifWrongReconsider: true, verdict: true, correction: true
    };
    var keys = Object.keys(item);
    for (var i = 0; i < keys.length; i += 1) if (!allowed[keys[i]]) return false;
    if (item.anchorFields != null && (!Array.isArray(item.anchorFields) || item.anchorFields.length)) return false;
    var textFields = ["evidence", "timeWindow", "domain", "people", "whyThisIsNotGeneric", "ifWrongReconsider"];
    for (var j = 0; j < textFields.length; j += 1) {
      var value = item[textFields[j]];
      if (value != null && String(value).trim()) return false;
    }
    return item.confidence == null || item.confidence === "";
  }
  function removeEmptyThreePassShells(holder) {
    if (!holder || !Array.isArray(holder.threePassChecks)) return 0;
    var before = holder.threePassChecks.length;
    holder.threePassChecks = holder.threePassChecks.filter(function (item, index) {
      return !isProvablyEmptyThreePassShell(item, index);
    });
    return before - holder.threePassChecks.length;
  }
  function sanitizePersistedWorkflowSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    var changed = false;
    var removedShells = removeEmptyThreePassShells(snapshot);
    if (removedShells) changed = true;
    var checks = Array.isArray(snapshot.threePassChecks) ? snapshot.threePassChecks : [];
    var settled = checks.filter(function (item) {
      return item && (item.verdict === "right" || item.verdict === "wrong" || item.verdict === "partial");
    }).length;
    var report = typeof snapshot.formalReport === "string" ? snapshot.formalReport : "";
    var interruptedThreePass = snapshot.actionState === "running_three_pass";
    var interruptedFormal = snapshot.actionState === "running_final" || snapshot.reportStatus === "generating";

    // 追问的 busy 标记本身不落盘，但八字/大六壬会把 pending 占位轮次随
    // followUps 自动保存，六爻则会留下运行中 hint。新页面没有对应请求，
    // 把精确占位文案收口为已中断；用户问题和其它对话全部保留。
    var interruptedFollowUp = false;
    if (Array.isArray(snapshot.followUps)) {
      snapshot.followUps.forEach(function (turn) {
        if (turn && turn.pending === true && turn.role === "assistant"
          && (turn.content === "AI 正在追问中，请稍等。" || turn.content === "AI 正在思考追问，请稍等。")) {
          turn.content = "上次追问在运行中被中断，可以重新提问。";
          delete turn.pending;
          interruptedFollowUp = true;
          changed = true;
        }
      });
    }
    if (snapshot.actionHint === "AI 正在思考追问...") interruptedFollowUp = true;

    function setStage(status, next, tone) {
      snapshot.stageStatus = status;
      snapshot.nextStep = next;
      snapshot.statusTone = tone;
    }
    function setCheckStage() {
      if (!checks.length) setStage("过三关已中断", "重新过三关", "active");
      else if (settled === checks.length) setStage("三关已确认", "生成正式解读", "ready");
      else setStage("三关确认中 " + settled + "/" + checks.length, "逐条标记对/部分/不对", "active");
    }

    if (interruptedThreePass) {
      snapshot.actionState = checks.length && settled === checks.length ? "ready_for_final" : "idle";
      snapshot.actionHint = !checks.length
        ? "上次过三关在运行中被中断，没有收到可用条目，可以重新运行。"
        : settled === checks.length
          ? "上次过三关在运行中被中断，已保留原有核验条目；可以重新运行，或生成正式解读。"
          : "上次过三关在运行中被中断，已保留原有核验条目；可以重新运行，或继续确认。";
      snapshot.reportStatus = snapshot.finalReady ? "complete" : report.trim() ? "incomplete" : "not_started";
      if (snapshot.aiText === "AI 正在过三关...") snapshot.aiText = "";
      if (snapshot.finalReady) setStage("正式解读已完成", "可以继续追问或导出记录", "done");
      else setCheckStage();
      changed = true;
    } else if (interruptedFormal) {
      if (snapshot.finalReady) {
        snapshot.actionState = "ready_for_final";
        snapshot.actionHint = "上次正式解读重新生成时被中断，已保留原报告，可以重新生成。";
        snapshot.reportStatus = "complete";
        setStage("正式解读已完成", "可以继续追问或导出记录", "done");
      } else {
        snapshot.actionState = "blocked";
        snapshot.actionHint = report.trim()
          ? "上次正式解读在生成中被中断，已保留落稿内容，可以重新生成。"
          : "上次正式解读在生成中被中断，没有收到完整报告，可以重新生成。";
        snapshot.reportStatus = report.trim() ? "incomplete" : "failed";
        setStage("正式解读已中断", "重新生成正式解读", "active");
      }
      if (snapshot.aiText === "AI 正在生成正式解读...") snapshot.aiText = report;
      changed = true;
    } else if (removedShells && !snapshot.finalReady) {
      // v8 空壳也可能停在 ready_for_final。只删可证明为空的条目；若仍有
      // 实质条目，不改用户原状态/提示，仅按剩余条目修正阶段计数。
      if (!checks.length) {
        if (snapshot.actionState === "ready_for_final") {
          snapshot.actionState = "idle";
          snapshot.actionHint = "上次过三关条目为空，已清除空条目，可以重新运行。";
        }
        snapshot.reportStatus = report.trim() ? "incomplete" : snapshot.actionState === "blocked" ? "failed" : "not_started";
        setStage("过三关无有效条目", "重新过三关", "active");
      } else {
        setCheckStage();
      }
      changed = true;
    }
    if (interruptedFollowUp && !interruptedThreePass && !interruptedFormal) {
      snapshot.actionHint = "上次追问在运行中被中断，可以重新提问。";
      changed = true;
    }
    return changed;
  }
  function sanitizePersistedWorkflowsAtBoot() {
    if (typeof localStorage === "undefined") return;
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i += 1) {
        var key = localStorage.key(i);
        if (typeof key === "string" && key.indexOf("jiji.workflow.") === 0) keys.push(key);
      }
      keys.forEach(function (key) {
        try {
          var raw = localStorage.getItem(key);
          if (!raw) return;
          var snapshot = JSON.parse(raw);
          if (sanitizePersistedWorkflowSnapshot(snapshot)) localStorage.setItem(key, JSON.stringify(snapshot));
        } catch (error) { /* 单个损坏快照原样保留，不阻塞启动 */ }
      });
      var storeRaw = localStorage.getItem(STORE_KEY);
      if (!storeRaw) return;
      var store = JSON.parse(storeRaw);
      if (!store || typeof store !== "object" || Array.isArray(store)) return;
      var changed = false;
      (Array.isArray(store.chartWorkspaces) ? store.chartWorkspaces : []).forEach(function (workspace) {
        if (!workspace || !workspace.snapshot) return;
        if (workspace.reportStatus === "generating" && workspace.snapshot.reportStatus !== "generating") workspace.snapshot.reportStatus = "generating";
        if (!sanitizePersistedWorkflowSnapshot(workspace.snapshot)) return;
        workspace.reportStatus = workspace.snapshot.reportStatus ?? workspace.reportStatus;
        workspace.stageStatus = workspace.snapshot.stageStatus ?? null;
        workspace.nextStep = workspace.snapshot.nextStep ?? null;
        workspace.statusTone = workspace.snapshot.statusTone ?? null;
        changed = true;
      });
      // 八字旧记录是工作流快照缺失时的恢复来源；只移除其中可证明为空的
      // v8 条目，避免日后快照失效时空壳复活。报告、原文和实质条目不动。
      (Array.isArray(store.charts) ? store.charts : []).forEach(function (chart) {
        if (chart && removeEmptyThreePassShells(chart.baziAnalysis)) changed = true;
        if (chart && chart.raw && removeEmptyThreePassShells(chart.raw.baziAnalysis)) changed = true;
      });
      if (changed) localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch (error) { /* 存储不可用/主 store 损坏时保持原样，交给原有恢复逻辑 */ }
  }
  sanitizePersistedWorkflowsAtBoot();

  // ---------- 本地存储（与渲染层 localApi 共用同一份 store） ----------
  function readLocalStore() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (error) {
      return {};
    }
  }

  function getAiSettingsShim() {
    var stored = (readLocalStore() || {}).aiSettings || {};
    var model = typeof stored.model === "string" && stored.model.trim() && stored.model.indexOf("deepseek") !== 0 ? stored.model.trim() : DEFAULT_MODEL;
    var baseUrl = typeof stored.baseUrl === "string" && stored.baseUrl.trim() ? stored.baseUrl.trim().replace(/\/+$/, "") : DEFAULT_BASE_URL;
    return {
      provider: "kldai",
      apiKey: typeof stored.apiKey === "string" ? stored.apiKey : "",
      baseUrl: baseUrl,
      model: model,
      style: stored.style || "professional",
      depth: stored.depth || "report",
      useLibrary: stored.useLibrary !== false,
      usePersonalRules: stored.usePersonalRules !== false,
      privacyMode: stored.privacyMode || "standard"
    };
  }

  // ---------- 本地已授权状态（自用版，形状与桌面 auth:get-state 对齐） ----------
  function authorizedAuthState() {
    var now = new Date();
    var expiresAt = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
    return {
      configured: true,
      serviceBaseUrl: "local://self-use",
      user: { id: "local-user", email: "local@self-use.invalid", displayName: "本机用户" },
      subscription: {
        status: "active",
        plan: "local-annual",
        activatedAt: now.toISOString(),
        expiresAt: expiresAt,
        activationCodeMasked: "LOCAL",
        activationCodeStatus: "active",
        graceExpiresAt: null,
        lastCheckedAt: now.toISOString(),
        boundUserId: "local-user"
      },
      canInterpret: true,
      reason: "",
      sessionExpiresAt: expiresAt,
      onlineVerified: true,
      assets: {
        credits: ["bazi", "liuyao", "daliuren", "universal"].map(function (system) { return { system: system, quantity: 99 }; }),
        annual: ["bazi", "liuyao", "daliuren"].map(function (system) {
          return { system: system, active: true, activatedAt: now.toISOString(), expiresAt: expiresAt };
        }),
        updatedAt: now.toISOString()
      }
    };
  }
  function localLicenseStatus() {
    var now = new Date();
    return {
      status: "active",
      plan: "local-annual",
      licenseKeyMasked: "LOCAL",
      deviceLabel: "mobile",
      activatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString()
    };
  }
  window.__jijiAuthorizedState = authorizedAuthState;
  window.__jijiLicenseStatus = localLicenseStatus;

  // ---------- 移动端布局适配样式（运行时注入，保证在所有内置样式之后加载） ----------
  try {
    var adaptLink = document.createElement("link");
    adaptLink.rel = "stylesheet";
    adaptLink.href = "./runtime/mobile-adapt.css";
    adaptLink.setAttribute("data-junyi-mobile-adapt", "1");
    document.head.appendChild(adaptLink);
  } catch (error) { /* 样式注入失败不影响应用功能 */ }

  // ---------- v4 App 化外壳样式（在 mobile-adapt.css 之后注入，级联最末位） ----------
  try {
    var appLink = document.createElement("link");
    appLink.rel = "stylesheet";
    appLink.href = "./runtime/mobile-app.css";
    appLink.setAttribute("data-junyi-mobile-app", "1");
    document.head.appendChild(appLink);
  } catch (error) { /* 样式注入失败不影响应用功能 */ }

  // ---------- 正式报告进度（本地回调版 onFormalProgress） ----------
  var progressSubscribers = new Set();
  function onFormalProgress(callback) {
    if (typeof callback !== "function") return function () {};
    progressSubscribers.add(callback);
    return function () { progressSubscribers.delete(callback); };
  }
  function emitFormalProgress(_target, payload) {
    progressSubscribers.forEach(function (callback) {
      try { callback(payload); } catch (error) { /* 订阅者异常不影响生成流程 */ }
    });
  }

  // ---------- 桌面主进程依赖的本地短路（自用版无账号服务） ----------
  function readLocalEnv(_name) { return void 0; }
  function writeStartupLog(_message, _error) {}
  async function refreshEntitlementFromService() { return authorizedAuthState(); }
  function ensureInterpretationAllowed() { return authorizedAuthState(); }
  async function authorizeFormalReportTask(_system, input) {
    var taskKey = String((input && input.formalRequestId) || "").trim() || "local-" + Date.now().toString(36);
    return { taskKey: taskKey, chargeSource: "local" };
  }
  async function completeFormalReportTask(_taskKey) {}
  async function verifyFormalReportFollowUp(_system, _input) {}

  // ---------- 知识语料（打包的 knowledge/books，明确不含八字升级包文件） ----------
  var knowledgeEntriesPromise = null;
  function loadKnowledgeEntries() {
    if (knowledgeEntriesPromise) return knowledgeEntriesPromise;
    knowledgeEntriesPromise = (async function () {
      var entries = [];
      try {
        var indexResponse = await fetch("./knowledge/books-index.json");
        var files = await indexResponse.json();
        for (var i = 0; i < files.length; i++) {
          var fileName = files[i];
          try {
            var response = await fetch("./knowledge/books/" + encodeURIComponent(fileName));
            var payload = await response.json();
            var rows = Array.isArray(payload) ? payload : Array.isArray(payload && payload.entries) ? payload.entries : [];
            for (var r = 0; r < rows.length; r++) {
              var row = rows[r];
              if (!row || typeof row !== "object") continue;
              var book = String(row.book || row.title || row.name || fileName.replace(/\.json$/i, "")).trim();
              var chapter = String(row.chapter || row.section || row.topic || "").trim();
              var content = String(row.content || row.text || row.summary || row.definition || "").trim();
              var tags = row.tags ? JSON.stringify(row.tags) : "";
              if (!book && !chapter && !content) continue;
              var system = "general";
              var school = String(row.school || "");
              if (school.indexOf("大六壬") >= 0 || book.indexOf("六壬") >= 0) system = "daliuren";
              else if (school.indexOf("六爻") >= 0 || fileName.indexOf("六爻") >= 0 || book.indexOf("六爻") >= 0) system = "liuyao";
              else if (school.indexOf("八字") >= 0) system = "bazi";
              entries.push({ fileName: fileName, book: book, chapter: chapter, content: content, tags: tags, system: system, sourceTitle: book || fileName.replace(/\.json$/i, "") });
            }
          } catch (error) { /* 单个知识文件损坏时跳过，不影响其余语料 */ }
        }
      } catch (error) { /* 语料加载失败时按空语料处理，解读仍可继续 */ }
      return entries;
    })();
    return knowledgeEntriesPromise;
  }
  // 提前预热语料（不阻塞页面启动）
  if (typeof window !== "undefined") {
    if (typeof requestIdleCallback === "function") requestIdleCallback(function () { void loadKnowledgeEntries(); });
    else setTimeout(function () { void loadKnowledgeEntries(); }, 1500);
  }
  var knowledgeEntriesCache = [];
  loadKnowledgeEntries().then(function (entries) { knowledgeEntriesCache = entries; });

  function chunkContent(content, size, overlap) {
    var chunks = [];
    var text = String(content || "");
    if (text.length <= size) { if (text.trim()) chunks.push(text); return chunks; }
    var step = Math.max(1, size - overlap);
    for (var start = 0; start < text.length; start += step) {
      chunks.push(text.slice(start, start + size));
      if (start + size >= text.length) break;
    }
    return chunks;
  }

  // 与桌面 Repository.searchChunks 等价的本地检索（语料为打包知识条目 + 用户导入资料）
  function searchKnowledgeChunks(system, domain, limit, query) {
    limit = typeof limit === "number" && limit > 0 ? limit : 5;
    var terms = String(query || "").split(/[\s,，、;；|/]+/).map(function (t) { return t.trim(); }).filter(function (t) { return t.length >= 2; }).slice(0, 16);
    var keywords = terms.length > 0 ? terms : [domain].filter(Boolean);
    var pool = [];
    var seenSources = new Map();
    var pushChunk = function (sourceId, sourceTitle, content, chunkSystem) {
      pool.push({ sourceId: sourceId, sourceTitle: sourceTitle, content: content, system: chunkSystem });
    };
    knowledgeEntriesCache.forEach(function (entry) {
      var parts = chunkContent(entry.content, 680, 96);
      parts.forEach(function (part) { pushChunk("book:" + entry.fileName, entry.sourceTitle, part, entry.system); });
    });
    var store = readLocalStore();
    (Array.isArray(store.librarySources) ? store.librarySources : []).forEach(function (source) {
      var text = typeof source.content === "string" ? source.content : typeof source.text === "string" ? source.text : "";
      if (!text) return;
      chunkContent(text, 680, 96).forEach(function (part) {
        pushChunk(String(source.id || "local-source"), String(source.title || "本机资料"), part, source.system || "general");
      });
    });
    var scored = [];
    pool.forEach(function (chunk) {
      if (!(chunk.system === system || chunk.system === "general" || !chunk.system)) return;
      var haystack = chunk.content + "\n" + chunk.sourceTitle;
      var score = 0;
      keywords.forEach(function (term) {
        if (chunk.content.indexOf(term) >= 0) score += 2;
        if (chunk.sourceTitle.indexOf(term) >= 0) score += 3;
      });
      if (score > 0 || keywords.length <= 1) scored.push({ chunk: chunk, score: score });
    });
    scored.sort(function (a, b) { return b.score - a.score || a.chunk.content.length - b.chunk.content.length; });
    var selected = [];
    var sourceCounts = new Map();
    var perSourceLimit = Math.max(1, Math.ceil(limit / 2));
    var trySelect = function (row, enforce) {
      if (selected.indexOf(row) >= 0) return;
      if (enforce && (sourceCounts.get(row.chunk.sourceId) || 0) >= perSourceLimit) return;
      var dup = selected.some(function (item) { return item.chunk.content.slice(0, 80) === row.chunk.content.slice(0, 80); });
      if (dup) return;
      selected.push(row);
      sourceCounts.set(row.chunk.sourceId, (sourceCounts.get(row.chunk.sourceId) || 0) + 1);
    };
    for (var i = 0; i < scored.length && selected.length < limit; i++) trySelect(scored[i], true);
    for (var j = 0; j < scored.length && selected.length < limit; j++) trySelect(scored[j], false);
    return selected.map(function (row) {
      return {
        sourceId: row.chunk.sourceId,
        content: typeof makeExcerpt === "function" ? makeExcerpt(row.chunk.content, keywords, 720) : row.chunk.content.slice(0, 720),
        sourceTitle: row.chunk.sourceTitle,
        score: row.score
      };
    });
  }

  // 桌面 Repository 的本地适配（仅供移植过来的提示词组装代码调用）
  function getRepository() {
    return {
      getAiSettings: function () { return getAiSettingsShim(); },
      listRules: function () {
        var store = readLocalStore();
        return Array.isArray(store.rules) ? store.rules : [];
      },
      listRuleStats: function () {
        var store = readLocalStore();
        return Array.isArray(store.ruleStats) ? store.ruleStats : [];
      },
      searchChunks: function (system, domain, limit, query) {
        return searchKnowledgeChunks(system, domain, limit, query);
      }
    };
  }

  // ---------- AI 请求（kldai 中转；请求体保持原版形态：model + temperature + messages） ----------
  // 传输层（v3 修复）：WKWebView 里 fetch 跨域请求会先发 CORS 预检，中转未放行时
  // 请求在传输层直接失败，WKWebView 只抛一个 TypeError: Load failed（真机实测
  // 「过三关未成功：Load failed」）。Capacitor 原生 HTTP 走 URLSession，不经过
  // WebView 网络栈、没有预检这一步，可以绕开。本项目的 www 没有打包
  // @capacitor/core 的 JS，window.Capacitor 由原生运行时在页面加载前注入；
  // CapacitorHttp 是 @capacitor/ios 自带的核心插件，注入桥会为它生成
  // Capacitor.Plugins.CapacitorHttp 代理，也可经 Capacitor.nativePromise 直调。
  // 优先顺序：Plugins 代理 → nativePromise →（插件未注册时）回落 fetch。
  // 普通浏览器（无 Capacitor）始终走 fetch，行为与之前一致。
  function resolveNativeHttpRequest() {
    var cap = typeof window !== "undefined" ? window.Capacitor : null;
    if (!cap) return null;
    try {
      if (typeof cap.isNativePlatform === "function" && !cap.isNativePlatform()) return null;
      if (typeof cap.getPlatform === "function" && cap.getPlatform() === "web") return null;
    } catch (error) { /* 平台判定异常时继续按桥存在处理 */ }
    var plugin = cap.Plugins && cap.Plugins.CapacitorHttp;
    if (plugin && typeof plugin.request === "function") {
      return function (options) { return plugin.request(options); };
    }
    if (typeof cap.nativePromise === "function") {
      return function (options) { return cap.nativePromise("CapacitorHttp", "request", options); };
    }
    return null;
  }

  function isPluginMissingError(error) {
    var raw = error instanceof Error ? error.message : String(error != null ? error : "");
    return /not implemented|plugin is not|missing plugin|not available on/i.test(raw);
  }

  // 把传输层失败翻译成界面能看懂的错误：超时与连接失败分开说明，并保留原始信息。
  // 文案里保留 timeout / network 英文词，是为了让上层 isRetriableAiError 的重试
  // 判定继续命中（它按这些词判断可重试）。
  function describeTransportError(error, viaNative) {
    var raw = error instanceof Error ? error.message : String(error != null ? error : "");
    if ((error && (error.name === "TimeoutError" || error.name === "AbortError")) || /timeout|timed out/i.test(raw)) {
      return new Error("中转请求超时（timeout）：等待超过设定时限仍未返回，可稍后重试或检查中转站状态。" + (raw ? "原始信息：" + raw : ""));
    }
    return new Error("网络请求失败（network" + (viaNative ? "，原生通道" : "") + "）：无法完成与中转服务的连接，请检查网络与中转地址。" + (raw ? "原始信息：" + raw : ""));
  }

  function bodySnippet(data) {
    var text = "";
    if (typeof data === "string") text = data;
    else if (data != null) {
      try { text = JSON.stringify(data); } catch (error) { text = String(data); }
    }
    return text.slice(0, 200);
  }

  function relayHttpError(status, data) {
    var details = bodySnippet(data);
    return new Error(`中转 API 请求失败 (${status})${details ? `: ${details}` : ""}`);
  }

  // 统一的一次 HTTP 往返，返回 { status, data, viaNative }：
  // data 在能解析成 JSON 时是对象，否则是原文字符串（request.rawText 时不解析）。
  // 原生通道的超时：CapacitorHttp 的 connectTimeout / readTimeout 单位是毫秒，
  // 但 readTimeout 是「两次收到数据之间」的空闲超时、不是总时限，所以另加一个
  // JS 看门狗在 timeoutMs 到点时先行报错，保证与 fetch 的 AbortSignal.timeout
  // 总时限语义一致。注意：原生请求本身无法取消，看门狗触发后它可能在后台跑完，
  // 结果会被直接丢弃。

  // iOS 挂起时 WKWebView 的普通 setTimeout 可能随进程一起冻结；若只靠它，
  // 回到前台后还要等剩余“活跃时间”才超时，墙钟上可远超预算。这里记录
  // Date.now() 绝对截止时间：正常 timer 仍按原 timeoutMs 触发；页面恢复
  // 可见/获焦/pageshow 或 Capacitor resume 时再核对墙钟。原生 Promise 的
  // settle 处理器先登记且微任务先于恢复事件执行，所以已经返回的响应会被
  // settled 标记保护，不会因恢复检查被丢弃。请求字段和预算均不改变。
  function awaitNativeWithWallClockTimeout(nativePromise, timeoutMs) {
    var deadline = Date.now() + timeoutMs;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;
      var resumeHandle = null;
      function cleanup() {
        if (timer !== null) clearTimeout(timer);
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
          window.removeEventListener("focus", checkDeadline);
          window.removeEventListener("pageshow", checkDeadline);
        }
        if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
          document.removeEventListener("visibilitychange", checkDeadline);
        }
        if (resumeHandle && typeof resumeHandle.remove === "function") {
          try { void resumeHandle.remove(); } catch (error) { /* 监听清理失败不影响已完成请求 */ }
        }
      }
      function finish(callback, value) {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      }
      function checkDeadline(event) {
        if (settled) return;
        if (event && event.type === "visibilitychange" && typeof document !== "undefined" && document.visibilityState === "hidden") return;
        var remaining = deadline - Date.now();
        if (remaining <= 0) {
          var err = new Error("CapacitorHttp 请求超过 " + timeoutMs + "ms 未返回");
          err.name = "TimeoutError";
          finish(reject, err);
          return;
        }
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(checkDeadline, remaining);
      }
      Promise.resolve(nativePromise).then(
        function (value) { finish(resolve, value); },
        function (error) { finish(reject, error); }
      );
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("focus", checkDeadline);
        window.addEventListener("pageshow", checkDeadline);
      }
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", checkDeadline);
      }
      try {
        var appPlugin = typeof window !== "undefined" && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
        if (appPlugin && typeof appPlugin.addListener === "function") {
          var maybeHandle = appPlugin.addListener("resume", checkDeadline);
          if (maybeHandle && typeof maybeHandle.then === "function") {
            maybeHandle.then(function (handle) {
              resumeHandle = handle;
              if (settled) cleanup();
            }).catch(function () { /* DOM 恢复事件仍可兜底 */ });
          } else {
            resumeHandle = maybeHandle;
          }
        }
      } catch (error) { /* App 插件不可用时使用 DOM 恢复事件 */ }
      timer = setTimeout(checkDeadline, timeoutMs);
    });
  }
  async function relayHttpRequest(request) {
    var timeoutMs = Math.max(1000, request.timeoutMs || 15000);
    var nativeRequest = resolveNativeHttpRequest();
    if (nativeRequest) {
      try {
        // 超时字段必须两个都给足 timeoutMs，不能把 connectTimeout 压到 60s：
        // @capacitor/ios 7.6.11 的 HttpRequestHandler.swift 第 204 行是
        // `let timeout = (connectTimeout ?? readTimeout ?? 600000.0) / 1000.0`，
        // iOS 上 connectTimeout 一旦给出就完全盖过 readTimeout，两者被合并成
        // 单一的 URLRequest.timeoutInterval（CapacitorUrlRequest.swift 第
        // 227-229 行 setTimeout）。旧写法 connectTimeout=min(timeoutMs,60s)
        // 使 240s 的过三关请求在 iOS 上 60 秒无数据即被 URLSession 以
        // “The request timed out.” 杀死。Android 相反，两个字段被独立应用到
        // HttpURLConnection（HttpRequestHandler.java 第 390-391、420-421 行），
        // 都给 timeoutMs 无副作用；总时长另有下方 JS 看门狗按 timeoutMs 兜底。
        var nativePromise = nativeRequest({
          url: request.url,
          method: request.method || "GET",
          headers: request.headers || {},
          data: request.data,
          responseType: "text",
          connectTimeout: timeoutMs,
          readTimeout: timeoutMs
        });
        if (nativePromise && typeof nativePromise.catch === "function") {
          nativePromise.catch(function () { /* 看门狗先触发时吞掉迟到的拒绝，避免未处理 rejection */ });
        }
        var raced = await awaitNativeWithWallClockTimeout(nativePromise, timeoutMs);
        var nativeData = raced.data;
        if (typeof nativeData === "string" && !request.rawText) {
          var trimmedNative = nativeData.trim();
          if (trimmedNative) {
            try { nativeData = JSON.parse(trimmedNative); } catch (error) { /* 非 JSON 响应保留原文 */ }
          }
        }
        return { status: raced.status, data: nativeData, viaNative: true };
      } catch (error) {
        if (!isPluginMissingError(error)) throw describeTransportError(error, true);
        // 原生插件未注册（理论上不应发生）：落回 fetch，不让用户卡死。
      }
    }
    var response;
    try {
      response = await fetch(request.url, {
        method: request.method || "GET",
        headers: request.headers || {},
        body: request.data != null ? JSON.stringify(request.data) : void 0,
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : void 0
      });
    } catch (error) {
      throw describeTransportError(error, false);
    }
    var text = await response.text().catch(function () { return ""; });
    var data = text;
    if (!request.rawText && text && text.trim()) {
      try { data = JSON.parse(text); } catch (error) { /* 非 JSON 响应保留原文 */ }
    }
    return { status: response.status, data: data, viaNative: false };
  }

  // 原生通道没有流式响应：整包 SSE 文本到手后按与 readOpenAiSseStream 完全相同
  // 的规则离线解析（事件切分、data 行拼接、[DONE]、error 透传、usage 收集、
  // delta 累积回调、空内容报错），快照回调会在解析时一次性补发，语义等价。
  function parseSseText(text, onContent) {
    var content = "";
    var usage;
    var done = false;
    var processEvent = function (eventText) {
      var data = eventText.split(/\r?\n/).filter(function (line) { return line.indexOf("data:") === 0; }).map(function (line) { return line.slice(5).trimStart(); }).join("\n").trim();
      if (!data) return;
      if (data === "[DONE]") { done = true; return; }
      var payload;
      try {
        payload = JSON.parse(data);
      } catch (error) {
        throw new Error("中转返回了无效的流式响应。");
      }
      if (payload.error && payload.error.message) throw new Error(payload.error.message);
      if (payload.usage !== void 0) usage = payload.usage;
      var delta = payload.choices && payload.choices[0] && payload.choices[0].delta && payload.choices[0].delta.content;
      if (typeof delta === "string" && delta) {
        content += delta;
        if (typeof onContent === "function") onContent(content);
      }
    };
    var events = String(text != null ? text : "").split(/\r?\n\r?\n/);
    for (var i = 0; i < events.length; i++) {
      processEvent(events[i]);
      if (done) break;
    }
    if (!content.trim()) throw new Error("中转 API 返回了空内容。");
    return { content: content, usage: usage };
  }

  async function requestRelayCompletionOnce(settings, messages, timeoutMs) {
    var userApiKey = settings.apiKey && settings.apiKey.trim();
    if (!userApiKey) {
      throw new Error("尚未配置中转 API Key。请打开“AI 设置”，填写并保存自己的 Key 后再试。");
    }
    var baseUrl = (settings.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    var result = await relayHttpRequest({
      url: baseUrl + "/chat/completions",
      method: "POST",
      headers: {
        Authorization: `Bearer ${userApiKey}`,
        "Content-Type": "application/json"
      },
      data: {
        model: settings.model || DEFAULT_MODEL,
        temperature: 0,
        messages: messages
      },
      timeoutMs: timeoutMs
    });
    if (result.status < 200 || result.status >= 300) {
      throw relayHttpError(result.status, result.data);
    }
    var payload = result.data;
    if (typeof payload === "string") {
      try { payload = JSON.parse(payload); } catch (error) { payload = null; }
    }
    var content = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
    if (typeof content === "string" && content.trim()) {
      return { content: content, usage: payload.usage != null ? payload.usage : null };
    }
    throw new Error("中转 API 返回了空内容。");
  }

  async function requestRelayCompletionStreamOnce(settings, messages, timeoutMs, onSnapshot) {
    var userApiKey = settings.apiKey && settings.apiKey.trim();
    if (!userApiKey) {
      throw new Error("尚未配置中转 API Key。请打开“AI 设置”，填写并保存自己的 Key 后再试。");
    }
    var baseUrl = (settings.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    var requestBody = {
      model: settings.model || DEFAULT_MODEL,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      messages: messages
    };
    if (resolveNativeHttpRequest()) {
      // 原生通道：请求体与 fetch 路径逐字一致（仍带 stream:true），但响应是整包
      // 返回的 SSE 文本，到手后离线解析；个别中转对非流式客户端会直接回普通
      // JSON 补全，这里也兼容（解析出 content 后补发一次快照）。
      var nativeResult = await relayHttpRequest({
        url: baseUrl + "/chat/completions",
        method: "POST",
        headers: {
          Authorization: `Bearer ${userApiKey}`,
          "Content-Type": "application/json"
        },
        data: requestBody,
        timeoutMs: timeoutMs,
        rawText: true
      });
      if (nativeResult.status < 200 || nativeResult.status >= 300) {
        throw relayHttpError(nativeResult.status, nativeResult.data);
      }
      var nativeText = typeof nativeResult.data === "string" ? nativeResult.data : JSON.stringify(nativeResult.data != null ? nativeResult.data : "");
      if (nativeText.trim().indexOf("{") === 0) {
        try {
          var jsonPayload = JSON.parse(nativeText);
          var jsonContent = jsonPayload && jsonPayload.choices && jsonPayload.choices[0] && jsonPayload.choices[0].message && jsonPayload.choices[0].message.content;
          if (typeof jsonContent === "string" && jsonContent.trim()) {
            if (typeof onSnapshot === "function") onSnapshot(jsonContent);
            return { content: jsonContent, usage: jsonPayload.usage != null ? jsonPayload.usage : null };
          }
        } catch (error) { /* 不是 JSON 补全则按 SSE 文本继续解析 */ }
      }
      return parseSseText(nativeText, onSnapshot);
    }
    var response;
    try {
      response = await fetch(baseUrl + "/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userApiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(requestBody),
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : void 0
      });
    } catch (error) {
      throw describeTransportError(error, false);
    }
    if (!response.ok) {
      var details = await response.text().catch(function () { return ""; });
      throw relayHttpError(response.status, details);
    }
    if (!response.body) throw new Error("中转 API 返回了空的流式响应。");
    return readOpenAiSseStream(response.body, onSnapshot);
  }
const clashPairs = {
  子: "午",
  午: "子",
  丑: "未",
  未: "丑",
  寅: "申",
  申: "寅",
  卯: "酉",
  酉: "卯",
  辰: "戌",
  戌: "辰",
  巳: "亥",
  亥: "巳"
};
const combinePairs = {
  子: "丑",
  丑: "子",
  寅: "亥",
  亥: "寅",
  卯: "戌",
  戌: "卯",
  辰: "酉",
  酉: "辰",
  巳: "申",
  申: "巳",
  午: "未",
  未: "午"
};
const generating = {
  木: "火",
  火: "土",
  土: "金",
  金: "水",
  水: "木"
};
const controlling = {
  木: "土",
  土: "水",
  水: "火",
  火: "金",
  金: "木"
};
function compare(operator, left, right) {
  switch (operator) {
    case "equals":
      return left === right;
    case "includes":
      return Array.isArray(left) ? left.includes(right) : String(left ?? "").includes(String(right ?? ""));
    case "exists":
      return left !== void 0 && left !== null && left !== "";
    case "gt":
      return Number(left) > Number(right);
    case "gte":
      return Number(left) >= Number(right);
    case "lt":
      return Number(left) < Number(right);
    case "lte":
      return Number(left) <= Number(right);
    case "matchesAny":
      return Array.isArray(right) && right.includes(left);
    case "isClashedBy":
      return typeof left === "string" && typeof right === "string" && clashPairs[left] === right;
    case "isCombinedWith":
      return typeof left === "string" && typeof right === "string" && combinePairs[left] === right;
    case "isGeneratedBy":
      return typeof left === "string" && typeof right === "string" && generating[right] === left;
    case "isControlledBy":
      return typeof left === "string" && typeof right === "string" && controlling[right] === left;
    default:
      return false;
  }
}
const deepRuleEntries$2 = [
  {
    "id": "common_branch_zi_ontology_001",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支子：阴极阳生的水气节点",
    "concepts": [
      "子",
      "地支",
      "水",
      "藏干",
      "阴阳"
    ],
    "aliases": [
      "子水",
      "子支"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "子为十二地支之一，五行属水，方位正北，时属夜半，月应仲冬，藏干为癸。",
    "derivation": "十二支承载一年阴阳消息。子处冬至前后，外在寒水极盛，内里一阳初生，故为阴极阳生之位。",
    "ontology": "子不是单纯的水名，而是时间、方位、寒湿、潜动、闭藏与初生共同压缩成的符号节点。",
    "mechanism": [
      "作为五行，子提供水的润下、流动、收藏、隐秘之性。",
      "作为时间，子表示夜半、子日、子月等被时令触发的节点。",
      "作为气机，子主外静内动、暗中萌发、未显而已有源。",
      "作为关系节点，子与午冲体现北水南火、寒热昼夜的正面对立。"
    ],
    "roleMappings": {
      "八字": "按年、月、日、时位置分别落到祖上、月令、夫妻宫、子息晚景等结构中。",
      "六爻": "作为某爻纳支参与月日旺衰、旬空、冲合、六亲与应期。",
      "六壬": "作为天地盘、课传或类神节点参与方位、时令、传课推进。"
    },
    "interactions": {
      "子午冲": "水火、寒热、北南、夜昼对立，主强变动或节律相反。",
      "子丑合": "水被土合，有牵连、收束、湿土含水之象。",
      "子卯刑": "水木之间礼法失序，常取暗耗、纠缠、情绪不顺。"
    },
    "judgement": {
      "象意": "隐情、流动、智慧、欲望、夜间、肾水、生殖、信息暗线。",
      "边界": "必须按所落模块、位置和问事重新映射，不可只凭子字直接断事。"
    },
    "exceptions": [
      "子之象意不可脱离位置；月支子与时支子承担的层级不同。",
      "子属水但不等于一切水象都成立，仍须看旺衰、冲合、空亡与上下文。",
      "子为桃花等神煞时，只能作为取象辅助，不能越过格局、用神或课传主体。"
    ],
    "priority": [
      "先定模块语法，再定子所处位置。",
      "先看时令和强弱，再取象意。",
      "关系判断优先于孤立象意。"
    ],
    "timing": [
      "子时",
      "子日",
      "子月",
      "冲子之午",
      "合子之丑"
    ],
    "application": [
      "用于所有模块的地支底层解释。",
      "作为后续冲合、旬空、纳支、课传节点的共同本体。"
    ],
    "conditions": ["子存在", "地支存在", "水存在"],
    "exclusions": [],
    "appliesTo": ["子", "地支"],
    "timingHints": ["子值日", "地支值日"],
    "transformationConditions": ["子被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "三命通会",
        "note": "十二支、藏干、月令取象"
      },
      {
        "title": "渊海子平",
        "note": "地支与格局用神基础"
      },
      {
        "title": "卜筮正宗",
        "note": "六爻纳支与月日旺衰"
      }
    ],
    "tags": [
      "ontology",
      "branch",
      "zi",
      "shared"
    ]
  },
  {
    "id": "common_wuxing_shengke_relation_001",
    "module": "common",
    "layer": "relation_ontology",
    "name": "五行生克：气机流转与约束关系",
    "concepts": [
      "五行",
      "生克",
      "泄耗助",
      "制化"
    ],
    "aliases": [
      "五行生克",
      "生克制化"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "五行生克是木火土金水之间的生成、制约、泄化、耗用与扶助关系。",
    "derivation": "五行取自然气机流转：木生火、火生土、土生金、金生水、水生木；木克土、土克水、水克火、火克金、金克木。",
    "ontology": "生克不是静态好坏，而是能量如何流向、被约束、被转化、被消耗的关系语法。",
    "mechanism": [
      "生表示资源或气机向对方流入，但过生也可能成为偏枯或依赖。",
      "克表示约束、管理、压力或破坏，是否为凶取决于被克对象和系统需要。",
      "泄表示主体之气外出，可成才华、输出，也可成消耗。",
      "耗表示主体为求财、求事而用力，得失取决于承载力。",
      "助表示同类扶持，能成根气，也可能成争夺。"
    ],
    "interactions": {
      "通关": "两行相战时，以中间相生之行转化冲突。",
      "制化": "有克而能化，压力转为秩序或成果；克而不化，多为冲突损伤。",
      "太过不及": "生克是否得用，取决于全局平衡与当前模块的主体。"
    },
    "judgement": {
      "八字": "用于十神、旺衰、格局、调候、岁运触发。",
      "六爻": "用于世应、用神、动爻、月日对爻的生克。",
      "六壬": "用于课传、类神、天将与地盘关系的生克制化。"
    },
    "exceptions": [
      "生不必然吉，克不必然凶。",
      "同一生克关系在主体不同、问事不同、阶段不同的时候会转义。",
      "必须先确定主体与目标，再判断生克对谁有利。"
    ],
    "priority": [
      "先定主体，再看生克方向。",
      "先看旺衰承载，再论生克吉凶。",
      "有制化通关时，不按直接相战下结论。"
    ],
    "timing": [
      "生克被岁运、月日、动爻、三传触发时可取应期。"
    ],
    "application": [
      "作为所有模块关系判断的底层语法。"
    ],
    "conditions": ["五行存在", "生克存在", "泄耗助存在"],
    "exclusions": [],
    "appliesTo": ["五行", "生克"],
    "timingHints": ["五行值日", "生克值日"],
    "transformationConditions": ["五行被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "滴天髓",
        "note": "五行流通、太过不及、制化思想"
      },
      {
        "title": "子平真诠",
        "note": "十神与格局中的生克制化"
      },
      {
        "title": "增删卜易",
        "note": "六爻月日动变生克"
      }
    ],
    "tags": [
      "ontology",
      "relation",
      "wuxing",
      "shared"
    ]
  },
  {
    "id": "common_xunkong_void_mechanism_001",
    "module": "common",
    "layer": "mechanism",
    "name": "旬空：当前时间序列中不被承载",
    "concepts": [
      "空亡",
      "旬空",
      "六十甲子",
      "时间"
    ],
    "aliases": [
      "空",
      "落空"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "旬空来自六十甲子每十日一旬，十天干配十二地支，每旬余二支不被当前天干序列承载。",
    "derivation": "天干十、地支十二，一旬之内有两个地支无天干相配，故称旬空。",
    "ontology": "空亡不是绝对不存在，而是在当前时间框架中象有而气不实、未落地、未被承载。",
    "mechanism": [
      "空亡削弱符号的现实落实力，而不是抹去符号本身。",
      "空亡作用于主体时，主体未实；作用于阻力时，阻力未坐实。",
      "空亡天然包含时间转化，因为出空、冲空、填实会改变不实状态。",
      "空亡必须与旺衰、动静、生克、所问吉凶共同判断。"
    ],
    "roleMappings": {
      "用神": "所问之事当前未落实或条件未成形。",
      "忌神": "阻力、病灾、风险未完全坐实。",
      "世爻": "我方状态、心力或承接力不实。",
      "应爻": "对方、环境或外部条件不实。"
    },
    "interactions": {
      "旺空": "有气但暂未落实。",
      "衰空": "无气又虚，落实力更弱。",
      "动空": "虚中有动，事情虽不实但已有发动点。",
      "冲空": "被冲则空象被打开，可转为应期。",
      "填空": "值日值月填实，象由虚转实。"
    },
    "judgement": {
      "吉事": "主体空则喜未实，多主迟滞或待时。",
      "凶事": "凶象空则害未坐实，可缓但不可直接当作无事。"
    },
    "exceptions": [
      "旺相而空不可直接断无。",
      "动而空不可直接断静止。",
      "忌神空与用神空意义相反，必须先定角色。",
      "空亡不能独立压过月日旺衰和发动关系。"
    ],
    "priority": [
      "先定角色，再看旺衰，再看动静，再看空亡。",
      "先区分吉事主体还是凶事主体。",
      "有冲空、填实、出空时，应转入应期判断。"
    ],
    "timing": [
      "出空",
      "冲空",
      "填实",
      "值日",
      "值月"
    ],
    "application": [
      "作为六爻空亡判断的基础。",
      "作为六壬旬空、课传空亡判断的基础。",
      "八字中可作岁运或神煞层面的时间不实参考，但不替代格局旺衰。"
    ],
    "conditions": ["空亡存在", "旬空存在", "六十甲子存在"],
    "exclusions": [],
    "appliesTo": ["空亡", "旬空"],
    "timingHints": ["空亡值日", "旬空值日"],
    "transformationConditions": ["空亡被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "note": "空亡、出空、冲空"
      },
      {
        "title": "卜筮正宗",
        "note": "旬空用法"
      },
      {
        "title": "大六壬大全",
        "note": "六壬旬空与课传取用"
      }
    ],
    "tags": [
      "void",
      "xunkong",
      "timing",
      "shared"
    ]
  },
  {
    "id": "liuyao_useful_god_syntax_001",
    "module": "liuyao",
    "layer": "module_syntax",
    "name": "六爻用神：问事主体的定位规则",
    "concepts": [
      "用神",
      "六亲",
      "问事",
      "六爻"
    ],
    "aliases": [
      "取用神",
      "取用"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "用神是六爻中代表所问之事主体的六亲或爻位，是后续生克、旺衰、动静、应期判断的中心。",
    "derivation": "六爻以六亲承载人事类别。问题先归类，才能把财、官、父、兄、子等符号映射到具体目标。",
    "ontology": "用神不是固定吉凶符号，而是当前问题的焦点。没有用神定位，生克旺衰没有明确受力对象。",
    "mechanism": [
      "问财以妻财为主体，但财源、竞争、文书仍需看子孙、兄弟、父母。",
      "问职务以官鬼为主体，手续合同可兼看父母。",
      "问婚姻需按性别、主客与世应兼取财官，不可只取一个字。",
      "用神定位后，月日、世应、动爻、变爻都围绕它判断。"
    ],
    "roleMappings": {
      "妻财": "钱财、资源、客户、妻子、现实利益。",
      "官鬼": "职位、压力、疾病、官非、丈夫、风险。",
      "父母": "文书、合同、手续、消息、房产、保护。",
      "兄弟": "竞争、同辈、分利、阻隔、朋友。",
      "子孙": "财源、产品、下属、孩子、药物、解忧。"
    },
    "judgement": {
      "取用正确": "后续判断能围绕主体收束。",
      "取用错误": "所有生克结论容易错位。"
    },
    "exceptions": [
      "复杂问题可有主用神和辅用神。",
      "婚姻、合作、诉讼等主客问题必须兼看世应。",
      "用神伏藏时不能当作无，需看飞神与伏神关系。",
      "一卦多断时必须为每个问题单独取用。"
    ],
    "priority": [
      "先定问题类别，再取用神。",
      "先定主用神，再看辅神。",
      "先看用神，再展开世应、动变、六神取象。"
    ],
    "timing": [
      "用神所临地支",
      "用神发动之爻",
      "生扶或冲合用神之日月"
    ],
    "application": [
      "六爻过三关用于验证取用是否贴合现实。",
      "正式解卦用于确定主线判断和应期。"
    ],
    "conditions": ["用神存在", "六亲存在", "问事存在"],
    "exclusions": [],
    "appliesTo": ["用神", "六亲"],
    "timingHints": ["用神值日", "六亲值日"],
    "transformationConditions": ["用神被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "增删卜易",
        "note": "分类占与用神取法"
      },
      {
        "title": "卜筮正宗",
        "note": "六亲取用"
      },
      {
        "title": "黄金策",
        "note": "分门别类取用"
      }
    ],
    "tags": [
      "liuyao",
      "syntax",
      "useful_god"
    ]
  },
  {
    "id": "liuyao_useful_god_void_judgement_001",
    "module": "liuyao",
    "layer": "judgement",
    "name": "用神空亡：主体未实与待时转化",
    "concepts": [
      "用神",
      "空亡",
      "旬空",
      "应期"
    ],
    "aliases": [
      "用神落空",
      "用神旬空"
    ],
    "phases": [
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "用神空亡指代表所问之事的主体落入旬空，表示主体当前未被时机完整承载。",
    "derivation": "此规则由用神定位规则与旬空机制合成：用神为事体，空亡为当前时间不承载，合则为事体未实。",
    "ontology": "它不是一句断语，而是角色与时间状态叠加后的判断单元。",
    "mechanism": [
      "用神代表所问之事主体。",
      "空亡表示该主体在当前旬中气不实、象未落地。",
      "问吉事时，主体未实，故多为迟滞、未成、待条件落实。",
      "问凶事时，凶象未实，故有缓解空间，但仍需看是否出空转实。",
      "若用神旺相而空，说明有气未实；若休囚又空，落实力更弱。"
    ],
    "interactions": {
      "月日生扶": "有外部条件支持，但仍待填实。",
      "动爻发动": "事情有变化入口，需看化出之神。",
      "忌神克用": "阻力虽在，但若忌神也空或受制，可减轻。",
      "世爻生用": "我方愿意投入或可推动，但目标仍待时。"
    },
    "judgement": {
      "吉事": "不可急断已成，多作未落实、延迟、信息不全。",
      "凶事": "不可急断已败，可作风险未坐实、尚有回旋。",
      "应期": "多看出空、冲空、填实、用神值日值月。"
    },
    "exceptions": [
      "旺空不作全无，宜断有条件但未落地。",
      "动空不作死空，宜看变爻与冲填。",
      "用神伏藏又空时，需先看飞神是否压制或生扶。",
      "忌神空与用神空不可同断。"
    ],
    "priority": [
      "先确认取用是否正确。",
      "再看用神旺衰与月日。",
      "再看空亡是否被动爻、冲合、填实转化。",
      "最后按问事吉凶决定迟滞或缓解。"
    ],
    "timing": [
      "出空",
      "冲空",
      "填实",
      "用神值日",
      "用神值月",
      "发动爻所临之期"
    ],
    "application": [
      "过三关时用于提出现实中目标未落实、消息未确认、款项未到账等可验证点。",
      "正式解卦时必须同时给出例外修正和应期条件。"
    ],
    "conditions": [
      "用神存在",
      "用神地支在当前旬空"
    ],
    "exclusions": [
      "用神旺相动不为空",
      "用神得日辰或月建生扶不为空",
      "用神值日辰填实不为空"
    ],
    "appliesTo": [
      "用神爻",
      "旬空之爻"
    ],
    "timingHints": [
      "出旬之日（旬首后第11日）",
      "日辰冲用神地支之日（冲空而起）",
      "用神地支值日之日（填实）"
    ],
    "transformationConditions": [
      "用神从休囚变旺相→真空变假空→规则强度从high降为low",
      "用神得日辰生扶→空亡假→规则例外生效"
    ],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "增删卜易",
        "note": "用神、空亡、动空与应期"
      },
      {
        "title": "卜筮正宗",
        "note": "用神旬空与吉凶分辨"
      },
      {
        "title": "黄金策",
        "note": "分占用神与空亡取断"
      }
    ],
    "tags": [
      "liuyao",
      "judgement",
      "void",
      "useful_god",
      "timing"
    ]
  },
  {
    "id": "liuyao_yongshen_ontology_001",
    "module": "liuyao",
    "layer": "symbol_ontology",
    "name": "用神：问事对象的六亲映射",
    "concepts": [
      "用神",
      "六亲",
      "官鬼",
      "妻财",
      "父母",
      "子孙",
      "兄弟",
      "应爻"
    ],
    "aliases": [
      "用爻",
      "主爻",
      "类神"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "用神是六爻中代表所问之事核心对象的六亲爻。问财看妻财，问官看官鬼，问婚看应爻+财官，问病看官鬼+子孙。",
    "derivation": "《卜筮正宗》广圣篇：凡占先看用神，用神不可伤，伤则事必败矣。《增删卜易》用神章：用神者，事之主也。以占事类别定六亲映射，这是六爻第一定律。",
    "ontology": "用神不是孤立的「代表」，而是系统结构中的「功能中心点」。卦中所有爻的指向、生克、旺衰最终都要落到用神上检验。用神之强弱、动静、冲合决定了事情的核心走向。",
    "mechanism": [
      "问财取妻财爻为用；妻财爻旺相生世则得财，休囚空破则无财。",
      "问官运取官鬼爻为用；官鬼持世旺相得官，子孙克官鬼则失官。",
      "问婚姻：男占取妻财爻，女占取官鬼爻，兼看应爻。应爻生世为外界主动。",
      "问疾病：取官鬼为病，子孙为医药。官鬼旺则病重，子孙旺则药效。",
      "问孕产：取子孙为胎儿。子孙旺相胎安，休囚空破防流产。",
      "问父母文书：取父母爻为用。父母旺相文书吉，休囚空破印信不通。"
    ],
    "roleMappings": {
      "妻财": "财物、妻子、饮食",
      "官鬼": "官职、灾祸、疾病、丈夫",
      "父母": "文书、长辈、房宅",
      "子孙": "子女、医药、宠物、僧道",
      "兄弟": "同辈、竞争、劫财"
    },
    "interactions": {
      "用神见忌神": "官鬼为用，遇子孙为忌神，忌神旺动克用则凶",
      "用神见元神": "元神生用神为吉，元神旺动则用神得助",
      "用神见仇神": "仇神克元神间接害用神"
    },
    "judgement": {
      "旺相": "用神旺相则事成力足",
      "休囚": "用神休囚则事弱难成",
      "受克": "用神受忌神克则核心受损",
      "得生": "用神得元神生则外有助力",
      "空亡": "用神旬空则事体不实，出空方应"
    },
    "exceptions": [
      "用神两现不止一处时，舍休囚取旺相、舍静爻取动爻、舍月破取不破（《增删卜易》取舍法）。",
      "用神伏藏不现时，取伏神为用，看飞神生克关系。",
      "问事类型交叉时（如问因病失财），同时取官鬼（病）和妻财（财），看二者生克顺序。"
    ],
    "priority": [
      "先定用神（问什么事看什么爻）。",
      "再审用神状态（旺衰、动静、空破、生克）。",
      "再看用神与世爻的关系。",
      "最后结合月日、动爻综合断应期。"
    ],
    "timing": [
      "用神值日辰或月建为应期",
      "用神旬空出空之日",
      "用神被冲逢合之日",
      "用神被合逢冲之日"
    ],
    "application": [
      "所有六爻占断必须以定用神为第一步。",
      "六爻深层规则系统以用神为核心枢纽组织其他规则。"
    ],
    "conditions": ["卦象已生成", "问事类型已确定"],
    "exclusions": [],
    "appliesTo": ["用神爻", "六亲"],
    "timingHints": ["用神值日或值月"],
    "transformationConditions": ["问事类型改变→用神重新定位"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "用神章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "广圣篇·用神"
      },
      {
        "title": "黄金策",
        "chapter": "总断千金赋"
      },
      {
        "title": "火珠林",
        "chapter": "财官辅助"
      }
    ],
    "tags": [
      "liuyao",
      "yongshen",
      "ontology",
      "core",
      "六亲"
    ]
  },
  {
    "id": "liuyao_shiyao_ontology_002",
    "module": "liuyao",
    "layer": "symbol_ontology",
    "name": "世应：主客体的结构锚点",
    "concepts": [
      "世爻",
      "应爻",
      "主客",
      "我",
      "对方"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "世爻代表起卦者本人（主体），应爻代表所问之事的外部对象（客体）。世在初爻应则四爻、世在二爻应则五爻、世在三爻应则六爻、世在四爻应则初爻、世在五爻应则二爻、世在六爻应则三爻。",
    "derivation": "《卜筮正宗》：世为自己，应为他人。京房八宫世应法则：每宫八卦各有定世应之位。世应间隔两爻，形成主客对视结构。",
    "ontology": "世应是六爻空间结构的「我-他」坐标系。不是简单的主客标签，而是事态中互动能量的两个锚点。世爻看己方的状态和意愿，应爻看对方/环境的反馈和趋势。",
    "mechanism": [
      "世爻旺相：己方有主动权、状态好、判断准确。",
      "世爻休囚空破：己方被动、状态差、不宜强求。",
      "应爻生世爻：外界环境对我有利，对方主动配合。",
      "世爻克应爻：我方能掌控局面，但需付出努力。",
      "应爻克世爻：外部压力大，对方强势，需谨慎。",
      "世应相生：主客和谐，事情易成。世应相克：主客对立，事情难谐。"
    ],
    "interactions": {
      "世应+用神": "若用神生世爻且世爻旺相，为「用神归我」，事情必成。若用神克世爻，事情虽成但自身受损。",
      "世爻入墓": "世爻入墓则己方受困，行动力降低，须待冲墓之日。",
      "世爻暗动": "世爻暗动则己方暗中发力或焦虑不安。"
    },
    "exceptions": [
      "代占时（代别人问），世爻不代表问卦人，需看代占对象的六亲。",
      "占国事/公司事时，世爻代表「我方阵营」而非个人。"
    ],
    "priority": [
      "先看世爻的旺衰和状态。",
      "再看应爻与世爻的关系。",
      "最后结合用神和动爻综合。"
    ],
    "timing": [
      "世爻旬空填实之日为行动时机",
      "应爻被冲之日为对方变动之时"
    ],
    "application": [
      "每一卦都必须定位世应，这是六爻空间分析的基础坐标。"
    ],
    "conditions": ["卦象已生成", "世爻已定", "应爻已定"],
    "exclusions": ["代占他人"],
    "appliesTo": ["世爻", "应爻"],
    "timingHints": ["世爻旬空填实日", "应爻被冲日"],
    "transformationConditions": ["世爻入墓→冲墓解锁"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "卜筮正宗",
        "chapter": "世应章"
      },
      {
        "title": "增删卜易",
        "chapter": "世应章"
      },
      {
        "title": "黄金策",
        "chapter": "总断千金赋"
      }
    ],
    "tags": [
      "liuyao",
      "shiyao",
      "ontology",
      "core"
    ]
  },
  {
    "id": "liuyao_dongyao_mechanism_001",
    "module": "liuyao",
    "layer": "mechanism",
    "name": "动爻：气机触发与事件发生器",
    "concepts": [
      "动爻",
      "明动",
      "暗动",
      "变爻",
      "化进",
      "化退",
      "独发",
      "乱动"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "动爻是卦中老阳（○）或老阴（×）之爻，表示该位置的能量正在发生变化。一动则全局激活，看动爻是否克世、用神或忌神。",
    "derivation": "《增删卜易》动变章：动为始，变为终。《黄金策》：动为始变为终最怕交争。老阳变少阴、老阴变少阳，物极则反。",
    "ontology": "动爻不是孤立事件，而是「气机触发点」。一个动爻同时产生三个效应：①本爻能量释放（生克他爻），②本爻自身状态改变（化进/退/回头克），③变爻成为新的能量节点。",
    "mechanism": [
      "明动：老阳老阴为明动，力量最强，可直接生克他爻。",
      "暗动：静爻旺相遇日辰冲为暗动，力弱于明动，福来不知祸来不觉。",
      "化进：亥化子、寅化卯、巳化午、申化酉，力量渐增，事后越来越好。",
      "化退：子化亥、卯化寅、午化巳、酉化申，力量渐减，开局好但后劲不足。",
      "独发：一爻独动，全局焦点在此。五爻俱静，一爻独发，最为显著。",
      "乱动：多爻齐动，主事情复杂多线并行，以最旺之动爻为核心。",
      "动爻生用神则吉，动爻克用神则凶。动爻生世则事必成，动爻克世则防祸端。"
    ],
    "interactions": {
      "动化回头克": "动爻被变爻回头克，本爻原本之力被反噬",
      "动化回头生": "本爻之力得变爻回头生扶，力量加倍",
      "动爻入墓": "动爻化墓则暂时受困，待冲墓之日方显"
    },
    "exceptions": [
      "月破之爻虽动亦无力（真破）。若得日辰生扶则为假破，出月有用。",
      "动爻化空：变爻旬空则动爻之力暂不兑现，待出空。"
    ],
    "priority": [
      "先看动爻是否克世/克用神。",
      "再看动爻化进还是化退。",
      "再看动爻与日月的关系。"
    ],
    "timing": [
      "动爻所临地支值日或值月应事",
      "动爻化进至旺处应事",
      "动爻逢合或逢冲应事"
    ],
    "application": [
      "动爻是六爻断事的「动态触发器」，无动爻则事缓或不成。"
    ],
    "conditions": ["卦中有动爻"],
    "exclusions": ["静卦无动爻"],
    "appliesTo": ["动爻", "变爻"],
    "timingHints": ["动爻地支值日", "动爻逢合或逢冲"],
    "transformationConditions": ["动化回头克→吉变凶"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "动变章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "动变章"
      },
      {
        "title": "黄金策",
        "chapter": "总断"
      },
      {
        "title": "火珠林",
        "chapter": "独发乱动"
      }
    ],
    "tags": [
      "liuyao",
      "dongyao",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "liuyao_xunkong_mechanism_002",
    "module": "liuyao",
    "layer": "mechanism",
    "name": "旬空：虚实之间的应期枢纽",
    "concepts": [
      "旬空",
      "空亡",
      "真空",
      "假空",
      "冲空",
      "出空",
      "填实"
    ],
    "phases": [
      "general",
      "final",
      "follow_up"
    ],
    "definition": "旬空是每旬十日中不轮值的两个地支。爻逢旬空主事体不实、暂时落空。旺不为空、动不为空、有日月生扶不为空。",
    "derivation": "六甲旬中每旬有两地支不配天干，故为空亡。甲子旬戌亥空，甲戌旬申酉空……共六旬对应六组空亡。",
    "ontology": "空亡不是「没有」，而是「处于潜态」。空爻不等于无用，而是当下未显、有待触发。填实如开关闭合，冲空如外力唤醒。",
    "mechanism": [
      "真空：休囚安静无生扶之旬空爻，始终无用。",
      "假空：旺相、动爻、得日月生扶之旬空爻，出旬有用。",
      "冲空：旬空之爻被日辰冲——若旺相则为冲起（由空转实），若休囚则为冲散（彻底无用）。",
      "出空：旬首过十日后空亡自解，爻自然填实。"
    ],
    "interactions": {
      "用神旬空": "用神旬空则所问之事暂不成立，需待出空或冲空之日。",
      "世爻旬空": "己方心不在焉或无力行动，事难推动。",
      "动爻旬空": "动爻之力暂不作用，为延期信号。"
    },
    "exceptions": [
      "近病占遇旬空反为吉——病空则愈。",
      "久病遇旬空为凶——命空则危。",
      "占行人用神旬空→人未归；占失物财爻旬空→物未失或已空。"
    ],
    "priority": [
      "先判真空假空。",
      "再判出空或冲空之时为应期。"
    ],
    "timing": [
      "出旬之日（十日后）",
      "日辰冲空之日",
      "值日填实之日"
    ],
    "application": [
      "旬空是六爻最常用的应期推断工具，也是状态过滤的第一关。"
    ],
    "conditions": ["爻逢旬空"],
    "exclusions": ["旺相动不为空", "得日月生扶不为空"],
    "appliesTo": ["旬空爻"],
    "timingHints": ["出旬日", "冲空日", "填实日"],
    "transformationConditions": ["真空变假空→有用", "假空变真空→永久无效"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "旬空章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "空亡章"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "xunkong",
      "mechanism",
      "timing"
    ]
  },
  {
    "id": "liuyao_yuepo_mechanism_003",
    "module": "liuyao",
    "layer": "mechanism",
    "name": "月破：时令碾压与真假破辨",
    "concepts": [
      "月破",
      "真破",
      "假破",
      "出月不破"
    ],
    "phases": [
      "general",
      "final"
    ],
    "definition": "月建冲爻为月破。正月申破、二月酉破……月破之爻当月无力。但动不为破、出月不破、得日辰生扶不为破。",
    "derivation": "月建司一月之气，其冲力最刚。被月建所冲之爻如受时令之力碾压，当月内能量被抑制。",
    "ontology": "月破是「时令压制」而非「爻质损毁」。过了当月、或在特定条件下（动爻、日生），爻本身的力量可以恢复。休囚又破才是真正的损毁。",
    "mechanism": [
      "真破：休囚安静无生扶之月破，始终无用。",
      "假破：旺相之爻虽月破仍有力（出月不破）。动爻月破仍可作用（动不为破）。得日辰生扶之月破仍可用。",
      "月破逢合：被合则为合破，可解月破之困。",
      "月破之爻受生：若他爻动来生扶月破爻，则月破爻不完全失效。"
    ],
    "interactions": {
      "用神月破": "用神月破则当月事不可成，出月方有机会。",
      "忌神月破": "忌神月破则当月威胁解除，吉。"
    },
    "exceptions": [
      "月破之爻若同时旬空，为空破，无力至极。",
      "月破之爻得日辰冲——若旺相则冲起（暗动），若休囚则散上加散。"
    ],
    "priority": [
      "先判真破假破。",
      "再看出月时间。"
    ],
    "timing": [
      "出月（交节后次月）",
      "日辰合月破之位（合破）",
      "值日填实"
    ],
    "application": [
      "月破与旬空并列为六爻两大当下不灵的状态过滤。"
    ],
    "conditions": ["爻被月建冲"],
    "exclusions": ["动不为破", "出月不破", "得日生不为破"],
    "appliesTo": ["月破爻"],
    "timingHints": ["出月(交节后)", "合破日"],
    "transformationConditions": ["月破逢合→解破"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "月破章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "月破"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "yuepo",
      "mechanism"
    ]
  },
  {
    "id": "liuyao_jishen_judgement_001",
    "module": "liuyao",
    "layer": "judgement",
    "name": "忌神制化：威胁解除的四种路径",
    "concepts": [
      "忌神",
      "元神",
      "制化",
      "通关",
      "贪生忘克"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "忌神是克制用神之爻。忌神旺动则用神受损主凶。但忌神可被制、可被化（通关）、可被合（贪合忘克）、可自陷（空破入墓）。",
    "derivation": "《增删卜易》元神忌神章：忌神旺相能克用神，忌神休囚不能克用神。若忌神与元神同动，则元神先生用神，忌神暂退——此即贪生忘克。",
    "ontology": "忌神不是绝对凶星，而是需要处理的外部压力。制化的本质是用更高层级的规则覆盖忌神的破坏力。有制则忌神反为磨刀石，无制则忌神为绊脚石。",
    "mechanism": [
      "路径一·直接制：忌神被其克星所制（如官鬼忌神被子孙克制），忌神无力。",
      "路径二·通关化解：在忌神与用神之间引入中间相生之行，使忌神→中间→用神，变克为生。",
      "路径三·贪合忘克：忌神被月日或动爻合住，暂时不克用神。",
      "路径四·自陷：忌神自身旬空、月破、入墓，使克力无法发动。"
    ],
    "exceptions": [
      "忌神旺相但用神更旺——忌神克不动，反因压力而成器。",
      "忌神化退——当下有威胁但渐行渐弱，后期无碍。"
    ],
    "priority": [
      "先看有无制化路径。",
      "再看用神自身是否够旺顶住忌神。",
      "最后判忌神是否为必要的压力。"
    ],
    "timing": [
      "忌神被制之日为凶转吉之时",
      "忌神出空/出破之日为威胁重现",
      "忌神被冲之日"
    ],
    "application": [
      "忌神是六爻判断中威胁度评估的核心对象。"
    ],
    "conditions": ["忌神存在", "元神存在", "制化存在"],
    "exclusions": [],
    "appliesTo": ["忌神", "元神"],
    "timingHints": ["忌神值日", "元神值日"],
    "transformationConditions": ["忌神被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "元神忌神仇神章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "忌神"
      },
      {
        "title": "黄金策",
        "chapter": "克害刑冲"
      }
    ],
    "tags": [
      "liuyao",
      "jishen",
      "judgement",
      "zhihua"
    ]
  },
  {
    "id": "liuyao_jiegua_process_001",
    "module": "liuyao",
    "layer": "module_syntax",
    "name": "六爻解卦七步流程",
    "concepts": [
      "解卦流程",
      "定问事",
      "取用神",
      "看世应",
      "审旺衰",
      "看动爻",
      "断应期"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "六爻标准解卦顺序：①定问事类型→②取用神→③看世应→④审用神旺衰→⑤看动爻→⑥看变卦→⑦断应期。此为黄金策定事取用审旺观动求应之法。",
    "derivation": "《增删卜易》入门体系：先辨事体，再定用神，后观动变，终求应期。《卜筮正宗》广圣篇反复强调解卦不可跳步，跳步则漏关键。",
    "ontology": "七步流程不是机械步骤，而是信息浓缩层级。每步都在缩小判断范围：先框定领域→锁定关键爻→评估状态→追踪动态→落地时间。缺任何一步都可能误判。",
    "mechanism": [
      "第一步定问事：明确占财、问官、问病、问婚、问行人等，否则取用神必错。",
      "第二步取用神：按问事类型选六亲为用，遇多现按取舍法则。",
      "第三步看世应：看己方状态和对方态度，主客关系决定事件走向。",
      "第四步审用神旺衰：旺相得生则吉，休囚受克则凶。",
      "第五步看动爻：动爻是事件触发器，看动爻是否克世/用神。",
      "第六步看变卦：变卦是事件的终极状态，看变爻回头影响。",
      "第七步断应期：综合月日、旬空、动变、冲合推断时间点。"
    ],
    "exceptions": [
      "静卦无动爻时，跳过第五步，直接看世应和用神旺衰。",
      "伏神卦需在第二步后插入取伏神步骤。",
      "多事问卦需分别取用神再综合。"
    ],
    "priority": [
      "不可跳步。",
      "不可先看动爻再定用神——先定核心后看触发。"
    ],
    "timing": [
      "应期在第七步集中推断，不在中间步骤分散判断。"
    ],
    "application": [
      "所有六爻占断必须以七步流程为指导框架。"
    ],
    "conditions": ["解卦流程存在", "定问事存在", "取用神存在"],
    "exclusions": [],
    "appliesTo": ["解卦流程", "定问事"],
    "timingHints": ["解卦流程值日", "定问事值日"],
    "transformationConditions": ["解卦流程被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "增删卜易"
      },
      {
        "title": "卜筮正宗",
        "chapter": "广圣篇"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "process",
      "module_syntax",
      "core"
    ]
  },
  {
    "id": "ziping_yueling_module_syntax_001",
    "module": "ziping",
    "layer": "module_syntax",
    "name": "月令为纲：格局体系的基石",
    "concepts": [
      "月令",
      "提纲",
      "司令",
      "用神",
      "格局"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "子平术以月令为提纲，月支藏干中透出天干者取为格局。月令决定八字全局的气场主轴，是格局派的立论根基。",
    "derivation": "《子平真诠》：八字用神，专求月令。以日干配月令地支，而生克不同，格局分焉。《渊海子平》：月令者，提纲也，如月令是寅，则寅中甲木为用。",
    "ontology": "月令不是孤立的月份标记，而是整个八字气场的「司令」。月令所藏之气主导全局的生克节奏，所有十神的强弱评判都以月令为参照系。",
    "mechanism": [
      "月令藏干透出天干者，即取为格局之「用神」（子平用神=格局核心，非扶抑用神）。",
      "月令藏干不透者，取本气为格（如寅月甲木不透仍取甲木为建禄格）。",
      "月令被冲（如卯月见酉），格局根基动摇，全局档次下降。",
      "月令得时得势者，格局有成；月令孤立无援者，格局难成。"
    ],
    "exceptions": [
      "月令藏干多透时，取有力者为主格（优先取月干、年干所透）。",
      "月令被合化时（如寅亥合木），看合化后的五行是否改变格局。",
      "月令与日主同五行且无官杀制化者，为「建禄格」或「月劫格」，不以普通格局论。"
    ],
    "priority": [
      "先定月令藏干。",
      "再看透出何干为格。",
      "再审格局顺逆。",
      "最后看是否成格破格。"
    ],
    "timing": [
      "月令值太岁之年为格局变动之期",
      "月令被冲之月为动荡之月"
    ],
    "application": [
      "所有子平派分析必须以月令定格局为第一步骤。"
    ],
    "conditions": ["月令存在", "提纲存在", "司令存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["月令", "提纲"],
    "timingHints": ["月令值日", "提纲值日"],
    "transformationConditions": ["月令被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论用神"
      },
      {
        "title": "渊海子平",
        "chapter": "论月令"
      },
      {
        "title": "三命通会",
        "chapter": "论月令"
      }
    ],
    "tags": [
      "ziping",
      "yueling",
      "module_syntax",
      "core"
    ]
  },
  {
    "id": "ziping_shishen_ontology_001",
    "module": "ziping",
    "layer": "symbol_ontology",
    "name": "十神定位：社会关系的符号映射",
    "concepts": [
      "十神",
      "正官",
      "七杀",
      "正印",
      "偏印",
      "正财",
      "偏财",
      "食神",
      "伤官",
      "比肩",
      "劫财"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "十神是日干与其他干支的生克关系映射。生我者印（正偏），克我者官杀（正偏），我生者食伤（正偏），我克者财（正偏），同我者比劫。阴阳相异为正，相同为偏。",
    "derivation": "《子平真诠》：以日干为本，其余天干与日干之生克阴阳定十神之名。正官、正印、正财、食神为四吉神；七杀、偏印、偏财、伤官、比劫为偏神。",
    "ontology": "十神不是性格标签，而是八个字之间的社会关系网。正官是规则约束，七杀是压力竞争，正印是学历庇护，偏印是冷门技艺……每个十神在不同柱位承担不同的社会角色。",
    "mechanism": [
      "正官：克我且阴阳相异，代表规则、法律、上司、丈夫（女命）。",
      "七杀：克我且阴阳相同，代表压力、竞争、小人、武职。",
      "正印：生我且阴阳相异，代表学历、母亲、房屋、文书。",
      "偏印：生我且阴阳相同，代表偏门技艺、继母、孤僻思维。",
      "正财：我克且阴阳相异，代表工资、妻子（男命）、稳定收入。",
      "偏财：我克且阴阳相同，代表投资、横财、父亲。",
      "食神：我生且阴阳相同，代表才华、口福、悠闲。",
      "伤官：我生且阴阳相异，代表创造力、叛逆、口舌。",
      "比肩：同我且阴阳相同，代表兄弟姐妹、同事、竞争者。",
      "劫财：同我且阴阳相异，代表朋友、合作伙伴、劫夺者。"
    ],
    "exceptions": [
      "身弱时正官变压力为压迫，反而喜印化官杀。",
      "女命伤官太过则克夫，但有正印制伤则可成艺术家。",
      "偏财为父但若八字不见偏财，以正财代父看。"
    ],
    "priority": [
      "先定位十神在各柱的位置。",
      "再看十神之间的生克组合。",
      "最后结合月令格局评判顺逆。",
      "用神忌神判定在原局十神分布中完成。"
    ],
    "timing": [
      "十神在大运流年中被引动时为事件触发点"
    ],
    "application": [
      "十神是子平派断人事的核心工具，所有社会关系的论断均通过十神完成。"
    ],
    "conditions": ["十神存在", "正官存在", "七杀存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["十神", "正官"],
    "timingHints": ["十神值日", "正官值日"],
    "transformationConditions": ["十神被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论十神"
      },
      {
        "title": "渊海子平"
      },
      {
        "title": "三命通会",
        "chapter": "论十神"
      }
    ],
    "tags": [
      "ziping",
      "shishen",
      "ontology",
      "core"
    ]
  },
  {
    "id": "ziping_geju_mechanism_001",
    "module": "ziping",
    "layer": "mechanism",
    "name": "格局成破：顺用逆用的底层逻辑",
    "concepts": [
      "顺用",
      "逆用",
      "成格",
      "破格",
      "救应",
      "清浊",
      "纯杂"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "格局取定后需判断其成败。四吉神（正官正印正财食神）宜顺用——被生扶保护；四偏神（七杀伤官偏印劫财）宜逆用——被制化约束。成格则贵，破格则贱，有救应则先破后成。",
    "derivation": "《子平真诠》：官喜财生，印喜官护，财喜食生，食喜比生。杀喜食制，伤喜印制，枭喜财制，劫喜官制。此为顺逆之道，格局成败之关键。",
    "ontology": "顺用=滋养型格局：正官需要财来生他（官有财生则威），正印需要官来护他（印有官护则贵）。逆用=约束型格局：七杀需要食神来制（杀有食制则权），伤官需要印来管（伤有印制则名）。",
    "mechanism": [
      "正官格·顺用：官喜财生（财生官=以财求贵），官忌伤官克（伤官见官=犯上被免）。",
      "正印格·顺用：印喜官生（官印相生=学历成名），印忌财破（财坏印=失学损名）。",
      "正财格·顺用：财喜食伤生（食伤生财=才华变现），财忌比劫夺（比劫夺财=钱财不聚）。",
      "食神格·顺用：食喜比劫生（比劫生食=朋友帮衬发挥才华），食忌偏印制（枭神夺食=才华被压）。",
      "七杀格·逆用：杀喜食神制（食神制杀=武职上将），杀忌财生（财生杀=压力倍增）。",
      "伤官格·逆用：伤喜正印制（印制伤官=叛逆变才华），伤忌官星见（伤官见官=职场冲突）。",
      "破格与救应：格局被破（如正官见伤），若有印制伤护官，则为先破后成，仍为贵格。"
    ],
    "exceptions": [
      "从格（从强从弱）不按顺逆论——全局一边倒时以顺势为用。",
      "行大运改变格局——原局破格但大运来救，晚年翻身。",
      "特殊格局（如井栏叉格、飞天禄马格）有自己的成格条件。"
    ],
    "priority": [
      "先看格局是顺用还是逆用。",
      "再看有无破坏格局的十神。",
      "最后看有无救应（制化之神）。"
    ],
    "timing": [
      "大运引动制化之神时格局改变",
      "流年透出破格之神时当年不顺"
    ],
    "application": [
      "格局成破是子平派断人贵贱层次的核心算法。"
    ],
    "conditions": ["顺用存在", "逆用存在", "成格存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["顺用", "逆用"],
    "timingHints": ["顺用值日", "逆用值日"],
    "transformationConditions": ["顺用被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论用神成败"
      },
      {
        "title": "滴天髓",
        "chapter": "格局"
      },
      {
        "title": "三命通会",
        "chapter": "论格局"
      }
    ],
    "tags": [
      "ziping",
      "geju",
      "mechanism",
      "chengpo"
    ]
  },
  {
    "id": "wangshuai_rizhu_mechanism_001",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "日主承载力：得令得地得势得助",
    "concepts": [
      "得令",
      "得地",
      "得势",
      "得助",
      "旺",
      "弱",
      "过旺",
      "过弱",
      "中和"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "旺衰派的底层逻辑：日主（日干）的强弱由四个维度决定——得令（月令）、得地（地支根气）、得势（天干同党）、得助（印比生扶）。四者俱全则旺极，全无则弱极。",
    "derivation": "《滴天髓》：能知衰旺之真机，其于三命之奥，思过半矣。《穷通宝鉴》以月令气候判断日主先天强弱，再以扶抑取用。",
    "ontology": "旺衰不是好坏标签，而是日主的承载力评分。旺者能担财官，弱者需印比帮扶。过旺则刚愎自用，过弱则胆小怕事。中和最佳，但极少见到。",
    "mechanism": [
      "得令：日干五行在月令处于旺相状态（如甲乙木在寅卯月为得令）。权重最高。",
      "得地：日干在地支有根（藏干含日干五行）。有根则为得地，根气深浅看藏干是否为日干本气和位置。",
      "得势：天干有同五行或生我之五行。同五行比劫助身，生我之印星扶身。",
      "得助：地支有生扶日干的印星或比劫。",
      "四得俱全→过旺（从强）→喜克泄耗。",
      "四得全无→过弱（从弱）→喜生扶。",
      "二得左右→中和→看大运。"
    ],
    "exceptions": [
      "从格不按旺衰取用——旺极反喜生扶（从强），弱极反喜克泄（从弱）。",
      "调候优先于旺衰——如亥月子水日主，虽水旺但寒需火暖，火为第一用神。"
    ],
    "priority": [
      "先看月令得令否。",
      "再看地支根气。",
      "再看天干同党。",
      "最后综合判定喜忌。"
    ],
    "timing": [
      "大运改变月令（交节换运）时旺衰格局重排"
    ],
    "application": [
      "旺衰评定是扶抑取用的前提，也是格局判断的辅助。"
    ],
    "conditions": ["得令存在", "得地存在", "得势存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["得令", "得地"],
    "timingHints": ["得令值日", "得地值日"],
    "transformationConditions": ["得令被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "衰旺"
      },
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "三命通会",
        "chapter": "论强弱"
      }
    ],
    "tags": [
      "wangshuai",
      "rizhu",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "wangshuai_fuyi_judgement_001",
    "module": "wangshuai",
    "layer": "judgement",
    "name": "扶抑取用：身旺身弱的补救策略",
    "concepts": [
      "扶抑",
      "用神",
      "忌神",
      "喜神",
      "通关",
      "制化"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "身旺则喜克泄耗（官杀克身、食伤泄身、财星耗身），身弱则喜生扶（印星生身、比劫扶身）。取用神就是找到最能平衡日主强弱的那一行。",
    "derivation": "《滴天髓》：旺者冲衰，衰者冲旺，旺者宜泄不宜克，衰者宜助不宜抑。《穷通宝鉴》：强者制之，弱者扶之。",
    "ontology": "扶抑不是简单的加减法。身旺喜克但不是所有克都好——官杀克身是压力，但正官为顺用格局时不宜被克。选择用神要综合考虑旺衰和格局两个维度。",
    "mechanism": [
      "身旺·用官杀：以官杀克身降旺——适用于官杀有力且不破格局者。",
      "身旺·用食伤：以食伤泄身降旺——适用于食伤有力且不被枭夺者。",
      "身旺·用财：以财耗身降旺——适用于财星有力且不被比劫夺者。",
      "身弱·用印：以印生身扶弱——适用于印星有力能生到日主者。",
      "身弱·用比劫：以比劫助身扶弱——适用于比劫有力能帮到日主者。",
      "通关：两行对冲时引入中间一行转化冲突（如金木交战用水通关）。"
    ],
    "exceptions": [
      "身弱但财官过旺时，单靠印比不够，需考虑从弱（弃命从财/从官）。",
      "身旺但全局克泄耗无力时，需考虑从强（从旺/从印）。"
    ],
    "priority": [
      "先定旺衰。",
      "再选用神（喜神辅助用神）。",
      "审定忌神（克制用神者）。",
      "最后看大运是否配合用神。",
      "用神有力且得大运扶持者为上好命格。"
    ],
    "timing": [
      "用神在大运流年被引动时为好运期",
      "忌神当旺时为低谷期",
      "通关之神出现时为化解期"
    ],
    "application": [
      "扶抑取用是旺衰派最核心的判断逻辑，也是八字断吉凶的第一道门槛。"
    ],
    "conditions": ["扶抑存在", "用神存在", "忌神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["扶抑", "用神"],
    "timingHints": ["扶抑值日", "用神值日"],
    "transformationConditions": ["扶抑被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "配合"
      },
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "子平真诠",
        "chapter": "论用神"
      }
    ],
    "tags": [
      "wangshuai",
      "fuyi",
      "judgement",
      "core"
    ]
  },
  {
    "id": "tiaohou_han_nuan_mechanism_001",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "寒暖燥湿：四时气候的命理翻译",
    "concepts": [
      "寒",
      "暖",
      "燥",
      "湿",
      "调候",
      "水火",
      "金水",
      "木火"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "调候派以《穷通宝鉴》为宗：看八字的气候——生于冬月（亥子丑）偏寒需火暖局，生于夏月（巳午未）偏燥需水润局。调候是最高优先级的用神，有时可越过扶抑和格局。",
    "derivation": "《穷通宝鉴》：十干各有喜忌，随十二月而变。甲木生于正月，犹有余寒，得丙癸透，富贵双全。《滴天髓》：天道有寒暖，地道有燥湿。",
    "ontology": "调候不是补充细节，而是定生死的先决条件。一个八字如果寒极无火（金寒水冷），再旺的格局也是死的——就像冬眠的动物，需要等春天才能动。调候到位则全局激活，调候不到则格局再好也难发挥。",
    "mechanism": [
      "寒：亥子丑月出生，全局水旺金多者偏寒。寒命喜丙丁火暖局。",
      "暖：巳午未月出生，全局火旺木多者偏热。暖命喜壬癸水润局。",
      "燥：戌未月出生，火土燥热缺乏水润。燥命喜水调候。",
      "湿：辰丑月出生，水土混杂湿气重。湿命喜火燥土。",
      "十干十二月喜忌（核心）：甲木正月喜丙癸（火解寒、水润木），庚金七月喜丁甲（火炼金、木为财）……每干每月都有独立的调候配方。"
    ],
    "exceptions": [
      "调候用神可能与扶抑用神冲突——如身弱之亥月乙木需火暖局（调候），但火泄木气不利自身（扶抑）。此时优先调候，大运补扶抑。",
      "特殊行业不依赖气候——地下矿工、深海渔业等行业不受寒暖影响。"
    ],
    "priority": [
      "先看月令气候（寒暖燥湿）。",
      "再查十干十二月喜忌表。",
      "定调候用神（暖局或润局）。",
      "与扶抑/格局用神协调——冲突时调候优先。"
    ],
    "timing": [
      "调候用神出现的流年为转运之年",
      "大运带调候用神为十年好局"
    ],
    "application": [
      "调候是所有流派中最接近气候科学的——判断八字是否激活。寒局不暖，富而不久；暖局不润，贵而不寿。"
    ],
    "conditions": ["寒存在", "暖存在", "燥存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["寒", "暖"],
    "timingHints": ["寒值日", "暖值日"],
    "transformationConditions": ["寒被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "滴天髓",
        "chapter": "寒暖"
      },
      {
        "title": "三命通会",
        "chapter": "论气候"
      }
    ],
    "tags": [
      "tiaohou",
      "han",
      "nuan",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "daliuren_si_ke_mechanism_001",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "四课发端：时空切片的四棱镜",
    "concepts": [
      "四课",
      "日干",
      "日支",
      "寄宫",
      "上神",
      "下神",
      "阴阳"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "四课是六壬的核心结构，从日干日支出发各推两课，共四层信息。一课看外部来访，二课看内部反应，三课看客体初态，四课看客体纵深。四课是九宗门起三传的基础。",
    "derivation": "《大六壬大全》：以日干寄宫为第一课，日支为第三课。一课之上神为第二课，三课之上神为第四课。四课中寻找贼克以定初传。",
    "ontology": "四课不是简单的四对信息，而是事件的四层切面：一课是主动方（我或事情的发端），三四课是被动方（对方或环境的反馈）。一课和三四课之间的克、生、合决定了事情的主动权归属。",
    "mechanism": [
      "一课：日干寄宫的天盘上神，代表外部环境对己方的影响。一课有克=外部事件触发。",
      "二课：一课的上神，代表己方对外部事件的内部反应。",
      "三课：日支的天盘上神，代表对方/环境的初始状态。",
      "四课：三课的上神，代表对方/环境的深层动态。",
      "课间克贼关系是九宗门选初传的唯一标准——有贼先取贼，无贼取克。"
    ],
    "exceptions": [
      "干支同位（伏吟）时四课重复，须用伏吟法。",
      "天地返吟时四课全冲，须用返吟法。"
    ],
    "priority": [
      "先看四课中是否有贼克。",
      "有贼先取贼（下克上），无贼取上克下。",
      "多贼多克进入比用→涉害流程。"
    ],
    "timing": [
      "四课中的空亡位置决定了事情的虚实现程度"
    ],
    "application": [
      "四课是六壬起课的第二步（月将加时→天盘→四课→三传），是连接时空坐标与事件判断的桥梁。"
    ],
    "conditions": ["四课存在", "日干存在", "日支存在"],
    "exclusions": [],
    "appliesTo": ["四课", "日干"],
    "timingHints": ["四课值日", "日干值日"],
    "transformationConditions": ["四课被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "起例"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经"
      }
    ],
    "tags": [
      "daliuren",
      "sike",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "daliuren_sanzhuan_mechanism_002",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "三传推进：发端移易归计的事态演化",
    "concepts": [
      "初传",
      "中传",
      "末传",
      "发端",
      "移易",
      "归计",
      "三传",
      "九宗门"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "初传为事发之始（发端门），看事件如何启动；中传为事之中段（移易门），看过程如何演变；末传为终局（归计门），看结局如何收束。三传取自四课中的贼克之处，按九宗门规则逐法推导。",
    "derivation": "《大六壬大全》：初传之上名中次，中上加临是末居。取课先从下贼呼，如无下贼上克初。《课经》：初传为发端，中传为移易，末传为归计。",
    "ontology": "三传是六壬断事的核心引擎。初传告诉你这件事情是怎么来的（起因），中传告诉你现在是哪个阶段（过程），末传告诉你最终会怎样（结果）。三传之间的关系（生克冲合）就是事情本身的情节转折。",
    "mechanism": [
      "贼克法：一课独贼→重审课（事有根基），一课独克→元首课（自上而下）。",
      "比用法：多课有贼克时，取与日干同阴阳者发用。只比贼（下克上），无贼才比克（上克下）——《大全》原文先贼后克不混合。",
      "涉害法：比用后仍多候选，取受到克害最深者发用。克数相同看孟仲季位置——孟（寅申巳亥）优先于仲（子午卯酉）优先于季（辰戌丑未）。",
      "三传之生克关系：初传生中传=事情发展顺利；中传克末传=中途有阻；末传生初传=结局回归原点"
    ],
    "exceptions": [
      "伏吟：四课重复、天地盘相同时用伏吟法取传（有克用克、无克刚日取干上柔日取支上、刑冲定中末）。",
      "返吟：天地六冲时六日无克用井栏格。",
      "别责：四课三备时刚日取干合上神、柔日取支前三合。",
      "八专：仅两课时阳日顺行三阴日逆行三。"
    ],
    "priority": [
      "先看初传——起因和主动权。",
      "再看中传——当前状态和发展趋势。",
      "再看末传——最终结局。",
      "最后看三传之间的生克关系。"
    ],
    "timing": [
      "初传值日辰为事发之日",
      "中传落地支为事件演变之期",
      "末传值月日为结局应验之时"
    ],
    "application": [
      "三传是六壬断事的最核心输出，所有判断围绕三传展开。"
    ],
    "conditions": ["初传存在", "中传存在", "末传存在"],
    "exclusions": [],
    "appliesTo": ["初传", "中传"],
    "timingHints": ["初传值日", "中传值日"],
    "transformationConditions": ["初传被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "九宗门"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经"
      },
      {
        "title": "六壬粹言"
      }
    ],
    "tags": [
      "daliuren",
      "sanzhuan",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "ziping_dayun_timing_001",
    "module": "ziping",
    "layer": "timing",
    "name": "大运流年：格局的时空触发器",
    "concepts": [
      "大运",
      "流年",
      "破格",
      "成格",
      "扶抑流年"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "大运十年一步，流年一年一换。大运引动格局的顺逆力量，流年触发生克的具体事件。格局有成者大运不背则一生荣华，格局有破者大运来救则晚年翻身。",
    "derivation": "《子平真诠》：大运以月柱为起点，阳男阴女顺行，阴男阳女逆行。每十年一步。流年太岁为一年之主宰，大运是方向，流年是触发。",
    "ontology": "大运不是命运本身，而是时间轴上不断切换的外部气候。同一个八字在不同大运下的表现差异可以天壤之别——不是八字变了，是气候变了。",
    "mechanism": [
      "大运干支与月令的关系：运干宜生扶格局用神，运支不宜冲月令提纲。",
      "流年太岁克大运时：太岁为君，大运为臣，太岁克大运则该步大运被压制。",
      "格局破格之年：流年透出克制格局用神的十神，当年格局受损。",
      "救应之年：流年透出制化破格之神，先破后成——最考验判断力的场景。"
    ],
    "exceptions": [
      "大运逆行时，男命阳年出生则顺、阴年则逆，女命反之。",
      "有些格局终身不破也不救——命格中平者不求大贵，只求安稳。"
    ],
    "priority": [
      "先看大运方向（生扶还是克制格局用神）。",
      "再看流年与大运的关系。",
      "最后看流年自身是否触发四柱中的关键组合。"
    ],
    "timing": [
      "换运之年为大变动之年",
      "流年太岁值日柱时当年大事发生"
    ],
    "application": [
      "大运流年分析是子平派断事应期的核心手段。"
    ],
    "conditions": ["大运存在", "流年存在", "破格存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["大运", "流年"],
    "timingHints": ["大运值日", "流年值日"],
    "transformationConditions": ["大运被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论大运"
      },
      {
        "title": "渊海子平",
        "chapter": "论大运流年"
      },
      {
        "title": "三命通会",
        "chapter": "论大运"
      }
    ],
    "tags": [
      "ziping",
      "dayun",
      "timing"
    ]
  },
  {
    "id": "tiaohou_bingyao_mechanism_002",
    "module": "tiaohou",
    "layer": "judgement",
    "name": "病药机制：寒暖病的对症处方",
    "concepts": [
      "病",
      "药",
      "火候",
      "水火既济",
      "通关",
      "过犹不及"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "八字偏寒则寒为病、火为药；偏暖则热为病、水为药。《穷通宝鉴》的核心：找到八字的气候病，开出对症的五行处方。药到病除则一生顺遂，药不对症则格局再好也无用。",
    "derivation": "《穷通宝鉴》十干十二月喜忌全表：甲木正月喜丙癸（丙火解余寒=药，癸水润木=辅）。每干每月都有独立的病和药，不可机械搬用。",
    "ontology": "病药是调候派的断事框架：病是八字先天不足（寒的人就是寒、暖的人就是燥），药是能治好病的五行。有药且药有力则病可愈，有药但药无力则病难除，无药则一生被气候压制。",
    "mechanism": [
      "寒病：金寒水冷之局，以丙火为药。丙火有力透干则全局激活。",
      "暖病：火炎土燥之局，以壬水为药。壬水通根有力则能润局。",
      "燥病：戌未辰丑月燥土为患，以癸水为药。癸水如甘霖。",
      "湿病：辰丑月湿地为患，以甲木疏土、戊土燥湿为药。",
      "药重病轻则过犹不及——丙火太多反焚木，壬水太多反漂木。"
    ],
    "exceptions": [
      "调候药与扶抑用神冲突时：优先调候，扶抑靠大运补。",
      "某些特殊命局本身就是病（如金主义、火主礼），不可一概以病药论。"
    ],
    "priority": [
      "先定病（寒/暖/燥/湿）。",
      "再找药（对应的五行）。",
      "看药是否有力和通根。",
      "药到病除→富贵，药力不足→温饱，无药→困顿。"
    ],
    "timing": [
      "药神出现的大运为好转之期",
      "流年药到为应事之年"
    ],
    "application": [
      "病药分析是调候派断人层次高低和运势节奏的核心。"
    ],
    "conditions": ["病存在", "药存在", "火候存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["病", "药"],
    "timingHints": ["病值日", "药值日"],
    "transformationConditions": ["病被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "滴天髓",
        "chapter": "疾病"
      },
      {
        "title": "三命通会",
        "chapter": "论疾病"
      }
    ],
    "tags": [
      "tiaohou",
      "bingyao",
      "judgement",
      "core"
    ]
  },
  {
    "id": "ziping_yueling_wei_gang_001",
    "module": "ziping",
    "layer": "module_syntax",
    "name": "月令为纲：八字分析的起点法则",
    "concepts": [
      "月令",
      "提纲",
      "月支",
      "司令",
      "司权",
      "人元"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "月令是八字格局的第一判断依据。月令者，提纲也，司一月之气，执生杀之权。《子平真诠》：八字用神，专求月令。以日干配月令地支，取格局之本体。",
    "derivation": "《子平真诠》论用神：八字用神专求月令。以日干配月令，而生克不同，格局分焉。",
    "ontology": "月令不是简单的时间标记，而是八字的第一能量源。月令地支代表的五行之气在全局能量中占比最大（约30-40%），格局定性、喜忌取舍、大运顺逆均从此出。",
    "mechanism": [
      "月令地支看五行归属：寅卯木、巳午火、申酉金、亥子水、辰戌丑未土。",
      "月令藏干看人元司令：寅月前七日戊土、中七日丙火、后十六日甲木。司令不同格局不同。",
      "日干配月令取十神：如甲日寅月为建禄格、甲日卯月为阳刃格。",
      "月令透出天干者为格局神：如甲日申月，申藏庚戊壬，庚透则七杀格。"
    ],
    "interactions": {
      "月令与日主": "月令生日主为印格、月令同日主为建禄/阳刃格、日主克月令为财格、月令克日主为官杀格、日主生月令为食伤格。"
    },
    "exceptions": [
      "月令被冲，格局根基动摇，需看冲力大小和有无救应。",
      "月令被合，格局转化，如寅亥合木，寅中丙火被合走则火格不成立。",
      "月令不透任何藏干时，取月令本气为格。"
    ],
    "priority": [
      "月令定性为第一优先。",
      "格局成败分析在月令定性之后。"
    ],
    "timing": [
      "月令为全局大框架，大运不改变月令定性，只增强或削弱。",
      "月令被大运冲时触发人生重大转折节点。"
    ],
    "application": [
      "所有子平格局分析必须以月令为起点。"
    ],
    "conditions": ["四柱已排", "月令已定"],
    "exclusions": [],
    "appliesTo": ["月令", "提纲"],
    "timingHints": ["月令被大运冲时"],
    "transformationConditions": ["月令被合→格局转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论用神"
      },
      {
        "title": "三命通会",
        "chapter": "论月令"
      },
      {
        "title": "渊海子平",
        "chapter": "论提纲"
      }
    ],
    "tags": [
      "ziping",
      "yueling",
      "module_syntax",
      "core"
    ]
  },
  {
    "id": "ziping_shishen_dingwei_002",
    "module": "ziping",
    "layer": "symbol_ontology",
    "name": "十神定位：社会角色的命理映射",
    "concepts": [
      "十神",
      "正官",
      "七杀",
      "正印",
      "偏印",
      "正财",
      "偏财",
      "食神",
      "伤官",
      "比肩",
      "劫财",
      "日主"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "十神是以日干为中心，与四柱干支的生克比和关系确定的十种符号。正官七杀为克我、正偏印为生我、正偏财为我克、食伤为我生、比劫为同我。",
    "derivation": "《子平真诠》：以日干为本，以四柱干支为配。生我者正印偏印，克我者正官七杀，我生者食神伤官，我克者正财偏财，同我者比肩劫财。",
    "ontology": "十神是八字的社会角色坐标系。不是吉凶标签，而是「能量流经社会功能渠道」的映射。正官走规则渠道，七杀走竞争渠道，食神走创造渠道。",
    "mechanism": [
      "日干克者为财（正偏），代表资源占有和控制力。",
      "克日干者为官杀（正七），代表约束、压力、社会责任。",
      "生日干者为印（正偏），代表知识、长辈、庇护。",
      "日干生者为食伤（食伤），代表输出、才华、创造。",
      "同日干者为比劫（比劫），代表同辈、竞争、自我复制。"
    ],
    "interactions": {
      "十神+月令": "月令十神为格，是全局最重要的十神定位。",
      "十神+位置": "年干十神在祖上、月干十神在父母社会、日支十神在夫妻宫、时干十神在子女。"
    },
    "judgement": {
      "正官格": "入仕从政、规则意识、守纪律",
      "七杀格": "将才、压力中成长、宜制化",
      "正财格": "稳定经营、计划性强、宜食伤生财"
    },
    "exceptions": [
      "十神不可孤立解读，必须结合月令旺衰。",
      "官多不贵——官多则变杀，好管闲事反成压力。"
    ],
    "priority": [
      "先定日主",
      "次取月令十神",
      "再看全局十神分布和组合"
    ],
    "timing": [
      "十神在大运流年中轮替登场，体现不同人生阶段的主题"
    ],
    "application": [
      "十神定位是所有子平分析的前提。"
    ],
    "conditions": ["十神存在", "正官存在", "七杀存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["十神", "正官"],
    "timingHints": ["十神值日", "正官值日"],
    "transformationConditions": ["十神被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论十神"
      },
      {
        "title": "三命通会",
        "chapter": "论六神"
      },
      {
        "title": "渊海子平",
        "chapter": "论六亲"
      }
    ],
    "tags": [
      "ziping",
      "shishen",
      "ontology",
      "core"
    ]
  },
  {
    "id": "ziping_geju_chengli_003",
    "module": "ziping",
    "layer": "mechanism",
    "name": "格局成立：顺用逆用的成败法则",
    "concepts": [
      "格局",
      "成格",
      "破格",
      "救应",
      "顺用",
      "逆用",
      "相神",
      "忌神"
    ],
    "phases": [
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "格局成立不是取到格就算，还需要相神辅佐。顺用四格（官印财食）需相神扶助，逆用四格（杀伤枭刃）需相神制化。有格无相则格局虚悬。",
    "derivation": "《子平真诠》论相神：月令既得用神，则别位亦必有相。若君之有相，相辅而成格局者也。",
    "ontology": "格局成立 = 月令取格 × 相神配置 × 忌神被制。是八字中社会成就的结构密码。格是平台，相是引擎，忌神被制是刹车完好。",
    "mechanism": [
      "顺用（官印财食）：喜生扶不喜克制。正官格喜财生、喜印制伤护官。正印格喜官杀生印。",
      "逆用（杀伤枭刃）：喜制化不喜生扶。七杀格喜食神制杀或印星化杀。伤官格喜印星配伤或财星泄伤。",
      "成格：格局+相神到位+忌神被控 = 格局成立。",
      "破格：相神被克、忌神无制、格局被冲合坏。",
      "救应：破格后，有制忌神或通关的干支出现，格局复成。"
    ],
    "interactions": {
      "相神": "辅助格局的关键十神，如正官格以财为相、食神格以比劫为相。"
    },
    "exceptions": [
      "无相也不一定破格——若格局本身清纯、无混杂、无冲克，也可成格。",
      "变格：月令被合走后，取合来之神为格。"
    ],
    "priority": [
      "先定格局",
      "再找相神",
      "再看忌神有无制化",
      "最后判断成/破/救"
    ],
    "timing": [
      "格局在大运流年中可能被激活（相神到位）或破坏（忌神发动）"
    ],
    "application": [
      "格局成败是子平论命的核心判断框架。"
    ],
    "conditions": ["格局存在", "成格存在", "破格存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["格局", "成格"],
    "timingHints": ["格局值日", "成格值日"],
    "transformationConditions": ["格局被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论相神"
      },
      {
        "title": "子平真诠",
        "chapter": "论救应"
      },
      {
        "title": "三命通会",
        "chapter": "论格局"
      }
    ],
    "tags": [
      "ziping",
      "geju",
      "mechanism",
      "chengbai"
    ]
  },
  {
    "id": "ziping_qingzhuo_chunza_004",
    "module": "ziping",
    "layer": "judgement",
    "name": "清浊纯杂：格局的层次与混乱度",
    "concepts": [
      "清浊",
      "纯杂",
      "混杂",
      "官杀混杂",
      "正偏同透"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "格局清浊决定命主成就的上限。清者纯一不杂、层次分明。浊者正偏混杂、官杀并透、用神多现不一。",
    "derivation": "《子平真诠论清浊》：清者，因浊而澄也。浊者，因清而污也。《滴天髓》：一清到底有精神，管取平生富贵真。",
    "ontology": "清浊不是好坏的二元判断，而是决策力集中度的度量。清格的人生方向明确单一，浊格的人生多线并行但容易内耗。",
    "mechanism": [
      "官杀混杂：正官七杀同透，行事务多变，方向摇摆，需去官留杀或去杀留官。",
      "正偏同透：正印偏印同现为印星混杂；正财偏财同现为财星混杂——均降低纯度。",
      "用神多现：同一用神在多个位置出现，力量分散。",
      "清格信号：全局围绕一条主线，五行流向集中。"
    ],
    "exceptions": [
      "混杂可被合解：官杀混杂但一官一杀中有一被合走，混杂自解。",
      "混杂有时反利：从商从技者官杀混杂为多线经营的弹性，不一定是坏事。"
    ],
    "priority": [
      "先看全局有无混杂",
      "再看混杂可否化解",
      "最后定清浊的层次级别"
    ],
    "timing": [
      "混杂在大运中被化解时为翻身之机"
    ],
    "application": [
      "清浊判断帮助确定命主的职业专注度和成就上限。"
    ],
    "conditions": ["清浊存在", "纯杂存在", "混杂存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["清浊", "纯杂"],
    "timingHints": ["清浊值日", "纯杂值日"],
    "transformationConditions": ["清浊被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论清浊"
      },
      {
        "title": "滴天髓",
        "chapter": "清浊"
      },
      {
        "title": "三命通会"
      }
    ],
    "tags": [
      "ziping",
      "qingzhuo",
      "judgement"
    ]
  },
  {
    "id": "wangshuai_rizhu_chengzai_001",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "日主承载力：能量评估的起点",
    "concepts": [
      "日主",
      "旺衰",
      "得令",
      "得地",
      "得势",
      "得助",
      "身旺",
      "身弱",
      "过旺",
      "过弱"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "日主旺衰是日干在八字中的能量状态评估。得月令之气为得令、得日支之根为得地、得印比帮扶为得势。三者综合判断日主强弱。",
    "derivation": "《滴天髓》：能知旺衰之真机，其于三命之奥，思过半矣。《子平真诠》外格篇：日主旺衰乃八字的根基。",
    "ontology": "旺衰不是绝对强弱，而是日主的承载力评估。旺不代表好（可能过旺无制），弱不代表差（可从格或得扶助）。旺衰决定用神取法：旺则克泄耗，弱则生扶。",
    "mechanism": [
      "得令：日干五行与月令同五行或月令生日干。如甲乙日寅卯月得令，丙丁日巳午月得令。",
      "得地：日干地支有根。如甲日地支有寅卯辰未（藏木），为得地。",
      "得势：四柱中印比多，同类生扶之力强。",
      "综合：得令+得地+得势≥2为偏旺，≥3为过旺，≤1为偏弱，=0为过弱。"
    ],
    "interactions": {
      "旺衰+用神": "身旺取克泄耗（官杀食伤财）为用。身弱取生扶（印比）为用。"
    },
    "exceptions": [
      "得令不得地不得势：表面旺实则虚浮，外强中干。",
      "不得令但得地得势：寒门贵子，根基厚。",
      "中和日主：不旺不弱，随大运切换取向。"
    ],
    "priority": [
      "先判得令否",
      "再查得地处数",
      "再点印比数",
      "综合定性"
    ],
    "timing": [
      "大运改变旺衰：旺者行克泄运为喜，弱者行生扶运为喜。"
    ],
    "application": [
      "旺衰判断是旺衰派分析的起点。"
    ],
    "conditions": ["日主已定", "月令已定"],
    "exclusions": ["从格不在范围"],
    "appliesTo": ["日主", "旺衰"],
    "timingHints": ["大运扶身时", "大运泄身时"],
    "transformationConditions": ["身旺行克泄运→重分配"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "旺衰"
      },
      {
        "title": "子平真诠",
        "chapter": "外格"
      },
      {
        "title": "三命通会",
        "chapter": "论强弱"
      }
    ],
    "tags": [
      "wangshuai",
      "rizhu",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "wangshuai_congge_002",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "从格：特殊旺衰的判定法则",
    "concepts": [
      "从强",
      "从弱",
      "从旺",
      "从杀",
      "从儿",
      "从财",
      "真从",
      "假从"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "日主极旺或极弱时可能成从格。从强：日主过旺无克泄，顺其旺势。从弱：日主过弱无生扶，从财官食伤。真假从的关键：有无逆势之字。",
    "derivation": "《滴天髓》：从得真者只论从，从神又有吉和凶。《子平真诠》：从化真则贵，从化假则不贵。",
    "ontology": "从格是极端旺衰下的特殊适应模式。不是传统的身旺身弱框架能覆盖的，需要放弃扶抑思维，转而顺势而为。从格的本质是系统进入单极化状态。",
    "mechanism": [
      "从强条件：日主得令+得地+印比成群，四柱无官杀食伤或仅一点被合化。",
      "从弱条件：日主失令失地失势，全局财官食伤成势，无印比生扶。",
      "真从：无任何逆势之字（如从强者无一点克泄，从弱者无一点生扶）。",
      "假从：有一字逆势但被合化或被制服，仍可论从但层次降低。"
    ],
    "exceptions": [
      "假从在大运扶助回头时可能转回普通格局。",
      "从格被大运破坏为破格返贫之兆。"
    ],
    "priority": [
      "先看是否极旺极弱",
      "再查有无逆势之字",
      "最后定真假从"
    ],
    "timing": [
      "从格行顺势大运最佳，行逆势大运防祸端"
    ],
    "application": [
      "从格是旺衰分析的高级形态。"
    ],
    "conditions": ["从强存在", "从弱存在", "从旺存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["从强", "从弱"],
    "timingHints": ["从强值日", "从弱值日"],
    "transformationConditions": ["从强被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "从化"
      },
      {
        "title": "子平真诠",
        "chapter": "论从化"
      },
      {
        "title": "三命通会",
        "chapter": "论从格"
      }
    ],
    "tags": [
      "wangshuai",
      "congge",
      "mechanism",
      "special"
    ]
  },
  {
    "id": "wangshuai_tongguan_003",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "通关：五行战争的和平协议",
    "concepts": [
      "通关",
      "调解",
      "五行流转",
      "贪生忘克"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "两行相战时，以中间相生之行化解冲突。如火金相战，土为通关。土泄火生金，变克为生。通关是旺衰派最重要的制化手段。",
    "derivation": "《滴天髓》：关内有织女，关外有牛郎。若得人通关，琴瑟得和鸣。《三命通会》：两行相战，取中间为通关之神。",
    "ontology": "通关不是消除矛盾，而是找到第三方让对立双方的能量都能流向同一个方向，形成生链而非克链。",
    "mechanism": [
      "火金相战→土通关：火生土→土生金，变火克金为火生土生金的顺畅流。",
      "木土相战→火通关：木生火→火生土，木不再直接克土。",
      "土水相战→金通关：土生金→金生水。",
      "水木相战→木通关：水生木→木生火（间接化解）。"
    ],
    "interactions": {
      "通关+用神": "通关之字若同时为用神，则一箭双雕效用最大化。"
    },
    "exceptions": [
      "通关之字过弱则通不了关，需要大运扶助。",
      "通关之字被合则通关失效，冲突恢复。"
    ],
    "priority": [
      "先识别冲突两行",
      "再找中间相生之行",
      "判断通关之字的旺衰"
    ],
    "timing": [
      "通关之字值大运或流年为冲突化解之期"
    ],
    "application": [
      "通关是解决八字内部冲突的核心思维。"
    ],
    "conditions": ["通关存在", "调解存在", "五行流转存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["通关", "调解"],
    "timingHints": ["通关值日", "调解值日"],
    "transformationConditions": ["通关被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "通关"
      },
      {
        "title": "三命通会",
        "chapter": "论制化"
      },
      {
        "title": "子平真诠"
      }
    ],
    "tags": [
      "wangshuai",
      "tongguan",
      "mechanism",
      "zhihua"
    ]
  },
  {
    "id": "tiaohou_han_nuan_001",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "寒暖燥湿：气候四维的生命底调",
    "concepts": [
      "寒暖",
      "燥湿",
      "调候",
      "水火",
      "金水",
      "木火",
      "四季气候"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "调候以寒暖燥湿四维评判八字的「气候适应度」。亥子丑月金水当令主寒需火暖，巳午未月火土当令主暖需水润。春秋为过渡季节看具体配置。",
    "derivation": "《穷通宝鉴》全书宗旨：十干十二月依气候取用。《滴天髓》：天道有寒暖，发育万物。人道得之，不可过也。",
    "ontology": "调候不是五行生克的替代，而是生克体系的「气候修正项」。一个八字在生克层面可能完美，但若寒暖失衡，人的性格、健康、行动力会受影响。调候是第一优先级的补救项。",
    "mechanism": [
      "寒（亥子丑月金水旺）：急需火暖局，火为第一用神。无火则生机不足。",
      "暖（巳午未月火土旺）：急需水润局，水为第一用神。无水则焦躁灼热。",
      "燥（戌月+火土旺）：需水润燥。辰丑月则自带湿气。",
      "湿（辰月+金水旺）：需火燥湿。未戌月则自带燥气。"
    ],
    "interactions": {
      "调候+格局": "格局吉但无调候则行动力不足——吉而不发。调候到则格局如虎添翼。"
    },
    "exceptions": [
      "从格不调候——从寒则顺寒，从暖则顺暖。",
      "调候不可过：过寒过热都伤身。"
    ],
    "priority": [
      "先看月令气候",
      "再看有无调候之字",
      "再看调候之字是否被伤"
    ],
    "timing": [
      "调候之字在大运流年出现为运气回暖/降温的转折"
    ],
    "application": [
      "调候分析是所有流派都应该考虑的第一层筛选。"
    ],
    "conditions": ["月令已定", "寒暖可判"],
    "exclusions": ["从格不调候"],
    "appliesTo": ["全局气候"],
    "timingHints": ["调候神值大运"],
    "transformationConditions": ["寒局遇火→回暖"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴",
        "chapter": "卷一"
      },
      {
        "title": "滴天髓",
        "chapter": "寒暖"
      },
      {
        "title": "三命通会",
        "chapter": "论四时"
      }
    ],
    "tags": [
      "tiaohou",
      "climate",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "tiaohou_shi_gan_002",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "十干十二月：个性的季节密码",
    "concepts": [
      "十干",
      "十二月",
      "穷通",
      "调候用神"
    ],
    "phases": [
      "three_pass",
      "final"
    ],
    "definition": "每一日干在十二个月都有自己的调候用神。如甲木正月喜丙癸、丁火申月喜甲庚。穷通宝鉴以十干为经十二月为纬，构建了最完整的调候体系。",
    "derivation": "《穷通宝鉴》全书：以十干配十二月，逐月论调候用神。如正月甲木：初春尚有余寒，得丙癸透，富贵双全。",
    "ontology": "十干十二月用神不是万能表，而是经验规律的浓缩。代表相同五行日干在不同月份的气候适应策略。甲木正月需丙（暖）癸（润），因为初春甲木嫩芽既怕寒又怕燥。",
    "mechanism": [
      "甲乙木：冬春喜丙火暖局，夏秋喜癸水调候。",
      "丙丁火：冬春喜甲乙木生火，夏秋喜壬水降温。",
      "戊己土：冬春喜丙火暖土，夏秋喜癸水润土。",
      "庚辛金：冬春喜丁火炼金，夏秋喜壬水淘洗。",
      "壬癸水：冬春喜戊土制水，夏秋喜辛金发源。"
    ],
    "exceptions": [
      "调候用神与格局用神冲突时，需权衡优先级。",
      "日干在特定月份可能有多个调候用神，分层级使用。"
    ],
    "priority": [
      "先查穷通十干十二月表",
      "再看调候用神在八字中的位置",
      "判断调候用神的旺衰"
    ],
    "timing": [
      "调候字行运到位为该十年气运转暖/润之期"
    ],
    "application": [
      "穷通宝鉴是调候派的圣经级参考资料。"
    ],
    "conditions": ["十干存在", "十二月存在", "穷通存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["十干", "十二月"],
    "timingHints": ["十干值日", "十二月值日"],
    "transformationConditions": ["十干被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴",
        "chapter": "十干十二月"
      },
      {
        "title": "滴天髓",
        "chapter": "配合"
      },
      {
        "title": "三命通会",
        "chapter": "论四时五行"
      }
    ],
    "tags": [
      "tiaohou",
      "shigan",
      "mechanism",
      "qiongtong"
    ]
  },
  {
    "id": "tiaohou_bingyao_003",
    "module": "tiaohou",
    "layer": "judgement",
    "name": "病药机制：失衡与补救的动力学",
    "concepts": [
      "病",
      "药",
      "太过",
      "不及",
      "对症",
      "轻重"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "八字之病在于某一行过旺（病在太过）或某一行过弱（病在不及）。药是制衡太过或补救不及的五行。病药相配则吉，病重药轻则需待运。",
    "derivation": "《滴天髓》病药章：有病方为贵，无伤不足奇。格中如去病，财禄两相随。《穷通宝鉴》本质上是十干十二月的标准病药方案。",
    "ontology": "病药是调候思想的动态版本。不是所有八字都有「病」，中和之命无需药。有病有药的八字反而有大起大落的人生轨迹。",
    "mechanism": [
      "病在太过：某一行过旺克他行或自身壅塞。药在克泄——官杀制、食伤泄。",
      "病在不及：某一行过弱被克或被泄过度。药在生扶——印星生、比劫助。",
      "药轻病重：补救之力不足以扭转局势，需待大运扶助。",
      "对病下药而非泛泛调候：金寒不是一定用水——可能用火炼金更对症。"
    ],
    "exceptions": [
      "中和之命无需药，顺其自然。",
      "药被合走则疗效消失。",
      "药在年柱力量远不如药在月日。"
    ],
    "priority": [
      "先找八字之病",
      "再定对病之药",
      "看药力是否足够"
    ],
    "timing": [
      "药在大运到位为痊愈之机"
    ],
    "application": [
      "病药是调候派的动态分析框架。"
    ],
    "conditions": ["病存在", "药存在", "太过存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["病", "药"],
    "timingHints": ["病值日", "药值日"],
    "transformationConditions": ["病被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "疾病"
      },
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "三命通会",
        "chapter": "论病药"
      }
    ],
    "tags": [
      "tiaohou",
      "bingyao",
      "judgement"
    ]
  },
  {
    "id": "daliuren_sike_faduan_001",
    "module": "daliuren",
    "layer": "module_syntax",
    "name": "四课发端：时空问题的具象化",
    "concepts": [
      "四课",
      "发端",
      "日干",
      "日支",
      "第一课",
      "第三课"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "四课是天盘加临地盘后，以日干寄宫和日支为起点推导的四对干支。第一课从日干出发，代表起课者自身（外事）。第三课从日支出发，代表对方/环境（内事）。",
    "derivation": "《大六壬大全》入门：月将加时，视干支所临，以成四课。干为外主我，支为内主彼。《毕法赋》一百法多从四课生克入手。",
    "ontology": "四课不是简单的四对干支，而是同一时刻四个维度的信息切片。一课切己身，三课切对方，二课切过渡，四课切结果。四课的生克格局决定了三传的走向。",
    "mechanism": [
      "日干寄宫→一课（干阳/干上）：自身状态和外部对自身的影响。",
      "一课下神→二课（干阴）：自身的深层状态或隐藏因素。",
      "日支→三课（支阳/支上）：对方/环境/家宅的状态。",
      "三课下神→四课（支阴）：对方/环境的深层状态。"
    ],
    "interactions": {
      "四课克贼": "四课中上下五行生克关系决定九宗门选法。一课独贼为重审，一课独克为元首。"
    },
    "exceptions": [
      "伏吟课四课不全，仅两课有效。",
      "返吟课四课相冲，信息极度动荡。"
    ],
    "priority": [
      "先看一课三课（干上支上）",
      "再看二四课（深层）",
      "最后找克贼定宗门"
    ],
    "timing": [
      "四课所临神将在三传中重现时为信息兑现"
    ],
    "application": [
      "四课是六壬占断的第一信息层。"
    ],
    "conditions": ["天地盘已布", "日干支已定"],
    "exclusions": [],
    "appliesTo": ["四课", "日干", "日支"],
    "timingHints": ["四课神将值日"],
    "transformationConditions": ["伏吟课四课不全"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "四课"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经",
        "chapter": "四课章"
      }
    ],
    "tags": [
      "daliuren",
      "sike",
      "module_syntax",
      "core"
    ]
  },
  {
    "id": "daliuren_sanchuan_tuijin_002",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "三传推进：事件演变的三幕结构",
    "concepts": [
      "三传",
      "初传",
      "中传",
      "末传",
      "发端",
      "移易",
      "归计"
    ],
    "phases": [
      "three_pass",
      "final"
    ],
    "definition": "三传是六壬课式的动态主干。初传为发端（起因），中传为移易（过程），末传为归计（结果）。三传的乘神、生克、刑冲合害描写了事件的完整演变。",
    "derivation": "《大六壬大全》：初传为发端门，中传为移易门，末传为归计门。《课经》九宗门专论三传取法。",
    "ontology": "三传是占断的叙事弧线。不是独立的三步，而是因果链条。初传埋因，中传发展，末传结果。判断者的任务是：找到三传中的用神（类神），追踪它的状态变化。",
    "mechanism": [
      "初传：事件的起点和第一推动力，力量最强、最直接。",
      "中传：事件的发展和转折，看初传之力是增强还是削弱。",
      "末传：事件的最终落点，决定结局。",
      "三传的乘神（天将）赋予三传社会属性：贵人主贵、六合主婚、白虎主凶。"
    ],
    "interactions": {
      "三传+四课": "三传与四课的生克呼应形成完整的吉凶判断。",
      "三传+年命": "年命在何位受三传影响，个人运势落在哪一个阶段。"
    },
    "exceptions": [
      "三传传归空亡：事情最终落空，需看出空之日。",
      "三传传归墓库：事情最终搁置，需冲墓。"
    ],
    "priority": [
      "先取三传的类神定位",
      "再看三传的生克流向",
      "最后看三传的乘神加持"
    ],
    "timing": [
      "三传各传所临地支为各自阶段的应期参考"
    ],
    "application": [
      "三传是六壬断事的中轴线。"
    ],
    "conditions": ["三传存在", "初传存在", "中传存在"],
    "exclusions": [],
    "appliesTo": ["三传", "初传"],
    "timingHints": ["三传值日", "初传值日"],
    "transformationConditions": ["三传被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "三传"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经"
      }
    ],
    "tags": [
      "daliuren",
      "sanchuan",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "daliuren_leishen_003",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "类神定位：八字用神在六壬的对应物",
    "concepts": [
      "类神",
      "用神",
      "占事",
      "天将",
      "六亲",
      "分野"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "六壬类神是根据占事类别，在四课三传天地盘中定位的对应符号。问财看财星（青龙/天后）、问官看官星（贵人/朱雀）、问婚看六合/天后、问病看白虎/螣蛇。",
    "derivation": "《大全》占断篇：各以其类取之。财看青龙、官看朱雀、病看白虎、婚看六合。《毕法赋》从类神出发推导吉凶。",
    "ontology": "类神是六壬的翻译层——把用户的自然语言问题翻译成六壬符号系统中的对应元素。类神定位不准，整盘课式分析的方向就错了。",
    "mechanism": [
      "问财运：青龙为财神、天后为财库、妻财爻为财。初传见青龙为财自天来。",
      "问官运：朱雀为文书喜报、贵人为主贵。末传见贵人+朱雀生干为得官。",
      "问婚姻：六合为媒妁、天后为妻位。四课上见六合/天后生干为良缘。",
      "问疾病：白虎为丧门病符、螣蛇为怪异惊扰。白虎克干为病重。"
    ],
    "interactions": {
      "类神+空亡": "类神旬空为事体不实",
      "类神+月破": "类神月破为当月无缘"
    },
    "exceptions": [
      "类神多现需择取——取旺相、临干、在三传者。",
      "类神与其他信息冲突时，需综合判断而非单看类神。"
    ],
    "priority": [
      "先根据占事定类神",
      "再在天地盘四课三传中定位类神",
      "再看类神的状态（旺衰/空破/生克）"
    ],
    "timing": [
      "类神值日值月或出空出破之时为应期"
    ],
    "application": [
      "类神是六壬翻译层，连接用户问题和六壬符号系统。"
    ],
    "conditions": ["类神存在", "用神存在", "占事存在"],
    "exclusions": [],
    "appliesTo": ["类神", "用神"],
    "timingHints": ["类神值日", "用神值日"],
    "transformationConditions": ["类神被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "占断"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "六壬粹言"
      }
    ],
    "tags": [
      "daliuren",
      "leishen",
      "ontology",
      "core"
    ]
  },
  {
    "id": "daliuren_tianjiang_004",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将取象：十二神的社会属性",
    "concepts": [
      "天将",
      "贵人",
      "螣蛇",
      "朱雀",
      "六合",
      "勾陈",
      "青龙",
      "天空",
      "白虎",
      "太常",
      "玄武",
      "太阴",
      "天后"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "十二天将是六壬的社会属性层。贵人主贵，螣蛇主惊，朱雀主文书口舌，六合主婚姻喜庆，勾陈主争讼，青龙主财，天空主欺诈，白虎主丧病，太常主饮食聚会，玄武主盗贼，太阴主密谋，天后主妻恩泽。",
    "derivation": "《大全》十二天将赋：各有职司，不可错乱。《课经》：天将临何处，祸福随其方。天将乘神（所临之支）的五行生克决定了天将的吉凶发挥。",
    "ontology": "天将不是独立的凶吉标签，而是事件的社会角色扮演者。同一个青龙，乘子水（受克）发财受阻，乘寅木（得生）发财顺利。天将×地支五行 = 实际表现。",
    "mechanism": [
      "贵人乘旺生干：得贵人之助，升迁晋职。",
      "白虎乘旺克干：病灾横祸，防意外损伤。",
      "六合乘旺生干：婚姻美满，合作成功。",
      "玄武乘旺克干：盗贼失财，暗中有损。",
      "青龙乘旺生干：财源广进，事业兴旺。"
    ],
    "interactions": {
      "天将+四课": "天将临四课赋予每课的吉凶色彩",
      "天将+三传": "天将乘三传，为事件三阶段注入社会属性"
    },
    "exceptions": [
      "天将入墓则其力不显。",
      "天将受制（被日辰克）则其力减弱。"
    ],
    "priority": [
      "先看天将所乘地支的旺衰",
      "再看天将与日干的生克",
      "再看天将是否入墓受制"
    ],
    "timing": [
      "天将逢值旺之日月应事"
    ],
    "application": [
      "天将是六壬解读的人间社会层。"
    ],
    "conditions": ["天将存在", "贵人存在", "螣蛇存在"],
    "exclusions": [],
    "appliesTo": ["天将", "贵人"],
    "timingHints": ["天将值日", "贵人值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "十二天将"
      },
      {
        "title": "课经"
      },
      {
        "title": "毕法赋"
      }
    ],
    "tags": [
      "daliuren",
      "tianjiang",
      "ontology",
      "core"
    ]
  },
  {
    "id": "liuyao_fushen_ontology_003",
    "module": "liuyao",
    "layer": "symbol_ontology",
    "name": "伏神飞神：隐显之间的信息暗层",
    "concepts": [
      "伏神",
      "飞神",
      "伏藏",
      "飞伏关系",
      "压伏",
      "伏去生飞"
    ],
    "phases": [
      "three_pass",
      "final"
    ],
    "definition": "用神不现于卦中（六亲缺位）时，按本宫首卦寻伏神，伏于飞神之下。伏神为隐伏的用神真身，飞神为表面的遮蔽之爻。伏飞关系有五种：飞生伏（吉）、伏生飞（泄）、飞克伏（压）、伏克飞（冲）、飞伏比和（平淡）。",
    "derivation": "《卜筮正宗》飞伏章：用爻不现，寻伏于本宫。飞为表，伏为里。飞生伏为得助，飞克伏为压制。《增删卜易》伏神章：伏神有用者，终须出现。",
    "ontology": "伏飞关系不是吉凶的二元标签，而是信息如何从暗层浮到表层的动力学描述。伏神是事实本身，飞神是事实被遮蔽的方式。",
    "mechanism": [
      "伏神寻法：卦中六亲缺某亲时，去本宫首卦（八纯卦）找该亲为伏神，伏于本爻飞神之下。",
      "飞生伏：飞神五行生伏神——表面环境利好，伏神自然浮出，吉。",
      "伏生飞：伏神生飞神——伏神之气外泄于飞神，名「泄气」，伏神之力被表面对手吸走，不吉。",
      "飞克伏：飞神克伏神——表面环境压制核心事实，名「压伏」，最凶。",
      "伏克飞：伏神克飞神——核心事实冲破表面遮蔽，名「冲出」，暴发户式的转机。",
      "伏神值日或冲飞之日为应期——伏神从暗层浮出的时间窗口。"
    ],
    "interactions": {
      "伏神+旬空": "伏神旬空为事体深层不实，需双重应期",
      "伏神+动爻": "伏神临动爻之变爻则力量翻倍"
    },
    "exceptions": [
      "伏神两现不止一处时，取旺相者。",
      "伏神值月破则遮蔽层本身也在衰退，无需冲飞。",
      "伏神与飞神同五行——相互消耗，无优劣。"
    ],
    "priority": [
      "先用神现否",
      "不现则寻伏神",
      "定飞伏关系",
      "看飞伏之间的生克"
    ],
    "timing": [
      "伏神值日",
      "冲飞之日",
      "伏神出空之日"
    ],
    "application": [
      "伏神是解决六爻「用神不现」问题的标准入口。"
    ],
    "conditions": ["伏神存在", "飞神存在", "伏藏存在"],
    "exclusions": [],
    "appliesTo": ["伏神", "飞神"],
    "timingHints": ["伏神值日", "飞神值日"],
    "transformationConditions": ["伏神被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "卜筮正宗",
        "chapter": "飞伏章"
      },
      {
        "title": "增删卜易",
        "chapter": "伏神章"
      },
      {
        "title": "火珠林"
      }
    ],
    "tags": [
      "liuyao",
      "fushen",
      "feishen",
      "ontology"
    ]
  },
  {
    "id": "liuyao_liushou_ontology_004",
    "module": "liuyao",
    "layer": "symbol_ontology",
    "name": "六兽（六神）：爻的社会情绪着色",
    "concepts": [
      "六兽",
      "六神",
      "青龙",
      "朱雀",
      "勾陈",
      "螣蛇",
      "白虎",
      "玄武"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "六兽按日干循环排列：甲乙起青龙、丙丁起朱雀、戊日起勾陈、己日起螣蛇、庚辛起白虎、壬癸起玄武。每兽赋予爻一层社会属性和情绪色彩，不作吉凶主体，只作取象辅助。",
    "derivation": "《卜筮正宗》六兽章：六兽者，天星之佐也，附于六爻而增其象。《增删卜易》：六兽断法乃断卦之末技，不可舍用神而专看六兽。",
    "ontology": "六兽是爻的情绪层/社会层，不是生克层。把六兽当断事主体是本末倒置——白虎临用神不等于必凶，青龙临忌神不等于必吉。六兽只能取象添色。",
    "mechanism": [
      "青龙：木气，主喜庆、酒色、新生、贵人。临用神增吉，临忌神减凶。",
      "朱雀：火气，主口舌、文书、消息、是非。占文书见之吉，占婚姻见之主口角。",
      "勾陈：土气，主迟滞、田土、牵挂、牢狱。临世爻主自己纠结放不下。",
      "螣蛇：土火气，主惊恐、怪异、虚惊、梦魇。占病见之主精神紧张。",
      "白虎：金气，主丧服、血光、武职、权威。临用神若旺则反主权柄。",
      "玄武：水气，主盗贼、暗昧、隐私、水厄。占财见之主暗中破财。"
    ],
    "interactions": {
      "六兽+用神": "取象修正，不改变用神生克本质",
      "六兽+月日": "月日生扶六兽则其象增强"
    },
    "exceptions": [
      "六兽取象只在用神判断完成后才附加，不可喧宾夺主。",
      "六兽旺衰不影响吉凶方向，只影响吉凶的程度描述。"
    ],
    "priority": [
      "先用神断吉凶",
      "次以六兽取象着色",
      "不可颠倒"
    ],
    "timing": [
      "六兽对应地支值日应象"
    ],
    "application": [
      "六兽是断卦的取象辅助层，末技非主技。"
    ],
    "conditions": ["六兽存在", "六神存在", "青龙存在"],
    "exclusions": [],
    "appliesTo": ["六兽", "六神"],
    "timingHints": ["六兽值日", "六神值日"],
    "transformationConditions": ["六兽被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "卜筮正宗",
        "chapter": "六兽章"
      },
      {
        "title": "增删卜易",
        "chapter": "六兽章"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "liushou",
      "ontology",
      "auxiliary"
    ]
  },
  {
    "id": "liuyao_ruchong_mechanism_004",
    "module": "liuyao",
    "layer": "mechanism",
    "name": "日冲暗动与冲散：一念之间的能量转变",
    "concepts": [
      "日冲",
      "暗动",
      "冲散",
      "冲起",
      "冲脱"
    ],
    "phases": [
      "three_pass",
      "final"
    ],
    "definition": "静爻被日辰冲，旺相者为暗动（由静转动，能量暗中释放），休囚者为冲散（能量彻底瓦解）。动爻被日辰冲为冲脱——原有的动变关系被打散。",
    "derivation": "《增删卜易》暗动章：静爻旺相遇日冲为暗动，其力较明动稍弱，然亦是机缘。《卜筮正宗》冲合章：动爻逢日冲为散，吉凶皆不成。",
    "ontology": "日冲是外部时间力量对爻状态的瞬时改写。不是好的变坏坏的变好，而是把爻从一种能量状态强行推到另一种状态。",
    "mechanism": [
      "静爻遇日冲→旺相为暗动（暗中发力），休囚为冲散（直接报废）。",
      "动爻遇日冲→冲脱，原有的动变链条被打破，动爻之力撤销。",
      "旬空之爻遇日冲→旺相为冲起（由空转实），休囚为彻底冲散。",
      "月破之爻遇日冲→旺相为暗动+月破的矛盾体，休囚则散上加散。"
    ],
    "exceptions": [
      "暗动之爻不产生变爻，只有本爻力量释放。",
      "冲脱不一定全凶——若忌神动来克用，被日冲脱反为救应。"
    ],
    "priority": [
      "先判爻的旺衰",
      "再看冲的结果",
      "最后看冲对其他爻的连锁影响"
    ],
    "timing": [
      "冲之日即时应事",
      "尤其是暗动自带「福来不知祸来不觉」的即时性"
    ],
    "application": [
      "日冲暗动是六爻最常见的瞬时事件触发器。"
    ],
    "conditions": ["日冲存在", "暗动存在", "冲散存在"],
    "exclusions": [],
    "appliesTo": ["日冲", "暗动"],
    "timingHints": ["日冲值日", "暗动值日"],
    "transformationConditions": ["日冲被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "暗动章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "冲合章"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "ruchong",
      "mechanism",
      "an_dong"
    ]
  },
  {
    "id": "liuyao_rumu_mechanism_005",
    "module": "liuyao",
    "layer": "mechanism",
    "name": "入墓：能量的暂时封存与解锁条件",
    "concepts": [
      "入墓",
      "墓库",
      "日墓",
      "动墓",
      "化墓",
      "冲墓",
      "出墓"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "爻入墓指爻所在的地支为该爻五行的墓库。木墓在未、火墓在戌、金墓在丑、水土墓在辰。爻入墓则能量被封存，暂时不能发挥作用，需冲墓之日解锁。",
    "derivation": "《增删卜易》墓绝章：墓者，藏也、困也。用神入墓，事体暂阻。《卜筮正宗》：入墓非死，待冲而发。",
    "ontology": "入墓不是消失，是被封存。入墓的爻没有消失战斗力，只是在等开锁的钥匙（冲墓的地支）。冲墓之日就是能量集中释放的时刻。",
    "mechanism": [
      "日墓：爻之地支被日辰的墓库覆盖，当日能量被封。",
      "动墓：动爻化出墓库之地支，该动爻之力被封入墓中。",
      "化墓：爻变出墓库之支，该爻的后续演化被封。",
      "冲墓：与墓库相冲之支（未冲丑、戌冲辰等），将爻从墓中解放。"
    ],
    "interactions": {
      "用神入墓": "事体暂阻，待冲墓之日可成",
      "忌神入墓": "威胁被暂时封存，吉",
      "世爻入墓": "己方被困，无力推动，需待出墓"
    },
    "exceptions": [
      "入墓+旬空为双重封锁，解锁需满足两个条件。",
      "入墓+月破为封锁层自身破裂，爻半困半醒。"
    ],
    "priority": [
      "先判入墓类型",
      "再找冲墓之支",
      "最后预测解锁时间"
    ],
    "timing": [
      "冲墓之日（未冲丑、戌冲辰、丑冲未、辰冲戌）",
      "值日填实之日"
    ],
    "application": [
      "入墓是六爻「暂时不能」的标准解释框架。"
    ],
    "conditions": ["入墓存在", "墓库存在", "日墓存在"],
    "exclusions": [],
    "appliesTo": ["入墓", "墓库"],
    "timingHints": ["入墓值日", "墓库值日"],
    "transformationConditions": ["入墓被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "墓绝章"
      },
      {
        "title": "卜筮正宗",
        "chapter": "墓库"
      },
      {
        "title": "黄金策"
      }
    ],
    "tags": [
      "liuyao",
      "rumu",
      "mechanism",
      "muku"
    ]
  },
  {
    "id": "ziping_dayun_geju_005",
    "module": "ziping",
    "layer": "mechanism",
    "name": "大运流年破格成格：格局的动态生命周期",
    "concepts": [
      "大运",
      "流年",
      "破格",
      "成格",
      "救应",
      "格局周期",
      "运过复格"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "格局随大运和流年的变化而进入成、破、救、复的周期。大运扶助相神为格运昌盛，大运克伐相神为格局危机。流年是格局的具体触发开关。",
    "derivation": "《子平真诠》论行运：运之善者，助相神而制忌神。运之不善者，伤相神而扶忌神。《滴天髓》运程章：一运十年，上下各五年，天干地支各管其半。",
    "ontology": "格局不是静态标签，而是有生命周期的动态结构。成格是大运扶持下的繁荣期，破格是走忌神运的下行期，救应是换运到相神运的反弹期。人生不是一成不变，是在格局的生命周期里起伏。",
    "mechanism": [
      "大运天干五年、地支五年，分前后半程。天干主外在变化，地支主内在变化。",
      "大运扶相神（如正官格遇财运）：格局进入繁荣期，社会成就最大化。",
      "大运扶忌神（如正官格遇伤官运）：格局进入危机期，原格局的优势被削弱。",
      "大运通关（如金木交战遇水运）：矛盾被调解，从危机中反弹——救应。",
      "流年触发：流年是格局生命周期的具体事件时间点。吉运+吉年=事成，吉运+凶年=事延缓。"
    ],
    "interactions": {
      "大运+月令": "大运地支冲月令则格局根基动摇",
      "大运+日主": "大运扶日主为身旺应运，大运泄日主为身弱应运"
    },
    "exceptions": [
      "大运貌似凶实则吉——忌神被合化反成相神。",
      "运过复格：走完凶运后格局本身未损，回到吉运仍可复兴。",
      "格局在大运中被彻底破坏（月令被冲且无救应）则终身不复。"
    ],
    "priority": [
      "先定格当前大运的扶忌性质",
      "再看流年在运中的触发角色",
      "最后综合判断格局生命周期阶段"
    ],
    "timing": [
      "换运之年为格局重大转折点",
      "流年冲大运为当年格局突变"
    ],
    "application": [
      "大运流年是子平格局分析的时间轴。"
    ],
    "conditions": ["大运存在", "流年存在", "破格存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["大运", "流年"],
    "timingHints": ["大运值日", "流年值日"],
    "transformationConditions": ["大运被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论行运"
      },
      {
        "title": "滴天髓",
        "chapter": "运程"
      },
      {
        "title": "三命通会",
        "chapter": "论大运"
      }
    ],
    "tags": [
      "ziping",
      "dayun",
      "mechanism",
      "dynamic"
    ]
  },
  {
    "id": "ziping_xiji_geju_006",
    "module": "ziping",
    "layer": "judgement",
    "name": "喜忌与格局：用神的多重身份",
    "concepts": [
      "喜神",
      "忌神",
      "相神",
      "用神",
      "格局喜忌",
      "扶抑喜忌",
      "调候喜忌"
    ],
    "phases": [
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "格局喜忌与旺衰扶抑喜忌可能冲突。庚金日主正官格，格局喜财生官（火），旺衰喜印扶身（土）。火和土都是某种意义上的「喜」，但优先级不同——格局喜忌决定社会成就方向，旺衰喜忌决定自身承载力。",
    "derivation": "《子平真诠》论用神变化：用神既专主月令，然月令所藏不一，而用神遂有变化。同一八字，格局取火为用，旺衰取土为用，不可偏废亦不可混用。",
    "ontology": "喜忌的多重身份不是矛盾，是同一件事在不同层面的需要。格局层要火（扩张社会影响力），旺衰层要土（稳住自己的能量）。就像企业发展，市场（格局）要烧钱抢份额，财务（旺衰）要控制现金流。",
    "mechanism": [
      "格局用神：决定社会成就的方向和上限。优先于旺衰用神。",
      "旺衰用神：决定日主的执行力和健康。格局用神若伤旺衰，成就越大身体越差。",
      "调候用神：决定性格动力和行动意愿。调候到则以上两层更容易发挥。",
      "喜忌冲突时，取格局优先→旺衰补救→调候兜底。三层不可混判。"
    ],
    "exceptions": [
      "旺衰极弱时格局喜忌让步——先保住承载力再谈成就。",
      "从格不调候——从格自身已是极端状态，再加入调候反而破坏。",
      "喜忌随大运切换——同一五行在上一个运是忌，下一个运可能是喜。"
    ],
    "priority": [
      "格局喜忌（社会方向）",
      "旺衰喜忌（承载力）",
      "调候喜忌（行动力）"
    ],
    "timing": [
      "大运切换时重新评估三层喜忌的优先级"
    ],
    "application": [
      "喜忌冲突是八字分析中最需要「分寸感」的环节。"
    ],
    "conditions": ["喜神存在", "忌神存在", "相神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["喜神", "忌神"],
    "timingHints": ["喜神值日", "忌神值日"],
    "transformationConditions": ["喜神被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论用神变化"
      },
      {
        "title": "滴天髓",
        "chapter": "配合"
      },
      {
        "title": "三命通会",
        "chapter": "论喜忌"
      }
    ],
    "tags": [
      "ziping",
      "xiji",
      "judgement",
      "conflict"
    ]
  },
  {
    "id": "wangshuai_caiguan_004",
    "module": "wangshuai",
    "layer": "judgement",
    "name": "身旺身弱与财官印食伤：承载力决定资源获取方式",
    "concepts": [
      "身旺",
      "身弱",
      "财",
      "官",
      "印",
      "食伤",
      "承载力",
      "资源获取"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "身旺者见财能担（直接获取），身弱者见财反被财累（被资源压垮）。同一财星在不同旺衰下表现完全不同——旺者财为收获，弱者财为负担。",
    "derivation": "《滴天髓》：何知其人富，财气通门户。通门户者，日主能担也。《子平真诠》：财多身弱，富屋贫人。",
    "ontology": "财官印食伤不是绝对值，是相对于日主承载力的比值。承载力够→资源是资产，承载力不够→资源是负债。这是一种能量财务学。",
    "mechanism": [
      "身旺+财旺：日主能担财，富贵可期。",
      "身旺+官旺：日主能胜任官星的压力，职位稳固。",
      "身弱+财旺：日为财累，想赚钱但体力/心力跟不上，富屋贫人。",
      "身弱+官旺：官为压力，身弱不胜官则被压力压垮，易健康出问题。",
      "身旺+食伤旺：才华可输出，创造力强且能落地。",
      "身弱+食伤旺：想得多做得少，才华消耗自己而非滋润他人。"
    ],
    "exceptions": [
      "身弱但财官有印化——印星通关则身弱也堪用。",
      "身旺但财官被合走——旺而无用，空有精力无处使。"
    ],
    "priority": [
      "先定日主旺衰",
      "再看财官印食伤的量级",
      "最后看通关关系"
    ],
    "timing": [
      "大运扶身时身弱也可担财官，为「借运发财/升职」"
    ],
    "application": [
      "旺衰决定资源获取方式——不是能不能，是怎么能。"
    ],
    "conditions": ["身旺存在", "身弱存在", "财存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["身旺", "身弱"],
    "timingHints": ["身旺值日", "身弱值日"],
    "transformationConditions": ["身旺被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "财富"
      },
      {
        "title": "子平真诠",
        "chapter": "论财"
      },
      {
        "title": "三命通会"
      }
    ],
    "tags": [
      "wangshuai",
      "caiguan",
      "judgement"
    ]
  },
  {
    "id": "wangshuai_suiyun_005",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "岁运改变旺衰：流年大运对日主承载力的调整",
    "concepts": [
      "大运旺衰",
      "流年旺衰",
      "扶身运",
      "泄身运",
      "耗身运"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "大运和流年通过印比来扶身、食伤来泄身、财官来耗身，直接改变日主的实际承载力。同一日主在不同运的旺衰状态可能完全不同。",
    "derivation": "《滴天髓》运程章：运之所至，旺者可衰，衰者可旺，惟中和者不变。《子平真诠》论行运：运有扶抑，岁有轻重。",
    "ontology": "岁运改变旺衰的本质是：时间重新分配了日主的能量来源。上一步运有根（身旺），这一步运失根（身弱），人还是那个人，但能量状态变了——处事方式、决策速度、风险承受力都随之变化。",
    "mechanism": [
      "扶身运：运支为日主之印或比劫，十年来日主得能量注入，即使原局身弱也可在这一运中担财官。",
      "泄身运：运支为日主之食伤，十年来日主的气往外输出，才华虽显但内耗加大。",
      "耗身运：运支为日主之财或官杀，十年来外部压力加大，日主需付出更多能量。",
      "流年叠加：吉运+凶年=事暂时受阻；凶运+吉年=短暂回暖但大势不改。"
    ],
    "exceptions": [
      "运支被合——该运的实际效果可能被扭转。",
      "运支旬空——运气的部分时段可能虚悬不实。"
    ],
    "priority": [
      "先看在当前大运下的实际旺衰",
      "再对比原局旺衰判断变化幅度",
      "最后结合流年微调"
    ],
    "timing": [
      "换运前后两年为过渡期，新旧运的能量交接可能模糊"
    ],
    "application": [
      "岁运旺衰动态评估是旺衰派最具实战价值的分析环节。"
    ],
    "conditions": ["大运旺衰存在", "流年旺衰存在", "扶身运存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["大运旺衰", "流年旺衰"],
    "timingHints": ["大运旺衰值日", "流年旺衰值日"],
    "transformationConditions": ["大运旺衰被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "运程"
      },
      {
        "title": "子平真诠",
        "chapter": "论行运"
      },
      {
        "title": "三命通会",
        "chapter": "论岁运"
      }
    ],
    "tags": [
      "wangshuai",
      "suiyun",
      "mechanism",
      "dynamic"
    ]
  },
  {
    "id": "tiaohou_huohou_004",
    "module": "tiaohou",
    "layer": "judgement",
    "name": "火候：水火调配的艺术而非温度比赛",
    "concepts": [
      "火候",
      "水火既济",
      "孤阳",
      "孤阴",
      "水火相争",
      "水火相济"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "火候不是简单的水多加水火多加水，而是水火双方的动态平衡。金寒需火暖但不可过火（过火则寒金被烧裂），火炎需水润但不可过水（过水则烈焰被扑熄）。火候讲究的是恰到好处的「烹」。",
    "derivation": "《穷通宝鉴》：火候之道，太寒则万物不生，太暖则万物焦枯。《滴天髓》寒暖章：寒虽甚，要暖有气；暖虽甚，要寒有根。",
    "ontology": "火候是调候的烹饪艺术——不是调节温度计，是利用金水木火的交互，使整个八字的气机维持在一个最适合日主「生长」的状态。就像炖汤，大火则干，小火则生，火候刚好则汤味十足。",
    "mechanism": [
      "金寒水冷（秋冬季金水旺）：需火暖局激活生机，火为第一调候。但火不可过——过则金熔水干。",
      "火炎土燥（夏秋季火土旺）：需水润局降温解燥，水为第一调候。但水不可过——过则火熄土崩。",
      "水火相争（水火两旺对峙）：需木通关——水→木→火，变相克为相生，水火既济。",
      "水火相济（水火虽有但相互不直接冲突）：最佳状态，不需要大调。",
      "孤阳不长（有火无水）：燥烈，寿命折损，性格急躁。",
      "孤阴不生（有水无火）：寒凝，生机不足，行动迟缓。"
    ],
    "exceptions": [
      "从格的火候逻辑不同于普通格局——从寒则顺寒，从暖则顺暖。",
      "调候与格局冲突时，身弱者先保命后谈格局——调候优先。"
    ],
    "priority": [
      "先看全局寒暖",
      "再看水火力量对比",
      "再看通关之神",
      "最后定调候方案"
    ],
    "timing": [
      "调候之字在大运中出现时，为整个运的气候变得适宜或恶化"
    ],
    "application": [
      "火候是调候的终极判断标准。"
    ],
    "conditions": ["火候存在", "水火既济存在", "孤阳存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["火候", "水火既济"],
    "timingHints": ["火候值日", "水火既济值日"],
    "transformationConditions": ["火候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴",
        "chapter": "水火"
      },
      {
        "title": "滴天髓",
        "chapter": "寒暖"
      },
      {
        "title": "三命通会",
        "chapter": "论调候"
      }
    ],
    "tags": [
      "tiaohou",
      "huohou",
      "judgement",
      "critical"
    ]
  },
  {
    "id": "tiaohou_bianjie_005",
    "module": "tiaohou",
    "layer": "judgement",
    "name": "调候与扶抑/格局的边界：三层体系的优先仲裁",
    "concepts": [
      "调候优先",
      "格局优先",
      "扶抑优先",
      "冲突仲裁",
      "三难选择"
    ],
    "phases": [
      "follow_up"
    ],
    "definition": "当调候用神、格局用神、扶抑用神三者指向不同五行时，需要仲裁优先级。默认：生死关头调候最优先（保命），社会成就格局次之（发展），日常状态扶抑最末（舒适度）。但仲裁结果因日主状态和问事类型而异。",
    "derivation": "此仲裁法则并非某一本古籍的原文，而是对《穷通宝鉴》（调候）、《子平真诠》（格局）、《滴天髓》（旺衰扶抑）三书体系的综合推演。三书各自侧重不同，实践中必然会出现三难选择。",
    "ontology": "三难选择的本质是：同一个八字有三个不同的「正确答案」，但人的时间和能量有限，只能优先走一条路。仲裁不是判定谁对谁错，而是根据命主的当前人生阶段和问事类型选择最优路径。",
    "mechanism": [
      "规则一·生死优先：调候涉及健康、寿命、根本行动力时，调候优先于一切。",
      "规则二·成就导向：问事业官职财禄时，格局优先——社会成就的路径比身体舒适更重要。",
      "规则三·日常优化：问日常生活、性格改善、人际关系时，扶抑优先——能量平衡带来稳定的日常状态。",
      "规则四·同步最佳：若三者恰好指向同一五行，为天时地利人和的最佳配置。",
      "规则五·大运切换：当运改变时，仲裁结果可能完全翻转。"
    ],
    "exceptions": [
      "从格时调候让步——不在极端系统中强行调和。",
      "中和日主时扶抑让步——中和日主无扶抑需求，以格局和调候为主。"
    ],
    "priority": [
      "生死（调候）",
      "成就（格局）",
      "舒适（扶抑）"
    ],
    "timing": [
      "仲裁结果随大运流转而变化，每十年重新评估一次"
    ],
    "application": [
      "三难仲裁是八字分析的终极分寸感。"
    ],
    "conditions": ["调候优先存在", "格局优先存在", "扶抑优先存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候优先", "格局优先"],
    "timingHints": ["调候优先值日", "格局优先值日"],
    "transformationConditions": ["调候优先被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "穷通宝鉴"
      },
      {
        "title": "子平真诠"
      },
      {
        "title": "滴天髓",
        "chapter": "配合"
      },
      {
        "title": "三命通会"
      }
    ],
    "tags": [
      "tiaohou",
      "bianjie",
      "judgement",
      "meta"
    ]
  },
  {
    "id": "daliuren_keti_mechanism_005",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "课体机制：九种时空结构的本质差异",
    "concepts": [
      "课体",
      "九宗门",
      "贼克",
      "比用",
      "涉害",
      "遥克",
      "昴星",
      "别责",
      "八专",
      "伏吟",
      "返吟",
      "时空结构"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "九种课体不是九种「取传方法」，而是九种不同的时空信息结构。重审为单一线索（独贼）的直接发展，涉害为多线索并行且需按深度抉择的复杂局面，伏吟为原地打转的封闭系统，返吟为全盘翻覆的动荡格局。",
    "derivation": "《课经》九宗门：每一种课体对应一种天道运行模式。《毕法赋》一百法从不同的课体出发演绎各自的判断逻辑。",
    "ontology": "课体是六壬的「叙事体裁」。贼克是侦探小说（线索明确）、涉害是史诗（多线并行）、伏吟是等待戈多（原地循环）、返吟是过山车（反复无常）。断课的第一步不是取三传，是识别「这个故事是什么类型」。",
    "mechanism": [
      "贼克体：信息单一明确，因果链直接，吉凶立判。重审（独贼）为事有根基，元首（独克）为上方主导。",
      "比用涉害体：多个平行线索竞争，需要较深度的权衡。比用是一步取舍，涉害是多步较深选择。",
      "遥克体：因果关系不直接（遥克而非近克），事情不是走最近的路发生的。蒿矢为外患（上克下），弹射为内忧（下克上）。",
      "昴星别责八专体：信息系统不完备（无克或课不备），当下信息不足以形成完整判断——需要补信息。",
      "伏吟返吟体：伏吟为时空凝固，返吟为时空剧烈反转。伏吟事缓需等，返吟事骤需应变。"
    ],
    "interactions": {
      "课体+三传": "课体决定三传事件的演绎方式",
      "课体+类神": "课体决定类神以何种速度/方式展现"
    },
    "exceptions": [
      "课体不可单独判断吉凶——重审不一定吉，伏吟不一定凶，需看三传四课。",
      "课体叠加（如一课体兼两课体特征）需综合取象。"
    ],
    "priority": [
      "先定课体（叙事类型）",
      "再以课体为框架看三传（情节发展）"
    ],
    "timing": [
      "伏吟课的应期在静极思动之日",
      "返吟课的应期在反复过程中的稳定点"
    ],
    "application": [
      "课体是六壬断课的第一认知框架。"
    ],
    "conditions": ["课体存在", "九宗门存在", "贼克存在"],
    "exclusions": [],
    "appliesTo": ["课体", "九宗门"],
    "timingHints": ["课体值日", "九宗门值日"],
    "transformationConditions": ["课体被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "课体"
      },
      {
        "title": "课经",
        "chapter": "九宗门"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "六壬粹言"
      }
    ],
    "tags": [
      "daliuren",
      "keti",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "daliuren_chonghe_mechanism_006",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "冲合墓绝在六壬：时间触发与空间封锁",
    "concepts": [
      "冲",
      "合",
      "墓",
      "绝",
      "六冲",
      "六合",
      "三合",
      "入墓",
      "绝地"
    ],
    "phases": [
      "final",
      "follow_up"
    ],
    "definition": "六壬的冲合墓绝不是地支的静态关系表，而是时空中的触发、联结、封锁和断联机制。冲为触发开关，合为绑定关系，墓为暂时封锁，绝为彻底断联。在四课三传天地盘的意象中，冲合墓绝决定了事件以何种方式推进或停滞。",
    "derivation": "《大全》冲合章：冲者散也合者成也。墓者藏也绝者断也。《毕法赋》有「合中犯杀」「冲处逢生」「墓门开格」「绝处逢生」等百法覆盖冲合墓绝的各种实战组合。",
    "ontology": "冲合墓绝不是标签，是动态事件的操作符。冲把一个事件激活（或打散），合把两个事件绑在一起，墓把事件暂时封存，绝把事件从系统中删除。断课就是识别用神的这四种操作状态。",
    "mechanism": [
      "冲：日冲初传→事件被外部时间触发。支冲干上神→对方突然改变态度。",
      "合：干上神合支上神→主客双方在某个点上绑在一起，合局为契约/婚姻。初传合末传→事件起点与终点被绑定，结局可控。",
      "墓：用神入墓→事件被暂时封存，需要冲墓之日解锁。三传入墓→整个事件暂时搁浅。",
      "绝：用神绝于月将或日辰→事件与当前时空彻底断联，不可挽回。但绝处逢生（绝地得生扶）则起死回生。"
    ],
    "interactions": {
      "冲合叠加": "先冲后合→打破旧关系建立新关系。先合后冲→关系建立后破裂。",
      "墓绝不叠加": "墓是暂时绝是永久，不可混淆"
    },
    "exceptions": [
      "冲不一定凶——忌神被冲散为救应。",
      "合不一定吉——忌神合住用神为绑架。",
      "墓不一定凶——近病入墓为病退吉。",
      "绝不一定凶——忌神临绝为威胁消除。"
    ],
    "priority": [
      "先看冲合墓绝落在哪个关键节点（初传/用神/干上）",
      "再看冲合墓绝的发起方（日辰/月将/他爻）",
      "最后判吉凶"
    ],
    "timing": [
      "冲应于值日",
      "合应于合局中其余二字值日",
      "墓应于冲墓之日",
      "绝应于该字再逢生扶之日"
    ],
    "application": [
      "冲合墓绝是六壬的事件操作符系统，与类神和三传配合使用。"
    ],
    "conditions": ["冲存在", "合存在", "墓存在"],
    "exclusions": [],
    "appliesTo": ["冲", "合"],
    "timingHints": ["冲值日", "合值日"],
    "transformationConditions": ["冲被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "冲合"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经"
      }
    ],
    "tags": [
      "daliuren",
      "chonghe",
      "mechanism",
      "core"
    ]
  },
  {
    "id": "daliuren_zhuke_007",
    "module": "daliuren",
    "layer": "judgement",
    "name": "主客与问事对象：六壬的人称系统",
    "concepts": [
      "主客",
      "日干",
      "日支",
      "行人",
      "问事",
      "我",
      "他",
      "干为我",
      "支为彼"
    ],
    "phases": [
      "general",
      "three_pass",
      "final"
    ],
    "definition": "六壬以日干为主（我/问卦人），日支为客（所问之事/对方/环境）。干上神为我对外的表现，支上神为对方对我的态度。主客的生克关系决定了事情的主动方和阻力源。",
    "derivation": "《大全》占断篇：干为自己，支为他人。《毕法赋》有「干上神克支」「支上神克干」「干上神生支」等百法都从干与支的关系出发。",
    "ontology": "六壬的主客系统是人称坐标。不是简单的「我对他」，而是多层级的：日干是第一人称（我），日支是第二人称（你/对方），初传是第三人称（事件本身），类神是主题人称（具体问的什么）。读盘如读一部多视角的叙事文本。",
    "mechanism": [
      "日干上神克日支上神：己方压制对方，主动权在我。",
      "日支上神克日干上神：对方/环境反向施压，主动权在彼。",
      "日干与日支上神相生：主客和谐，事情易谐。",
      "日干上神生日支：我主动输出/付出有利于对方。",
      "日支上神生日干：对方主动输入/帮助有利于我。"
    ],
    "interactions": {
      "主客+三传": "三传始于日干则事由我发，始于日支则事由彼起",
      "主客+类神": "类神在干上则事在我手中，在支上则事在对方掌控"
    },
    "exceptions": [
      "代占时主客需要重新定义——代占的对象成为日干。",
      "问事类型改变主客定位——占天气时，日干不再代表第一人称。"
    ],
    "priority": [
      "先定主客（我/对方）",
      "再看干支上神的生克方向",
      "结合三传看事件由谁主导"
    ],
    "timing": [
      "干上神与支上神相合之日为主客和解之时"
    ],
    "application": [
      "主客定位是所有六壬判断的出发点，定错则全局错。"
    ],
    "conditions": ["主客存在", "日干存在", "日支存在"],
    "exclusions": [],
    "appliesTo": ["主客", "日干"],
    "timingHints": ["主客值日", "日干值日"],
    "transformationConditions": ["主客被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "占断"
      },
      {
        "title": "毕法赋"
      },
      {
        "title": "课经"
      },
      {
        "title": "六壬粹言"
      }
    ],
    "tags": [
      "daliuren",
      "zhuke",
      "judgement",
      "core"
    ]
  },
  {
    "id": "common_chonghe_xinghai_relation_002",
    "module": "common",
    "layer": "relation_ontology",
    "name": "冲合刑害破：符号关系的动静开关",
    "concepts": [
      "冲",
      "合",
      "刑",
      "害",
      "破",
      "地支关系"
    ],
    "aliases": [
      "冲合刑害",
      "六合",
      "六冲",
      "三刑"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "冲合刑害破是干支之间的关系语法，分别表示触发、绑定、内耗、暗损与结构破裂。",
    "derivation": "十二支由时间、方位、阴阳消长构成，正对则冲，气类相投则合，势不顺而相迫则刑，明面不冲而暗中相伤则害，根基被拆则破。",
    "ontology": "这些关系不是单纯吉凶表，而是描述一个符号如何改变另一个符号的可用性、方向、稳定性和应期。",
    "mechanism": [
      "冲主启动、变化、分离，也可冲开被闭塞之物。",
      "合主牵连、绑定、协作，也可贪合忘克而削弱原本作用。",
      "刑主内部拧巴、制度或心理层面的持续摩擦。",
      "害主暗中损伤，常不如冲明显，但更难及时察觉。",
      "破主结构松动，常用于判断关系、契约、根基是否能稳住。"
    ],
    "interactions": {
      "冲与空亡": "冲空可使空象被触发，但旺衰与动静决定是填实还是冲散。",
      "合与忌神": "忌神被合可暂缓其克害，但合神若转化为忌，仍需二次判断。",
      "刑与应期": "刑多主拖延、反复或内部程序卡顿。"
    },
    "exceptions": [
      "冲不必然凶，冲开墓库、冲散忌神时反可为用。",
      "合不必然吉，合住用神、合去主事之神时反成阻滞。",
      "刑害破必须结合主客、用神、格局或课体，不可孤立套断。"
    ],
    "priority": [
      "先定关系作用对象，再判吉凶。",
      "先看被作用者是否为用神、忌神或结构枢纽。",
      "再看旺衰、动静、空亡、墓库是否改变关系结果。"
    ],
    "timing": [
      "逢冲日",
      "逢合日",
      "出空日",
      "冲墓日",
      "值临相关地支之月"
    ],
    "application": [
      "作为八字、六爻、六壬共同关系层。",
      "用于解释为什么同一冲合在不同模块中可能表现为启动、破坏、牵连或解除。"
    ],
    "conditions": ["冲存在", "合存在", "刑存在"],
    "exclusions": [],
    "appliesTo": ["冲", "合"],
    "timingHints": ["冲值日", "合值日"],
    "transformationConditions": ["冲被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "三命通会",
        "chapter": "论地支刑冲破害",
        "note": "八字地支关系基础"
      },
      {
        "title": "增删卜易",
        "chapter": "冲合空破",
        "note": "六爻以日月冲合定动静与应期"
      },
      {
        "title": "大六壬大全",
        "chapter": "刑冲合害",
        "note": "六壬课传中的触发与阻隔"
      }
    ],
    "tags": [
      "common",
      "relation",
      "chonghe",
      "timing"
    ]
  },
  {
    "id": "common_ganzhi_position_ontology_002",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "干支位置：同一符号因位置而换义",
    "concepts": [
      "天干",
      "地支",
      "位置",
      "主客",
      "层级"
    ],
    "aliases": [
      "干支位阶",
      "位置取象"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "干支符号必须落到位置中解释；年、月、日、时，世、应、用神，干、支、课、传都改变同一符号的含义。",
    "derivation": "术数不是字典式取象，而是把符号放入时间、空间、人称和层级结构中。位置决定符号代表谁、处于什么层、能影响哪里。",
    "ontology": "符号本体提供气质，位置提供身份，关系提供动作，时令提供强弱，四者合并后才成为可断之象。",
    "mechanism": [
      "八字中年柱偏祖上与早年，月柱偏社会结构与提纲，日柱偏自身与婚姻，时柱偏后运与子息。",
      "六爻中世应决定主客，用神决定问事主体，动变决定事件推进。",
      "六壬中日干日支定主客，四课三传定事件层级，天将类神定社会取象。",
      "同一子水在月令、日支、用神、初传中含义不同，不能凭单字直接断事。"
    ],
    "roleMappings": {
      "八字": "以柱位、十神、月令和岁运重新分配符号身份。",
      "六爻": "以爻位、六亲、世应、用忌重新分配符号身份。",
      "六壬": "以干支、四课、三传、天将、类神重新分配符号身份。"
    },
    "exceptions": [
      "强神跨位透出时可越过本位影响全局，但仍需说明作用路径。",
      "伏藏、伏神、伏吟等隐性结构需要先判显隐，再判位置。",
      "代占、主客转换、问事类型变化会改变默认位置含义。"
    ],
    "priority": [
      "先定模块语法的位置系统。",
      "再定符号身份。",
      "最后取象，不允许先取象再反推身份。"
    ],
    "timing": [
      "位置被岁运引动",
      "世应用神被日月引动",
      "三传对应初中末阶段"
    ],
    "application": [
      "防止 LLM 把符号当孤立断语使用。",
      "要求输出盘面依据时写明符号所在位置。"
    ],
    "conditions": ["天干存在", "地支存在", "位置存在"],
    "exclusions": [],
    "appliesTo": ["天干", "地支"],
    "timingHints": ["天干值日", "地支值日"],
    "transformationConditions": ["天干被合→转化"],
    "phasePolicy": "all",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论用神",
        "note": "月令与位置优先"
      },
      {
        "title": "卜筮正宗",
        "chapter": "世应用神",
        "note": "六爻身份定位"
      },
      {
        "title": "课经",
        "chapter": "四课三传",
        "note": "六壬层级定位"
      }
    ],
    "tags": [
      "common",
      "position",
      "ontology",
      "identity"
    ]
  },
  {
    "id": "ziping_xiangshen_priority_007",
    "module": "ziping",
    "layer": "mechanism",
    "name": "相神优先：格局不是用神孤岛",
    "concepts": [
      "相神",
      "格局",
      "成格",
      "破格",
      "救应"
    ],
    "aliases": [
      "格局相神",
      "辅格之神"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "子平格局取定后，必须寻找相神。相神是让格局成立、保护或转化格局用神的关键配套力量。",
    "derivation": "《子平真诠》重用神而更重相神，因为格局不是单个十神成立，而是月令之气与天干地支形成可运行的结构。",
    "ontology": "格局用神给出社会方向，相神给出结构能否运行。没有相神，格局多为名义存在；有救应，破格可复成。",
    "mechanism": [
      "正官格以财印为相：财生官，印护官，伤官为破。",
      "七杀格以食神或印为相：食神制杀成权，印化杀成名。",
      "伤官格以财或印为相：伤官生财成才，伤官配印成名。",
      "相神受克、被合、落空或无根，则格局表面有名而实际难用。"
    ],
    "exceptions": [
      "格局清纯且用神有根时，相神可轻而不废。",
      "岁运补出相神时，原局未成之格可阶段性成事。",
      "旺衰承载力极差时，相神虽美也可能难以落实。"
    ],
    "priority": [
      "先取月令格局",
      "再定相神",
      "再看破格与救应",
      "最后合旺衰和调候仲裁"
    ],
    "timing": [
      "相神透出之运",
      "相神得根之岁",
      "破格神被制化之时"
    ],
    "application": [
      "正式断命中解释格局为什么能成或不能成。",
      "过三关中用事业、学历、职位类事件验证相神是否真实可用。"
    ],
    "conditions": ["相神存在", "格局存在", "成格存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["相神", "格局"],
    "timingHints": ["相神值日", "格局值日"],
    "transformationConditions": ["相神被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "子平真诠",
        "chapter": "论相神",
        "note": "格局成立的配套机制"
      },
      {
        "title": "滴天髓",
        "chapter": "配合",
        "note": "气势配合与成败"
      }
    ],
    "tags": [
      "ziping",
      "xiangshen",
      "geju",
      "mechanism"
    ]
  },
  {
    "id": "wangshuai_root_weight_006",
    "module": "wangshuai",
    "layer": "module_syntax",
    "name": "根气权重：旺衰判断的层级秤",
    "concepts": [
      "根气",
      "通根",
      "得地",
      "本气",
      "余气"
    ],
    "aliases": [
      "根重",
      "藏干权重"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "旺衰判断不能只数五行个数，必须区分月令、本气根、中气根、余气根、透干帮扶和隔位远近。",
    "derivation": "地支藏干代表气的深浅，本气最重，中气次之，余气再次；月令司令更是全局气候和旺衰的总开关。",
    "ontology": "根气是日主或十神在现实中是否有承载地基。透干是显，通根是实；有显无根易虚，有根不透则潜伏待引。",
    "mechanism": [
      "月令本气根权重最高，日支根次重，年时根需看是否被冲合刑害。",
      "同党透干能增加得势，但无根则易浮。",
      "根被冲破或入墓时，承载力下降；根被合化时，需看是否仍归本气。",
      "岁运引透藏干时，潜伏根气转为可用现实力量。"
    ],
    "exceptions": [
      "从格中逆势之根最关键，一点真根可能破从。",
      "调候急迫时，根气强弱让位于寒暖燥湿的生机判断。",
      "格局派判断社会成败时，旺衰根气只说明承载力，不直接决定格局层次。"
    ],
    "priority": [
      "月令司令",
      "日支与本气根",
      "透干同党",
      "冲合刑害破墓",
      "岁运引动"
    ],
    "timing": [
      "藏干透出之运",
      "根被冲合之岁",
      "墓库被冲之时"
    ],
    "application": [
      "旺衰模块输出必须说明得令、得地、得势、得助分别证据。"
    ],
    "conditions": ["根气存在", "通根存在", "得地存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["根气", "通根"],
    "timingHints": ["根气值日", "通根值日"],
    "transformationConditions": ["根气被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "滴天髓",
        "chapter": "衰旺",
        "note": "旺衰与根气"
      },
      {
        "title": "三命通会",
        "chapter": "论藏干",
        "note": "地支藏干层级"
      }
    ],
    "tags": [
      "wangshuai",
      "root",
      "module_syntax",
      "strength"
    ]
  },
  {
    "id": "tiaohou_priority_arbitration_006",
    "module": "tiaohou",
    "layer": "exception",
    "name": "调候仲裁：何时越过格局与扶抑",
    "concepts": [
      "调候",
      "格局",
      "扶抑",
      "仲裁",
      "病药"
    ],
    "aliases": [
      "调候优先级",
      "三层仲裁"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "调候不是永远第一，也不是只作参考；当寒暖燥湿影响生机、健康、行动力和全局运行时，调候优先。",
    "derivation": "《穷通宝鉴》按十干十二月取用，核心是时令气候先决定生命系统是否能运转，再谈格局成就和旺衰舒适。",
    "ontology": "调候处理的是环境温度和湿度级别的底层条件，格局处理社会结构，扶抑处理个体承载。三者属于不同层级。",
    "mechanism": [
      "寒局无火，木不发、土不暖、金水沉滞，即使格局有形也难舒展。",
      "燥局无水，火土焦烈，财官印食可能失去润泽而变偏枯。",
      "当问健康、寿元、行动力、情绪枯竭时，调候权重上升。",
      "当问职位、名分、财禄路径时，格局权重上升，但需说明调候对承载的影响。"
    ],
    "exceptions": [
      "从寒从暖等特殊气势格不强行调和。",
      "调候药太过会反伤原局，药不是越多越好。",
      "岁运短期补药只能说明阶段改善，不等于原局病除。"
    ],
    "priority": [
      "先定季节寒暖燥湿",
      "再看是否形成生机障碍",
      "再与格局、旺衰按问事仲裁",
      "最后看药力有根透出与否"
    ],
    "timing": [
      "调候药透出之运",
      "寒暖极端被岁运引动之年",
      "病神被制化之时"
    ],
    "application": [
      "八字正式解读要把调候与格局、旺衰分层，不得混称为一个喜用。"
    ],
    "conditions": ["调候存在", "格局存在", "扶抑存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "格局"],
    "timingHints": ["调候值日", "格局值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "follow_up_only",
    "sources": [
      {
        "title": "穷通宝鉴",
        "chapter": "十干十二月",
        "note": "调候按月令定病药"
      },
      {
        "title": "滴天髓",
        "chapter": "寒暖",
        "note": "寒暖燥湿影响全局生机"
      }
    ],
    "tags": [
      "tiaohou",
      "exception",
      "priority",
      "arbitration"
    ]
  },
  {
    "id": "liuyao_yuanji_chou_chain_006",
    "module": "liuyao",
    "layer": "relation_ontology",
    "name": "元忌仇链：用神之外的因果网络",
    "concepts": [
      "元神",
      "忌神",
      "仇神",
      "用神",
      "六亲"
    ],
    "aliases": [
      "元忌仇",
      "用神链"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "六爻不只看用神本身，还要看生用之元神、克用之忌神、克元生忌之仇神，形成一条因果链。",
    "derivation": "《增删卜易》以用神为中心，又设元神、忌神、仇神，说明事件主体的来源、阻力和阻力来源。",
    "ontology": "用神是主体，元神是资源，忌神是直接压力，仇神是压力的供给者。断卦深度来自这条链的生克制化。",
    "mechanism": [
      "元神旺动生用，事情有源头和助力。",
      "忌神旺动克用，主体受损或事情受阻。",
      "仇神旺动生忌或克元，说明阻力有后台或资源被切断。",
      "元神空破则助力未实；忌神空破则压力未坐实；仇神被制则阻力失源。"
    ],
    "exceptions": [
      "忌神克用但被合住、入墓、空破时，凶力需折减。",
      "元神生用但被日月冲散，助力难落地。",
      "问病时官鬼可能既为病象又为用神，需要先定问事语境。"
    ],
    "priority": [
      "先取用神",
      "再定元神忌神仇神",
      "再看动静旺衰空破",
      "最后看制化与应期"
    ],
    "timing": [
      "元神值日",
      "忌神受制之日",
      "用神出空填实之时"
    ],
    "application": [
      "六爻正式解卦必须说明用神链，不只报用神旺衰。"
    ],
    "conditions": ["元神存在", "忌神存在", "仇神存在"],
    "exclusions": [],
    "appliesTo": ["元神", "忌神"],
    "timingHints": ["元神值日", "忌神值日"],
    "transformationConditions": ["元神被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [
      {
        "title": "增删卜易",
        "chapter": "元神忌神仇神章",
        "note": "六爻因果链核心"
      },
      {
        "title": "卜筮正宗",
        "chapter": "用神元忌",
        "note": "用神辅助判断"
      }
    ],
    "tags": [
      "liuyao",
      "yuanji",
      "relation",
      "core"
    ]
  },
  {
    "id": "daliuren_yingqi_timing_008",
    "module": "daliuren",
    "layer": "timing",
    "name": "六壬应期：三传与日辰的落点",
    "concepts": [
      "应期",
      "三传",
      "初传",
      "末传",
      "旬空"
    ],
    "aliases": [
      "六壬断应",
      "三传应期"
    ],
    "phases": [
      "general",
      "three_pass",
      "final",
      "follow_up"
    ],
    "definition": "六壬应期以三传推进、类神落点、旬空出空、冲合墓绝和日辰月将共同决定，不可只取一个地支。",
    "derivation": "六壬以三传为事态时间线，初传发端，中传转折，末传收束；再以旬空、冲合、墓绝判断何时显化或阻滞。",
    "ontology": "应期不是日期猜测，而是事件能量从发端到归计的显化顺序。三传给阶段，日月给触发，空墓给延迟条件。",
    "mechanism": [
      "初传临事发之机，中传主过程转折，末传主结果落点。",
      "类神在三传中，应期优先取其所临、所冲、所合之日月。",
      "传空则待出空，入墓则待冲墓，逢合则待冲合或合成。",
      "日辰冲初传多主近日触发，月将引动多主月内环境变化。"
    ],
    "exceptions": [
      "伏吟课应期多迟滞反复，不可按普通三传推进速度断。",
      "返吟课变动快而反复，应期可提前但稳定性差。",
      "类神不入课传时，应期证据较弱，应明确不确定。"
    ],
    "priority": [
      "三传阶段",
      "类神位置",
      "旬空墓绝",
      "冲合触发",
      "日月现实窗口"
    ],
    "timing": [
      "初传值日",
      "末传值日",
      "出空日",
      "冲墓日",
      "类神被合冲之时"
    ],
    "application": [
      "六壬追问应期时必须说明落点来自三传、类神还是空墓冲合。"
    ],
    "conditions": ["应期存在", "三传存在", "初传存在"],
    "exclusions": [],
    "appliesTo": ["应期", "三传"],
    "timingHints": ["应期值日", "三传值日"],
    "transformationConditions": ["应期被合→转化"],
    "phasePolicy": "final_only",
    "sources": [
      {
        "title": "大六壬大全",
        "chapter": "占应期",
        "note": "课传应期法"
      },
      {
        "title": "课经",
        "chapter": "三传",
        "note": "初中末阶段"
      },
      {
        "title": "毕法赋",
        "note": "课体与应期提示"
      }
    ],
    "tags": [
      "daliuren",
      "timing",
      "sanchuan",
      "yingqi"
    ]
  },
  {
    "id": "common_tiangan_甲_006",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干甲：木性阳象",
    "concepts": ["甲", "天干", "木", "阳", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "甲为十天干之一，五行属木，阴阳为阳。甲木为参天乔木，性刚直向上。在天为雷，在地为栋梁，在人为主见、领导力。",
    "derivation": "《三命通会》干支章：甲者，甲木为参天乔木，性刚直向上。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "甲不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["伏吟课：天地盘相同——天盘的每一个地支都落在地盘的本位——时空凝固——万事原地打转。课体判断以日辰为核心——日辰冲何字即为何事被激活。", "返吟课：天地盘全冲——天盘的每一个地支都冲地盘的本位——时空翻转——万事翻覆不定。课体判断以合神为稳定点——何处见合何事趋于稳定。", "伏吟的吉凶：伏吟本身不吉不凶——吉事伏吟为好事多磨（迟迟不发），凶事伏吟为坏事暂停（暂时不恶化）。", "返吟的吉凶：返吟为变动——吉事返吟为好事变坏事，凶事返吟为坏事变好事——变动比不动更不可预测。", "伏吟的解锁：被日辰冲的字对应的领域——静极思动之时。返吟的稳定：逢合的字对应的领域——乱极归静之时。"],
    "exceptions": ["伏吟和返吟的判断不可混用——伏吟看冲（解锁），返吟看合（稳定）。", "伏吟日辰不冲任何字——则整个系统处于完全停滞——等值日或换月。", "返吟日辰合住关键之字——则动荡中有一个不动点——以此为锚判断。"],
    "priority": ["先定甲的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["伏吟：日辰冲字之日（解锁之时）——快则当天慢则当月", "返吟：日辰合字之日（稳定之时）——纷乱中落定的瞬间", "伏吟返吟同现于一课——先伏吟后返吟（从停滞到翻覆）或先返吟后伏吟（从翻覆到僵持）"],
    "application": ["作为所有模块共用符号本体的第一层——甲的定义是所有规则推理的起点。"],
    "conditions": ["甲存在", "天干存在", "木存在"],
    "exclusions": [],
    "appliesTo": ["甲", "天干"],
    "timingHints": ["甲值日", "天干值日"],
    "transformationConditions": ["甲被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "甲", "木", "ontology"]
  },
  {
    "id": "common_tiangan_乙_007",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干乙：木性阴象",
    "concepts": ["乙", "天干", "木", "阴", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "乙为十天干之一，五行属木，阴阳为阴。乙木为藤萝花草，性柔韧攀附。在天为风，在地为花草，在人为主意多、适应力强。",
    "derivation": "《三命通会》干支章：乙者，乙木为藤萝花草，性柔韧攀附。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "乙不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：乙为木，参与生克泄耗助的关系网络。", "阴阳属性：乙为阴干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：乙与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["乙阴属性不可抹杀——即使被合化，其原性仍残留。", "乙之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定乙的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["乙临长生之月", "乙入墓之月", "乙值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——乙的定义是所有规则推理的起点。"],
    "conditions": ["乙存在", "天干存在", "木存在"],
    "exclusions": [],
    "appliesTo": ["乙", "天干"],
    "timingHints": ["乙值日", "天干值日"],
    "transformationConditions": ["乙被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "乙", "木", "ontology"]
  },
  {
    "id": "common_tiangan_丙_008",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干丙：火性阳象",
    "concepts": ["丙", "天干", "火", "阳", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "丙为十天干之一，五行属火，阴阳为阳。丙火为太阳烈焰，性光明普照。在天为日，在地为炉冶，在人为热情、感染力。",
    "derivation": "《三命通会》干支章：丙者，丙火为太阳烈焰，性光明普照。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "丙不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：丙为火，参与生克泄耗助的关系网络。", "阴阳属性：丙为阳干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：丙与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["丙阳属性不可抹杀——即使被合化，其原性仍残留。", "丙之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定丙的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["丙临长生之月", "丙入墓之月", "丙值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——丙的定义是所有规则推理的起点。"],
    "conditions": ["丙存在", "天干存在", "火存在"],
    "exclusions": [],
    "appliesTo": ["丙", "天干"],
    "timingHints": ["丙值日", "天干值日"],
    "transformationConditions": ["丙被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "丙", "火", "ontology"]
  },
  {
    "id": "common_tiangan_丁_009",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干丁：火性阴象",
    "concepts": ["丁", "天干", "火", "阴", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "丁为十天干之一，五行属火，阴阳为阴。丁火为灯烛星光，性内敛持久。在天为星，在地为灯，在人为专注、内秀。",
    "derivation": "《三命通会》干支章：丁者，丁火为灯烛星光，性内敛持久。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "丁不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：丁为火，参与生克泄耗助的关系网络。", "阴阳属性：丁为阴干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：丁与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["丁阴属性不可抹杀——即使被合化，其原性仍残留。", "丁之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定丁的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["丁临长生之月", "丁入墓之月", "丁值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——丁的定义是所有规则推理的起点。"],
    "conditions": ["丁存在", "天干存在", "火存在"],
    "exclusions": [],
    "appliesTo": ["丁", "天干"],
    "timingHints": ["丁值日", "天干值日"],
    "transformationConditions": ["丁被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "丁", "火", "ontology"]
  },
  {
    "id": "common_tiangan_戊_010",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干戊：土性阳象",
    "concepts": ["戊", "天干", "土", "阳", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "戊为十天干之一，五行属土，阴阳为阳。戊土为城墙堤岸，性厚重承载。在天为霞，在地为山，在人为稳重、包容。",
    "derivation": "《三命通会》干支章：戊者，戊土为城墙堤岸，性厚重承载。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "戊不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：戊为土，参与生克泄耗助的关系网络。", "阴阳属性：戊为阳干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：戊与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["戊阳属性不可抹杀——即使被合化，其原性仍残留。", "戊之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定戊的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["戊临长生之月", "戊入墓之月", "戊值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——戊的定义是所有规则推理的起点。"],
    "conditions": ["戊存在", "天干存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["戊", "天干"],
    "timingHints": ["戊值日", "天干值日"],
    "transformationConditions": ["戊被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "戊", "土", "ontology"]
  },
  {
    "id": "common_tiangan_己_011",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干己：土性阴象",
    "concepts": ["己", "天干", "土", "阴", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "己为十天干之一，五行属土，阴阳为阴。己土为田园泥土，性温润滋养。在天为云，在地为田，在人为细腻、善解人意。",
    "derivation": "《三命通会》干支章：己者，己土为田园泥土，性温润滋养。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "己不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：己为土，参与生克泄耗助的关系网络。", "阴阳属性：己为阴干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：己与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["己阴属性不可抹杀——即使被合化，其原性仍残留。", "己之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定己的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["己临长生之月", "己入墓之月", "己值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——己的定义是所有规则推理的起点。"],
    "conditions": ["己存在", "天干存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["己", "天干"],
    "timingHints": ["己值日", "天干值日"],
    "transformationConditions": ["己被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "己", "土", "ontology"]
  },
  {
    "id": "common_tiangan_庚_012",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干庚：金性阳象",
    "concepts": ["庚", "天干", "金", "阳", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "庚为十天干之一，五行属金，阴阳为阳。庚金为斧钺刀剑，性刚硬果决。在天为霜，在地为铁，在人为果断、执行力。",
    "derivation": "《三命通会》干支章：庚者，庚金为斧钺刀剑，性刚硬果决。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "庚不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：庚为金，参与生克泄耗助的关系网络。", "阴阳属性：庚为阳干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：庚与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["庚阳属性不可抹杀——即使被合化，其原性仍残留。", "庚之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定庚的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["庚临长生之月", "庚入墓之月", "庚值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——庚的定义是所有规则推理的起点。"],
    "conditions": ["庚存在", "天干存在", "金存在"],
    "exclusions": [],
    "appliesTo": ["庚", "天干"],
    "timingHints": ["庚值日", "天干值日"],
    "transformationConditions": ["庚被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "庚", "金", "ontology"]
  },
  {
    "id": "common_tiangan_辛_013",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干辛：金性阴象",
    "concepts": ["辛", "天干", "金", "阴", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "辛为十天干之一，五行属金，阴阳为阴。辛金为珠玉首饰，性精纯贵重。在天为月，在地为银，在人为挑剔、求精。",
    "derivation": "《三命通会》干支章：辛者，辛金为珠玉首饰，性精纯贵重。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "辛不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：辛为金，参与生克泄耗助的关系网络。", "阴阳属性：辛为阴干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：辛与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["辛阴属性不可抹杀——即使被合化，其原性仍残留。", "辛之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定辛的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["辛临长生之月", "辛入墓之月", "辛值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——辛的定义是所有规则推理的起点。"],
    "conditions": ["辛存在", "天干存在", "金存在"],
    "exclusions": [],
    "appliesTo": ["辛", "天干"],
    "timingHints": ["辛值日", "天干值日"],
    "transformationConditions": ["辛被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "辛", "金", "ontology"]
  },
  {
    "id": "common_tiangan_壬_014",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干壬：水性阳象",
    "concepts": ["壬", "天干", "水", "阳", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "壬为十天干之一，五行属水，阴阳为阳。壬水为江河湖海，性奔放流通。在天为云雨，在地为河，在人为智慧、变通。",
    "derivation": "《三命通会》干支章：壬者，壬水为江河湖海，性奔放流通。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "壬不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：壬为水，参与生克泄耗助的关系网络。", "阴阳属性：壬为阳干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：壬与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["壬阳属性不可抹杀——即使被合化，其原性仍残留。", "壬之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定壬的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["壬临长生之月", "壬入墓之月", "壬值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——壬的定义是所有规则推理的起点。"],
    "conditions": ["壬存在", "天干存在", "水存在"],
    "exclusions": [],
    "appliesTo": ["壬", "天干"],
    "timingHints": ["壬值日", "天干值日"],
    "transformationConditions": ["壬被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "壬", "水", "ontology"]
  },
  {
    "id": "common_tiangan_癸_015",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "天干癸：水性阴象",
    "concepts": ["癸", "天干", "水", "阴", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "癸为十天干之一，五行属水，阴阳为阴。癸水为雨露泉源，性潜沉滋养。在天为雾，在地为泉，在人为敏感、内向。",
    "derivation": "《三命通会》干支章：癸者，癸水为雨露泉源，性潜沉滋养。天干承载太阳周天运行之气，分布十方以纪时序与人事。",
    "ontology": "癸不是简单的一个字，而是时间标记、五行属性、阴阳特质、空间方位、社会角色的五合一符号节点。在不同的模块中映射到不同的系统对象上。",
    "mechanism": ["五行属性：癸为水，参与生克泄耗助的关系网络。", "阴阳属性：癸为阴干，决定其在十神定位中取正还是取偏。", "空间方位：按甲乙木东、丙丁火南、庚辛金西、壬癸水北、戊己土中定位。", "合化关系：癸与他干相合可化生新五行。", "在不同模块中的映射：八字为日主或十神，六爻纳甲为卦爻天干，六壬为日干或干上神。"],
    "exceptions": ["癸阴属性不可抹杀——即使被合化，其原性仍残留。", "癸之象须结合所在位置——年干为祖上，日干为己身，不可混读。"],
    "priority": ["先定癸的五行属性", "再定其在具体盘面中的位置和十神角色", "最后结合旺衰和生克综合判断"],
    "timing": ["癸临长生之月", "癸入墓之月", "癸值日之时"],
    "application": ["作为所有模块共用符号本体的第一层——癸的定义是所有规则推理的起点。"],
    "conditions": ["癸存在", "天干存在", "水存在"],
    "exclusions": [],
    "appliesTo": ["癸", "天干"],
    "timingHints": ["癸值日", "天干值日"],
    "transformationConditions": ["癸被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论天干" }, { "title": "渊海子平", "chapter": "论天干" }],
    "tags": ["common", "tiangan", "癸", "水", "ontology"]
  },
  {
    "id": "common_dizhi_子_016",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支子：水性阳象",
    "concepts": ["子", "地支", "水", "阳", "仲冬", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "子为十二地支之一。子为十二地支之首，五行属水，方位正北，月应仲冬。藏干癸水。子处冬至阴极阳生之位。",
    "derivation": "《三命通会》论地支：子者，子为十二地支之首，五行属水，方。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "子不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：子属水——参与所有五行生克体系。", "藏干：子所藏天干决定其在实际使用中的多重属性。", "时间：子月（仲冬）和子时（对应时辰）为时令触发。", "方位：子对应特定方位，影响空间判断。", "冲合刑害：子与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["子的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "子为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定子的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["子月", "子日", "子时", "冲子之支临值", "合子之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["子存在", "地支存在", "水存在"],
    "exclusions": [],
    "appliesTo": ["子", "地支"],
    "timingHints": ["子值日", "地支值日"],
    "transformationConditions": ["子被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "子", "水", "ontology"]
  },
  {
    "id": "common_dizhi_丑_017",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支丑：土土",
    "concepts": ["丑", "地支", "土", "阴", "季冬", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "丑为十二地支之一。丑为十二地支第二位，五行属土（湿土），方位东北，月应季冬。藏干己癸辛。丑为金库、湿土、贵人。",
    "derivation": "《三命通会》论地支：丑者，丑为十二地支第二位，五行属土（湿土），方位东北，月应季冬。藏干己癸辛。丑为金库。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "丑不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：丑属土——参与所有五行生克体系。", "藏干：丑所藏天干决定其在实际使用中的多重属性。", "时间：丑月（季冬）和丑时（对应时辰）为时令触发。", "方位：丑对应特定方位，影响空间判断。", "冲合刑害：丑与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["丑的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "丑为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定丑的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["丑月", "丑日", "丑时", "冲丑之支临值", "合丑之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["丑存在", "地支存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["丑", "地支"],
    "timingHints": ["丑值日", "地支值日"],
    "transformationConditions": ["丑被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "丑", "土", "ontology"]
  },
  {
    "id": "common_dizhi_寅_018",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支寅：木性阳象",
    "concepts": ["寅", "地支", "木", "阳", "孟春", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "寅为十二地支之一。寅为十二地支第三位，五行属木，方位东北，月应孟春。藏干甲丙戊。寅为禄地、驿马之始。",
    "derivation": "《三命通会》论地支：寅者，寅为十二地支第三位，五行属木，方位东北，月应孟春。藏干甲丙戊。寅为禄地。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "寅不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：寅属木——参与所有五行生克体系。", "藏干：寅所藏天干决定其在实际使用中的多重属性。", "时间：寅月（孟春）和寅时（对应时辰）为时令触发。", "方位：寅对应特定方位，影响空间判断。", "冲合刑害：寅与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["寅的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "寅为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定寅的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["寅月", "寅日", "寅时", "冲寅之支临值", "合寅之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["寅存在", "地支存在", "木存在"],
    "exclusions": [],
    "appliesTo": ["寅", "地支"],
    "timingHints": ["寅值日", "地支值日"],
    "transformationConditions": ["寅被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "寅", "木", "ontology"]
  },
  {
    "id": "common_dizhi_卯_019",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支卯：木性阴象",
    "concepts": ["卯", "地支", "木", "阴", "仲春", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "卯为十二地支之一。卯为十二地支第四位，五行属木，方位正东，月应仲春。藏干乙木。卯为日月之门、桃花帝旺之地。",
    "derivation": "《三命通会》论地支：卯者，卯为十二地支第四位，五行属木，方位正东，月应仲春。藏干乙木。卯为日月之门。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "卯不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：卯属木——参与所有五行生克体系。", "藏干：卯所藏天干决定其在实际使用中的多重属性。", "时间：卯月（仲春）和卯时（对应时辰）为时令触发。", "方位：卯对应特定方位，影响空间判断。", "冲合刑害：卯与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["卯的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "卯为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定卯的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["卯月", "卯日", "卯时", "冲卯之支临值", "合卯之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["卯存在", "地支存在", "木存在"],
    "exclusions": [],
    "appliesTo": ["卯", "地支"],
    "timingHints": ["卯值日", "地支值日"],
    "transformationConditions": ["卯被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "卯", "木", "ontology"]
  },
  {
    "id": "common_dizhi_辰_020",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支辰：土土",
    "concepts": ["辰", "地支", "土", "阳", "季春", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "辰为十二地支之一。辰为十二地支第五位，五行属土（湿土），方位东南，月应季春。藏干乙戊癸。辰为水库、天罗。",
    "derivation": "《三命通会》论地支：辰者，辰为十二地支第五位，五行属土（湿土），方位东南，月应季春。藏干乙戊癸。辰为水库。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "辰不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：辰属土——参与所有五行生克体系。", "藏干：辰所藏天干决定其在实际使用中的多重属性。", "时间：辰月（季春）和辰时（对应时辰）为时令触发。", "方位：辰对应特定方位，影响空间判断。", "冲合刑害：辰与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["辰的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "辰为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定辰的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["辰月", "辰日", "辰时", "冲辰之支临值", "合辰之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["辰存在", "地支存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["辰", "地支"],
    "timingHints": ["辰值日", "地支值日"],
    "transformationConditions": ["辰被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "辰", "土", "ontology"]
  },
  {
    "id": "common_dizhi_巳_021",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支巳：火性阴象",
    "concepts": ["巳", "地支", "火", "阴", "孟夏", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "巳为十二地支之一。巳为十二地支第六位，五行属火，方位东南，月应孟夏。藏干丙庚戊。巳为金长生、地户。",
    "derivation": "《三命通会》论地支：巳者，巳为十二地支第六位，五行属火，方位东南，月应孟夏。藏干丙庚戊。巳为金长生。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "巳不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：巳属火——参与所有五行生克体系。", "藏干：巳所藏天干决定其在实际使用中的多重属性。", "时间：巳月（孟夏）和巳时（对应时辰）为时令触发。", "方位：巳对应特定方位，影响空间判断。", "冲合刑害：巳与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["巳的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "巳为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定巳的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["巳月", "巳日", "巳时", "冲巳之支临值", "合巳之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["巳存在", "地支存在", "火存在"],
    "exclusions": [],
    "appliesTo": ["巳", "地支"],
    "timingHints": ["巳值日", "地支值日"],
    "transformationConditions": ["巳被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "巳", "火", "ontology"]
  },
  {
    "id": "common_dizhi_午_022",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支午：火性阳象",
    "concepts": ["午", "地支", "火", "阳", "仲夏", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "午为十二地支之一。午为十二地支第七位，五行属火，方位正南，月应仲夏。藏干丁己。午为桃花、文明、日丽中天。",
    "derivation": "《三命通会》论地支：午者，午为十二地支第七位，五行属火，方位正南，月应仲夏。藏干丁己。午为桃花。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "午不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：午属火——参与所有五行生克体系。", "藏干：午所藏天干决定其在实际使用中的多重属性。", "时间：午月（仲夏）和午时（对应时辰）为时令触发。", "方位：午对应特定方位，影响空间判断。", "冲合刑害：午与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["午的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "午为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定午的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["午月", "午日", "午时", "冲午之支临值", "合午之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["午存在", "地支存在", "火存在"],
    "exclusions": [],
    "appliesTo": ["午", "地支"],
    "timingHints": ["午值日", "地支值日"],
    "transformationConditions": ["午被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "午", "火", "ontology"]
  },
  {
    "id": "common_dizhi_未_023",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支未：土土",
    "concepts": ["未", "地支", "土", "阴", "季夏", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "未为十二地支之一。未为十二地支第八位，五行属土（燥土），方位西南，月应季夏。藏干己丁乙。未为木库、花园。",
    "derivation": "《三命通会》论地支：未者，未为十二地支第八位，五行属土（燥土），方位西南，月应季夏。藏干己丁乙。未为木库。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "未不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：未属土——参与所有五行生克体系。", "藏干：未所藏天干决定其在实际使用中的多重属性。", "时间：未月（季夏）和未时（对应时辰）为时令触发。", "方位：未对应特定方位，影响空间判断。", "冲合刑害：未与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["未的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "未为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定未的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["未月", "未日", "未时", "冲未之支临值", "合未之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["未存在", "地支存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["未", "地支"],
    "timingHints": ["未值日", "地支值日"],
    "transformationConditions": ["未被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "未", "土", "ontology"]
  },
  {
    "id": "common_dizhi_申_024",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支申：金性阳象",
    "concepts": ["申", "地支", "金", "阳", "孟秋", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "申为十二地支之一。申为十二地支第九位，五行属金，方位西南，月应孟秋。藏干庚壬戊。申为水长生、驿马、传送。",
    "derivation": "《三命通会》论地支：申者，申为十二地支第九位，五行属金，方位西南，月应孟秋。藏干庚壬戊。申为水长生。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "申不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：申属金——参与所有五行生克体系。", "藏干：申所藏天干决定其在实际使用中的多重属性。", "时间：申月（孟秋）和申时（对应时辰）为时令触发。", "方位：申对应特定方位，影响空间判断。", "冲合刑害：申与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["申的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "申为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定申的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["申月", "申日", "申时", "冲申之支临值", "合申之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["申存在", "地支存在", "金存在"],
    "exclusions": [],
    "appliesTo": ["申", "地支"],
    "timingHints": ["申值日", "地支值日"],
    "transformationConditions": ["申被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "申", "金", "ontology"]
  },
  {
    "id": "common_dizhi_酉_025",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支酉：金性阴象",
    "concepts": ["酉", "地支", "金", "阴", "仲秋", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "酉为十二地支之一。酉为十二地支第十位，五行属金，方位正西，月应仲秋。藏干辛金。酉为桃花、日落之门。",
    "derivation": "《三命通会》论地支：酉者，酉为十二地支第十位，五行属金，方位正西，月应仲秋。藏干辛金。酉为桃花。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "酉不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：酉属金——参与所有五行生克体系。", "藏干：酉所藏天干决定其在实际使用中的多重属性。", "时间：酉月（仲秋）和酉时（对应时辰）为时令触发。", "方位：酉对应特定方位，影响空间判断。", "冲合刑害：酉与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["酉的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "酉为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定酉的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["酉月", "酉日", "酉时", "冲酉之支临值", "合酉之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["酉存在", "地支存在", "金存在"],
    "exclusions": [],
    "appliesTo": ["酉", "地支"],
    "timingHints": ["酉值日", "地支值日"],
    "transformationConditions": ["酉被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "酉", "金", "ontology"]
  },
  {
    "id": "common_dizhi_戌_026",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支戌：土土",
    "concepts": ["戌", "地支", "土", "阳", "季秋", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "戌为十二地支之一。戌为十二地支第十一位，五行属土（燥土），方位西北，月应季秋。藏干辛丁戊。戌为火库、地网。",
    "derivation": "《三命通会》论地支：戌者，戌为十二地支第十一位，五行属土（燥土），方位西北，月应季秋。藏干辛丁戊。戌为火库。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "戌不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：戌属土——参与所有五行生克体系。", "藏干：戌所藏天干决定其在实际使用中的多重属性。", "时间：戌月（季秋）和戌时（对应时辰）为时令触发。", "方位：戌对应特定方位，影响空间判断。", "冲合刑害：戌与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["戌的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "戌为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定戌的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["戌月", "戌日", "戌时", "冲戌之支临值", "合戌之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["戌存在", "地支存在", "土存在"],
    "exclusions": [],
    "appliesTo": ["戌", "地支"],
    "timingHints": ["戌值日", "地支值日"],
    "transformationConditions": ["戌被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "戌", "土", "ontology"]
  },
  {
    "id": "common_dizhi_亥_027",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "地支亥：水性阴象",
    "concepts": ["亥", "地支", "水", "阴", "孟冬", "本体"],
    "phases": ["general", "three_pass", "final"],
    "definition": "亥为十二地支之一。亥为十二地支第十二位，五行属水，方位西北，月应孟冬。藏干壬甲。亥为木长生、天门。",
    "derivation": "《三命通会》论地支：亥者，亥为十二地支第十二位，五行属水，方位西北，月应孟冬。藏干壬甲。亥为木长生。十二支承载一年阴阳消息之序，月应十二次，时配十二辰。",
    "ontology": "亥不是单纯的时间/方位标签，而是五行能量、藏干组合、季节气候、空间磁场、人事映射的五维符号压缩。在不同模块中映射到不同的系统节点。",
    "mechanism": ["五行：亥属水——参与所有五行生克体系。", "藏干：亥所藏天干决定其在实际使用中的多重属性。", "时间：亥月（孟冬）和亥时（对应时辰）为时令触发。", "方位：亥对应特定方位，影响空间判断。", "冲合刑害：亥与他支的六冲、六合、三合、三刑、六害关系。"],
    "exceptions": ["亥的象意须结合位置（年支为祖地、月支为提纲、日支为夫妻宫、时支为子息）。", "亥为多种神煞的起法基点，但不可脱离旺衰/格局/用神单独使用神煞。"],
    "priority": ["先定亥的五行和藏干", "再定其位置和十神角色", "再查冲合刑害关系"],
    "timing": ["亥月", "亥日", "亥时", "冲亥之支临值", "合亥之支临值"],
    "application": ["作为所有模块共用符号本体的第二层——地支本体。"],
    "conditions": ["亥存在", "地支存在", "水存在"],
    "exclusions": [],
    "appliesTo": ["亥", "地支"],
    "timingHints": ["亥值日", "地支值日"],
    "transformationConditions": ["亥被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论地支" }, { "title": "渊海子平", "chapter": "论地支" }],
    "tags": ["common", "dizhi", "亥", "水", "ontology"]
  },
  {
    "id": "common_canggan_028",
    "module": "common",
    "layer": "symbol_ontology",
    "name": "藏干（人元）：地支的三层人格",
    "concepts": ["藏干", "人元", "本气", "中气", "余气", "司令", "司权"],
    "phases": ["general", "three_pass", "final"],
    "definition": "藏干是每个地支内部所藏的天干，分为本气（最主要的五行）、中气（次要的五行）、余气（残余的五行）。如寅藏甲丙戊——甲为本气（木）、丙为中气（火）、戊为余气（土）。藏干决定了地支在实际使用中的多重属性。",
    "derivation": "《三命通会》人元章：支中所藏者为人元。天干为天元，地支为地元，藏干为人元——天地人三才备矣。《渊海子平》论人元：支中藏干，乃天地交合之气。",
    "ontology": "藏干是地支的「内在成分表」。一个地支表面上是一种五行，内部却可能包含完全不同甚至对立的能量。寅表面是木，内部有火有土——寅月出生的人，其能量来源不只是木。藏干解释了为什么同一个地支在不同月份和位置表现完全不同。",
    "mechanism": ["本气：地支最强的藏干，决定地支的主要五行属性。如寅的本气为甲木。", "中气：地支的次要藏干，在特定时间司权。如寅的中气为丙火。", "余气：地支残留的前一季节能量。如寅的余气为戊土（丑月的土气残留）。", "司令：藏干在月令中的当权时间。寅月前七日戊土司令，中七日丙火司令，后十六日甲木司令。", "透干：藏干在天干中出现为透出——该藏干的力量从暗层浮到明层，力量翻倍。"],
    "exceptions": ["藏干不透则其力暗藏，只在特定岁运激活。", "藏干被合则暗力被封。", "司令时间极短者，格局判断时权重下调。"],
    "priority": ["先查月令藏干司令（看谁当权）", "再查天干透出者（看谁浮出）", "最后综合藏干的多重影响"],
    "timing": ["司令时间切换之日", "藏干透出值大运之期"],
    "application": ["藏干是所有模块地支判法的内在依据——八字看格局取格、六爻看爻的暗层信息、六壬看地盘的气机流向。"],
    "conditions": ["藏干存在", "人元存在", "本气存在"],
    "exclusions": [],
    "appliesTo": ["藏干", "人元"],
    "timingHints": ["藏干值日", "人元值日"],
    "transformationConditions": ["藏干被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "三命通会", "chapter": "论人元" }, { "title": "渊海子平", "chapter": "论人元" }, { "title": "子平真诠", "chapter": "论藏干" }],
    "tags": ["common", "canggan", "ontology", "core"]
  },
  {
    "id": "common_shier_changsheng_029",
    "module": "common",
    "layer": "relation_ontology",
    "name": "十二长生：五行能量在十二阶段的生长衰退",
    "concepts": ["十二长生", "长生", "沐浴", "冠带", "临官", "帝旺", "衰", "病", "死", "墓", "绝", "胎", "养"],
    "phases": ["general", "three_pass", "final"],
    "definition": "十二长生是五行在地支十二宫中的生长衰退周期。以火为例：火长生在寅、沐浴在卯、冠带在辰、临官在巳、帝旺在午、衰在未、病在申、死在酉、墓在戌、绝在亥、胎在子、养在丑。每一行有自己的一套长生起点（火生寅、金生巳、水生申、木生亥）。",
    "derivation": "《三命通会》长生章：长生者，犹人之初生也。沐浴者，犹人之既生而沐浴也。十二态取自人之一生——以此为喻，描写五行气机在十二个月中的生长收藏。",
    "ontology": "十二长生是五行的「生命周期曲线」。帝旺是能量巅峰，但也是衰落的起点。墓不是死亡是封存，绝不是消失是断联。不同模块对这种生命周期的解读完全不同——八字用它看日主和十神的旺衰，六爻用它看爻的应期，六壬用它看事件的推进节奏。",
    "mechanism": ["长生：新生之机，力量初萌但潜力大。", "帝旺：能量巅峰，但物极必反。", "墓：能量被封存而非消失——冲墓可解锁。", "绝：能量与当前时空断联——等待外部条件的重新连接。", "胎：新一轮周期的种子潜伏。"],
    "exceptions": ["十二长生不可机械套用——需要结合旺衰判断实际能量。", "帝旺不一定吉——过旺可能变成壅塞。", "死不一定凶——死地得生为起死回生，大吉。"],
    "priority": ["先定日主或关键爻的五行", "再查当前所在的十二长生阶段", "最后结合其他条件综合判断"],
    "timing": ["长生之月", "帝旺之月", "入墓之月（待冲）", "绝地逢生之期"],
    "application": ["十二长生是所有模块判断能量状态的通用时间框架。"],
    "conditions": ["十二长生存在", "长生存在", "沐浴存在"],
    "exclusions": [],
    "appliesTo": ["十二长生", "长生"],
    "timingHints": ["十二长生值日", "长生值日"],
    "transformationConditions": ["十二长生被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [{ "title": "三命通会", "chapter": "论长生" }, { "title": "渊海子平", "chapter": "论十二长生" }, { "title": "滴天髓", "chapter": "" }],
    "tags": ["common", "shier_changsheng", "ontology", "core"]
  },
  {
    "id": "common_wangxiang_xiuqiu_030",
    "module": "common",
    "layer": "relation_ontology",
    "name": "旺相休囚死：五行在四季中的权力排序",
    "concepts": ["旺相休囚死", "当令", "旺", "相", "休", "囚", "死", "季节五行"],
    "phases": ["general", "three_pass", "final"],
    "definition": "四季各有当令之五行，该行旺（最高权力），生该行者为相（次高权力，即将旺），生当令者为休（退休状态），克当令者为囚（被压制），当令克者为死（最低权力）。如春季木旺、火相、水休、金囚、土死。",
    "derivation": "《三命通会》四时章：春木旺火相土死金囚水休。旺相休囚死五态描述的是五行在季节轮替中的权力更迭。",
    "ontology": "旺相休囚死是五行的「官职体系」。旺是当朝宰相（权力最大），相是太子（即将即位），休是退休老臣（曾有权已放下），囚是被关押的反对派（有能量但被压制），死是已被处决的前朝余孽（彻底无效）。这比简单的五行生克更精细地描述了时间对五行力量的调制。",
    "mechanism": ["旺：当令之五行，力量最大，为全局主导。", "相：生当令者之五行，即将接任，力量次大。", "休：生当令者之母，已经退休，力量减弱。", "囚：克当令者之敌，被压制，有力使不出。", "死：被当令者所克之五行，力量最小。"],
    "exceptions": ["旺相休囚死不等于日主旺衰——它是全局背景，不是日主个人状态。", "旺者不一定为喜——旺为忌神比旺为用神更可怕。"],
    "priority": ["先定月令季节", "再看目标五行在该季节的旺相休囚死状态", "最后结合日主旺衰综合判断"],
    "timing": ["当令之月（旺）", "待令之月（相）", "失令转到当令之月（休→相→旺的转变）"],
    "application": ["旺相休囚死是旺衰、格局、调候三层体系的共同基础。"],
    "conditions": ["当令存在", "旺存在", "相存在"],
    "exclusions": [],
    "appliesTo": ["当令", "旺"],
    "timingHints": ["当令值日", "旺值日"],
    "transformationConditions": ["当令被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [{ "title": "三命通会", "chapter": "论四时" }, { "title": "渊海子平", "chapter": "论旺相休囚死" }, { "title": "滴天髓", "chapter": "" }],
    "tags": ["common", "wangxiang", "ontology", "core"]
  },
  {
    "id": "common_hehua_031",
    "module": "common",
    "layer": "relation_ontology",
    "name": "天干合化与地支六合三合：化学反应的激活条件",
    "concepts": ["合化", "天干五合", "地支六合", "地支三合", "合而不化", "妒合", "争合"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天干五合（甲己合土、乙庚合金、丙辛合水、丁壬合木、戊癸合火）和地支六合三合并非无条件自动成化。合化需满足：①月令支持化神（如甲己合土需辰戌丑未月）；②化神在天干透出；③无冲无破。条件不满足时为合而不化——只绑定关系不产生新五行。",
    "derivation": "《子平真诠》论合化：合者，和也。化者，变也。合而不化，则以合论不以化论。《三命通会》论合：有合而成化者，有合而不化者，有妒合争合者。",
    "ontology": "合化是术数中的「化学反应」——不是简单相加，而是在特定条件下产生新物质。合而不化（条件不足）只是握手不结婚，合而成化（条件满足）是结婚生出了孩子（新的五行）。这个孩子会改变整个八字/卦象/课式的五行平衡。",
    "mechanism": ["天干五合：甲己合化土、乙庚合化金——需月令土/金旺且化神透出，否则只合不化。", "地支六合：子丑合土、寅亥合木——需月令支持化神。", "地支三合局：申子辰合水、亥卯未合木——三合局力量远大于六合。", "合而不化：两干或两支相互绑定但未产生新五行——关系成立但能量不变。", "妒合争合：一干合多干、一支合多支——感情不专，力量分散。"],
    "exceptions": ["合化被冲则合而不化——绑定关系被冲散，各自独立。", "化神被克则合而不化——化学反应催化剂被毒化。", "从格不忌合化——从格本身已舍弃原五行，合化只是形式。"],
    "priority": ["先看合化条件是否满足", "再看是否妒合争合", "最后判断化神对日主/用神的利弊"],
    "timing": ["化气临旺之月（化神当令）", "合神被冲则合解除"],
    "application": ["合化判断是所有模块中处理「关系转变」的核心规则。"],
    "conditions": ["合化存在", "天干五合存在", "地支六合存在"],
    "exclusions": [],
    "appliesTo": ["合化", "天干五合"],
    "timingHints": ["合化值日", "天干五合值日"],
    "transformationConditions": ["合化被合→转化"],
    "phasePolicy": "three_pass_and_final",
    "sources": [{ "title": "子平真诠", "chapter": "论合化" }, { "title": "三命通会", "chapter": "论合" }, { "title": "滴天髓", "chapter": "合化" }],
    "tags": ["common", "hehua", "relation_ontology", "core"]
  },
  {
    "id": "ziping_shishen_正官_012",
    "module": "ziping",
    "layer": "mechanism",
    "name": "正官机制：格局视角下的个体规则",
    "concepts": ["正官", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "克我异阴阳之十神。代表规则、管理、名誉。正官格以财生官、以印制伤护官。",
    "derivation": "《子平真诠》论正官章详述其成败条件。",
    "ontology": "正官不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["正官为有制之约束，官多则变杀，过度的规则反而成为枷锁。", "正官喜财生，财为官之源，财旺官自然旺。", "正官忌伤官，伤官克正官为最严重的格局破坏。", "正官忌空亡，官星空则职位虚悬。"],
    "exceptions": ["正官过旺为忌，好东西过了头都是问题。", "正官被合则部分失去原有属性。"],
    "priority": ["先看正官有无相神扶持", "再看正官是否被克破", "最后看大运对正官的处理"],
    "timing": ["正官临旺之运为最吉", "正官被制之日为凶转吉"],
    "application": ["正官是格局分析的十神个体规则。"],
    "conditions": ["正官存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["正官", "十神"],
    "timingHints": ["正官值日", "十神值日"],
    "transformationConditions": ["正官被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论正官" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "正官", "mechanism"]
  },
  {
    "id": "ziping_shishen_七杀_013",
    "module": "ziping",
    "layer": "mechanism",
    "name": "七杀机制：格局视角下的个体规则",
    "concepts": ["七杀", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "克我同阴阳之十神。代表竞争、压力、权柄。七杀格以食神制杀或印化杀为贵。",
    "derivation": "《子平真诠》论七杀章详述其成败条件。",
    "ontology": "七杀不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["七杀无制为凶，需食神制杀或印星化杀。", "食神制杀为上将之才，竞争中最顶尖的配置。", "印化杀为以德服人，压力转化为影响力。", "七杀过旺即为小人环伺，需大运扶助制化。"],
    "exceptions": ["七杀有制为偏官而非杀，称谓变性质也变。", "七杀被合则攻击性被牵制。"],
    "priority": ["先看七杀有无相神扶持", "再看七杀是否被克破", "最后看大运对七杀的处理"],
    "timing": ["七杀临旺之运为最吉", "七杀被制之日为凶转吉"],
    "application": ["七杀是格局分析的十神个体规则。"],
    "conditions": ["七杀存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["七杀", "十神"],
    "timingHints": ["七杀值日", "十神值日"],
    "transformationConditions": ["七杀被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论七杀" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "七杀", "mechanism"]
  },
  {
    "id": "ziping_shishen_正印_014",
    "module": "ziping",
    "layer": "mechanism",
    "name": "正印机制：格局视角下的个体规则",
    "concepts": ["正印", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "生我异阴阳之十神。代表知识、文书、名誉。正印格喜官杀生印。",
    "derivation": "《子平真诠》论正印章详述其成败条件。",
    "ontology": "正印不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["印星为学术之星，学历和声望的直接标志。", "印过旺则依赖心重，宁愿读书考证也不愿行动。", "财破印为因财失学，需要赚钱而放弃进修。", "印星忌空亡，文凭落空。"],
    "exceptions": ["印过旺则变成依赖性，什么都需要别人帮忙。", "印被合则格局转化。"],
    "priority": ["先看正印有无相神扶持", "再看正印是否被克破", "最后看大运对正印的处理"],
    "timing": ["正印临旺之运为最吉", "正印被制之日为凶转吉"],
    "application": ["正印是格局分析的十神个体规则。"],
    "conditions": ["正印存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["正印", "十神"],
    "timingHints": ["正印值日", "十神值日"],
    "transformationConditions": ["正印被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论正印" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "正印", "mechanism"]
  },
  {
    "id": "ziping_shishen_偏印_015",
    "module": "ziping",
    "layer": "mechanism",
    "name": "偏印机制：格局视角下的个体规则",
    "concepts": ["偏印", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "生我同阴阳之十神。代表偏门知识、孤独思维。又名枭神。",
    "derivation": "《子平真诠》论偏印章详述其成败条件。",
    "ontology": "偏印不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["偏印格为技术专家，独门绝技领域权威。", "枭神夺食为最凶，偏印克食神，才华被固执扼杀。", "偏印遇官杀化为特殊权威，体制外的独特地位。", "偏印旺而无制则钻牛角尖自闭。"],
    "exceptions": ["偏印过旺则偏执，陷入自己思维无法自拔。"],
    "priority": ["先看偏印有无相神扶持", "再看偏印是否被克破", "最后看大运对偏印的处理"],
    "timing": ["偏印临旺之运为最吉", "偏印被制之日为凶转吉"],
    "application": ["偏印是格局分析的十神个体规则。"],
    "conditions": ["偏印存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["偏印", "十神"],
    "timingHints": ["偏印值日", "十神值日"],
    "transformationConditions": ["偏印被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论偏印" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "偏印", "mechanism"]
  },
  {
    "id": "ziping_shishen_食神_016",
    "module": "ziping",
    "layer": "mechanism",
    "name": "食神机制：格局视角下的个体规则",
    "concepts": ["食神", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "我生同阴阳之十神。代表才华、表达、饮食。食神格喜比劫生食神、财星泄食神。",
    "derivation": "《子平真诠》论食神章详述其成败条件。",
    "ontology": "食神不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["食神为自然之才华，不像伤官锋芒毕露，更温和持久。", "食神生财为才华变现，最稳定的致富路径。", "食神制杀为以智取胜，用聪明才智化解压力。", "枭神夺食为才华被压，投资被骗天赋被扼杀。"],
    "exceptions": ["身弱食神旺为泄身，才华消耗自己而非滋润他人。"],
    "priority": ["先看食神有无相神扶持", "再看食神是否被克破", "最后看大运对食神的处理"],
    "timing": ["食神临旺之运为最吉", "食神被制之日为凶转吉"],
    "application": ["食神是格局分析的十神个体规则。"],
    "conditions": ["食神存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["食神", "十神"],
    "timingHints": ["食神值日", "十神值日"],
    "transformationConditions": ["食神被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论食神" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "食神", "mechanism"]
  },
  {
    "id": "ziping_shishen_伤官_017",
    "module": "ziping",
    "layer": "mechanism",
    "name": "伤官机制：格局视角下的个体规则",
    "concepts": ["伤官", "十神"],
    "phases": ["general", "three_pass", "final"],
    "definition": "我生异阴阳之十神。代表叛逆、创造、口才。伤官格喜配印或生财。",
    "derivation": "《子平真诠》论伤官章详述其成败条件。",
    "ontology": "伤官不是简单的吉凶标签，而是特定类型社会能量渠道。每个渠道有自己成功路径和失败陷阱。",
    "mechanism": ["伤官配印为绝配，创意被约束成有价值的作品。", "伤官生财为创意暴富，艺术天赋直接变现。", "伤官见官为大忌，与权威对抗导致职业灾难。", "伤官伤尽为反成大贵，所有官星被伤尽时伤官成为新秩序。"],
    "exceptions": ["伤官过旺则被社会排斥，不生财不配印则才华无处安放。"],
    "priority": ["先看伤官有无相神扶持", "再看伤官是否被克破", "最后看大运对伤官的处理"],
    "timing": ["伤官临旺之运为最吉", "伤官被制之日为凶转吉"],
    "application": ["伤官是格局分析的十神个体规则。"],
    "conditions": ["伤官存在", "十神存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["伤官", "十神"],
    "timingHints": ["伤官值日", "十神值日"],
    "transformationConditions": ["伤官被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "子平真诠", "chapter": "论伤官" }, { "title": "三命通会", "chapter": "" }],
    "tags": ["ziping", "shishen", "伤官", "mechanism"]
  },
  {
    "id": "wangshuai_root_weight_009",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "根气权重：日主在各柱的支撑力打分",
    "concepts": ["根气", "通根", "透干", "本气根", "中气根", "余气根"],
    "phases": ["general", "three_pass", "final"],
    "definition": "根气是日干在地支藏干中的对应。日干在地支藏干中出现即为有根。本气根（寅中甲）最强、中气根（寅中丙）次之、余气根（寅中戊）最弱。月支根权重x3、日支根x2、年时支根x1。",
    "derivation": "《滴天髓》根苗章：根之深浅，苗之荣枯。",
    "ontology": "根气是旺衰判断的硬件基础。得令是季节优势（软件），得地得根是硬件配置。有令无根的旺是纸老虎，无令有根的弱是寒门贵子。",
    "mechanism": ["本气根：日干为地支的本气藏干，最强。", "中气根：日干为地支的第二藏干，中等。", "余气根：日干为地支的第三藏干，最弱但仍有。", "月支根x3，日支根x2，年时支根x1。", "透干：日干在天干出现，根气翻倍。"],
    "exceptions": ["根气被合则根的力量被对手绑定。", "根气被冲则根动摇。"],
    "priority": ["先查日干在所有地支藏干中的出现次数和层级", "再按位置分配权重", "综合得令得地得出最终旺衰"],
    "timing": ["根气受损之大运最凶", "根气得扶之大运为崛起期"],
    "application": ["根气权重是旺衰判断的量化模型。"],
    "conditions": ["根气存在", "通根存在", "透干存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["根气", "通根"],
    "timingHints": ["根气值日", "通根值日"],
    "transformationConditions": ["根气被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "滴天髓", "chapter": "根苗" }, { "title": "子平真诠", "chapter": "论根" }],
    "tags": ["wangshuai", "root", "mechanism", "quantitative"]
  },
  {
    "id": "wangshuai_congge_detail_010",
    "module": "wangshuai",
    "layer": "mechanism",
    "name": "从格判别：真从假从的精确分界",
    "concepts": ["从格", "真从", "假从", "从强", "从弱", "一字还原"],
    "phases": ["general", "three_pass", "final"],
    "definition": "从格真假判别：真从全局无任何逆势之字；假从有一字逆势但被合化、制服或隔断。假从在大运扶助逆势字时可能一字还原，从格失效退回普通格局。",
    "derivation": "《滴天髓》从化章：从得真者只论从。假从者，运至还原亦不真。",
    "ontology": "从格不是身份的永久标签，而是能量状态的当前模式。假从是薛定谔状态，在原局是从，在大运可能坍缩为不从。",
    "mechanism": ["真从：四柱财官食伤成势（从弱）或印比成势（从强），无任何逆势字。", "假从A类：逆势字被日月或他干合化。", "假从B类：逆势字被压制（冲/克）无力反抗。", "一字还原：假从格行运至扶助逆势字时恢复力量，从格坍塌。"],
    "exceptions": ["从强和从弱判别方向相反但逻辑相同。", "从格大运走逆势运为最凶。"],
    "priority": ["先看全局印比成势还是财官食伤成势", "再查有无逆势之字", "逐一判断是否真被制化"],
    "timing": ["从格行顺势运为最佳", "一字还原之运为最凶转折"],
    "application": ["从格判别是旺衰最精密环节，差一字格局全变。"],
    "conditions": ["从格存在", "真从存在", "假从存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["从格", "真从"],
    "timingHints": ["从格值日", "真从值日"],
    "transformationConditions": ["从格被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "滴天髓", "chapter": "从化" }, { "title": "子平真诠", "chapter": "论从化" }],
    "tags": ["wangshuai", "congge", "mechanism", "precision"]
  },
  {
    "id": "liuyao_ask_cai_015",
    "module": "liuyao",
    "layer": "judgement",
    "name": "问事分类：问财的六爻判断框架",
    "concepts": ["问事分类", "问财"],
    "phases": ["general", "three_pass", "final"],
    "definition": "问问财的六爻标准框架：取妻财爻为用，忌兄弟爻（劫财）。财爻旺相生世为得财，财来找我。",
    "derivation": "《增删卜易》问财章建立以取用神为第一步的事类体系。",
    "ontology": "问事分类不是简单问什么看什么，而是选择不同信息系统。同一六亲在不同事类中角色完全互换。",
    "mechanism": ["取用神：妻财爻", "审用神旺衰", "看世应用神关系", "查忌神(兄弟爻（劫财）)有无制化", "定应期"],
    "exceptions": ["用神多现时舍休囚取旺相。", "用神不现时取伏神。"],
    "priority": ["先定事类", "取对用神", "用对判断路径"],
    "timing": ["用神旺相临值之期", "忌神被制之期"],
    "application": ["问财是六爻最常用的事类之一。"],
    "conditions": ["问事分类存在", "问财存在"],
    "exclusions": [],
    "appliesTo": ["问事分类", "问财"],
    "timingHints": ["问事分类值日", "问财值日"],
    "transformationConditions": ["问事分类被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "增删卜易", "chapter": "问财章" }, { "title": "卜筮正宗", "chapter": "" }],
    "tags": ["liuyao", "cai", "judgement", "classification"]
  },
  {
    "id": "liuyao_ask_hun_016",
    "module": "liuyao",
    "layer": "judgement",
    "name": "问事分类：问婚的六爻判断框架",
    "concepts": ["问事分类", "问婚"],
    "phases": ["general", "three_pass", "final"],
    "definition": "问问婚的六爻标准框架：取妻财/官鬼+应爻为用，忌竞争爻。应爻生世为对方主动。六合卦遇婚姻大吉。",
    "derivation": "《增删卜易》问婚章建立以取用神为第一步的事类体系。",
    "ontology": "问事分类不是简单问什么看什么，而是选择不同信息系统。同一六亲在不同事类中角色完全互换。",
    "mechanism": ["取用神：妻财/官鬼+应爻", "审用神旺衰", "看世应用神关系", "查忌神(竞争爻)有无制化", "定应期"],
    "exceptions": ["用神多现时舍休囚取旺相。", "用神不现时取伏神。"],
    "priority": ["先定事类", "取对用神", "用对判断路径"],
    "timing": ["用神旺相临值之期", "忌神被制之期"],
    "application": ["问婚是六爻最常用的事类之一。"],
    "conditions": ["问事分类存在", "问婚存在"],
    "exclusions": [],
    "appliesTo": ["问事分类", "问婚"],
    "timingHints": ["问事分类值日", "问婚值日"],
    "transformationConditions": ["问事分类被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "增删卜易", "chapter": "问婚章" }, { "title": "卜筮正宗", "chapter": "" }],
    "tags": ["liuyao", "hun", "judgement", "classification"]
  },
  {
    "id": "liuyao_ask_bing_017",
    "module": "liuyao",
    "layer": "judgement",
    "name": "问事分类：问病的六爻判断框架",
    "concepts": ["问事分类", "问病"],
    "phases": ["general", "three_pass", "final"],
    "definition": "问问病的六爻标准框架：取官鬼为病+子孙为医药为用，忌官鬼旺无制。近病逢空则愈，久病逢空则亡。",
    "derivation": "《增删卜易》问病章建立以取用神为第一步的事类体系。",
    "ontology": "问事分类不是简单问什么看什么，而是选择不同信息系统。同一六亲在不同事类中角色完全互换。",
    "mechanism": ["取用神：官鬼为病+子孙为医药", "审用神旺衰", "看世应用神关系", "查忌神(官鬼旺无制)有无制化", "定应期"],
    "exceptions": ["用神多现时舍休囚取旺相。", "用神不现时取伏神。"],
    "priority": ["先定事类", "取对用神", "用对判断路径"],
    "timing": ["用神旺相临值之期", "忌神被制之期"],
    "application": ["问病是六爻最常用的事类之一。"],
    "conditions": ["问事分类存在", "问病存在"],
    "exclusions": [],
    "appliesTo": ["问事分类", "问病"],
    "timingHints": ["问事分类值日", "问病值日"],
    "transformationConditions": ["问事分类被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "增删卜易", "chapter": "问病章" }, { "title": "卜筮正宗", "chapter": "" }],
    "tags": ["liuyao", "bing", "judgement", "classification"]
  },
  {
    "id": "liuyao_ask_guan_018",
    "module": "liuyao",
    "layer": "judgement",
    "name": "问事分类：问官的六爻判断框架",
    "concepts": ["问事分类", "问官"],
    "phases": ["general", "three_pass", "final"],
    "definition": "问问官的六爻标准框架：取官鬼爻为用，忌子孙爻。官鬼持世旺相为得官。",
    "derivation": "《增删卜易》问官章建立以取用神为第一步的事类体系。",
    "ontology": "问事分类不是简单问什么看什么，而是选择不同信息系统。同一六亲在不同事类中角色完全互换。",
    "mechanism": ["取用神：官鬼爻", "审用神旺衰", "看世应用神关系", "查忌神(子孙爻)有无制化", "定应期"],
    "exceptions": ["用神多现时舍休囚取旺相。", "用神不现时取伏神。"],
    "priority": ["先定事类", "取对用神", "用对判断路径"],
    "timing": ["用神旺相临值之期", "忌神被制之期"],
    "application": ["问官是六爻最常用的事类之一。"],
    "conditions": ["问事分类存在", "问官存在"],
    "exclusions": [],
    "appliesTo": ["问事分类", "问官"],
    "timingHints": ["问事分类值日", "问官值日"],
    "transformationConditions": ["问事分类被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "增删卜易", "chapter": "问官章" }, { "title": "卜筮正宗", "chapter": "" }],
    "tags": ["liuyao", "guan", "judgement", "classification"]
  },
  {
    "id": "liuyao_ask_xingren_019",
    "module": "liuyao",
    "layer": "judgement",
    "name": "问事分类：问行人的六爻判断框架",
    "concepts": ["问事分类", "问行人"],
    "phases": ["general", "three_pass", "final"],
    "definition": "问问行人的六爻标准框架：取用神按六亲取+应爻为用，忌用神空亡/入墓。用神动则人已在路上，静则在原地。",
    "derivation": "《增删卜易》问行人章建立以取用神为第一步的事类体系。",
    "ontology": "问事分类不是简单问什么看什么，而是选择不同信息系统。同一六亲在不同事类中角色完全互换。",
    "mechanism": ["取用神：用神按六亲取+应爻", "审用神旺衰", "看世应用神关系", "查忌神(用神空亡/入墓)有无制化", "定应期"],
    "exceptions": ["用神多现时舍休囚取旺相。", "用神不现时取伏神。"],
    "priority": ["先定事类", "取对用神", "用对判断路径"],
    "timing": ["用神旺相临值之期", "忌神被制之期"],
    "application": ["问行人是六爻最常用的事类之一。"],
    "conditions": ["问事分类存在", "问行人存在"],
    "exclusions": [],
    "appliesTo": ["问事分类", "问行人"],
    "timingHints": ["问事分类值日", "问行人值日"],
    "transformationConditions": ["问事分类被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "增删卜易", "chapter": "问行人章" }, { "title": "卜筮正宗", "chapter": "" }],
    "tags": ["liuyao", "xingren", "judgement", "classification"]
  },
  {
    "id": "tiaohou_shigan_甲寅月_009",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "甲寅月调候：甲禄在寅，立春后木气初萌，寒气未消",
    "concepts": ["调候", "十干十二月", "甲", "寅月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "甲寅月的调候用神。甲木生寅月，禄地建禄。初春尚有余寒，急需丙火暖局，癸水润根。丙癸双透为最佳配置。",
    "derivation": "《穷通宝鉴》：甲生寅月，甲木生寅月，禄地建禄。初春尚有余寒，急需丙火暖局，癸水润根。丙癸双透为最佳配置。。",
    "ontology": "甲禄在寅，立春后木气初萌，寒气未消。丙火如日光使木生发，癸水如雨露使根不被冻伤。",
    "mechanism": ["甲木生寅月，禄地建禄"],
    "exceptions": ["甲在寅月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查甲寅月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["甲寅月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "甲存在", "寅月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "甲"],
    "timingHints": ["调候值日", "甲值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "甲干寅月月" }],
    "tags": ["tiaohou", "shigan", "甲", "寅月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_甲午月_010",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "甲午月调候：午月烈焰焚木，无水则甲木被焚",
    "concepts": ["调候", "十干十二月", "甲", "午月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "甲午月的调候用神。甲木生午月，火旺木焚。急需壬水或癸水降温救木，庚金斫伐多余枝叶。",
    "derivation": "《穷通宝鉴》：甲生午月，甲木生午月，火旺木焚。急需壬水或癸水降温救木，庚金斫伐多余枝叶。。",
    "ontology": "午月烈焰焚木，无水则甲木被焚。壬水如暴雨降温，庚金如匠人修剪，使木在高温下存活。",
    "mechanism": ["甲木生午月，火旺木焚"],
    "exceptions": ["甲在午月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查甲午月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["甲午月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "甲存在", "午月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "甲"],
    "timingHints": ["调候值日", "甲值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "甲干午月月" }],
    "tags": ["tiaohou", "shigan", "甲", "午月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_丙子月_011",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "丙子月调候：冬月丙火微弱如烛，需木为芯续燃，需土为墙挡风",
    "concepts": ["调候", "十干十二月", "丙", "子月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "丙子月的调候用神。丙火生子月，水旺火熄。急需甲乙木生火，戊土制水护火。",
    "derivation": "《穷通宝鉴》：丙生子月，丙火生子月，水旺火熄。急需甲乙木生火，戊土制水护火。。",
    "ontology": "冬月丙火微弱如烛，需木为芯续燃，需土为墙挡风。",
    "mechanism": ["丙火生子月，水旺火熄"],
    "exceptions": ["丙在子月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查丙子月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["丙子月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "丙存在", "子月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "丙"],
    "timingHints": ["调候值日", "丙值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "丙干子月月" }],
    "tags": ["tiaohou", "shigan", "丙", "子月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_丙午月_012",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "丙午月调候：午月丙火如日中天，无水则焦",
    "concepts": ["调候", "十干十二月", "丙", "午月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "丙午月的调候用神。丙火生午月，帝旺之地。火炎土燥，急需壬水为调候。",
    "derivation": "《穷通宝鉴》：丙生午月，丙火生午月，帝旺之地。火炎土燥，急需壬水为调候。。",
    "ontology": "午月丙火如日中天，无水则焦。壬水虽为七杀克身，但此时克身反为降温续命。",
    "mechanism": ["丙火生午月，帝旺之地"],
    "exceptions": ["丙在午月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查丙午月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["丙午月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "丙存在", "午月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "丙"],
    "timingHints": ["调候值日", "丙值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "丙干午月月" }],
    "tags": ["tiaohou", "shigan", "丙", "午月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_庚申月_013",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "庚申月调候：申月金旺，但秋初火气尚存",
    "concepts": ["调候", "十干十二月", "庚", "申月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "庚申月的调候用神。庚金生申月，禄地建禄。初秋余暑未消，急需丁火炼金、壬水淘洗。",
    "derivation": "《穷通宝鉴》：庚生申月，庚金生申月，禄地建禄。初秋余暑未消，急需丁火炼金、壬水淘洗。。",
    "ontology": "申月金旺，但秋初火气尚存。丁火炼金使庚从顽铁变利器，壬水淘洗去杂质。",
    "mechanism": ["庚金生申月，禄地建禄"],
    "exceptions": ["庚在申月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查庚申月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["庚申月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "庚存在", "申月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "庚"],
    "timingHints": ["调候值日", "庚值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "庚干申月月" }],
    "tags": ["tiaohou", "shigan", "庚", "申月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_庚子月_014",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "庚子月调候：冬月金寒水冷，庚金被冻",
    "concepts": ["调候", "十干十二月", "庚", "子月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "庚子月的调候用神。庚金生子月，水旺金沉。急需丙火暖局、丁火炼金。",
    "derivation": "《穷通宝鉴》：庚生子月，庚金生子月，水旺金沉。急需丙火暖局、丁火炼金。。",
    "ontology": "冬月金寒水冷，庚金被冻。丙火如暖炉使金软化可锻，无火则金坚硬冰冷无人能近。",
    "mechanism": ["庚金生子月，水旺金沉"],
    "exceptions": ["庚在子月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查庚子月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["庚子月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "庚存在", "子月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "庚"],
    "timingHints": ["调候值日", "庚值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "庚干子月月" }],
    "tags": ["tiaohou", "shigan", "庚", "子月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_壬寅月_015",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "壬寅月调候：初春木气吸走水源，无庚金则水源枯竭，无戊土则水无堤岸漫流无归",
    "concepts": ["调候", "十干十二月", "壬", "寅月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "壬寅月的调候用神。壬水生寅月，木旺泄水。急需庚金发源、戊土制水。",
    "derivation": "《穷通宝鉴》：壬生寅月，壬水生寅月，木旺泄水。急需庚金发源、戊土制水。。",
    "ontology": "初春木气吸走水源，无庚金则水源枯竭，无戊土则水无堤岸漫流无归。",
    "mechanism": ["壬水生寅月，木旺泄水"],
    "exceptions": ["壬在寅月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查壬寅月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["壬寅月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "壬存在", "寅月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "壬"],
    "timingHints": ["调候值日", "壬值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "壬干寅月月" }],
    "tags": ["tiaohou", "shigan", "壬", "寅月", "qiongtong"]
  },
  {
    "id": "tiaohou_shigan_壬午月_016",
    "module": "tiaohou",
    "layer": "mechanism",
    "name": "壬午月调候：午月之水被烈日蒸发，需庚金从地底引出新水源（金生水），癸水汇聚成雨露",
    "concepts": ["调候", "十干十二月", "壬", "午月", "穷通"],
    "phases": ["general", "three_pass", "final"],
    "definition": "壬午月的调候用神。壬水生午月，火旺水干。急需庚金为水源、癸水为帮身。",
    "derivation": "《穷通宝鉴》：壬生午月，壬水生午月，火旺水干。急需庚金为水源、癸水为帮身。。",
    "ontology": "午月之水被烈日蒸发，需庚金从地底引出新水源（金生水），癸水汇聚成雨露。",
    "mechanism": ["壬水生午月，火旺水干"],
    "exceptions": ["壬在午月若从格则不调候。", "调候用神被合则调候效果打折。"],
    "priority": ["先查壬午月穷通用神", "再看用神在四柱中的位置", "判用神旺衰"],
    "timing": ["调候用神值大运为气运回暖/降温之期"],
    "application": ["壬午月调候为穷通宝鉴的逐月精确配置。"],
    "conditions": ["调候存在", "壬存在", "午月存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["调候", "壬"],
    "timingHints": ["调候值日", "壬值日"],
    "transformationConditions": ["调候被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "穷通宝鉴", "chapter": "壬干午月月" }],
    "tags": ["tiaohou", "shigan", "壬", "午月", "qiongtong"]
  },
  {
    "id": "tiaohou_yao_over_under_017",
    "module": "tiaohou",
    "layer": "judgement",
    "name": "药太过与药不及：调候补救的两端失败",
    "concepts": ["药太过", "药不及", "矫枉过正", "杯水车薪"],
    "phases": ["general", "three_pass", "final"],
    "definition": "药太过：补救之力超出需要的量，反而产生新的失衡。如金寒用水暖局，水过多则金被淹。药不及：补救之力不足，病重药轻——如金寒见一点丙火，火微病重无济于事。",
    "derivation": "《滴天髓》病药章：药重病轻，反伤其体；药轻病重，难救其危。《穷通宝鉴》在各月用神中反复强调「不可太过」「不可不及」。",
    "ontology": "调候如用药——剂量不对，治病反致病。药太过的本质是不懂「够了就停」，药不及的本质是不舍得下猛药。两者都是分寸感的缺失。",
    "mechanism": ["药太过：丙火暖金寒，丙过旺则金被熔化而非温暖。需减少药量或引入泄药之字（如土泄火）。", "药不及：丙火微弱不足以暖全局，寒局依旧。需大运扶助药力或引入助药之字（如木生火）。", "岁运补药：原局药力不足，走扶药之运时药力增强——这是调候的「借运服药」。"],
    "exceptions": ["药太过在大运中可能自动调节——走泄药之运时过量药力被抽走。", "从格不存在药太过不及——从格不调候。"],
    "priority": ["先看原局药力是否适中", "再看大运对药力的调整", "最后定当前有效的调候状态"],
    "timing": ["岁运补药到位之期", "药太过走泄药运为回归平衡"],
    "application": ["药力判断是调候的精细调节——差之毫厘谬以千里。"],
    "conditions": ["药太过存在", "药不及存在", "矫枉过正存在"],
    "exclusions": ["从格不适用"],
    "appliesTo": ["药太过", "药不及"],
    "timingHints": ["药太过值日", "药不及值日"],
    "transformationConditions": ["药太过被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "滴天髓", "chapter": "病药" }, { "title": "穷通宝鉴", "chapter": "" }],
    "tags": ["tiaohou", "yao", "judgement", "precision"]
  },
  {
    "id": "daliuren_keti_贼克（重_011",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "六壬课体：贼克（重审/元首",
    "concepts": ["课体", "九宗门", "贼克（重审", "元首"],
    "phases": ["general", "three_pass", "final"],
    "definition": "重审课（独贼）为事由下起、根基深厚；元首课（独克）为事由上来、上方主导。重审出自日干一课贼发，元首出自日干一课克发。",
    "derivation": "《课经》贼克（重审/元首体章和《毕法赋》相关百法。",
    "ontology": "重审是侦探小说（线索从下往上浮现），元首是公文通知（上面发下来执行）。重审课的吉凶取决于初传所乘神将，元首课取决于上面（克方）是否良善。",
    "mechanism": ["重审课（独贼）为事由下起、根基深厚；元首课（独克）为事由上来、上方主导。重审出自日干一课贼发，元首出自日干一课克发。"],
    "exceptions": ["贼克（重审/元首课不可单独判断吉凶——需结合四课三传类神。"],
    "priority": ["先定课体（叙事类型）", "再以课体为框架看三传（情节发展）"],
    "timing": ["伏吟课的应期在静极思动冲神出现之日", "返吟课的应期在反复中合神出现的稳定点"],
    "application": ["贼克（重审/元首课体是六壬断课第一框架。"],
    "conditions": ["课体存在", "九宗门存在", "元首存在"],
    "exclusions": [],
    "appliesTo": ["课体", "九宗门"],
    "timingHints": ["课体值日", "九宗门值日"],
    "transformationConditions": ["课体被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }],
    "tags": ["daliuren", "keti", "mechanism"]
  },
  {
    "id": "daliuren_keti_比用/涉_012",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "六壬课体：比用/涉害",
    "concepts": ["课体", "九宗门", "比用", "涉害"],
    "phases": ["general", "three_pass", "final"],
    "definition": "比用课为多条平行线索经取舍后择一而行；涉害课为更深的权衡——按受害深度在多条线索中择一。比用一课取舍即定，涉害需多步比较。",
    "derivation": "《课经》比用/涉害体章和《毕法赋》相关百法。",
    "ontology": "比用是单选题（几个选项选一个），涉害是面试打分（每个选项都要走一遍打分流程）。涉害得到的结论比比用更可靠，因为它经历了更深的考察。",
    "mechanism": ["比用课为多条平行线索经取舍后择一而行；涉害课为更深的权衡——按受害深度在多条线索中择一。比用一课取舍即定，涉害需多步比较。"],
    "exceptions": ["比用/涉害课不可单独判断吉凶——需结合四课三传类神。"],
    "priority": ["先定课体（叙事类型）", "再以课体为框架看三传（情节发展）"],
    "timing": ["伏吟课的应期在静极思动冲神出现之日", "返吟课的应期在反复中合神出现的稳定点"],
    "application": ["比用/涉害课体是六壬断课第一框架。"],
    "conditions": ["课体存在", "九宗门存在", "比用存在"],
    "exclusions": [],
    "appliesTo": ["课体", "九宗门"],
    "timingHints": ["课体值日", "九宗门值日"],
    "transformationConditions": ["课体被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }],
    "tags": ["daliuren", "keti", "mechanism"]
  },
  {
    "id": "daliuren_keti_昴星/别_013",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "六壬课体：昴星/别责/",
    "concepts": ["课体", "九宗门", "昴星", "别责", "八专"],
    "phases": ["general", "three_pass", "final"],
    "definition": "三种课体都是信息系统不完备的课式。昴星无克无遥取昴星发用——是特殊时空触发；别责四课三备取合神发用——是借助第三方信息；八专干支同宫——是阴阳重叠信息重复。",
    "derivation": "《课经》昴星/别责/八专体章和《毕法赋》相关百法。",
    "ontology": "三种课的共性是当前信息不足以做完整判断。昴星靠天文触发、别责靠合神借力、八专靠自身重复确认。断课者此时不可强断，应标注信息缺口。",
    "mechanism": ["三种课体都是信息系统不完备的课式。昴星无克无遥取昴星发用——是特殊时空触发；别责四课三备取合神发用——是借助第三方信息；八专干支同宫——是阴阳重叠信息重复。"],
    "exceptions": ["昴星/别责/八专课不可单独判断吉凶——需结合四课三传类神。"],
    "priority": ["先定课体（叙事类型）", "再以课体为框架看三传（情节发展）"],
    "timing": ["伏吟课的应期在静极思动冲神出现之日", "返吟课的应期在反复中合神出现的稳定点"],
    "application": ["昴星/别责/八专课体是六壬断课第一框架。"],
    "conditions": ["课体存在", "九宗门存在", "昴星存在"],
    "exclusions": [],
    "appliesTo": ["课体", "九宗门"],
    "timingHints": ["课体值日", "九宗门值日"],
    "transformationConditions": ["课体被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }],
    "tags": ["daliuren", "keti", "mechanism"]
  },
  {
    "id": "daliuren_keti_伏吟/返_014",
    "module": "daliuren",
    "layer": "mechanism",
    "name": "六壬课体：伏吟/返吟",
    "concepts": ["课体", "九宗门", "伏吟", "返吟"],
    "phases": ["general", "three_pass", "final"],
    "definition": "伏吟为天地盘相同，时空凝固——万事原地打转；返吟为天地盘相冲，时空剧烈翻转——万事翻覆不定。伏吟事缓需等待，返吟事骤需应变。",
    "derivation": "《课经》伏吟/返吟体章和《毕法赋》相关百法。",
    "ontology": "伏吟是冬天的湖面（冻住了），返吟是地震（全翻）。伏吟的吉凶取决于「解冻」的那一刻（冲神临值），返吟的吉凶取决于「稳定」的那个点（合神出现）。",
    "mechanism": ["伏吟为天地盘相同，时空凝固——万事原地打转；返吟为天地盘相冲，时空剧烈翻转——万事翻覆不定。伏吟事缓需等待，返吟事骤需应变。"],
    "exceptions": ["伏吟/返吟课不可单独判断吉凶——需结合四课三传类神。"],
    "priority": ["先定课体（叙事类型）", "再以课体为框架看三传（情节发展）"],
    "timing": ["伏吟课的应期在静极思动冲神出现之日", "返吟课的应期在反复中合神出现的稳定点"],
    "application": ["伏吟/返吟课体是六壬断课第一框架。"],
    "conditions": ["课体存在", "九宗门存在", "伏吟存在"],
    "exclusions": [],
    "appliesTo": ["课体", "九宗门"],
    "timingHints": ["课体值日", "九宗门值日"],
    "transformationConditions": ["课体被合→转化"],
    "phasePolicy": "final_only",
    "sources": [{ "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }],
    "tags": ["daliuren", "keti", "mechanism"]
  },
  {
    "id": "daliuren_tianjiang_贵人_015",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将贵人：主贵、升迁、尊长",
    "concepts": ["天将", "贵人", "主贵、升迁、尊长"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将贵人：贵人乘旺生干为得助升迁，乘休囚为有名无实贵人。贵人在天门区顺排，地户区逆排。",
    "derivation": "《大全》十二天将赋详述贵人之象。贵人乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "贵人不是独立的吉凶标签，而是事件的社会角色标注。同一个贵人乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["贵人乘旺生干为得助升迁，乘休囚为有名无实贵人。贵人在天门区顺排，地户区逆排。", "贵人乘旺则其象增强，乘衰入墓则其象减弱。", "贵人被日辰克则其力被压制。"],
    "exceptions": ["贵人不可单独判断吉凶——需结合课体三传。", "贵人与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["贵人逢值旺之日月应象"],
    "application": ["贵人天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "贵人存在"],
    "exclusions": [],
    "appliesTo": ["天将", "贵人"],
    "timingHints": ["天将值日", "贵人值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "贵人", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_螣蛇_016",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将螣蛇：主惊、怪异、虚惊",
    "concepts": ["天将", "螣蛇", "主惊、怪异、虚惊"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将螣蛇：螣蛇临初传为事情开始就有惊吓。螣蛇临子孙爻为小儿夜啼。螣蛇入墓则不惊。",
    "derivation": "《大全》十二天将赋详述螣蛇之象。螣蛇乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "螣蛇不是独立的吉凶标签，而是事件的社会角色标注。同一个螣蛇乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["螣蛇临初传为事情开始就有惊吓。螣蛇临子孙爻为小儿夜啼。螣蛇入墓则不惊。", "螣蛇乘旺则其象增强，乘衰入墓则其象减弱。", "螣蛇被日辰克则其力被压制。"],
    "exceptions": ["螣蛇不可单独判断吉凶——需结合课体三传。", "螣蛇与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["螣蛇逢值旺之日月应象"],
    "application": ["螣蛇天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "螣蛇存在"],
    "exclusions": [],
    "appliesTo": ["天将", "螣蛇"],
    "timingHints": ["天将值日", "螣蛇值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "螣蛇", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_朱雀_017",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将朱雀：主文书、口舌、消息",
    "concepts": ["天将", "朱雀", "主文书、口舌、消息"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将朱雀：朱雀乘旺为喜报到，乘休囚为口舌是非。朱雀临父母爻为文书有成。",
    "derivation": "《大全》十二天将赋详述朱雀之象。朱雀乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "朱雀不是独立的吉凶标签，而是事件的社会角色标注。同一个朱雀乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["朱雀乘旺为喜报到，乘休囚为口舌是非。朱雀临父母爻为文书有成。", "朱雀乘旺则其象增强，乘衰入墓则其象减弱。", "朱雀被日辰克则其力被压制。"],
    "exceptions": ["朱雀不可单独判断吉凶——需结合课体三传。", "朱雀与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["朱雀逢值旺之日月应象"],
    "application": ["朱雀天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "朱雀存在"],
    "exclusions": [],
    "appliesTo": ["天将", "朱雀"],
    "timingHints": ["天将值日", "朱雀值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "朱雀", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_六合_018",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将六合：主婚恋、合作、契约",
    "concepts": ["天将", "六合", "主婚恋、合作、契约"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将六合：六合是六壬的婚姻之神。六合临初传为婚事成，六合临干上为对方主动。",
    "derivation": "《大全》十二天将赋详述六合之象。六合乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "六合不是独立的吉凶标签，而是事件的社会角色标注。同一个六合乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["六合是六壬的婚姻之神。六合临初传为婚事成，六合临干上为对方主动。", "六合乘旺则其象增强，乘衰入墓则其象减弱。", "六合被日辰克则其力被压制。"],
    "exceptions": ["六合不可单独判断吉凶——需结合课体三传。", "六合与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["六合逢值旺之日月应象"],
    "application": ["六合天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "六合存在"],
    "exclusions": [],
    "appliesTo": ["天将", "六合"],
    "timingHints": ["天将值日", "六合值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "六合", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_勾陈_019",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将勾陈：主迟滞、田土、牢狱",
    "concepts": ["天将", "勾陈", "主迟滞、田土、牢狱"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将勾陈：勾陈临世爻为自己拖延放不下。勾陈入墓则拖延解除。",
    "derivation": "《大全》十二天将赋详述勾陈之象。勾陈乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "勾陈不是独立的吉凶标签，而是事件的社会角色标注。同一个勾陈乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["勾陈临世爻为自己拖延放不下。勾陈入墓则拖延解除。", "勾陈乘旺则其象增强，乘衰入墓则其象减弱。", "勾陈被日辰克则其力被压制。"],
    "exceptions": ["勾陈不可单独判断吉凶——需结合课体三传。", "勾陈与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["勾陈逢值旺之日月应象"],
    "application": ["勾陈天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "勾陈存在"],
    "exclusions": [],
    "appliesTo": ["天将", "勾陈"],
    "timingHints": ["天将值日", "勾陈值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "勾陈", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_青龙_020",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将青龙：主财帛、喜庆、生育",
    "concepts": ["天将", "青龙", "主财帛、喜庆、生育"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将青龙：青龙乘旺为财自天来。青龙临子孙爻为添丁进口。",
    "derivation": "《大全》十二天将赋详述青龙之象。青龙乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "青龙不是独立的吉凶标签，而是事件的社会角色标注。同一个青龙乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["青龙乘旺为财自天来。青龙临子孙爻为添丁进口。", "青龙乘旺则其象增强，乘衰入墓则其象减弱。", "青龙被日辰克则其力被压制。"],
    "exceptions": ["青龙不可单独判断吉凶——需结合课体三传。", "青龙与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["青龙逢值旺之日月应象"],
    "application": ["青龙天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "青龙存在"],
    "exclusions": [],
    "appliesTo": ["天将", "青龙"],
    "timingHints": ["天将值日", "青龙值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "青龙", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_天空_021",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将天空：主欺诈、虚无、不实",
    "concepts": ["天将", "天空", "主欺诈、虚无、不实"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将天空：天空临干上为对方不诚实。天空入墓则欺诈暴露。",
    "derivation": "《大全》十二天将赋详述天空之象。天空乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "天空不是独立的吉凶标签，而是事件的社会角色标注。同一个天空乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["天空临干上为对方不诚实。天空入墓则欺诈暴露。", "天空乘旺则其象增强，乘衰入墓则其象减弱。", "天空被日辰克则其力被压制。"],
    "exceptions": ["天空不可单独判断吉凶——需结合课体三传。", "天空与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["天空逢值旺之日月应象"],
    "application": ["天空天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "天空存在"],
    "exclusions": [],
    "appliesTo": ["天将", "天空"],
    "timingHints": ["天将值日", "天空值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "天空", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_白虎_022",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将白虎：主丧病、血光、武职",
    "concepts": ["天将", "白虎", "主丧病、血光、武职"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将白虎：白虎乘旺克干为病重。白虎临官爻为武职权柄。",
    "derivation": "《大全》十二天将赋详述白虎之象。白虎乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "白虎不是独立的吉凶标签，而是事件的社会角色标注。同一个白虎乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["白虎乘旺克干为病重。白虎临官爻为武职权柄。", "白虎乘旺则其象增强，乘衰入墓则其象减弱。", "白虎被日辰克则其力被压制。"],
    "exceptions": ["白虎不可单独判断吉凶——需结合课体三传。", "白虎与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["白虎逢值旺之日月应象"],
    "application": ["白虎天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "白虎存在"],
    "exclusions": [],
    "appliesTo": ["天将", "白虎"],
    "timingHints": ["天将值日", "白虎值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "白虎", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_太常_023",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将太常：主饮食、聚会、衣禄",
    "concepts": ["天将", "太常", "主饮食、聚会、衣禄"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将太常：太常临干上为口福聚会。太常入墓则饮食不思。",
    "derivation": "《大全》十二天将赋详述太常之象。太常乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "太常不是独立的吉凶标签，而是事件的社会角色标注。同一个太常乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["太常临干上为口福聚会。太常入墓则饮食不思。", "太常乘旺则其象增强，乘衰入墓则其象减弱。", "太常被日辰克则其力被压制。"],
    "exceptions": ["太常不可单独判断吉凶——需结合课体三传。", "太常与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["太常逢值旺之日月应象"],
    "application": ["太常天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "太常存在"],
    "exclusions": [],
    "appliesTo": ["天将", "太常"],
    "timingHints": ["天将值日", "太常值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "太常", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_玄武_024",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将玄武：主盗贼、暗昧、隐私",
    "concepts": ["天将", "玄武", "主盗贼、暗昧、隐私"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将玄武：玄武乘旺克干为盗贼失财。玄武临妻财爻为私房钱。",
    "derivation": "《大全》十二天将赋详述玄武之象。玄武乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "玄武不是独立的吉凶标签，而是事件的社会角色标注。同一个玄武乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["玄武乘旺克干为盗贼失财。玄武临妻财爻为私房钱。", "玄武乘旺则其象增强，乘衰入墓则其象减弱。", "玄武被日辰克则其力被压制。"],
    "exceptions": ["玄武不可单独判断吉凶——需结合课体三传。", "玄武与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["玄武逢值旺之日月应象"],
    "application": ["玄武天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "玄武存在"],
    "exclusions": [],
    "appliesTo": ["天将", "玄武"],
    "timingHints": ["天将值日", "玄武值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "玄武", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_太阴_025",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将太阴：主密谋、妇女、阴私",
    "concepts": ["天将", "太阴", "主密谋、妇女、阴私"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将太阴：太阴临干上为暗中计划。太阴临日支为家中有隐私。",
    "derivation": "《大全》十二天将赋详述太阴之象。太阴乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "太阴不是独立的吉凶标签，而是事件的社会角色标注。同一个太阴乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["太阴临干上为暗中计划。太阴临日支为家中有隐私。", "太阴乘旺则其象增强，乘衰入墓则其象减弱。", "太阴被日辰克则其力被压制。"],
    "exceptions": ["太阴不可单独判断吉凶——需结合课体三传。", "太阴与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["太阴逢值旺之日月应象"],
    "application": ["太阴天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "太阴存在"],
    "exclusions": [],
    "appliesTo": ["天将", "太阴"],
    "timingHints": ["天将值日", "太阴值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "太阴", "ontology"]
  },
  {
    "id": "daliuren_tianjiang_天后_026",
    "module": "daliuren",
    "layer": "symbol_ontology",
    "name": "天将天后：主妻恩、泽惠、后福",
    "concepts": ["天将", "天后", "主妻恩、泽惠、后福"],
    "phases": ["general", "three_pass", "final"],
    "definition": "天将天后：天后临干上为妻子贤惠。天后临末传为最终有福。",
    "derivation": "《大全》十二天将赋详述天后之象。天后乘不同地支时表现有异——乘旺则吉显，乘衰则吉减。",
    "ontology": "天后不是独立的吉凶标签，而是事件的社会角色标注。同一个天后乘不同地支、临不同位置，表现完全不同。",
    "mechanism": ["天后临干上为妻子贤惠。天后临末传为最终有福。", "天后乘旺则其象增强，乘衰入墓则其象减弱。", "天后被日辰克则其力被压制。"],
    "exceptions": ["天后不可单独判断吉凶——需结合课体三传。", "天后与其他天将同现时可能有互动（如朱雀+白虎=口舌升级为官司）。"],
    "priority": ["先看天将所乘地支旺衰", "再看天将与日干生克", "最后看天将是否入墓受制"],
    "timing": ["天后逢值旺之日月应象"],
    "application": ["天后天将是六壬社会层解读的核心。"],
    "conditions": ["天将存在", "天后存在"],
    "exclusions": [],
    "appliesTo": ["天将", "天后"],
    "timingHints": ["天将值日", "天后值日"],
    "transformationConditions": ["天将被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "大六壬大全", "chapter": "十二天将" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }],
    "tags": ["daliuren", "tianjiang", "天后", "ontology"]
  },
  {
    "id": "liuyao_najia_gong_020",
    "module": "liuyao",
    "layer": "symbol_ontology",
    "name": "六爻纳甲与卦宫：符号系统的底层编码",
    "concepts": ["纳甲", "卦宫", "八宫", "京房", "世应定位"],
    "phases": ["general", "three_pass", "final"],
    "definition": "纳甲是六十四卦每爻配上天干地支的系统。卦宫是六十四卦归属的八宫分类（乾坎艮震巽离坤兑），每宫八卦各有定世应之位。纳甲决定了爻的五行，卦宫决定了卦的属性——二者是六爻符号系统的最底层编码。",
    "derivation": "京房八宫卦体系：以八纯卦为宫首，每宫七变卦，共六十四卦。《卜筮正宗》世应章：每宫八卦各有定世应之位。",
    "ontology": "纳甲和卦宫是六爻的DNA。纳甲给每爻一个地支五行作为本质，卦宫给整个卦一个五行属性作为背景。爻与宫的五行生克关系是判断吉凶的第一层底色。",
    "mechanism": ["八宫：乾宫（金）以乾为天为首卦、坎宫（水）以坎为水为首卦，每宫七变至归魂。", "世应：每卦世应二爻固定位置。世代表我方、应代表对方——这是卦宫确定的结构。", "纳甲：每爻配地支天干，决定爻的五行和与其他爻的冲合关系。", "卦宫五行与世爻五行的生克是全局吉凶的第一信号。"],
    "exceptions": ["纳甲的地支排列不是随机的，是京房按阴阳升降规律排定的。", "归魂卦和游魂卦的世应位置与常规不同，需特殊记忆。"],
    "priority": ["先定卦宫属性", "再看纳甲五行", "最后看爻与宫的生克"],
    "timing": ["卦宫五行当令之月卦力最强"],
    "application": ["纳甲卦宫是所有六爻判断的底层基础设施。"],
    "conditions": ["纳甲存在", "卦宫存在", "八宫存在"],
    "exclusions": [],
    "appliesTo": ["纳甲", "卦宫"],
    "timingHints": ["纳甲值日", "卦宫值日"],
    "transformationConditions": ["纳甲被合→转化"],
    "phasePolicy": "all",
    "sources": [{ "title": "卜筮正宗", "chapter": "八宫章" }, { "title": "增删卜易", "chapter": "卦宫" }, { "title": "京房易传", "chapter": "" }],
    "tags": ["liuyao", "najia", "gong", "ontology", "fundation"]
  },
  { "id": "liuyao_yongshen_choose_021", "module": "liuyao", "layer": "mechanism", "name": "用神多现与不现的取舍法则", "concepts": ["用神多现", "用神不现", "取舍", "两用", "伏神取用"], "phases": ["general", "three_pass", "final"], "definition": "用神多现（卦中六亲多处出现同一用神）时，按舍休囚取旺相、舍静爻取动爻、舍月破取不破、舍空亡取不空的原则择一为主用。用神不现时，按本宫首卦寻伏神为用。", "derivation": "《增删卜易》用神章：用神两现，择其旺者。《卜筮正宗》暗动章：伏神有用终须出现。", "ontology": "用神多现是冗余信号——多个爻指向同一事件的不同侧面。取舍不是随机的，是信息系统中的降噪过程。用神不现是信号缺失——伏神是隐藏信号，需要特殊解码手段。", "mechanism": ["多现取舍顺序：旺相优先于休囚、动爻优先于静爻、不破优先于月破、不空优先于旬空、持世优先于不持世。", "不现取伏神：去本宫首卦找该六亲为伏神，伏于本爻飞神之下。", "特殊情况：两用神皆旺——取临近世爻者为主。"], "exceptions": ["多现用神全部休囚——事有多个方向但无一可靠。", "伏神值月破则暗层信号也破碎。"], "priority": ["先用神是否出现", "多现则按取舍法则择一", "不现则寻伏神"], "timing": ["取定之用神值旺之期"], "application": ["用神取舍是六爻判断的第一步——取错则全盘皆错。"], "sources": [{ "title": "增删卜易", "chapter": "用神章" }, { "title": "卜筮正宗", "chapter": "暗动章" }], "tags": ["liuyao", "yongshen", "choose", "mechanism"] },
  { "id": "liuyao_hechong_liuhe_022", "module": "liuyao", "layer": "mechanism", "name": "六爻中的合与冲：关系建立与破坏的操作", "concepts": ["合", "冲", "六合", "三合", "六冲", "合处逢冲", "冲处逢合"], "phases": ["general", "three_pass", "final"], "definition": "合为绑定关系，冲为破坏关系。爻与日月或他爻相合则被绑定（力量被牵制），相冲则关系被打破。合处逢冲为先成后破，冲处逢合为先破后成。", "derivation": "《增删卜易》合冲章：合者成也、冲者散也。《卜筮正宗》：合处逢冲为成中有变，冲处逢合为散而复聚。", "ontology": "合冲是六爻的事件操作符——合是建立契约，冲是撕毁契约。但合不一定吉（忌神合用神是绑架），冲不一定凶（冲开忌神是解放）。", "mechanism": ["六合：地支六合（子丑合等）为绑定，双方互相牵制。", "三合：三合局为长期契约——申子辰合水等，力量远大于六合。", "六冲：六冲为关系断裂——子午冲等。", "合处逢冲：已建立的关系被打破——先成后败。", "冲处逢合：已断裂的关系被修复——先败后成。"], "exceptions": ["合而不化为有约无实——只是表面绑定。", "冲而不散为有冲力但关系仍存——如旺相被冲反而暗动。"], "priority": ["先看合冲落在哪个爻", "再看合冲对用神世应的利弊", "最后看应期"], "timing": ["合处逢冲之期为事变", "冲处逢合之期为事成"], "application": ["合冲是六爻动态判断的核心操作符。"], "sources": [{ "title": "增删卜易", "chapter": "合冲章" }, { "title": "卜筮正宗", "chapter": "合冲" }, { "title": "黄金策", "chapter": "" }], "tags": ["liuyao", "he", "chong", "mechanism"] },
  { "id": "liuyao_wangxiang_yao_023", "module": "liuyao", "layer": "judgement", "name": "爻的旺相休囚：六爻版的能量季节", "concepts": ["旺相休囚", "月建", "日辰", "爻旺", "爻衰", "四季旺衰"], "phases": ["general", "three_pass", "final"], "definition": "爻的旺衰看月建和日辰的双重判定。月建同五行者为旺、月建生者为相、生月建者为休、克月建者为囚、月建克者为死。日辰再叠加一层：日辰生扶可解月破之困，日辰克伐可增月旺之阻。", "derivation": "《增删卜易》月将章：月建为万卜之提纲。日辰为六爻之主宰。《卜筮正宗》：月建司月、日辰司日。", "ontology": "爻的旺衰不是日主的旺衰（八字概念），而是这个爻在当前时空的生命力。月建给爻一个月的身份（旺相休囚死），日辰给爻每天的实时状态调整。", "mechanism": ["月建同者为旺（力量最大）", "月建生者为相（力量次大）", "生月建者为休（力量减退）", "克月建者为囚（被压制）", "月建克者为死（力量最小）", "日辰生扶可救月破之爻", "日辰克伐可伤旺相之爻"], "exceptions": ["日月同克一爻为大凶——双重压制。", "日月同生一爻为大吉——双重加持。"], "priority": ["先看月建定爻的基本身份", "再看日辰做微调", "最后综合判断爻的实际旺衰"], "timing": ["爻当值日辰或月建之时力量最大"], "application": ["爻的旺衰是六爻所有判断的基础——断任何事先问此爻旺不旺。"], "sources": [{ "title": "增删卜易", "chapter": "月将章" }, { "title": "卜筮正宗", "chapter": "月建日辰" }, { "title": "黄金策", "chapter": "" }], "tags": ["liuyao", "wangxiang", "yao", "judgement", "core"] },
  { "id": "liuyao_fanyin_fuyin_024", "module": "liuyao", "layer": "mechanism", "name": "反吟与伏吟：六爻卦象的两种极端形态", "concepts": ["反吟", "伏吟", "卦变回头冲", "卦变相同"], "phases": ["general", "three_pass", "final"], "definition": "反吟为卦变回头冲——本卦与变卦六冲（如乾变坤），主事情反复无常先成后败。伏吟为卦变相同（如乾变乾），主事情原地打转拖延难进。", "derivation": "《增删卜易》反伏章：反吟者事多反复，伏吟者事多沉吟。", "ontology": "反吟伏吟是六爻的极端模式。反吟如坐过山车，伏吟如陷沼泽。两种模式都需要外部力量打破僵局——反吟等冲（合神），伏吟等冲（破静）。", "mechanism": ["反吟：本卦六冲变卦、回头全冲——出行反吟人去而复返、婚姻反吟婚成而将离。", "伏吟：卦变相同——出行伏吟原地不动、求财伏吟财在眼前拿不到。"], "exceptions": ["反吟不一定全凶——问行人反吟为归期将近。伏吟不一定全凶——问病伏吟为病情稳定不恶化。"], "priority": ["先看是否反吟伏吟", "再看反伏对用神的影响", "最后找打破反伏的冲合之日"], "timing": ["反吟逢合为稳定点", "伏吟逢冲为激活点"], "application": ["反吟伏吟是六爻极端卦象的专用判法。"], "sources": [{ "title": "增删卜易", "chapter": "反伏章" }, { "title": "卜筮正宗", "chapter": "" }], "tags": ["liuyao", "fanyin", "fuyin", "mechanism"] },
  { "id": "liuyao_yuejiang_richong_025", "module": "liuyao", "layer": "judgement", "name": "月建与日辰：六爻的双重时间权威", "concepts": ["月建", "日辰", "掌月", "司日", "月日同功", "月日异断"], "phases": ["general", "three_pass", "final"], "definition": "月建管一个月的大趋势，日辰管当天的微调。月建为提纲（定性），日辰为主宰（定量）。月建克用神为当月不利，日辰克用神为当天阻滞。", "derivation": "《增删卜易》：月建为万卜之提纲，日辰为六爻之主宰。月建司一月之权，日辰有一日之威。", "ontology": "月建和日辰是六爻的时间双塔。月建给爻一个月的身份牌（旺相休囚死），日辰给爻每天的实时通行证。两塔同时指向同一方向时力量翻倍，指向相反方向时互相抵消一部分。", "mechanism": ["月日同克：最大凶象。", "月日同生：最大吉象。", "月克日生：先凶后吉，当月不利但当天有好转。", "月生日克：先吉后凶，当月有利但当天有阻。"], "exceptions": ["月日之力不能相互抵消——月是月日是日，各自独立生效。"], "priority": ["先看月建给的月度身份", "再看日辰给的当日通行证", "综合给出当前时间下爻的实际战斗力"], "timing": ["月日同吉之日为最佳行动窗口"], "application": ["月建日辰是六爻时间维度的核心判断。"], "sources": [{ "title": "增删卜易", "chapter": "月将章" }, { "title": "卜筮正宗", "chapter": "月建日辰" }], "tags": ["liuyao", "yuejian", "richen", "judgement", "time"] },
  { "id": "liuyao_guahun_bianhua_026", "module": "liuyao", "layer": "mechanism", "name": "卦变与爻变：变卦如何修改原卦的判断", "concepts": ["变卦", "卦变", "之卦", "化卦", "本卦", "回头生克"], "phases": ["general", "three_pass", "final"], "definition": "变卦是本卦动爻所产生的新的卦象。变卦不是独立的新卦，而是本卦动爻的后续展开。本卦+变卦=完整的因果链。变卦对断事权重约占40%，本卦占60%。", "derivation": "《增删卜易》动变章：动为始变为终。本卦为现在，变卦为将来。《卜筮正宗》：变卦之吉凶看变回头对动爻的生克。", "ontology": "变卦是本卦的未来快照。同一个本卦可能变出完全不同的变卦——这就是为什么摇卦必须记录动爻（○×）。本卦是现状，动爻是开关，变卦是开关触发后的新画面。", "mechanism": ["卦变生本卦为吉——未来发展有利于当前状态。", "卦变克本卦为凶——未来发展会对当前造成伤害。", "动爻化回头生为爻力增强。", "动爻化回头克为爻力被反噬。", "爻变与卦变同时存在——先看爻变（微观）再看卦变（宏观）。"], "exceptions": ["静卦无变卦——只以本卦判断。", "变卦不必于用神——只看变卦对用神所在之爻的影响。"], "priority": ["先看动爻变出什么", "再看变卦整体的五行属性", "最后看变卦对本卦的生克"], "timing": ["变卦中地支值日为变象应验"], "application": ["变卦是六爻时间线的延长——本卦看现在，变卦看未来。"], "sources": [{ "title": "增删卜易", "chapter": "动变章" }, { "title": "卜筮正宗", "chapter": "卦变" }], "tags": ["liuyao", "guabian", "yaobian", "mechanism"] },
  { "id": "liuyao_shensha_liuyao_027", "module": "liuyao", "layer": "judgement", "name": "六爻神煞：取象辅助的不是主体", "concepts": ["神煞", "贵人", "驿马", "桃花", "羊刃", "华盖", "天喜"], "phases": ["general", "three_pass", "final"], "definition": "六爻神煞（贵人、驿马、桃花、羊刃、华盖、天喜等）只作取象辅助，绝不作吉凶主体。神煞的作用是给爻着色——贵人为贵气、驿马为动、桃花为情感、羊刃为锋利。", "derivation": "《增删卜易》：神煞之说，不可全信亦不可全弃。临用神为真，临忌神为假。《卜筮正宗》：神煞只可添象，不可作主。", "ontology": "神煞是调色板不是主画笔。用神旺相（主吉），再临贵人（增贵），吉上加吉。用神休囚（主凶），临贵人（有名无实），凶中带虚名。神煞不创造吉凶，只描述吉凶的质地。", "mechanism": ["贵人：临用神旺相为得贵助；临用神休囚为虚名贵人。", "驿马：临世爻为出行、迁动。临用神为事件进展加速。", "桃花：临妻财爻为感情机缘。临世爻为自己有魅力。", "天喜：临用神为喜事将近。"], "exceptions": ["神煞不可单独断事——没有一种神煞能推翻用神的吉凶判断。", "神煞重叠不一定吉——桃花+羊刃=桃花带刺。"], "priority": ["先断用神吉凶", "再用神煞取象着色", "不可颠倒顺序"], "timing": ["神煞值日应象"], "application": ["神煞是六爻的取象辅助层——锦上添花或雪上加霜，但不能雪中送炭或釜底抽薪。"], "sources": [{ "title": "增删卜易", "chapter": "神煞章" }, { "title": "卜筮正宗", "chapter": "神煞" }], "tags": ["liuyao", "shensha", "judgement", "auxiliary"] },
  { "id": "common_chonghe_六冲_032", "module": "common", "layer": "relation_ontology", "name": "六冲完整机制", "concepts": ["六冲", "冲", "合", "刑", "害"], "phases": ["general", "three_pass", "final"], "definition": "子午冲/卯酉冲/寅申冲/巳亥冲/辰戌冲/丑未冲。冲为破坏、为动、为散。冲在哪个宫哪个领域就会变动。冲不是全凶——忌神被冲为解围，用神被冲为损根。", "derivation": "《三命通会》和《渊海子平》地支关系章。", "ontology": "子午冲/卯酉冲/寅申冲/巳亥冲/辰戌冲/丑未冲。冲为破坏、为动、为散。冲在哪个宫哪个领域就会变动。冲不是全凶", "mechanism": ["子午冲为水火相战——北南温差对冲，主情绪/环境剧烈变动。", "卯酉冲为金木相争——东西日门对撞，主出行/婚变/开关。", "寅申冲为金木驿马对冲——主远行/职位变动/人生方向改变。", "巳亥冲为水火驿马对冲——主奔波/信息/人际关系剧变。", "辰戌冲为土土相激——主家宅/根基/事业平台震荡。", "丑未冲为土土相激——主田园/仓库/积蓄的变动。"], "exceptions": ["六冲不可机械套用——需结合位置和用神判断吉凶。"], "priority": ["先看六冲在哪组地支", "再看对用神/日主的影响", "最后结合旺衰判断实际效果"], "timing": ["六冲之地支值日应事"], "application": ["六冲是所有模块地支关系判断的基础。"], "sources": [{ "title": "三命通会", "chapter": "" }, { "title": "渊海子平", "chapter": "" }], "tags": ["common", "chonghe", "六冲", "relation"] },
  { "id": "common_chonghe_六合_033", "module": "common", "layer": "relation_ontology", "name": "六合完整机制", "concepts": ["六合", "冲", "合", "刑", "害"], "phases": ["general", "three_pass", "final"], "definition": "子丑合土/寅亥合木/卯戌合火/辰酉合金/巳申合水/午未合日月。合为绑定、为合作、为拖延。合在哪个领域哪个领域就有牵绊。", "derivation": "《三命通会》和《渊海子平》地支关系章。", "ontology": "子丑合土/寅亥合木/卯戌合火/辰酉合金/巳申合水/午未合日月。合为绑定、为合作、", "mechanism": ["子丑合土为水土交融——聪明人遇贵人，或被土克水智慧受限。", "寅亥合木为木得水润——机缘借势，如藤攀树。", "卯戌合火为木燃土——感情激烈但消耗大。", "辰酉合金为土生金——合作得利，强强联合。", "巳申合水为火金化水——矛盾双方被第三方调和。", "午未合日月为日月同辉——光明正大，但午未合化土也可能过于安定丧失进取。"], "exceptions": ["六合不可机械套用——需结合位置和用神判断吉凶。"], "priority": ["先看六合在哪组地支", "再看对用神/日主的影响", "最后结合旺衰判断实际效果"], "timing": ["六合之地支值日应事"], "application": ["六合是所有模块地支关系判断的基础。"], "sources": [{ "title": "三命通会", "chapter": "" }, { "title": "渊海子平", "chapter": "" }], "tags": ["common", "chonghe", "六合", "relation"] },
  { "id": "common_chonghe_三刑_034", "module": "common", "layer": "relation_ontology", "name": "三刑完整机制", "concepts": ["三刑", "冲", "合", "刑", "害"], "phases": ["general", "three_pass", "final"], "definition": "寅巳申三刑为无恩之刑——恩将仇报/契约纠纷。丑戌未三刑为恃势之刑——以势压人。子卯刑为无礼之刑——礼法失序。辰午酉亥自刑——自我折磨。", "derivation": "《三命通会》和《渊海子平》地支关系章。", "ontology": "寅巳申三刑为无恩之刑", "mechanism": ["无恩之刑：寅巳申三角循环相刑——合作中的背叛、委托中的辜负。", "恃势之刑：丑戌未三角——强势方以权压人导致的反弹。", "无礼之刑：子卯木水相交——亲密关系中的边界混乱。", "自刑：辰午酉亥自己刑自己——自我纠结、完美主义导致的内耗。"], "exceptions": ["三刑不可机械套用——需结合位置和用神判断吉凶。"], "priority": ["先看三刑在哪组地支", "再看对用神/日主的影响", "最后结合旺衰判断实际效果"], "timing": ["三刑之地支值日应事"], "application": ["三刑是所有模块地支关系判断的基础。"], "sources": [{ "title": "三命通会", "chapter": "" }, { "title": "渊海子平", "chapter": "" }], "tags": ["common", "chonghe", "三刑", "relation"] },
  { "id": "common_chonghe_六害_035", "module": "common", "layer": "relation_ontology", "name": "六害完整机制", "concepts": ["六害", "冲", "合", "刑", "害"], "phases": ["general", "three_pass", "final"], "definition": "子未害/丑午害/寅巳害/卯辰害/申亥害/酉戌害。害为暗伤——表面无冲突，暗中有损害。害比冲更隐蔽，比刑更阴险。", "derivation": "《三命通会》和《渊海子平》地支关系章。", "ontology": "子未害/丑午害/寅巳害/卯辰害/申亥害/酉戌害。害为暗伤", "mechanism": ["害的位置决定谁在暗中受损。", "害+合为表面合作暗中互害。", "害+冲为暗伤暴露后的公开冲突。"], "exceptions": ["六害不可机械套用——需结合位置和用神判断吉凶。"], "priority": ["先看六害在哪组地支", "再看对用神/日主的影响", "最后结合旺衰判断实际效果"], "timing": ["六害之地支值日应事"], "application": ["六害是所有模块地支关系判断的基础。"], "sources": [{ "title": "三命通会", "chapter": "" }, { "title": "渊海子平", "chapter": "" }], "tags": ["common", "chonghe", "六害", "relation"] },
  { "id": "ziping_dayun_qiyun_018", "module": "ziping", "layer": "mechanism", "name": "大运起法与起运时间", "concepts": ["大运", "起运", "顺排", "逆排", "起运年龄"], "phases": ["general", "three_pass", "final"], "definition": "大运从月柱顺排或逆排：阳年男/阴年女顺排（月柱下一个干支为大运第一步），阳年女/阴年男逆排（月柱上一个干支为大运第一步）。起运年龄按出生日距上一个或下一个节气天数计算，三天为一岁。", "derivation": "《子平真诠》论行运：阳年男阴年女顺行，阳年女阴年男逆行。《三命通会》：三天为一岁，一日为四月。", "ontology": "大运起法不是随机的——它基于性别和年干阴阳的组合，决定了人生十年一个阶段的切换方向。顺排和逆排在同一年柱的人身上会走出完全相反的人生轨迹。", "mechanism": ["阳年（甲丙戊庚壬）男顺排：月柱下一个干支为第一步大运。", "阴年（乙丁己辛癸）女顺排：同上。", "阳年女逆排：月柱上一个干支为第一步大运。", "阴年男逆排：同上。", "起运年龄=出生日到最近节气天数÷3。"], "exceptions": ["如果出生当天就是节气日，起运为0岁（出生即上运）。", "节气交节时刻精确到时辰——差一个时辰可能差一岁起运。"], "priority": ["先看年干阴阳和命主性别", "再定大运方向", "最后算起运年龄"], "timing": ["交节换运之年为人生重大转折"], "application": ["大运起法是八字时间轴的确定——错了则整个大运分析全错。"], "sources": [{ "title": "子平真诠", "chapter": "论行运" }, { "title": "三命通会", "chapter": "论大运" }, { "title": "渊海子平", "chapter": "" }], "tags": ["ziping", "dayun", "qiyun", "mechanism", "core"] },
  { "id": "ziping_cai_bi_jie_019", "module": "ziping", "layer": "mechanism", "name": "正偏财与比劫：资源获取与竞争消耗", "concepts": ["正财", "偏财", "比肩", "劫财", "财星", "比劫夺财"], "phases": ["general", "three_pass", "final"], "definition": "正财为稳定收入、计划性财富；偏财为意外之财、投资投机。比劫为同辈竞争——比肩为平级竞争者，劫财为直接抢夺者。财星见比劫为财被夺——赚钱能力在但钱留不住。", "derivation": "《子平真诠》论财：财为养命之源。正财宜藏，偏财宜露。《滴天髓》：何知其人富，财气通门户。", "ontology": "财与比劫的关系是八字中的「赚钱vs花钱」动力学。财是获取力，比劫是消耗力。一个人的财富水平=财星旺度÷比劫旺度。光有财旺不够——比劫一旺，财来也快走也快。", "mechanism": ["正财：工资薪金、稳定经营。正财格宜食神生财——才华换钱。", "偏财：投资、横财、做生意。偏财格宜见官杀护卫——有保护伞的钱才安全。", "比肩夺财：平级竞争导致利润摊薄——做生意遇到同类竞争者。", "劫财夺财：直接抢夺——合伙散伙、被人借钱不还。", "食伤生财为财的来源——食神生正财、伤官生偏财。"], "exceptions": ["财星被合——钱被绑定或与他人共财。", "财星入墓——财富被冻结（房产、定期存款）。"], "priority": ["先看财星是否旺相", "再看有无食伤生财（来源）", "最后看比劫是否夺财（损耗）"], "timing": ["财星旺相之月", "比劫被制之运"], "application": ["财与比劫是八字经济学的核心。"], "sources": [{ "title": "子平真诠", "chapter": "论财" }, { "title": "滴天髓", "chapter": "财富" }, { "title": "三命通会", "chapter": "" }], "tags": ["ziping", "cai", "bijie", "mechanism"] },
  { "id": "liuyao_yingqi_detail_021", "module": "liuyao", "layer": "timing", "name": "六爻应期四大类：值/冲/合/墓", "concepts": ["应期", "值日", "冲日", "合日", "墓日", "出空", "填实"], "phases": ["final", "follow_up"], "definition": "六爻应期取法共四大类：①值日值月（爻所临地支的当值日）；②冲日（冲爻之日——静则冲起、动则冲散）；③合日（合爻之日——爻被合住则待冲，爻被冲散则待合）；④墓日（爻入墓则待冲墓之日出墓）。还有旬空出空日和填实日。", "derivation": "《增删卜易》应期章：应期之法，不出冲合值墓四字。《卜筮正宗》应期总论：值则应速，冲则应迟，合则待冲，墓则待破。", "ontology": "应期不是单一时间点，而是事件被时间触发的概率密度最高的几个窗口。值日是最直接的触发，冲日是最暴力的触发，合日是最温和的绑定，墓日是最延迟的释放。", "mechanism": ["值日值月：用神为子则子日应事。最直接的应期触发。", "冲日：用神安静则冲为冲动（事起），用神动则冲为冲散（事止）。", "合日：用神被合则待冲开合之日——先绑定后松绑。", "墓日：用神入墓则冲墓之日出墓——先封存后开锁。", "旬空出空：旬首过后第十一天自动出旬。", "填实：旬空之字值日填实——空白被填上。"], "exceptions": ["动爻应期优先于静爻应期——动爻自带动意，应期更近。", "月建应期慢于日辰应期——月以月计，日以日计。"], "priority": ["先看用神当前状态（静/动/空/破/墓/合）", "再按状态选对应的应期取法", "最后列出最可能的应期时间窗口"], "timing": ["值日值月", "冲日", "合日冲开", "出空填实"], "application": ["应期是六爻断事的最后一步——前六步都做了，这一步才锁时间。"], "sources": [{ "title": "增删卜易", "chapter": "应期章" }, { "title": "卜筮正宗", "chapter": "应期总论" }, { "title": "黄金策", "chapter": "" }], "tags": ["liuyao", "yingqi", "timing", "detail"] },
  { "id": "liuyao_liuqin_shenshen_022", "module": "liuyao", "layer": "symbol_ontology", "name": "六亲生克全链：母-我-子三代能量流", "concepts": ["六亲", "父母", "兄弟", "子孙", "妻财", "官鬼", "生我", "我生", "克我", "我克"], "phases": ["general", "three_pass", "final"], "definition": "六亲的本质是能量的五等流向关系。生我者为父母（能量来源）、我生者为子孙（能量输出）、克我者为官鬼（能量约束）、我克者为妻财（能量控制）、同我者为兄弟（能量竞争）。每一亲在上游和下游都有对应的角色——我生者之子又生我克者之财，形成闭环。", "derivation": "京房《易传》以六亲配卦爻，建立了完整的能量流转模型。《卜筮正宗》六亲章详述了六亲之间的生克循环。", "ontology": "六亲不是人的标签，是能量在系统中的五种流向。父母→我→子孙是一条生链（时间向前），官鬼→我→妻财是一条克与被克链（权力与资源）。整个六爻系统是这五条链交织成的网。", "mechanism": ["父母生我：知识/长辈/房屋/文书→滋养我。", "我生子孙：才华/创造/子女/医药←我输出给他们。", "官鬼克我：职位/压力/疾病/灾祸→约束我。", "我克妻财：财富/资源/妻子←我掌控它们。", "同我兄弟：竞争/朋友/同辈——互相抢夺或互相扶持。"], "exceptions": ["六亲的角色随问事类型变化——问病时官鬼是病而不是官。", "六亲旺衰看月建和日辰——月旺则力量大，月囚则力量小。"], "priority": ["先定日主五行", "按生克关系定六亲角色", "再看六亲在卦中的旺衰和生克"], "timing": ["六亲值日值月之时其力量最大"], "application": ["六亲生克链是所有六爻断事的基础符号系统。"], "sources": [{ "title": "卜筮正宗", "chapter": "六亲章" }, { "title": "增删卜易", "chapter": "六亲" }, { "title": "京房易传", "chapter": "" }], "tags": ["liuyao", "liuqin", "shengke", "ontology", "core"] },
  { "id": "daliuren_bifa_xuan_027", "module": "daliuren", "layer": "judgement", "name": "毕法赋核心百法：实战判断的黄金法则", "concepts": ["毕法赋", "百法", "主客", "生克", "冲合", "空亡", "墓绝"], "phases": ["general", "three_pass", "final"], "definition": "《毕法赋》一百条六壬判断法则覆盖了主客生克、冲合墓绝、空亡、类神、三传、四课的所有实战组合。核心百法如「合中犯杀」「冲处逢生」「墓门开格」「绝处逢生」「干上神克支」「支上神克干」等。", "derivation": "《毕法赋》为宋代凌福之所撰，一百条法则是对六壬实战经验的诗化总结。每一条法则背后都有一个或多个经典课例。《大全》和《课经》反复引用毕法赋作为判断依据。", "ontology": "毕法赋一百条是六壬的「判断公式集」。不是学术讨论，是实战标准答案。每一条都是「当出现A和B同时成立时，结论是C」。断课者的任务就是把当前课式的条件与毕法赋中的公式一一匹配。", "mechanism": ["合中犯杀：三传或四课合局中包含克干/克用神之字——表面吉暗中凶。", "冲处逢生：冲位见生扶之字——冲而不散反而越冲越旺。", "墓门开格：用神入墓但见冲墓之字——封闭即将解开。", "绝处逢生：用神绝地但见生扶——起死回生的吉象。", "干上神克支：我对对方/环境有主导权。", "支上神克干：对方/环境对我有压制力。"], "exceptions": ["毕法赋的一百法不可单独使用——必须结合课体和类神。", "同一课式可能同时触发多条毕法赋——需看哪条权重最大。"], "priority": ["先定课体和类神", "再用毕法赋条件筛选匹配的法则", "最后综合多条法则的判断"], "timing": ["毕法赋法则中涉及的地支值日应验"], "application": ["毕法赋是六壬从理论到实战的桥梁。"], "sources": [{ "title": "毕法赋", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }, { "title": "课经", "chapter": "" }], "tags": ["daliuren", "bifa", "judgement", "core"] },
  { "id": "daliuren_yingqi_daliuren_028", "module": "daliuren", "layer": "timing", "name": "六壬应期：课传与时间的对接", "concepts": ["应期", "发用", "值日", "出空", "冲墓", "合局", "三传应期"], "phases": ["final", "follow_up"], "definition": "六壬应期取法：①初传所临地支值日为近应期（事发之时）；②末传所临地支值日为远应期（终局之时）；③类神临值日为事件核心触发；④空亡出空/填实之日；⑤入墓逢冲墓之日；⑥三合局缺一字逢值日合局之日（合局补齐之时）。", "derivation": "《大全》应期章：初传发用为近应，末传归计为远应。《毕法赋》百法中多条涉及时机判断。《课经》：类神值日为的应之期。", "ontology": "六壬应期是事件与时间的「接口」。初传是立即触发（近则应日远则应月），末传是最终结局（远则数年后），类神是核心事件的精准时间点。三者不一定重合——事件可能分阶段爆发。", "mechanism": ["初传应近：初传地支值日/值月为事发之期——快则当天慢则当月。", "末传应远：末传地支值日/值月为终局——可能数月甚至数年。", "类神值日：类神所临地支值日为核心事件——精准到日的应期。", "空亡出空：类神或初传旬空，待出旬之日。", "入墓冲墓：类神入墓，待冲墓之日——封存后的开锁。", "三合局补齐：类神参与的三合局缺一字，待该字值日。"], "exceptions": ["初传和末传的应期方向不同——初传快末传慢。", "类神应期优先于三传应期——类神比三传更精准。"], "priority": ["先定初传（近事）末传（远事）", "再找类神的精准应期", "最后结合旬空墓绝调整"], "timing": ["初传值日", "末传值日", "类神值日", "出空/冲墓之日"], "application": ["六壬应期需要综合多个信号——单一信号不可作为唯一依据。"], "sources": [{ "title": "大六壬大全", "chapter": "应期" }, { "title": "课经", "chapter": "" }, { "title": "毕法赋", "chapter": "" }], "tags": ["daliuren", "yingqi", "timing", "core"] },
  { "id": "common_shensha_天乙贵人_032", "module": "common", "layer": "symbol_ontology", "name": "神煞：天乙贵人", "concepts": ["神煞", "天乙贵人"], "phases": ["general", "three_pass", "final"], "definition": "甲戊庚牛羊(丑未)/乙己鼠猴(子申)/丙丁猪鸡(亥酉)/壬癸蛇兔(巳卯)/六辛逢马虎(午寅)。贵人为百神之首，临之增贵解厄。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "天乙贵人是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["贵人分昼夜——卯至申为昼贵、酉至寅为夜贵。", "贵人不临辰戌——天罗地网之地不居贵人。", "贵人临用神则事有贵人相助，临忌神则助纣为虐。"], "exceptions": ["天乙贵人不可单独断事——必须在用神/格局确定后才取象。", "天乙贵人重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["天乙贵人值临之日月应象"], "application": ["天乙贵人是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "天乙贵人", "auxiliary"] },
  { "id": "common_shensha_文昌/学堂_033", "module": "common", "layer": "symbol_ontology", "name": "神煞：文昌/学堂", "concepts": ["神煞", "文昌/学堂"], "phases": ["general", "three_pass", "final"], "definition": "甲乙巳午报君知/丙戊申宫丁己鸡/庚猪辛鼠壬逢虎/癸人见卯入云梯。文昌主学业文途，学堂主专业技能。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "文昌/学堂是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["文昌临印星则学历高，临财星则因技得财。", "文昌被冲则学业中断，文昌入墓则才华被封。"], "exceptions": ["文昌/学堂不可单独断事——必须在用神/格局确定后才取象。", "文昌/学堂重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["文昌/学堂值临之日月应象"], "application": ["文昌/学堂是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "文昌/学堂", "auxiliary"] },
  { "id": "common_shensha_驿马_034", "module": "common", "layer": "symbol_ontology", "name": "神煞：驿马", "concepts": ["神煞", "驿马"], "phases": ["general", "three_pass", "final"], "definition": "寅午戌马在申/申子辰马在寅/巳酉丑马在亥/亥卯未马在巳。驿马主动——出行、搬迁、职位变动。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "驿马是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["驿马临世爻或初传则出行/变动在即。", "驿马被合则动而不动——想走走不了。", "驿马逢冲则加速——已经很快了还更快。"], "exceptions": ["驿马不可单独断事——必须在用神/格局确定后才取象。", "驿马重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["驿马值临之日月应象"], "application": ["驿马是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "驿马", "auxiliary"] },
  { "id": "common_shensha_桃花/咸池_035", "module": "common", "layer": "symbol_ontology", "name": "神煞：桃花/咸池", "concepts": ["神煞", "桃花/咸池"], "phases": ["general", "three_pass", "final"], "definition": "寅午戌卯/申子辰酉/巳酉丑午/亥卯未子。桃花主情感、人缘、魅力——不是凶星。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "桃花/咸池是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["桃花临妻财爻为感情正缘。", "桃花临官鬼爻为职场桃花——办公室恋情。", "桃花+羊刃为桃花带刺——感情伤人。"], "exceptions": ["桃花/咸池不可单独断事——必须在用神/格局确定后才取象。", "桃花/咸池重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["桃花/咸池值临之日月应象"], "application": ["桃花/咸池是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "桃花/咸池", "auxiliary"] },
  { "id": "common_shensha_羊刃/阳刃_036", "module": "common", "layer": "symbol_ontology", "name": "神煞：羊刃/阳刃", "concepts": ["神煞", "羊刃/阳刃"], "phases": ["general", "three_pass", "final"], "definition": "甲刃在卯/乙刃在寅/丙戊刃在午/丁己刃在巳/庚刃在酉/辛刃在申/壬刃在子/癸刃在亥。阳刃为锋利、冲动、极端。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "羊刃/阳刃是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["羊刃临身则性格刚烈脾气大。", "羊刃被制（官杀）则化为执行力。", "羊刃无制则冲动惹祸——伤人或自伤。"], "exceptions": ["羊刃/阳刃不可单独断事——必须在用神/格局确定后才取象。", "羊刃/阳刃重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["羊刃/阳刃值临之日月应象"], "application": ["羊刃/阳刃是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "羊刃/阳刃", "auxiliary"] },
  { "id": "common_shensha_天罗地网_037", "module": "common", "layer": "symbol_ontology", "name": "神煞：天罗地网", "concepts": ["神煞", "天罗地网"], "phases": ["general", "three_pass", "final"], "definition": "辰为天罗/戌为地网。命带辰戌或大运逢辰戌为落网——进退两难。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "天罗地网是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["天罗地网临用神则事体受困——需冲辰冲戌之日解脱。", "天罗地网+旬空则网有洞——有机可乘。"], "exceptions": ["天罗地网不可单独断事——必须在用神/格局确定后才取象。", "天罗地网重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["天罗地网值临之日月应象"], "application": ["天罗地网是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "天罗地网", "auxiliary"] },
  { "id": "common_shensha_空亡/四大空_038", "module": "common", "layer": "symbol_ontology", "name": "神煞：空亡/四大空亡", "concepts": ["神煞", "空亡/四大空亡"], "phases": ["general", "three_pass", "final"], "definition": "旬空之外还有截路空亡/四大空亡等。四大空亡为无水/无火/无木/无金——某种五行在全局中完全缺失。", "derivation": "《三命通会》神煞章和《渊海子平》神煞篇建立了一套完整的星神系统。", "ontology": "空亡/四大空亡是术数中的星神坐标——不是主吉凶的判断者，而是给主判断着色/增色/添象的辅助层。", "mechanism": ["五行完全缺失的空亡比旬空更严重——是该行功能在系统中根本不存在。", "四大空亡需大运补缺——仅靠流年不够。"], "exceptions": ["空亡/四大空亡不可单独断事——必须在用神/格局确定后才取象。", "空亡/四大空亡重叠其他神煞时需综合取象而非简单叠加。"], "priority": ["先用神断吉凶", "再以神煞取象", "不可颠倒"], "timing": ["空亡/四大空亡值临之日月应象"], "application": ["空亡/四大空亡是所有模块共用的星神层。"], "sources": [{ "title": "三命通会", "chapter": "神煞" }, { "title": "渊海子平", "chapter": "神煞" }], "tags": ["common", "shensha", "空亡/四大空亡", "auxiliary"] },
  { "id": "ziping_zuhe_官杀混杂_018", "module": "ziping", "layer": "judgement", "name": "十神组合：官杀混杂", "concepts": ["十神组合", "官杀混杂"], "phases": ["general", "three_pass", "final"], "definition": "正官与七杀同柱或并透——行事多端方向摇摆。需去官留杀或去杀留官以清格局。", "derivation": "《子平真诠》和《三命通会》格局篇详述了十神之间的各种组合及其吉凶。", "ontology": "官杀混杂是八字中多个十神形成的化学反应——不是单独十神的简单相加，而是产生了新的整体效应。就像H₂+O₂不是氢气加氧气，是水。", "mechanism": ["去官留杀：合走正官留下七杀——走竞争路线（武职/企业）。", "去杀留官：合走七杀留下正官——走规则路线（文职/体制）。", "无法去留则为真混杂：终身方向不清有成就但天花板低。"], "exceptions": ["官杀混杂被合化——混杂自动解除。", "从格不忌混杂——从杀格取七杀为主。"], "priority": ["先看官杀混杂是否有成立条件", "再看组合对日主的影响", "最后看大运是否破坏该组合"], "timing": ["组合成立之大运为最吉", "组合被破之运为转折"], "application": ["官杀混杂是子平格局分析的常见组合模式。"], "sources": [{ "title": "子平真诠", "chapter": "论用神" }, { "title": "三命通会", "chapter": "" }, { "title": "滴天髓", "chapter": "" }], "tags": ["ziping", "zuhe", "官杀混杂", "judgement"] },
  { "id": "ziping_zuhe_财官双美_019", "module": "ziping", "layer": "judgement", "name": "十神组合：财官双美", "concepts": ["十神组合", "财官双美"], "phases": ["general", "three_pass", "final"], "definition": "财星旺生官星——以财求贵的经典吉格。财为官之源，财旺官自然得生。", "derivation": "《子平真诠》和《三命通会》格局篇详述了十神之间的各种组合及其吉凶。", "ontology": "财官双美是八字中多个十神形成的化学反应——不是单独十神的简单相加，而是产生了新的整体效应。就像H₂+O₂不是氢气加氧气，是水。", "mechanism": ["财生官为正财→正官：以稳定经营换取社会地位。", "财生杀为偏财→七杀：以投机冒险博取权柄。", "财官间有印星通关则财→官→印→身——最顺畅的富贵路线。"], "exceptions": ["财官旺而日主弱则为富屋贫人——空有富贵架却没有承载力。"], "priority": ["先看财官双美是否有成立条件", "再看组合对日主的影响", "最后看大运是否破坏该组合"], "timing": ["组合成立之大运为最吉", "组合被破之运为转折"], "application": ["财官双美是子平格局分析的常见组合模式。"], "sources": [{ "title": "子平真诠", "chapter": "论用神" }, { "title": "三命通会", "chapter": "" }, { "title": "滴天髓", "chapter": "" }], "tags": ["ziping", "zuhe", "财官双美", "judgement"] },
  { "id": "ziping_zuhe_食伤生财_020", "module": "ziping", "layer": "judgement", "name": "十神组合：食伤生财", "concepts": ["十神组合", "食伤生财"], "phases": ["general", "three_pass", "final"], "definition": "食神或伤官生财星——才华变现的标准路径。食神生正财为稳定创作，伤官生偏财为创意暴富。", "derivation": "《子平真诠》和《三命通会》格局篇详述了十神之间的各种组合及其吉凶。", "ontology": "食伤生财是八字中多个十神形成的化学反应——不是单独十神的简单相加，而是产生了新的整体效应。就像H₂+O₂不是氢气加氧气，是水。", "mechanism": ["食神生财：手艺人/作家/设计师→才华换稳定收入。", "伤官生财：艺术家/发明家/创业家→创意换爆发财富。", "食伤过旺泄身则为才华消耗自己——产出高但自己越来越虚。"], "exceptions": ["食伤生财被比劫夺——赚到的钱被合伙人/朋友拿走。"], "priority": ["先看食伤生财是否有成立条件", "再看组合对日主的影响", "最后看大运是否破坏该组合"], "timing": ["组合成立之大运为最吉", "组合被破之运为转折"], "application": ["食伤生财是子平格局分析的常见组合模式。"], "sources": [{ "title": "子平真诠", "chapter": "论用神" }, { "title": "三命通会", "chapter": "" }, { "title": "滴天髓", "chapter": "" }], "tags": ["ziping", "zuhe", "食伤生财", "judgement"] },
  { "id": "ziping_zuhe_杀印相生_021", "module": "ziping", "layer": "judgement", "name": "十神组合：杀印相生", "concepts": ["十神组合", "杀印相生"], "phases": ["general", "three_pass", "final"], "definition": "七杀攻身，印星化杀生身——压力转化为智慧和地位的顶级吉格。七杀之力被印星转化为读书/考证/科研的动力。", "derivation": "《子平真诠》和《三命通会》格局篇详述了十神之间的各种组合及其吉凶。", "ontology": "杀印相生是八字中多个十神形成的化学反应——不是单独十神的简单相加，而是产生了新的整体效应。就像H₂+O₂不是氢气加氧气，是水。", "mechanism": ["杀印相生为学者型权力——以知识和智慧获得尊重和地位。", "杀印+食神为三奇贵人——学者中最能打的、武将中最有文化的。"], "exceptions": ["杀印相生忌财星——财破印则杀失去化路，直接攻身。"], "priority": ["先看杀印相生是否有成立条件", "再看组合对日主的影响", "最后看大运是否破坏该组合"], "timing": ["组合成立之大运为最吉", "组合被破之运为转折"], "application": ["杀印相生是子平格局分析的常见组合模式。"], "sources": [{ "title": "子平真诠", "chapter": "论用神" }, { "title": "三命通会", "chapter": "" }, { "title": "滴天髓", "chapter": "" }], "tags": ["ziping", "zuhe", "杀印相生", "judgement"] },
  { "id": "liuyao_guaxiang_bada_021", "module": "liuyao", "layer": "symbol_ontology", "name": "八卦大象：八种宇宙模式的符号", "concepts": ["八卦", "乾", "坤", "震", "巽", "坎", "离", "艮", "兑", "天地", "山泽", "雷风", "水火"], "phases": ["general", "three_pass", "final"], "definition": "八卦大象：乾为天（刚健）、坤为地（柔顺）、震为雷（震动）、巽为风（入）、坎为水（陷）、离为火（丽）、艮为山（止）、兑为泽（悦）。六十四卦是八卦两两重叠的产物——上卦为外环境，下卦为内状态。", "derivation": "《周易》说卦传：乾健也坤顺也震动也巽入也坎陷也离丽也艮止也兑悦也。京房八宫卦在此基础上构建了六十四卦的宫位体系。", "ontology": "八卦不是八个简单的符号，而是八种宇宙运行的基本模式。乾是输出/给予、坤是接收/包容、震是启动/震荡、巽是渗透/适应、坎是挑战/深沉、离是照亮/依附、艮是停止/积累、兑是交流/喜悦。每一卦都是这八个基本动词的组合。", "mechanism": ["乾为天：创造/领导/父亲/头部——纯阳之卦。", "坤为地：包容/执行/母亲/腹部——纯阴之卦。", "震为雷：启动/震荡/长男/足——行动的卦。", "巽为风：渗透/传播/长女/股——信息的卦。", "坎为水：挑战/智慧/中男/耳——深度的卦。", "离为火：照亮/依附/中女/目——文明的卦。", "艮为山：停止/积累/少男/手——储蓄的卦。", "兑为泽：交流/喜悦/少女/口——沟通的卦。"], "exceptions": ["八卦大象只在取象层面使用——不替代五行生克。", "久病逢坎（陷）则凶——本身已弱再陷则危。"], "priority": ["先看内卦（下卦）为自身状态", "再看外卦（上卦）为外部环境", "内外卦的生克为吉凶第一信号"], "timing": ["当令之卦（旺月）对应的事件易发生在该季节"], "application": ["八卦大象是所有六十四卦判断的底层文化编码。"], "sources": [{ "title": "周易", "chapter": "说卦传" }, { "title": "京房易传", "chapter": "" }, { "title": "梅花易数", "chapter": "" }], "tags": ["liuyao", "guaxiang", "bagua", "ontology", "core"] },
  { "id": "daliuren_fenyie_027", "module": "daliuren", "layer": "symbol_ontology", "name": "十二分野：天人对应的空间坐标", "concepts": ["分野", "十二州", "地理", "方位", "辰次"], "phases": ["general", "three_pass", "final"], "definition": "十二分野将十二地支对应中国古十二州：子齐青州/丑吴越扬州/寅燕幽州/卯宋豫州/辰郑兖州/巳楚荆州/午周三河/未秦雍州/申晋益州/酉赵冀州/戌鲁徐州/亥卫并州。占风水/出行/战争时用分野定位空间。", "derivation": "《大六壬大全》分野章：以十二支配十二州，天有十二次地有十二野。星宿分野源自古代天文学——将天空十二星次对应地面十二州。", "ontology": "分野是六壬的空间坐标系。一般人问事不用分野——问出行/移居/战争/投资地域时才激活。分野让六壬从时间推断扩展到空间推断。", "mechanism": ["占出行看天盘类神所临地支的分野——类神落哪个分野人就往哪个方向走。", "占战争看日干所临分野为已方、日支所临为敌方。", "分野+天将组合可进一步细化——贵人落某分野为贵人在某地。"], "exceptions": ["分野非古制不用古地名——现代使用需将古州名映射到现代省份。", "分野只在问空间问题时才使用——日常问事不用。"], "priority": ["先看是否需要空间判断", "再看类神/干支所临分野", "最后将分野映射到现代地理"], "timing": ["类神临某分野值日——该方向的消息抵达"], "application": ["分野是六壬的空间维度——将天人合一的框架延伸到地理层面。"], "sources": [{ "title": "大六壬大全", "chapter": "分野" }, { "title": "课经", "chapter": "" }], "tags": ["daliuren", "fenyie", "ontology", "advanced"] },
  { "id": "daliuren_shensha_daliuren_028", "module": "daliuren", "layer": "mechanism", "name": "六壬神煞：从岁煞到课传的取象网", "concepts": ["神煞", "岁煞", "季煞", "月煞", "干煞", "支煞"], "phases": ["general", "three_pass", "final"], "definition": "六壬神煞分五个来源：岁煞（从年支起——如岁破/岁德）、季煞（从四季起——如天喜/红鸾）、月煞（从月建起——如月厌/月德）、干煞（从日干起——如日德/干禄）、支煞（从日支起——如驿马/华盖）。神煞叠加在四课三传上取象。", "derivation": "《大全》神煞章收集了完整的神煞起法和用法。《毕法赋》大量使用神煞在法则中——如天喜临传婚期将近、血支血忌临白虎为手术信号。", "ontology": "六壬神煞体系是四课三传之上的附加图层。就像在地图上叠加气象图、交通图、卫星图——每层神煞给四课三传增加一个维度。但多不等于好——太多神煞会让细节淹没重点。", "mechanism": ["岁煞：岁破（冲太岁）、岁德（年干之德）——管一年之势。", "季煞：天喜（四季之合）、红鸾——管三个月之势。", "月煞：月厌、月德——管当月之势。", "干煞：日干之禄、日干之德——管当日个人之势。", "支煞：驿马（三合生位之冲）、华盖、桃花——管具体人事之象。"], "exceptions": ["神煞重叠过多时取最核心的几个——不要全取。", "神煞相冲时（如天喜临官但驿马亦动）为好事多磨——喜中有动。"], "priority": ["先看四课三传", "再看相关神煞是否落在关键节点（初传/用神/类神）", "最后取2-3个最相关神煞添象"], "timing": ["神煞值日应象", "神煞被冲则其象被打破"], "application": ["六壬神煞体系是断课的取象增强层。"], "sources": [{ "title": "大六壬大全", "chapter": "神煞" }, { "title": "毕法赋", "chapter": "" }, { "title": "课经", "chapter": "" }], "tags": ["daliuren", "shensha", "mechanism", "auxiliary"] },
  { "id": "liuyao_yunshi_panduan_031", "module": "liuyao", "layer": "judgement", "name": "运势分期：六爻对人生不同阶段的时间划分", "concepts": ["运势", "分期", "近期", "中期", "远期", "应期阶段"], "phases": ["general", "three_pass", "final"], "definition": "六爻对运势的划分不是笼统的吉凶，而是分为近期（日/周）、中期（月/季）、远期（年及以上）三个时间层。初传+日辰看近期，月建+卦宫看中期，变卦+太岁看远期。三个时间层的运势可能完全不同甚至矛盾——近期凶中期吉远期凶……", "derivation": "《卜筮正宗》应期章：近看日辰远看太岁。初传为现在，中传为不久，末传为将来。《增删卜易》多处实例展示了近期与远期运势的矛盾统一。", "ontology": "运势分期不是线性的，而是分层的。近期是日辰给的当天能量，中期是月建给的月度趋势，远期是变卦给的长远画面。三层的判断结论可能互相冲突——这才是人生常态（短期困难但中期好转最终又回落的过山车）。", "mechanism": ["近期（日/周）：看日辰与初传的生克——最直接的当前状态。", "中期（月/季）：看月建与卦宫的旺衰——月度趋势方向。", "远期（年及以上）：看变卦与本卦的生克——长远发展的底色。", "三层同吉：最佳状态——近中远都在顺境。", "近凶中吉远吉：先苦后甜——坚持就能扭转。"], "exceptions": ["三层运势不可用其中一层替代其他层。", "问事类型决定哪层运势的权重更大——问当日事看近期，问投资看远期。"], "priority": ["先分近中远三个时间层", "再看每个时间层各自的用神状态", "最后综合三层给出完整的运势曲线"], "timing": ["各层应期独立取——近期看值日，中期看值月，远期看变卦应期"], "application": ["运势分期是六爻时间分析的框架——避免把算命变成单点预测。"], "sources": [{ "title": "增删卜易", "chapter": "应期章" }, { "title": "卜筮正宗", "chapter": "应期" }, { "title": "黄金策", "chapter": "" }], "tags": ["liuyao", "yunshi", "timing", "judgement"] },
  { "id": "liuyao_riyue_hecan_031", "module": "liuyao", "layer": "mechanism", "name": "日月合参：月建日辰的共同判决", "concepts": ["日月合参", "同功", "同吉", "同凶", "日月互救"], "phases": ["general", "three_pass", "final"], "definition": "月建和日辰不是两个独立法官，而是共同审判庭。月建给爻一个月的定性（身份牌），日辰给爻当天的定量（通行证）。两官合参有六种结果：同吉（最吉）、同凶（最凶）、月吉日凶（先吉后凶当日有阻）、月凶日吉（先凶后吉当日好转）、月日互救（一凶一吉互相部分抵消）、月日同空（爻失去时间参照）。", "derivation": "《增删卜易》月日合参：月建为提纲日辰为主宰，两官同功，互有损益。日辰生扶可解月破——此为日救月。月建当令可解日冲——此为月救日。", "ontology": "月日合参是六爻的时间双重判决系统。月建是陪审团（给出月度大方向的投票），日辰是主审法官（给出当天的最终裁定）。两者意见一致时判决最有力，意见相左时需权衡谁的权重在当前事类中更大。", "mechanism": ["同吉：月日同生用神——最佳行动窗口。", "同凶：月日同克用神——最差行动窗口。", "月吉日凶：月度有利但当天有阻——等明天。", "月凶日吉：月度不利但当天有转机——今天可行动但不要拖到明天。", "月日互救：一凶一吉——部分有效但不如全吉。", "月日同空：用神失去时间参照——等出月或过日。"], "exceptions": ["月日之力不能完全互相抵消——1+(-1)≠0，而是各自独立生效。", "问长期事时月建权重>日辰，问短期事时日辰权重>月建。"], "priority": ["先看月建给爻的月度身份", "再看日辰给爻的当日通行", "看两审结果是否一致", "若不一致看谁权重更大"], "timing": ["月日同吉之日", "月救日或日救月之时"], "application": ["月日合参是六爻时间维度的核心判断——单独看月或看日都是不完整的。"], "sources": [{ "title": "增删卜易", "chapter": "月日合参" }, { "title": "卜筮正宗", "chapter": "月建日辰" }], "tags": ["liuyao", "yuejian", "richen", "hecan", "mechanism", "core"] },
  { "id": "common_wuxing_chain_032", "module": "common", "layer": "relation_ontology", "name": "五行生克泄耗助：完整的能量五向流", "concepts": ["五行", "生", "克", "泄", "耗", "助", "五向流"], "phases": ["general", "three_pass", "final"], "definition": "五行之间不是简单的生克二元关系，而是五向流：生（能量流入对方）、克（能量压制对方）、泄（能量被对方吸走）、耗（能量为获取对方而消耗）、助（能量与对方共振）。同一局中同时存在这五种流向。", "derivation": "《三命通会》和《滴天髓》对五行的讨论远超简单的生克——五行之气在流转中发生损耗、转化、共振，不是简单的加减法。", "ontology": "五向流是五行关系的全貌。生是给，克是压，泄是被吸，耗是取，助是同频。一个八字中甲木同时被水生（得生）、被金克（被压）、生火（被泄）、克土（在耗）、见乙木（得助）。五种力同时作用在所有五行上。", "mechanism": ["生：母生子——能量从高往低自然流动。", "克：官管民——能量从高往低强行压制。", "泄：子泄母——能量被下游行抽走，自身变弱。", "耗：民耗官——能量为管控下游而消耗，自身也变弱。", "助：兄弟共振——能量与同类共鸣，可能增强也可能争夺。"], "exceptions": ["生的方向不等于好的方向——生忌神为助纣为虐。", "克的力度不等于坏的程度——克用神为破，克忌神为救。"], "priority": ["先画五行流向图", "再看每一向的利弊", "最后综合五向的评价"], "timing": ["五向平衡之运为最佳"], "application": ["五向流是所有五行分析的基础粒度。"], "sources": [{ "title": "滴天髓", "chapter": "五行总论" }, { "title": "三命通会", "chapter": "" }], "tags": ["common", "wuxing", "shengke", "core"] },
  { "id": "ziping_minggong_taiyuan_018", "module": "ziping", "layer": "mechanism", "name": "命宫与胎元：八字的三维延伸", "concepts": ["命宫", "胎元", "身宫", "三维", "先天"], "phases": ["general", "three_pass", "final"], "definition": "命宫以生月生时推（正月子时命宫在寅、逆推至生月生时），代表命主的精神追求和人生舞台。胎元以生月干支推（生月干进一、支进三），代表先天禀赋和胎教影响。命宫看志向有多大，胎元看天赋有多深。", "derivation": "《三命通会》论命宫胎元：命宫者，精神之归宿也。胎元者，先天之基础也。《渊海子平》将命宫纳入十二宫体系——命宫为中枢。", "ontology": "命宫和胎元是四柱八字之外的第三、第四维度。四柱看实际发生了什么，命宫看人想要什么（志向），胎元看人自带什么（天赋）。两者的五行参与全局生克——命宫干支可与四柱合化，胎元五行可补四柱缺失。", "mechanism": ["命宫推法：正月子时命宫在寅，二月丑时在卯……逆推至生月生时。", "胎元推法：生月天干进一、地支进三。如甲子月→乙卯为胎元。", "命宫看精神归宿：命宫五行旺则志向明确能实现，衰则空有志无力。", "胎元看先天禀赋：胎元五行旺则该行天赋突出。"], "exceptions": ["命宫和胎元不参与大运起法——只参与五行生克。", "命宫胎元被合则其影响力被绑定——志向着落在具体事物上。"], "priority": ["先排四柱", "再推命宫胎元", "将命宫胎元纳入全局五行分析"], "timing": ["命宫胎元值大运之期为志向/天赋被激活之时"], "application": ["命宫胎元是八字三式（四柱+命宫+胎元）的扩展维度。"], "sources": [{ "title": "三命通会", "chapter": "论命宫胎元" }, { "title": "渊海子平", "chapter": "十二宫" }, { "title": "星平会海", "chapter": "" }], "tags": ["ziping", "minggong", "taiyuan", "mechanism"] },
  { "id": "ziping_dayun_shiying_019", "module": "ziping", "layer": "timing", "name": "大运应事：流年在大运中的角色分工", "concepts": ["大运", "流年", "应事", "天干五年", "地支五年", "运年配合"], "phases": ["final", "follow_up"], "definition": "大运管十年之大方向，流年管当年之具体事件。大运为体（这十年的主题）、流年为用（今年的具体内容）。大运地支管后五年内在变化，天干管前五年外在变化。流年与大运的生克合冲决定了当年的应事类型。", "derivation": "《子平真诠》论行运：运管十年，岁管一年。运好岁坏则事缓，运坏岁好则暂缓。《滴天髓》：大运重地支，流年重天干。", "ontology": "大运和流年不是平行的，是有主次分工的。大运是这十年的剧本（体裁），流年是今年的章节（情节）。在喜剧剧本里（吉运），悲伤的章节（凶年）只是暂时的挫折；在悲剧剧本里（凶运），欢乐的章节（吉年）只是短暂的回光。", "mechanism": ["运吉年吉：最佳行动窗口——十年都顺着走，今年更顺。", "运吉年凶：今年暂时受阻——不要因今年不顺就否定整个十年的方向。", "运凶年吉：今年短暂回暖——不要错以为厄运已过。", "运凶年凶：最差组合——今年是十年中最难的一年。", "运年天干合：运势被绑定——外在变化被抑制。", "运年地支冲：运势被打破——内在变化剧烈——为换运之信号。"], "exceptions": ["运年分析不可只看干支生克——需考虑合化条件（满足则运年之字改头换面）。", "换运前后两年为过渡期——运年关系模糊——以流年为主。"], "priority": ["先看当前大运是吉是凶", "再看今年流年与大运生克", "最后综合运年关系给出行事建议"], "timing": ["运年皆吉之年", "换运之年（最动荡）"], "application": ["大运应事分析是八字时间维度的核心——把命运从静态标签变成动态叙事。"], "sources": [{ "title": "子平真诠", "chapter": "论行运" }, { "title": "滴天髓", "chapter": "运程" }, { "title": "三命通会", "chapter": "" }], "tags": ["ziping", "dayun", "liunian", "timing", "core"] },
  { "id": "liuyao_liushisi_xiang_021", "module": "liuyao", "layer": "symbol_ontology", "name": "六十四卦大象：八宫卦变的全景图", "concepts": ["六十四卦", "八宫", "一世", "二世", "三世", "四世", "五世", "游魂", "归魂"], "phases": ["general", "three_pass", "final"], "definition": "六十四卦按八宫分为乾坎艮震巽离坤兑八宫，每宫八卦。一世卦（初爻变）为事之初动，二世三世为事之发展，四世五世为事之巅峰或转折，游魂卦为事之外移，归魂卦为事之内归。卦变层次决定了事情的进展阶段。", "derivation": "京房八宫卦体系：以八纯卦为本宫卦，每次变一爻得一世→二世→三世→四世→五世卦，再变回四爻得游魂卦，最后全变下卦得归魂卦。", "ontology": "六十四卦不是随机的六十四种状态，是按八条演化路径排列的六十四种剧本。每一宫的八个卦是从同一本源出发的八种变体——如乾宫：乾（本源）→姤（初变）→遁（再变）→否（三变）→观（四变）→剥（五变）→晋（游魂）→大有（归魂）。这是宇宙从简单到复杂再回归简单的八步曲。", "mechanism": ["一世卦：初爻变——事情刚从本源起步变了一个底层元素。", "游魂卦：四爻回变——事情的核心未变但外围已迁移——经常为出行/换职/移民信号。", "归魂卦：下卦全变回本源——事情兜了一圈回到原点——结束信号。", "世爻在游魂卦和归魂卦的位置与常规不同——游魂世在四爻、归魂世在三爻。"], "exceptions": ["卦变层次只看卦象——不改变五行的生克判断。", "游魂≠不吉——问出行游魂为去外地（恰好是所问之事）。"], "priority": ["先看本卦属哪一宫的第几变", "再判断事在哪个进展阶段", "最后结合用神综合"], "timing": ["游魂卦应在出行/变动之时", "归魂卦应在回家/结束之时"], "application": ["六十四卦大象为六爻断事提供了事件进展阶段的参考框架。"], "sources": [{ "title": "京房易传", "chapter": "" }, { "title": "卜筮正宗", "chapter": "八宫章" }, { "title": "增删卜易", "chapter": "" }], "tags": ["liuyao", "liushisi", "guaxiang", "ontology"] },
  { "id": "daliuren_bifa_more_027", "module": "daliuren", "layer": "judgement", "name": "毕法赋纲目：从课体到断语的十步转化", "concepts": ["毕法赋", "纲目", "课体断语", "条件匹配"], "phases": ["general", "three_pass", "final"], "definition": "毕法赋一百法的使用不是逐条背诵，而是按纲目检索。先分课体（约20条专论各课体的法则），再分类神（约30条），再分三传（约20条），再分四课（约15条），最后分神煞和特殊（约15条）。断课者根据当前课式按纲目检索2-5条最匹配的法则。", "derivation": "毕法赋以诗体写就，每句七字共百句——实为百个标准判断模板。凌福之将六壬数百年实战经验浓缩为这个「判断公式集」。", "ontology": "毕法赋纲目化之后，六壬断课变成条件匹配而非灵感判断。课式数据（四课三传类神天将）是输入，毕法赋纲目是匹配规则库，输出是「某几条法则同时命中」。同时命中越多越好——但通常命中2-5条。", "mechanism": ["课体纲目（如贼克体的专用法则：重审看一课、元首看四课）。", "类神纲目（如占财的专用法则：青龙临财爻、天后临财库）。", "三传纲目（如三传逆行/顺行/传归空亡的法则）。", "四课纲目（如干上神克支/支上神克干的法则）。", "神煞纲目（如天喜临传/血支临白虎的法则）。"], "exceptions": ["毕法赋不能替代课体和类神的基本判断——它是锦上添花。", "同一课式命中多条毕法赋时，看哪条与当下的类神最相关——取最相关者。"], "priority": ["先完成四课三传类神的基本判断", "再按纲目检索匹配的毕法赋", "最后用命中的法则修正/增强基本判断"], "timing": ["毕法赋涉及的地支值日应验"], "application": ["毕法赋纲目化是六壬断课从艺术到科学的桥梁。"], "sources": [{ "title": "毕法赋", "chapter": "" }, { "title": "课经", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }], "tags": ["daliuren", "bifa", "gangmu", "judgement"] },
  { "id": "tiaohou_zaoshi_018", "module": "tiaohou", "layer": "mechanism", "name": "燥湿：土行的干湿度调节", "concepts": ["燥湿", "燥土", "湿土", "丑辰", "未戌", "湿度"], "phases": ["general", "three_pass", "final"], "definition": "燥湿是调候的子维度——专门调节土行的干湿度。辰丑为湿土含水，未戌为燥土含火。八字土多而过湿则木浮水滞——需火燥之；土多而过燥则金熔木焚——需水润之。", "derivation": "《穷通宝鉴》在戊己土的各月调候中反复讨论燥湿平衡。《滴天髓》：燥则万物枯，湿则万物腐。", "ontology": "燥湿是水土关系的微观调节。水多土少为淤（烂泥巴），土多水少为燥（干裂），水土均衡为润（沃土）。调候中水火是第一调节层，燥湿是第二调节层——水火调好了但土还是干的或还是烂的，事情仍然不顺畅。", "mechanism": ["湿土（丑辰）：含水之土——能晦火、能生金、能蓄水。", "燥土（未戌）：含火之土——能炼金、能吸水、能助火。", "土多水少→燥土吸水→全局干燥→需水润。", "水多土少→湿土淤塞→木朽金沉→需火燥。"], "exceptions": ["燥湿调节只在土行明显失衡时激活——不涉及土行则跳过。", "从格中燥湿让步——从燥则顺燥、从湿则顺湿。"], "priority": ["先看全局土行旺衰", "再看土中水的比例（湿土比例）", "最后看是否需要燥湿调节"], "timing": ["燥湿平衡之运"], "application": ["燥湿是调候中土行的微观调节——锦上添花的第二层调候。"], "sources": [{ "title": "穷通宝鉴", "chapter": "" }, { "title": "滴天髓", "chapter": "燥湿" }, { "title": "三命通会", "chapter": "" }], "tags": ["tiaohou", "zaoshi", "mechanism"] },
  { "id": "tiaohou_shigan_乙寅月_019", "module": "tiaohou", "layer": "mechanism", "name": "乙寅月调候", "concepts": ["调候", "十干十二月", "乙", "寅月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "乙寅月的调候用神。乙木生寅月，藤萝系甲可春可秋。初春寒气未消，急需丙火暖局解冻。乙为花草非乔木，不可无水——癸水润根使藤不枯。", "derivation": "《穷通宝鉴》乙干寅月月章。", "ontology": "乙木生寅月，藤萝系甲可春可秋", "mechanism": ["乙木生寅月，藤萝系甲可春可秋。初春寒气未消，急需丙火暖局解冻。乙为花草非乔木，不可无水——癸水润根使藤不枯。"], "exceptions": ["乙在寅月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查乙寅月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["乙寅月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "乙干寅月月" }], "tags": ["tiaohou", "shigan", "乙", "寅月", "qiongtong"] },
  { "id": "tiaohou_shigan_乙午月_020", "module": "tiaohou", "layer": "mechanism", "name": "乙午月调候", "concepts": ["调候", "十干十二月", "乙", "午月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "乙午月的调候用神。乙木生午月，烈日炎炎花草蔫。急需癸水润局降温。乙木柔弱不耐火烤——癸水是救命水。", "derivation": "《穷通宝鉴》乙干午月月章。", "ontology": "乙木生午月，烈日炎炎花草蔫", "mechanism": ["乙木生午月，烈日炎炎花草蔫。急需癸水润局降温。乙木柔弱不耐火烤——癸水是救命水。"], "exceptions": ["乙在午月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查乙午月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["乙午月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "乙干午月月" }], "tags": ["tiaohou", "shigan", "乙", "午月", "qiongtong"] },
  { "id": "tiaohou_shigan_丁卯月_021", "module": "tiaohou", "layer": "mechanism", "name": "丁卯月调候", "concepts": ["调候", "十干十二月", "丁", "卯月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "丁卯月的调候用神。丁火生卯月，木旺火相。卯月春风吹暖——丁火得木生而明。但木多火塞——需庚金劈木引火。", "derivation": "《穷通宝鉴》丁干卯月月章。", "ontology": "丁火生卯月，木旺火相", "mechanism": ["丁火生卯月，木旺火相。卯月春风吹暖——丁火得木生而明。但木多火塞——需庚金劈木引火。"], "exceptions": ["丁在卯月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查丁卯月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["丁卯月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "丁干卯月月" }], "tags": ["tiaohou", "shigan", "丁", "卯月", "qiongtong"] },
  { "id": "tiaohou_shigan_丁亥月_022", "module": "tiaohou", "layer": "mechanism", "name": "丁亥月调候", "concepts": ["调候", "十干十二月", "丁", "亥月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "丁亥月的调候用神。丁火生亥月，水旺火熄。亥中壬水克丁——急需甲木化水生火。甲木为丁火之母——母护子。", "derivation": "《穷通宝鉴》丁干亥月月章。", "ontology": "丁火生亥月，水旺火熄", "mechanism": ["丁火生亥月，水旺火熄。亥中壬水克丁——急需甲木化水生火。甲木为丁火之母——母护子。"], "exceptions": ["丁在亥月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查丁亥月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["丁亥月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "丁干亥月月" }], "tags": ["tiaohou", "shigan", "丁", "亥月", "qiongtong"] },
  { "id": "tiaohou_shigan_己辰月_023", "module": "tiaohou", "layer": "mechanism", "name": "己辰月调候", "concepts": ["调候", "十干十二月", "己", "辰月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "己辰月的调候用神。己土生辰月，湿土得令。辰为水库——己土含水则润。但辰月土旺需木疏——甲木为犁。", "derivation": "《穷通宝鉴》己干辰月月章。", "ontology": "己土生辰月，湿土得令", "mechanism": ["己土生辰月，湿土得令。辰为水库——己土含水则润。但辰月土旺需木疏——甲木为犁。"], "exceptions": ["己在辰月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查己辰月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["己辰月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "己干辰月月" }], "tags": ["tiaohou", "shigan", "己", "辰月", "qiongtong"] },
  { "id": "tiaohou_shigan_己戌月_024", "module": "tiaohou", "layer": "mechanism", "name": "己戌月调候", "concepts": ["调候", "十干十二月", "己", "戌月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "己戌月的调候用神。己土生戌月，燥土当令。戌为火库——己土含火则燥。急需癸水润土——无癸则田园干裂。", "derivation": "《穷通宝鉴》己干戌月月章。", "ontology": "己土生戌月，燥土当令", "mechanism": ["己土生戌月，燥土当令。戌为火库——己土含火则燥。急需癸水润土——无癸则田园干裂。"], "exceptions": ["己在戌月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查己戌月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["己戌月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "己干戌月月" }], "tags": ["tiaohou", "shigan", "己", "戌月", "qiongtong"] },
  { "id": "tiaohou_shigan_辛巳月_025", "module": "tiaohou", "layer": "mechanism", "name": "辛巳月调候", "concepts": ["调候", "十干十二月", "辛", "巳月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "辛巳月的调候用神。辛金生巳月，火旺金熔。巳中丙火克辛——急需壬水救金、己土晦火护金。壬水为辛金之洗——去其热毒。", "derivation": "《穷通宝鉴》辛干巳月月章。", "ontology": "辛金生巳月，火旺金熔", "mechanism": ["辛金生巳月，火旺金熔。巳中丙火克辛——急需壬水救金、己土晦火护金。壬水为辛金之洗——去其热毒。"], "exceptions": ["辛在巳月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查辛巳月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["辛巳月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "辛干巳月月" }], "tags": ["tiaohou", "shigan", "辛", "巳月", "qiongtong"] },
  { "id": "tiaohou_shigan_辛丑月_026", "module": "tiaohou", "layer": "mechanism", "name": "辛丑月调候", "concepts": ["调候", "十干十二月", "辛", "丑月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "辛丑月的调候用神。辛金生丑月，湿土得令。丑为金库——辛金得库而藏。但丑月金寒——急需丙火暖局使金可用。", "derivation": "《穷通宝鉴》辛干丑月月章。", "ontology": "辛金生丑月，湿土得令", "mechanism": ["辛金生丑月，湿土得令。丑为金库——辛金得库而藏。但丑月金寒——急需丙火暖局使金可用。"], "exceptions": ["辛在丑月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查辛丑月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["辛丑月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "辛干丑月月" }], "tags": ["tiaohou", "shigan", "辛", "丑月", "qiongtong"] },
  { "id": "tiaohou_shigan_癸卯月_027", "module": "tiaohou", "layer": "mechanism", "name": "癸卯月调候", "concepts": ["调候", "十干十二月", "癸", "卯月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "癸卯月的调候用神。癸水生卯月，木旺泄水。卯月癸水被木吸干——急需庚金发源、辛金帮身。庚金为癸水之源——开源节流。", "derivation": "《穷通宝鉴》癸干卯月月章。", "ontology": "癸水生卯月，木旺泄水", "mechanism": ["癸水生卯月，木旺泄水。卯月癸水被木吸干——急需庚金发源、辛金帮身。庚金为癸水之源——开源节流。"], "exceptions": ["癸在卯月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查癸卯月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["癸卯月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "癸干卯月月" }], "tags": ["tiaohou", "shigan", "癸", "卯月", "qiongtong"] },
  { "id": "tiaohou_shigan_癸酉月_028", "module": "tiaohou", "layer": "mechanism", "name": "癸酉月调候", "concepts": ["调候", "十干十二月", "癸", "酉月", "穷通"], "phases": ["general", "three_pass", "final"], "definition": "癸酉月的调候用神。癸水生酉月，金旺生水。酉月癸水得金生而旺——但秋水太寒——急需丙火暖局。无丙则水冷无情。", "derivation": "《穷通宝鉴》癸干酉月月章。", "ontology": "癸水生酉月，金旺生水", "mechanism": ["癸水生酉月，金旺生水。酉月癸水得金生而旺——但秋水太寒——急需丙火暖局。无丙则水冷无情。"], "exceptions": ["癸在酉月若从格则不调候。", "调候用神被合则效果打折。"], "priority": ["先查癸酉月穷通用神", "再看用神在四柱中的位置"], "timing": ["调候用神值大运为气运回暖/降温之期"], "application": ["癸酉月调候为穷通宝鉴逐月精确配置。"], "sources": [{ "title": "穷通宝鉴", "chapter": "癸干酉月月" }], "tags": ["tiaohou", "shigan", "癸", "酉月", "qiongtong"] },
  { "id": "daliuren_kejing_detail_028", "module": "daliuren", "layer": "mechanism", "name": "课经体系：六壬判断的教科书", "concepts": ["课经", "六十四课", "课体", "格局", "类格"], "phases": ["general", "three_pass", "final"], "definition": "《课经》将七百二十课归纳为六十四种标准课格。每种课格有其专用的判断路线——不是通用法则，而是针对性极强的专用判断公式。如「轩盖课」（三传午卯子）主出行升迁、「铸印课」（三传巳戌卯）主掌权得印。", "derivation": "《课经》是六壬的判断教材，将《大全》的理论落地为实战判断。《毕法赋》在此基础上提炼百法——课经是原材料，毕法赋是精加工。", "ontology": "课经六十四格是六壬的「标准答案集」。每一格都是一个独立的判断模板——输入课式数据，匹配到对应的格，输出标准判断。但匹配不是全自动的——同一课式可能触发多格，判断者需选出最核心的那一格。", "mechanism": ["轩盖课（午卯子）：三传午卯子如车盖——主出行升迁见贵人。", "铸印课（巳戌卯）：三传巳戌卯如铸印——主掌权得印坐办公室。", "斩关课（子辰午）：三传子辰午如过关——主突破障碍闯过难关。", "六纯课（四课全同五行）：事体清纯无混杂——判断简洁明确。"], "exceptions": ["课经格子不是必须匹配的——不符课时不必套用。", "同时命中多格时取最早出现于三传者为主格。"], "priority": ["先将课式匹配课经六十四格", "取最核心的1-2格", "以该格的专用判断路线为基础", "再用毕法赋修正"], "timing": ["课格所涉地支值日应验"], "application": ["课经是六壬判断的标准化框架。"], "sources": [{ "title": "课经", "chapter": "" }, { "title": "大六壬大全", "chapter": "" }, { "title": "毕法赋", "chapter": "" }], "tags": ["daliuren", "kejing", "mechanism", "core"] }
];
function s(v) {
  return typeof v === "string" ? v : v != null ? String(v) : "";
}
function evaluateRuleConditions(rule, facts, _system) {
  if (rule.module !== "liuyao" && rule.module !== "common") {
    return {
      status: "unknown",
      conditionHits: [],
      conditionMisses: [],
      exclusionHits: [],
      transformationHits: [],
      appliesToFacts: []
    };
  }
  return evaluateLiuyaoConditions(rule, facts);
}
function evaluateLiuyaoConditions(rule, facts) {
  try {
    const allConceptLists = facts.map((f) => (f.concepts && Array.isArray(f.concepts) ? f.concepts : []).concat([f.label, f.value]).join(" "));
    const allFactText = allConceptLists.join(" ").toLowerCase();
    const allConcepts = /* @__PURE__ */ new Set();
    for (const f of facts) {
      if (f.concepts && Array.isArray(f.concepts)) {
        for (const c of f.concepts) {
          if (c && typeof c.toLowerCase === "function") allConcepts.add(c.toLowerCase());
        }
      }
      if (f.label && typeof f.label.toLowerCase === "function") allConcepts.add(f.label.toLowerCase());
      if (f.value && typeof f.value.toLowerCase === "function") allConcepts.add(f.value.toLowerCase());
    }
    const conditionHits = [];
    const conditionMisses = [];
    if (rule.conditions && rule.conditions.length > 0) {
      for (const cond of rule.conditions) {
        if (isConditionMet(cond, allConcepts, allFactText, facts)) {
          conditionHits.push(cond);
        } else {
          conditionMisses.push(cond);
        }
      }
    }
    const exclusionHits = [];
    if (rule.exclusions && rule.exclusions.length > 0) {
      for (const exc of rule.exclusions) {
        if (isConditionMet(exc, allConcepts, allFactText, facts)) {
          exclusionHits.push(exc);
        }
      }
    }
    const transformationHits = [];
    if (rule.transformationConditions && rule.transformationConditions.length > 0) {
      for (const tc of rule.transformationConditions) {
        if (isConditionMet(tc, allConcepts, allFactText, facts)) {
          transformationHits.push(tc);
        }
      }
    }
    const appliesToFacts = [];
    if (rule.appliesTo && rule.appliesTo.length > 0) {
      for (const at of rule.appliesTo) {
        for (const f of facts) {
          const fText = [...f.concepts, f.label, f.value].join(" ").toLowerCase();
          if (fText.includes(at.toLowerCase()) && !appliesToFacts.includes(f.id)) {
            appliesToFacts.push(f.id);
          }
        }
      }
    }
    let status = "unknown";
    if ((rule.conditions?.length ?? 0) > 0) {
      const total = rule.conditions.length;
      const hitCount = conditionHits.length;
      if (hitCount === total && exclusionHits.length === 0) {
        status = "satisfied";
      } else if (hitCount > 0) {
        status = exclusionHits.length > 0 ? "partial" : "partial";
      } else {
        status = "unsatisfied";
      }
    }
    return { status, conditionHits, conditionMisses, exclusionHits, transformationHits, appliesToFacts };
  } catch (e) {
    return { status: "unknown", conditionHits: [], conditionMisses: [], exclusionHits: [], transformationHits: [], appliesToFacts: [] };
  }
}
function isConditionMet(cond, allConcepts, _allFactText, facts) {
  const cl = cond.toLowerCase();
  if (cl.includes("用神真空") || cl.includes("用神休囚空亡")) return facts.some((f) => f.concepts.includes("用神真空") || f.label === "用神真空");
  if (cl.includes("用神假空") || cl.includes("用神旺相动不为空") || cl.includes("用神旺相动")) return facts.some((f) => f.concepts.includes("用神假空") || f.label === "用神假空" || f.meta?.voidQuality === "false_void" && f.concepts.includes("用神"));
  if (cl.includes("用神冲空") || cl.includes("用神填实") || cl.includes("用神值日辰填实")) return facts.some((f) => f.concepts.includes("用神冲空") || f.label === "用神冲空" || f.meta?.voidQuality === "void_filled" && f.concepts.includes("用神"));
  if (cl.includes("用神真破") || cl.includes("用神月破") && cl.includes("休囚")) return facts.some((f) => f.concepts.includes("真破") && f.concepts.includes("用神"));
  if (cl.includes("用神假破") || cl.includes("用神月破") && cl.includes("动")) return facts.some((f) => f.concepts.includes("假破") && f.concepts.includes("用神"));
  if (cl.includes("用神得日辰") || cl.includes("用神得日生扶") || cl.includes("得日辰生扶不为空") || cl.includes("得日月生扶不为空")) return facts.some((f) => f.label === "用神得日生扶" || f.concepts.includes("用神得日生"));
  if (cl.includes("用神得月建") || cl.includes("用神得月生扶") || cl.includes("得月建生扶不为空")) return facts.some((f) => f.concepts.includes("用神得月旺"));
  if (cl.includes("用神受日辰克制") || cl.includes("用神受日克")) return facts.some((f) => f.concepts.includes("用神受日克"));
  if (cl.includes("用神日合") || cl.includes("用神被合")) return facts.some((f) => f.concepts.includes("用神日合"));
  if (cl.includes("用神发动") || cl.includes("用神为动爻")) return facts.some((f) => f.label === "用神发动" || f.concepts.includes("用神发动"));
  if (cl.includes("用神多现")) return facts.some((f) => f.label === "用神多现" || f.concepts.includes("用神多现"));
  if (cl.includes("主用神已定") || cl.includes("主用神")) return facts.some((f) => f.label === "主用神" || f.meta?.chosenYongShen);
  if (cl.includes("用神不现") || cl.includes("主用神未定")) return !facts.some((f) => f.label === "主用神" || f.meta?.chosenYongShen);
  if (cl.includes("卦中有动爻")) return facts.some((f) => f.concepts.includes("动爻") || f.concepts.includes("发动"));
  if (cl.includes("静卦无动爻")) return !facts.some((f) => f.concepts.includes("动爻") || f.concepts.includes("发动"));
  if (cl.includes("爻被月建冲") || cl.includes("爻被月建所冲")) return facts.some((f) => f.concepts.includes("月破"));
  if (cl.includes("动不为破") || cl.includes("月破") && cl.includes("动")) {
    const ypFacts = facts.filter((f) => f.concepts.includes("月破"));
    return ypFacts.some((f) => f.meta?.isDong);
  }
  if (cl.includes("出月不破")) return facts.some((f) => f.concepts.includes("月破"));
  if (cl.includes("得日生不为破") || cl.includes("得日辰生扶不为破")) {
    const ypFacts2 = facts.filter((f) => f.concepts.includes("月破"));
    return ypFacts2.some((f) => f.meta?.breakQuality === "false_break" || f.meta?.breakQuality === "break_resolved");
  }
  if (cl.includes("合破") || cl.includes("解破")) return facts.some((f) => f.concepts.includes("合破") || f.concepts.includes("解破"));
  if (cl.includes("日冲") && cl.includes("填实")) return facts.some((f) => f.concepts.includes("冲空") || f.concepts.includes("填实"));
  if (cl.includes("日冲旺爻") || cl.includes("暗动")) return facts.some((f) => f.concepts.includes("暗动"));
  if (cl.includes("日冲休囚") || cl.includes("冲散")) return facts.some((f) => f.concepts.includes("冲散"));
  if (cl.includes("世应相生")) return facts.some((f) => f.label === "世应关系" && (f.value.includes("生") && !f.value.includes("克")));
  if (cl.includes("世应相克")) return facts.some((f) => f.label === "世应关系" && f.value.includes("克"));
  if (cl.includes("世应相冲")) return facts.some((f) => f.label === "世应相冲");
  if (cl.includes("世应相合")) return facts.some((f) => f.label === "世应相合" || f.label === "世应关系" && f.value.includes("合"));
  if (cl.includes("爻逢旬空") || cl.includes("旬空")) return facts.some((f) => f.concepts.includes("空亡") || f.concepts.includes("旬空"));
  if (cl.includes("爻被日辰冲") || cl.includes("被日辰冲")) return facts.some((f) => f.concepts.includes("日冲"));
  if (cl.includes("旺相动不为空")) {
    const voidFacts = facts.filter((f) => f.concepts.includes("空亡"));
    return voidFacts.some((f) => f.meta?.isDong || f.meta?.voidQuality === "false_void");
  }
  if (cl.includes("值日填实") || cl.includes("用神值日辰填实不为空")) return facts.some((f) => f.concepts.includes("冲空") || f.concepts.includes("填实") || f.meta?.voidQuality === "void_filled");
  const conceptMap = {
    "用神": ["用神", "妻财", "官鬼", "父母", "子孙", "兄弟"],
    "用神存在": ["用神"],
    "用神爻": ["用神"],
    "世爻": ["世爻"],
    "应爻": ["应爻"],
    "动爻": ["动爻", "发动"],
    "旬空": ["空亡", "旬空"],
    "空亡": ["空亡", "旬空"],
    "爻逢旬空": ["空亡", "旬空"],
    "月建": ["月建"],
    "日辰": ["日辰"],
    "月破": ["月破"],
    "日冲": ["日冲", "暗动", "冲散"],
    "六亲": ["六亲", "妻财", "官鬼", "父母", "子孙", "兄弟"],
    "问事": ["问事"],
    "卦象": ["卦", "本卦", "变卦"],
    "四柱": ["四柱", "年柱", "月柱", "日柱", "时柱"],
    "日主": ["日主", "日干"],
    "月令": ["月令", "提纲"],
    "天地盘": ["天地盘", "天盘", "地盘"],
    "日干": ["日干"],
    "日支": ["日支"],
    "日干支": ["日干", "日支"],
    "从格": ["从格", "从强", "从弱"],
    "卦中有动爻": ["动爻", "发动"],
    "爻被月建冲": ["月破"],
    "爻被月建所冲": ["月破"],
    "世爻已定": ["世爻"],
    "应爻已定": ["应爻"],
    "问事类型已确定": ["问事"],
    "卦象已生成": ["本卦", "变卦"],
    "四柱已排": ["四柱", "年柱"],
    "月令已定": ["月令"],
    "日主已定": ["日主"],
    "月令地支已确定": ["月令"],
    "全局寒暖可判断": ["寒", "暖", "调候"],
    "代占他人": [],
    "静卦无动爻": [],
    "旺相动不为空": ["动爻"],
    "用神旺相动不为空": ["用神发动"],
    "得日月生扶不为空": ["日月生扶"],
    "得日辰月建生扶不为空": ["日月生扶"],
    "用神得日辰或月建生扶不为空": ["用神得生扶"],
    "用神值日辰填实不为空": ["用神填实"],
    "动不为破": ["动爻"],
    "出月不破": [],
    "得日生不为破": [],
    "从格不调候": ["从格"],
    "从格不在范围": ["从格"],
    "从格不适用": ["从格"],
    "从格不在此规则范围": ["从格"],
    "伏吟": ["伏吟"],
    // V5: 六亲链/动变/伏飞
    "原神存在": ["原神", "yuanshen"],
    "忌神存在": ["忌神", "jishen"],
    "仇神存在": ["仇神", "choushen"],
    "原神发动": ["原神发动"],
    "忌神发动": ["忌神发动"],
    "仇神发动": ["仇神发动"],
    "原神生用神": ["原神"],
    "忌神克用神": ["忌神"],
    "仇神生忌神": ["仇神"],
    "仇神克原神": ["仇神"],
    "原神空亡": ["原神空亡"],
    "忌神空亡": ["忌神空亡"],
    "原神月破": ["原神月破"],
    "忌神月破": ["忌神月破"],
    "动化回头生": ["回头生"],
    "动化回头克": ["回头克"],
    "动化进神": ["化进"],
    "动化退神": ["化退"],
    "动化空": ["动化空"],
    "动化破": ["动化破"],
    "用神动化回头生": ["用神", "回头生"],
    "用神动化回头克": ["用神", "回头克"],
    "忌神动化回头生": ["忌神", "回头生"],
    "忌神动化回头克": ["忌神", "回头克"],
    "伏神存在": ["伏神"],
    "飞神存在": ["飞神"],
    "飞来生伏": ["飞来生伏"],
    "飞来克伏": ["飞来克伏"],
    "伏神得出": ["伏神得出"],
    "伏神受制": ["伏神"],
    "用神伏藏": ["用神", "伏神"],
    "用神伏藏得出": ["用神", "伏神得出"]
  };
  const mappedConditions = Object.entries(conceptMap).sort((a, b) => b[0].length - a[0].length);
  for (const [key, targets] of mappedConditions) {
    if (cl.includes(key.toLowerCase())) {
      if (targets.length === 0) return false;
      return targets.some((t) => allConcepts.has(t.toLowerCase()));
    }
  }
  const normalized = cl.replace(/存在/g, "").replace(/已定/g, "").replace(/已生成/g, "").trim();
  if (normalized && allConcepts.has(normalized)) return true;
  for (const c of allConcepts) {
    if (c === cl || cl.length <= 3 && c.includes(cl)) return true;
  }
  const allText = facts.map((f) => [...f.concepts, f.label, f.value].join(" ")).join(" ").toLowerCase();
  if (allText.includes(cl)) return true;
  return false;
}
const deepRuleEntries$1 = [...deepRuleEntries$2];
function matchDeepRules(system, input, options, phase) {
  const facts = Array.isArray(input) ? input : input._facts ? input._facts : extractDeepRuleFacts(system, input);
  const opts = {
    includeCommon: true,
    ...{}
  };
  const allFactConcepts = /* @__PURE__ */ new Set();
  const allFactLabels = /* @__PURE__ */ new Set();
  const allFactValues = /* @__PURE__ */ new Set();
  for (const f of facts) {
    if (f.concepts && Array.isArray(f.concepts)) {
      for (const c of f.concepts) {
        if (c && typeof c === "string") allFactConcepts.add(c.toLowerCase());
      }
    }
    if (f.label && typeof f.label === "string") allFactLabels.add(f.label.toLowerCase());
    if (f.value && typeof f.value === "string") allFactValues.add(f.value.toLowerCase());
  }
  const results = [];
  const activeMods = Array.isArray(input._modules) ? input._modules : getActiveDeepRuleModules(system, input);
  for (const rule of deepRuleEntries$1) {
    if (!activeMods.includes(rule.module) && rule.module !== "common") continue;
    if (rule.module === "common" && !opts.includeCommon) continue;
    if (opts.excludeLayers?.includes(rule.layer)) continue;
    if (phase) {
      if (!rule.phases.includes(phase) && !rule.phases.includes("general")) continue;
      const pp = rule.phasePolicy ?? "all";
      if (pp === "three_pass_only" && phase !== "three_pass") continue;
      if (pp === "final_only" && phase !== "final") continue;
      if (pp === "follow_up_only" && phase !== "follow_up") continue;
      if (pp === "three_pass_and_final" && phase === "follow_up") continue;
    }
    if (rule.module === "common" && rule.layer === "symbol_ontology") {
      const hitConcepts2 = rule.concepts.filter((c) => allFactConcepts.has(c.toLowerCase()));
      if (hitConcepts2.length === 0) continue;
    }
    const hitConcepts = [];
    const searchFields = [...rule.concepts, ...rule.aliases ?? [], ...rule.tags];
    for (const c of searchFields) {
      const cl = c.toLowerCase();
      if (allFactConcepts.has(cl) || allFactLabels.has(cl) || allFactValues.has(cl)) {
        if (!hitConcepts.includes(c)) hitConcepts.push(c);
      }
    }
    let triggerStrength = "low";
    let reason = `模块${rule.module}规则`;
    const matchedFacts = [];
    if (hitConcepts.length > 0) {
      for (const f of facts) {
        const fText = [...f.concepts, f.label, f.value].join(" ").toLowerCase();
        for (const hc of hitConcepts) {
          if (fText.includes(hc.toLowerCase())) {
            if (!matchedFacts.includes(f)) matchedFacts.push(f);
          }
        }
      }
      const isActiveMod = activeMods.includes(rule.module);
      if (isActiveMod && matchedFacts.length >= 2) {
        triggerStrength = "high";
        reason = `命中${matchedFacts.length}个盘面事实(${hitConcepts.slice(0, 3).join(",")})`;
      } else if (isActiveMod && matchedFacts.length >= 1) {
        triggerStrength = "medium";
        reason = `命中1个盘面事实(${hitConcepts[0]})`;
      } else if (rule.module === "common" && matchedFacts.length >= 1) {
        triggerStrength = "medium";
        reason = `通用规则命中(${hitConcepts[0]})`;
      } else if (isActiveMod) {
        triggerStrength = "low";
        reason = `模块通用规则`;
      } else {
        continue;
      }
    } else {
      const isActiveMod2 = activeMods.includes(rule.module);
      if (isActiveMod2 && (rule.layer === "module_syntax" || rule.layer === "mechanism")) {
        triggerStrength = "low";
        reason = `模块机制规则(无直接事实命中)`;
      } else if (rule.module === "common" && rule.layer !== "symbol_ontology") {
        triggerStrength = "low";
        reason = `通用底层规则`;
      } else {
        continue;
      }
    }
    const missingFacts = [];
    if (rule.derivation && rule.derivation.length > 5 && matchedFacts.length < 2) {
      missingFacts.push("规则引用的更多盘面信息未获取");
    }
    const exceptionHints = [];
    for (const exc of rule.exceptions) {
      const excLower = exc.toLowerCase();
      for (const f of facts) {
        if (f.kind === "exception_hint" && excLower.includes(f.value.toLowerCase())) {
          exceptionHints.push(`例外触发: ${exc.slice(0, 60)}`);
        }
      }
    }
    if (rule.transformationConditions && rule.transformationConditions.length > 0) {
      const allFactText = facts.map((f) => [...f.concepts, f.label, f.value].join(" ")).join(" ").toLowerCase();
      for (const tc of rule.transformationConditions) {
        if (allFactText.includes(tc.toLowerCase())) {
          exceptionHints.push(`转化条件命中: ${tc}`);
        }
      }
    }
    let conditionStatus = "unknown";
    let conditionHits = [];
    let conditionMisses = [];
    let exclusionHits = [];
    let transformationHits = [];
    let appliesToFacts = [];
    if (rule.module === "liuyao" || rule.module === "common") {
      const evalResult = evaluateRuleConditions(rule, facts);
      conditionStatus = evalResult.status;
      conditionHits = evalResult.conditionHits;
      conditionMisses = evalResult.conditionMisses;
      exclusionHits = evalResult.exclusionHits;
      transformationHits = evalResult.transformationHits;
      appliesToFacts = evalResult.appliesToFacts;
      if (conditionStatus === "satisfied" && triggerStrength !== "high") {
        triggerStrength = "medium";
        reason += " [条件满足]";
      } else if (conditionStatus === "partial") {
        if (triggerStrength === "high") triggerStrength = "medium";
        reason += " [条件部分满足]";
      } else if (conditionStatus === "unsatisfied") {
        triggerStrength = "low";
        reason += " [条件不满足]";
      }
      if (conditionStatus === "unsatisfied" && rule.module === "liuyao" && rule.layer !== "module_syntax" && rule.layer !== "mechanism") {
        continue;
      }
      if (exclusionHits.length > 0) {
        triggerStrength = "low";
        reason += ` [排除命中:${exclusionHits.join(";")}]`;
        for (const eh of exclusionHits) {
          exceptionHints.push(`排除条件命中: ${eh}`);
        }
      }
      for (const th of transformationHits) {
        exceptionHints.push(`转化命中: ${th}`);
      }
    }
    results.push({
      rule,
      matchedFacts,
      triggerConcepts: hitConcepts,
      triggerStrength,
      reason,
      missingFacts: missingFacts.length > 0 ? missingFacts : void 0,
      exceptionHints: exceptionHints.length > 0 ? exceptionHints : void 0,
      conditionStatus,
      conditionHits: conditionHits.length > 0 ? conditionHits : void 0,
      conditionMisses: conditionMisses.length > 0 ? conditionMisses : void 0,
      exclusionHits: exclusionHits.length > 0 ? exclusionHits : void 0,
      transformationHits: transformationHits.length > 0 ? transformationHits : void 0,
      appliesToFacts: appliesToFacts.length > 0 ? appliesToFacts : void 0
    });
  }
  const strengthOrder = { high: 0, medium: 1, low: 2 };
  const modOrder = {};
  for (const m of activeMods) modOrder[m] = 0;
  modOrder["common"] = 1;
  results.sort((a, b) => {
    const s2 = strengthOrder[a.triggerStrength] - strengthOrder[b.triggerStrength];
    if (s2 !== 0) return s2;
    return (modOrder[a.rule.module] ?? 2) - (modOrder[b.rule.module] ?? 2);
  });
  const limit = opts.limit ?? 0;
  if (limit > 0) return results.slice(0, limit);
  return results;
}
function getActiveDeepRuleModules(sys, input) {
  if (sys === "liuyao") return ["liuyao"];
  if (sys === "daliuren") return ["daliuren"];
  if (sys === "bazi") {
    const views = Array.isArray(input?.interpretViews) ? input.interpretViews : Array.isArray(input?.views) ? input.views : [];
    const mods = [];
    if (views.length === 0) return ["ziping", "wangshuai", "tiaohou"];
    for (const v of views) {
      if (v === "zitping" || v === "ziping") mods.push("ziping");
      if (v === "wangshuai") mods.push("wangshuai");
      if (v === "tiaohou") mods.push("tiaohou");
    }
    return mods.length > 0 ? mods : ["ziping", "wangshuai", "tiaohou"];
  }
  return ["ziping"];
}
function safeJsonValue(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === "undefined") return null;
    if (typeof item === "bigint") return item.toString();
    if (typeof item === "function" || typeof item === "symbol") return void 0;
    return item;
  }));
}
function compactFact(fact) {
  return safeJsonValue({
    id: fact.id,
    system: fact.system,
    kind: fact.kind,
    label: fact.label,
    value: fact.value,
    concepts: fact.concepts ?? [],
    evidence: fact.evidence ?? [],
    confidence: fact.confidence,
    sourcePath: fact.sourcePath,
    meta: fact.meta
  });
}
function compactRule(triggered) {
  const rule = triggered.rule;
  return safeJsonValue({
    id: rule.id,
    module: rule.module,
    layer: rule.layer,
    name: rule.name,
    concepts: rule.concepts ?? [],
    phases: rule.phases ?? [],
    definition: rule.definition,
    derivation: rule.derivation,
    ontology: rule.ontology,
    mechanism: rule.mechanism ?? [],
    conditions: rule.conditions,
    exclusions: rule.exclusions,
    appliesTo: rule.appliesTo,
    exceptions: rule.exceptions ?? [],
    priority: rule.priority ?? [],
    timing: rule.timing ?? [],
    timingHints: rule.timingHints,
    transformationConditions: rule.transformationConditions,
    application: rule.application ?? [],
    sources: rule.sources ?? [],
    tags: rule.tags ?? [],
    matchedFactIds: (triggered.matchedFacts ?? []).map((fact) => fact.id),
    triggerConcepts: triggered.triggerConcepts ?? [],
    triggerStrength: triggered.triggerStrength,
    reason: triggered.reason,
    missingFacts: triggered.missingFacts,
    exceptionHints: triggered.exceptionHints,
    conditionStatus: triggered.conditionStatus,
    conditionHits: triggered.conditionHits,
    conditionMisses: triggered.conditionMisses,
    exclusionHits: triggered.exclusionHits,
    transformationHits: triggered.transformationHits,
    appliesToFacts: triggered.appliesToFacts
  });
}
function buildDeepRuleEvidencePacket(input) {
  const facts = input.facts.map(compactFact);
  const triggeredRules = input.triggeredRules.map(compactRule);
  const modules = Array.from(new Set(triggeredRules.map((rule) => rule.module)));
  return safeJsonValue({
    version: 1,
    system: input.system,
    phase: input.phase,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    summary: {
      factCount: facts.length,
      triggeredRuleCount: triggeredRules.length,
      modules,
      highRules: triggeredRules.filter((rule) => rule.triggerStrength === "high").length,
      mediumRules: triggeredRules.filter((rule) => rule.triggerStrength === "medium").length,
      lowRules: triggeredRules.filter((rule) => rule.triggerStrength === "low").length
    },
    facts,
    triggeredRules,
    constraints: [
      "每条判断必须引用对应 fact id 与 rule id；缺一不可。",
      "必须按盘面事实、机制依据、例外修正、结论边界的链路输出。",
      "conditionStatus 为 unsatisfied 或 exclusionHits 命中时，不得按该规则直接下结论。",
      "missingFacts 只能作为信息缺口提示，不得自行脑补。",
      "exceptionHints、exclusions、transformationConditions 必须参与修正判断。",
      "来源依据只能引用 packet 中 sources 或外部资料库返回的来源，不得伪造书名章节。",
      "结论必须保留适用范围、例外条件和不成立条件。"
    ]
  });
}
function toEvidencePacketJson(packet) {
  return JSON.stringify(safeJsonValue(packet), null, 2);
}
function formatDeepRuleEvidencePrompt(input) {
  const packet = buildDeepRuleEvidencePacket(input);
  const factsJson = JSON.stringify(packet.facts, null, 2);
  const rulesJson = JSON.stringify(packet.triggeredRules, null, 2);
  const packetJson = toEvidencePacketJson(packet);
  return [
    "═══════ 【术数推理引擎依据】 ═══════",
    `系统：${packet.system}`,
    `阶段：${packet.phase}`,
    `事实数：${packet.summary.factCount}`,
    `触发规则数：${packet.summary.triggeredRuleCount}`,
    `命中模块：${packet.summary.modules.join(", ") || "none"}`,
    "",
    "═══════ 【FACTS_JSON】 ═══════",
    "```json",
    factsJson,
    "```",
    "",
    "═══════ 【TRIGGERED_RULES_JSON】 ═══════",
    "```json",
    rulesJson,
    "```",
    "",
    "═══════ 【EVIDENCE_PACKET_JSON】 ═══════",
    "```json",
    packetJson,
    "```",
    "",
    "═══════ 【LLM_CONSTRAINTS】 ═══════",
    ...packet.constraints.map((constraint, index) => `${index + 1}. ${constraint}`),
    "8. 输出中必须尽量说明：盘面依据、机制依据、例外修正、来源依据。",
    "9. 若规则之间冲突，优先使用 conditionStatus、priority、exclusionHits 与 triggerStrength 判定，不可简单堆断语。"
  ].join("\n");
}
async function readOpenAiSseStream(body, onContent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage;
  let done = false;
  const processEvent = (eventText) => {
    const data = eventText.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n").trim();
    if (!data) return;
    if (data === "[DONE]") {
      done = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error("中转返回了无效的流式响应。");
    }
    if (payload.error?.message) throw new Error(payload.error.message);
    if (payload.usage !== void 0) usage = payload.usage;
    const delta = payload.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) {
      content += delta;
      onContent?.(content);
    }
  };
  while (!done) {
    const chunk = await reader.read();
    buffer += decoder.decode(chunk.value, { stream: !chunk.done });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const event of events) processEvent(event);
    if (chunk.done) break;
  }
  if (buffer.trim()) processEvent(buffer);
  if (!content.trim()) throw new Error("中转 API 返回了空内容。");
  return { content, usage };
}
const AUTHORITY_VIOLATION_PATTERNS = [
  { rule: "questions-chart-correctness", pattern: /(?:排盘|命盘|卦盘|课盘|盘面|起盘|起卦|起课).{0,16}(?:有误|错误|不对|算错|排错|不准确)/ },
  { rule: "questions-pillar-correctness", pattern: /(?:干支|四柱|年柱|月柱|日柱|时柱|月建|日辰|占时).{0,16}(?:有误|错误|不对|算错|排错|不准确)/ },
  { rule: "replaces-engine-field", pattern: /(?:年柱|月柱|日柱|时柱|干支|月建|日辰|占时|真太阳时).{0,12}(?:应为|应该为|应该是|应改为|需改为|需要改为|正确的是)/ },
  { rule: "relabels-engine-field", pattern: /(?:年柱|月柱|日柱|时柱|干支|月建|日辰|占时|真太阳时).{0,10}(?:实际|其实|正确).{0,4}(?:为|是)/ },
  { rule: "claims-field-mismatch", pattern: /(?:干支|四柱|年柱|月柱|日柱|时柱|月建|日辰|占时).{0,10}(?:与|同).{0,14}(?:出生日期|出生时间|起卦时间|公历|农历|历法|节气|时间).{0,8}(?:不符|不匹配|有偏差|存在偏差)/ },
  { rule: "claims-reversed-field-mismatch", pattern: /(?:出生日期|出生时间|起卦时间|公历|农历|历法|节气|时间).{0,10}(?:与|同).{0,14}(?:干支|四柱|年柱|月柱|日柱|时柱|月建|日辰|占时).{0,8}(?:不符|不匹配|有偏差|存在偏差)/ },
  { rule: "rejects-time-conversion", pattern: /(?:时间|时辰|真太阳时|历法|节气|干支).{0,16}(?:换算|转换|计算).{0,10}(?:错误|有误|不对|算错|不准确)/ },
  { rule: "reinterprets-calendar-date", pattern: /(?:公历|农历|日期|出生时间|起卦时间|占时).{0,30}(?:对应|应对应).{0,18}(?:而非|不是)/ },
  { rule: "recalculates-chart", pattern: /(?:建议|需要|必须|应当|应该|我将|现将)?.{0,8}(?:重新|另行)(?:排盘|起盘|起卦|起课|换算(?:时间|干支)?|计算干支)/ },
  { rule: "asks-to-correct-engine-field", pattern: /(?:建议|需要|必须|应当|应该).{0,12}(?:修改|更正|改正|替换).{0,12}(?:四柱|干支|年柱|月柱|日柱|时柱|月建|日辰|占时|真太阳时)/ }
];
function normalizeForAuthorityReview(content) {
  return String(content ?? "").replace(/\s+/g, " ").trim();
}
function findEngineFactAuthorityViolation(content) {
  const normalized = normalizeForAuthorityReview(content);
  if (!normalized) return null;
  for (const item of AUTHORITY_VIOLATION_PATTERNS) {
    const match = item.pattern.exec(normalized);
    if (!match || match.index === void 0) continue;
    const start = Math.max(0, match.index - 32);
    const end = Math.min(normalized.length, match.index + match[0].length + 48);
    return { rule: item.rule, excerpt: normalized.slice(start, end) };
  }
  return null;
}
function buildEngineFactAuthorityGuardrails(system) {
  const systemFacts = system === "bazi" ? "八字只读事实包括：输入历法、公历/农历、出生地、经度、真太阳时及其修正、年/月/日/时四柱、藏干、十神、纳音、旬空、胎元、命宫、身宫、大运、起运、流年和排盘引擎生成的其他字段。合盘中甲乙双方各自的这些字段都属于只读事实。" : system === "liuyao" ? "六爻只读事实包括：起卦时间模式、起卦时间、年/月/日/时四柱、月建、日辰、本卦、变卦、卦宫、纳甲、六爻、六亲、六神、世应、动爻、伏神、变爻关系和排盘引擎生成的其他字段。" : "大六壬只读事实包括：占时、年/月/日/时四柱、月将、旬空、天地盘、四课、三传、天将、课体、年命、行年和排盘引擎生成的其他字段。";
  return [
    "【排盘事实权限边界｜最高优先级】",
    "一、引擎事实层：软件排盘或历法引擎给出的字段是本次任务的只读事实。你只能引用和解释，不得自行复算、纠正、反驳、替换，也不得用常识、外部万年历或另一套起盘法质疑它。",
    `二、${systemFacts}`,
    "三、人工输入与校准层：用户明确输入的时间、地点、手工四柱、备注、流派校准和三关反馈，按输入值使用；不得擅自改写。三关反馈可以修正解释权重，不能改变引擎事实。",
    "四、LLM 推论层：旺衰、格局、喜忌、用神、主客、类神、应期、事件判断和建议属于可复核推论。置信度、争议点、反查和可推翻条件只能作用于这些推论，不得指向引擎事实。",
    "五、如果输入中两个字段明确互相冲突，只能写“输入字段存在冲突，请回到起盘页核对”，并准确列出冲突字段；不得自行选边、重算或生成第三套值。未发现显式冲突时，不得主动声称排盘、干支、时间转换或盘面字段有误。",
    "六、禁止输出诸如“排盘有误”“干支不对”“某柱应为另一干支”“时间换算错误”“需要重新起盘”等结论。你的职责是解释既有盘面，不是审计排盘引擎。"
  ].join("\n");
}
function buildEngineFactCorrectionPrompt(violation) {
  return [
    "上一版草稿越过了排盘事实权限边界，不能交付。",
    `触发规则：${violation.rule}。问题片段：${violation.excerpt}`,
    "请从头重新生成完整答案，并保持原请求规定的输出格式、标题与顺序。",
    "删除所有对排盘、时间转换、干支、四柱或其他引擎字段的质疑、复算和替换。",
    "只允许调整解释层的置信度、取用、机制、应期条件和现实验证点；不得把排盘事实列为可推翻项。"
  ].join("\n");
}
function sanitizeAiContent(content) {
  return String(content ?? "").replace(/```[a-zA-Z0-9_-]*\s*/g, "").replace(/```/g, "").replace(/[*#`]/g, "").replace(/[ \t]+\n/g, "\n").trim();
}
function asOptionalText(value) {
  if (value === void 0 || value === null) return void 0;
  const text = String(value).trim();
  return text || void 0;
}
const AI_TIMEOUTS = {
  defaultRequestMs: 24e4,
  formalSkeletonMs: 36e4,
  formalSectionMs: 3e5,
  formalOneShotFallbackMs: 42e4,
  formalSkeletonRetryDelayMs: 1500,
  formalSectionRetryDelayMs: 1600
};
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function estimateTokensFromText(text) {
  const normalized = String(text ?? "");
  if (!normalized) return 0;
  const ascii = (normalized.match(/[A-Za-z0-9_.,:;!?'"()[\]{}<>/@#$%^&+=|-]/g) ?? []).length;
  const nonAscii = Math.max(0, normalized.length - ascii);
  return Math.ceil(ascii / 4 + nonAscii * 0.9);
}
function estimateMessagesTokens(messages) {
  return messages.reduce((sum, message) => sum + estimateTokensFromText(message.content) + 6, 0);
}
function logAiTokenTrace(label, messages, usage) {
  const totalChars = messages.reduce((sum, item) => sum + item.content.length, 0);
  const estimatedTokens = estimateMessagesTokens(messages);
  const largestMessage = messages.reduce((largest, item) => item.content.length > largest.content.length ? item : largest, messages[0] ?? { role: "user", content: "" });
  const usageText = usage ? ` usage=${JSON.stringify(usage).slice(0, 240)}` : "";
  console.info(`[AI token trace] ${label} messages=${messages.length} chars=${totalChars} estimatedTokens=${estimatedTokens}${usageText}`);
  if (estimatedTokens >= 28e3) {
    console.warn(`[AI token warning] ${label} estimatedTokens=${estimatedTokens} largestMessageRole=${largestMessage.role} largestMessageChars=${largestMessage.content.length}`);
  }
}
function getFormalProgressContext(inputObj) {
  const requestId = typeof inputObj?.formalRequestId === "string" ? inputObj.formalRequestId.trim() : typeof inputObj?.requestId === "string" ? inputObj.requestId.trim() : "";
  const chartId = typeof inputObj?.chartId === "string" ? inputObj.chartId.trim() : typeof inputObj?.chart?.id === "string" ? inputObj.chart.id.trim() : "";
  return {
    requestId: requestId || void 0,
    chartId: chartId || void 0
  };
}
function isRetriableAiError(error) {
  const text = String(error instanceof Error ? error.message : error ?? "").toLowerCase();
  return [
    "timeout",
    "timed out",
    "abort",
    "429",
    "500",
    "502",
    "503",
    "504",
    "empty content",
    "network",
    "fetch failed",
    "socket",
    "econnreset",
    "temporar"
  ].some((token) => text.includes(token));
}
async function requestRelayCompletion(settings, messages, options = {}) {
  const timeoutMs = options.timeoutMs ?? AI_TIMEOUTS.defaultRequestMs;
  const retries = Math.max(0, options.retries ?? 0);
  const retryDelayMs = Math.max(200, options.retryDelayMs ?? 900);
  const traceLabel = options.traceLabel ?? "ai-request";
  logAiTokenTrace(`${traceLabel}:request`, messages);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const result = await requestRelayCompletionOnce(settings, messages, timeoutMs);
      logAiTokenTrace(`${traceLabel}:response`, messages, result.usage);
      return result.content;
    } catch (error) {
      lastError = error;
      if (attempt >= retries || !isRetriableAiError(error)) throw error;
      await sleep(retryDelayMs * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "AI request failed."));
}
async function requestRelayCompletionStream(settings, messages, onSnapshot, options = {}) {
  const timeoutMs = options.timeoutMs ?? AI_TIMEOUTS.defaultRequestMs;
  const retries = Math.max(0, options.retries ?? 0);
  const retryDelayMs = Math.max(200, options.retryDelayMs ?? 900);
  const traceLabel = options.traceLabel ?? "ai-stream-request";
  logAiTokenTrace(`${traceLabel}:request`, messages);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const result = await requestRelayCompletionStreamOnce(settings, messages, timeoutMs, onSnapshot);
      logAiTokenTrace(`${traceLabel}:response`, messages, result.usage);
      return result.content;
    } catch (error) {
      lastError = error;
      if (attempt >= retries || !isRetriableAiError(error)) throw error;
      await sleep(retryDelayMs * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "AI streaming request failed."));
}
function buildFactReviewRetryMessages(messages, content) {
  const violation = findEngineFactAuthorityViolation(content);
  if (!violation) return null;
  return {
    violation,
    messages: [
      ...messages,
      { role: "assistant", content: content.slice(0, 12e3) },
      { role: "user", content: buildEngineFactCorrectionPrompt(violation) }
    ]
  };
}
async function requestRelayCompletionWithFactReview(settings, messages, system, options = {}) {
  const content = await requestRelayCompletion(settings, messages, options);
  const retry = buildFactReviewRetryMessages(messages, content);
  if (!retry) return content;
  console.warn(`[AI fact authority] ${system} blocked ${retry.violation.rule}: ${retry.violation.excerpt}`);
  const reviewed = await requestRelayCompletion(settings, retry.messages, {
    ...options,
    retries: 0,
    traceLabel: `${options.traceLabel ?? `${system}:ai-request`}:fact-review`
  });
  const repeated = findEngineFactAuthorityViolation(reviewed);
  if (repeated) {
    console.error(`[AI fact authority] ${system} repeated ${repeated.rule}: ${repeated.excerpt}`);
    throw new Error("AI 输出触碰了排盘事实边界，已停止展示，请重试。");
  }
  return reviewed;
}
async function requestRelayCompletionStreamWithFactReview(settings, messages, system, onSnapshot, options = {}) {
  const run = async (candidateMessages, traceLabel) => {
    let blockedSnapshot = false;
    return requestRelayCompletionStream(settings, candidateMessages, (snapshot) => {
      if (blockedSnapshot) return;
      const violation = findEngineFactAuthorityViolation(snapshot);
      if (violation) {
        blockedSnapshot = true;
        console.warn(`[AI fact authority] ${system} blocked streaming snapshot ${violation.rule}: ${violation.excerpt}`);
        return;
      }
      onSnapshot(snapshot);
    }, { ...options, traceLabel });
  };
  const baseTraceLabel = options.traceLabel ?? `${system}:ai-stream-request`;
  const content = await run(messages, baseTraceLabel);
  const retry = buildFactReviewRetryMessages(messages, content);
  if (!retry) return content;
  console.warn(`[AI fact authority] ${system} retrying ${retry.violation.rule}: ${retry.violation.excerpt}`);
  const reviewed = await run(retry.messages, `${baseTraceLabel}:fact-review`);
  const repeated = findEngineFactAuthorityViolation(reviewed);
  if (repeated) {
    console.error(`[AI fact authority] ${system} repeated ${repeated.rule}: ${repeated.excerpt}`);
    throw new Error("AI 输出触碰了排盘事实边界，已停止展示，请重试。");
  }
  return reviewed;
}
async function generatePhasedFinalReport(system, settings, inputObj, progressTarget, progressContext) {
  const variant = resolveFinalReportVariant(system, inputObj);
  emitFormalProgress(progressTarget, {
    phase: "skeleton_start",
    system,
    variant,
    ...progressContext,
    reportText: ""
  });
  const skeleton = sanitizeAiContent(await requestRelayCompletionWithFactReview(settings, [
    {
      role: "system",
      content: buildAiSystemPrompt(system, settings.style, "deep")
    },
    {
      role: "user",
      content: buildAiUserPrompt(system, settings.useLibrary, settings.usePersonalRules, {
        ...inputObj,
        phase: "final_skeleton"
      })
    }
  ], system, {
    timeoutMs: AI_TIMEOUTS.formalSkeletonMs,
    retries: 1,
    retryDelayMs: AI_TIMEOUTS.formalSkeletonRetryDelayMs,
    traceLabel: `${variant}:formal_skeleton`
  }));
  if (!skeleton.trim()) {
    throw new Error("正式骨架生成失败，请稍后重试。");
  }
  emitFormalProgress(progressTarget, {
    phase: "skeleton_done",
    system,
    variant,
    ...progressContext,
    reportText: ""
  });
  const content = await expandFinalReportBySections(variant, settings, inputObj, skeleton, system, progressTarget, progressContext);
  emitFormalProgress(progressTarget, {
    phase: "complete",
    system,
    variant,
    ...progressContext,
    reportText: content
  });
  return {
    content,
    formalSkeleton: skeleton
  };
}
const MAX_DEEP_RULE_PROMPT_CHARS = 36e3;
const MAX_LIBRARY_PROMPT_CHARS = 12e3;
const MAX_LIBRARY_CHUNK_CHARS = 720;
function capPromptContext(value, maxChars, label) {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}

【${label}已按上下文预算截断，优先保留高相关内容。】`;
}
function getDeepRulePromptContext(system, phase, input) {
  try {
    const moduleMap = { bazi: "bazi", liuyao: "liuyao", daliuren: "daliuren" };
    const mappedSystem = moduleMap[system] ?? system;
    const facts = extractDeepRuleFacts(mappedSystem, input);
    const triggered = matchDeepRules(mappedSystem, { ...input, _facts: facts }, void 0, phase);
    if (triggered.length === 0) return "";
    const context = formatDeepRuleEvidencePrompt({ system: mappedSystem, phase, facts, triggeredRules: triggered });
    return capPromptContext([
      context,
      "",
      "══════【解读输出要求】══════",
      "1. 每条判断必须按以下链路输出：",
      "   【盘面事实】→ fact:xxx → 【触发规则】→ rule:xxx → 【机制解释】→ 【例外修正，如有】→ 【结论边界】",
      "2. 示例格式。",
      "   [fact:fact_bazi_symbol_005] 日主庚金,月令寅木 → [rule:ziping_yueling_wei_gang_001] 月令为纲 → 寅月木旺,庚金失令偏弱 → 例外:若从格则不适用(此处非从格 → 结论:身弱需喜土金运",
      "3. 每条判断必须标注对应 rule id 和 fact id 作为依据——缺一不可。",
      "4. 遇例外提示 exception_hints)必须修正判断，标注修正后的结论。不可忽略。",
      "5. 缺失信息(missingFacts)不可自行脑补——明确标注【信息不足】并说明影响哪些判断。",
      "6. 优先级按 priority 执行——高关联规则覆盖低关联规则。",
      "7. 规则来源(sources)在引用古籍原文时必须注明书名和章节。",
      "8. 每个结论必须写明边界条件——在什么情况下此结论不成立。"
    ].join("\n"), MAX_DEEP_RULE_PROMPT_CHARS, "深层规则证据");
  } catch {
    return "";
  }
}
function buildAiSystemPrompt(system, style, depth) {
  const systemName = system === "bazi" ? "八字" : system === "liuyao" ? "六爻" : "大六壬";
  const styleText = {
    professional: "专业、克制、可验证",
    gentle: "温和、清晰、重边界",
    classical: "偏古法表述，但保留现代可读。",
    business: "结构化、适合交付"
  };
  const depthText = {
    brief: "简短，优先结论",
    deep: "详细，说明依据",
    report: "报告式，分层展开"
  };
  return [
    `你是给职业命理师使用${systemName}辅助分析引擎。`,
    buildEngineFactAuthorityGuardrails(system),
    `输出风格${styleText[style] || styleText.professional}。`,
    `输出深度${depthText[depth] || depthText.deep}。`,
    "要求：专业、克制、可验证；不要绝对化；不要替代医疗、法律、投资建议；不要编造盘中不存在的字段。",
    "若资料不足，要明确指出缺口，并给出下一步应补充的字段。",
    "输出结构必须稳定，严格按用户提示的固定骨架作答，不要临场改标题或改顺序。",
    "最终输出给用户时不要使用星号、井号、反引号、代码块或 Markdown 装饰；标题使用纯文本编号。",
    "正式断命默认写得很详细，目标约 6000 字左右；至少写完整总论、结构拆解、验证、边界、风险、追问方向，不要只写提纲。",
    "如果信息不足，也要展开说明不足在哪里、会影响哪些判断、下一步要补哪些盘面字段或现实反馈。"
  ].join("\n");
}
function formatEngineNow() {
  const now = /* @__PURE__ */ new Date();
  const date = now.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour12: false });
  const time = now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  return `${date} ${time}`;
}
const rulePackLabels = {
  bazi_ziping: "八字·子平格局",
  bazi_wangshuai: "八字·旺衰扶抑",
  bazi_tiaohou: "八字·调候病。",
  liuyao_najia: "六爻·纳甲实战",
  daliuren_keti: "大六壬·课体三传类。"
};
function getRulePacks(system, input) {
  if (system === "liuyao") return ["liuyao_najia"];
  if (system === "daliuren") return ["daliuren_keti"];
  const views = getBaziInterpretViews(input);
  const selected = views.length > 0 ? views : ["zitping", "wangshuai", "tiaohou"];
  const packs = /* @__PURE__ */ new Set();
  for (const view of selected) {
    if (view === "zitping") packs.add("bazi_ziping");
    if (view === "wangshuai") packs.add("bazi_wangshuai");
    if (view === "tiaohou") packs.add("bazi_tiaohou");
  }
  return [...packs];
}
function getRulePackTerms(system, input) {
  return getRulePacks(system, input).flatMap((pack) => {
    if (pack === "bazi_ziping") return ["子平", "格局", "月令", "成格", "破格"];
    if (pack === "bazi_wangshuai") return ["旺衰", "扶抑", "身旺", "身弱", "日主强弱"];
    if (pack === "bazi_tiaohou") return ["调候", "寒暖", "燥湿", "病药"];
    if (pack === "liuyao_najia") return ["纳甲", "用神", "世应", "动爻", "日月"];
    return ["四课", "三传", "课体", "类神", "天将"];
  });
}
function ruleBelongsToPack(rule, packs) {
  const school = String(rule.school ?? "").toLowerCase();
  return packs.some((pack) => {
    if (pack === "bazi_ziping") return school.includes("geju") || school.includes("ziping") || school.includes("子平") || school.includes("格局");
    if (pack === "bazi_wangshuai") return school.includes("wangshuai") || school.includes("旺衰") || school.includes("扶抑");
    if (pack === "bazi_tiaohou") return school.includes("tiaohou") || school.includes("调候");
    if (pack === "liuyao_najia") return school.includes("najia") || school.includes("六爻") || school.includes("纳甲");
    return school.includes("keti") || school.includes("leishen") || school.includes("六壬") || school.includes("课体") || school.includes("类神");
  });
}
function getRuleContext(system, domain, input) {
  const repo = getRepository();
  const packs = getRulePacks(system, input);
  const statsByRuleId = new Map(repo.listRuleStats().map((item) => [item.ruleId, item]));
  const rules2 = repo.listRules().filter((rule) => rule.enabled && rule.system === system).filter((rule) => rule.domain === domain || rule.domain === "other").filter((rule) => ruleBelongsToPack(rule, packs)).slice(0, 12);
  const packLine = packs.map((pack) => rulePackLabels[pack]).join("。");
  if (rules2.length === 0) {
    return `

当前规则包：${packLine}。
没有命中同领域规则，请明确说明规则库不足，不要虚构规则。`;
  }
  const lines = rules2.map((rule, index) => {
    const stats = statsByRuleId.get(rule.id);
    const statText = stats ? `命中${stats.hitCount}/部分${stats.partialCount}/不准${stats.missedCount}/作废${stats.voidCount}，建议权${stats.suggestedWeight ?? "-"}` : "暂无验证统计";
    const action = rule.actions.find((item) => item.type === "create_prediction");
    const evidence = Array.isArray(rule.evidence) ? rule.evidence.slice(0, 3).join("。") : "";
    return `【规${index + 1}${rule.id}${rule.school}${rule.domain}/${rule.signal}｜权${rule.weight}${statText}】
判断${action?.contentTemplate || rule.name}
依据${evidence || rule.name}`;
  });
  return `

当前规则包：${packLine}。
以下规则为本次候选依据。必须区分“盘面事实、规则推论、现实待验证”，不要把候选规则写成绝对结论：
${lines.join("\n---\n")}`;
}
function resolveFinalReportVariant(system, inputObj) {
  if (system === "bazi" && (inputObj?.synastryMode || inputObj?.mode === "synastry")) return "bazi_synastry";
  return system;
}
function getFinalPromptSystem(variant) {
  return variant === "bazi_synastry" ? "bazi" : variant;
}
function getFinalSectionSpecs(variant) {
  if (variant === "bazi") {
    return [
      { key: "bazi_summary", title: "定盘与视角断语", headings: ["1. 验盘结论", "2. 视角断语"], objective: "压实核心定盘、格局争议、已选视角主判断和命局主线。", targetLength: "1200 到 1800 字", focusHints: ["先写高密度定盘摘要", "只展开已选视角", "争议点写清默认值与推翻条件"], fallbackKeywords: ["核心定盘", "三关反馈校正", "结构主线", "用神分层", "格局", "调候", "通关"] },
      { key: "bazi_relatives", title: "性格与六亲", headings: ["3. 性格拆解", "4. 六亲拆解"], objective: "展开行为风格、情绪机制、关系处理方式，以及父母、手足、配偶、子女等六亲线索。", targetLength: "1200 到 1800 字", focusHints: ["性格写做事、情绪、关系边界", "六亲写依据、互动模式、触发点和不确定项", "避免空泛安慰"], fallbackKeywords: ["性格判断", "六亲判断", "三关反馈校正", "结构主线", "风险边界"] },
      { key: "bazi_timing", title: "年龄与岁运", headings: ["5. 年龄与应期", "6. 大运流年"], objective: "把少青中晚四段、当前年龄阶段重点、大运主题、流年触发和应事窗口写清楚。", targetLength: "1100 到 1700 字", focusHints: ["年龄段必须拆开", "大运定主题，流年定触发", "低置信度窗口显式降级"], fallbackKeywords: ["岁运主线", "结构主线", "风险边界", "时间锚点", "验证"] },
      { key: "bazi_risk", title: "风险与验证", headings: ["7. 风险与验证"], objective: "说明最稳的点、低置信度点、追问验证点，以及何时需要回到三关或重新生成解释。", targetLength: "700 到 1100 字", focusHints: ["风险是边界管理，不是恐吓", "验证点要能直接问用户", "写清重新校准解释的条件"], fallbackKeywords: ["风险边界", "报告展开指令", "三关反馈校正", "低置信度", "待验证"] }
    ];
  }
  if (variant === "bazi_synastry") {
    return [
      { key: "synastry_overview", title: "关系总论与双方摘要", headings: ["1. 合盘总论", "2. 双方命盘摘要"], objective: "压实关系主轴、吸引点、压力点和双方定盘。", targetLength: "1100 到 1600 字", focusHints: ["总论先写关系主轴", "双方摘要必须分开", "写清双方资源与压力"], fallbackKeywords: ["双方定盘", "关系主轴", "吸引机制", "冲突机制", "长期稳定"] },
      { key: "synastry_mechanism", title: "吸引、冲突与关系类型", headings: ["3. 吸引机制", "4. 冲突机制", "5. 关系类型专项"], objective: "展开双方靠近、拉扯以及当前关系类型里的典型互动方式。", targetLength: "1300 到 1900 字", focusHints: ["每个机制都写是谁影响谁", "关系类型贴当前关系", "冲突中保留缓冲条件"], fallbackKeywords: ["吸引机制", "冲突机制", "关系主轴", "三关反馈校正"] },
      { key: "synastry_stability", title: "长期稳定与时间触发", headings: ["6. 长期稳定", "7. 大运流年触发"], objective: "写清长期稳定性、维持成本、触发因素以及双方运势如何推拉关系窗口。", targetLength: "1000 到 1500 字", focusHints: ["区分结构稳定与现实成本", "运势触发写双方各自作用", "只写条件与倾向"], fallbackKeywords: ["长期稳定", "岁运触发", "风险边界", "关系主轴"] },
      { key: "synastry_calibration", title: "反馈修正与相处策略", headings: ["8. 过三关反馈修正", "9. 相处策略", "10. 不确定项"], objective: "吸收三关反馈，给出可执行策略，并明确不能硬断的部分。", targetLength: "900 到 1300 字", focusHints: ["先吸收反馈，再给策略", "策略要可执行、可验证", "不确定项说清缺什么"], fallbackKeywords: ["三关反馈校正", "相处策略", "风险边界", "待验证"] }
    ];
  }
  if (variant === "liuyao") {
    return [
      { key: "liuyao_overview", title: "卦象摘要与核心判断", headings: ["1. 卦象摘要", "2. 核心判断"], objective: "压实本卦、变卦、用神、世应与主要矛盾，再给正式解卦主判断。", targetLength: "900 到 1300 字", focusHints: ["卦象摘要压成主线", "核心判断贴问事", "争议取用写默认值与改判条件"], fallbackKeywords: ["核心定卦", "用神定位", "世应关系", "动变链路", "成败条件"] },
      { key: "liuyao_evidence", title: "盘面依据", headings: ["3. 依据"], objective: "讲透用神、世应、动变、月建、日辰、冲合生克与应期链路。", targetLength: "1100 到 1600 字", focusHints: ["依据必须是链路", "写清动因、转折、结果", "默认沿用骨架，不重取用神"], fallbackKeywords: ["用神定位", "世应关系", "动变链路", "应期主线", "成败条件"] },
      { key: "liuyao_validation", title: "验证与边界", headings: ["4. 可验证点", "5. 风险边界"], objective: "写清现实验证点、未来观察窗口，以及何时需要回到三关或重解。", targetLength: "800 到 1200 字", focusHints: ["验证点要能问用户", "风险边界清楚", "低把握点不能装高把握"], fallbackKeywords: ["风险边界", "报告展开指令", "三关反馈校正", "应期主线", "待验证"] }
    ];
  }
  return [
    { key: "daliuren_overview", title: "课式摘要与核心判断", headings: ["1. 课式摘要", "2. 核心判断"], objective: "压实主客、类神、四课三传和课体主轴，再给正式断课核心结论。", targetLength: "900 到 1300 字", focusHints: ["课式摘要讲清课体和主客状态", "核心判断贴问事", "不要重新改主客或类神"], fallbackKeywords: ["核心定课", "主客定位", "类神定位", "四课机制", "三传推进"] },
    { key: "daliuren_evidence", title: "盘面依据", headings: ["3. 依据"], objective: "讲透四课、三传、天将、旬空、主客、类神与应期如何共同指向结论。", targetLength: "1100 到 1600 字", focusHints: ["依据追溯到四课、三传或天将", "写成发端、推进、归宿链路", "有例外条件时写明"], fallbackKeywords: ["主客定位", "类神定位", "四课机制", "三传推进", "天将修正", "应期主线"] },
    { key: "daliuren_validation", title: "验证与边界", headings: ["4. 可验证点", "5. 风险边界"], objective: "写清现实可验证条目、应期窗口和解释重判边界。", targetLength: "800 到 1200 字", focusHints: ["验证点对应现实", "边界写清何时回三关重新校准解释", "低置信度显式降级"], fallbackKeywords: ["风险边界", "报告展开指令", "三关反馈校正", "应期主线", "低置信度", "待验证"] }
  ];
}
function buildFinalSectionDirective(variant) {
  if (variant === "bazi_synastry") return "这是双人合盘，不是单人本命。每个强结论都要说明是谁影响谁、在哪个关系机制上发生。";
  if (variant === "liuyao") return "这是在展开已确认的正式解卦，不是重新起卦或重新取用神。默认沿用骨架中的用神、世应和动变链路。";
  if (variant === "daliuren") return "这是在展开已确认的正式断课，不是重新定主客、类神或三传。默认沿用骨架中的主客、类神和应期主线。";
  return "这是在展开已确认的正式断命，不是重新定盘。默认沿用骨架中的核心定盘、主线、分层和置信度。";
}
function formatThreePassVerdict(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return "待标记";
  if (text === "right" || text.includes("对") || text.includes("正确") || text.includes("命中")) return "对";
  if (text === "partial" || text.includes("部分")) return "部分";
  if (text === "wrong" || text.includes("不对")) return "不对";
  return text;
}
function normalizeSkeletonLine(line) {
  return line.replace(/^(\d+[\.\、])\s*/g, "").replace(/^[-•]\s*/g, "").trim();
}
function buildAiUserPrompt(system, useLibrary, usePersonalRules, input) {
  const inputObj = input;
  const domain = inputObj?.questionDomain || inputObj?.domain || "other";
  const libraryContext = useLibrary ? getLibraryContext(system, domain, inputObj) : "";
  const libraryNote = useLibrary ? "可参考资料库片段，但不可编造未提供原文。" : "当前不调用资料库。";
  const ruleNote = usePersonalRules ? getRuleContext(system, domain, inputObj) : "当前不调用个人规则。";
  const engineNow = formatEngineNow();
  if (system === "liuyao" && inputObj?.phase === "three_pass") return buildLiuyaoThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "liuyao" && inputObj?.phase === "final_skeleton") return buildLiuyaoFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "liuyao" && inputObj?.phase === "final") return buildLiuyaoFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "liuyao" && inputObj?.phase === "follow_up") return buildLiuyaoFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "daliuren" && inputObj?.phase === "three_pass") return buildDaliurenThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "daliuren" && inputObj?.phase === "final_skeleton") return buildDaliurenFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "daliuren" && inputObj?.phase === "final") return buildDaliurenFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "daliuren" && inputObj?.phase === "follow_up") return buildDaliurenFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext);
  if (system === "bazi" && (inputObj?.synastryMode || inputObj?.mode === "synastry")) {
    if (inputObj?.phase === "final_skeleton") return buildBaziSynastryFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
    return buildBaziSynastryPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
  }
  if (system === "bazi" && inputObj?.phase === "three_pass") return buildBaziThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
  if (system === "bazi" && inputObj?.phase === "final_skeleton") return buildBaziFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
  if (system === "bazi" && inputObj?.phase === "final") return buildBaziFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
  if (system === "bazi" && inputObj?.phase === "follow_up") return buildBaziFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow);
  const deepRuleContext = getDeepRulePromptContext(system, "final", inputObj);
  const lead = system === "liuyao" ? "请基于以下六爻盘面、人工备注和预测卡生成专业解读。" : system === "daliuren" ? "请基于以下大六壬盘式、人工备注和预测卡生成专业解读。" : "请基于以下八字命盘和预测卡生成专业解读。";
  return [lead, libraryNote, ruleNote, deepRuleContext, libraryContext, JSON.stringify(inputObj, null, 2)].filter(Boolean).join("\n\n");
}
function buildBaziThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const calibration = summarizeBaziCalibration(inputObj);
  const views = summarizeBaziViews(inputObj);
  const timeAnchor = summarizeBaziTimeAnchor(inputObj);
  const deepRuleContext = getDeepRulePromptContext("bazi", "three_pass", inputObj);
  const identityContext = buildBaziIdentityPrompt(inputObj);
  const relativeGuardrails = buildBaziRelativeGuardrails(inputObj);
  const mechanismGuardrails = buildBaziMechanismGuardrails(inputObj);
  return [
    identityContext,
    "你现在只做八字过三关，目标是验证命盘与历史应事的贴合度，不要进入正式断命。",
    "先完成内部命理链路：四柱结构、月令、日主旺衰、格局候选、喜用、调候、通关、六亲定位、大运流年触发点。",
    `引擎当前时间${engineNow}。当前时间是引擎给出的事实，不要自行猜测或改写。`,
    calibration ? `当前人工校准与流派：${calibration}。过三关必须按这份校准去验，不要忽略。` : "当前未提供人工校准，请先按系统默认判断，再标明待复核项。",
    timeAnchor ? `时间锚点${timeAnchor}。过三关的岁运与年龄判断必须按这个年份，不要用当前系统时间。` : "",
    views ? `本次解读视角${views}。若多选，则分别从这些视角给出对应判断，不要混写。` : "",
    "术语小抄：从强、从弱是特殊格局候选，必须先看是否有真从条件；调候只管寒暖燥湿，不替代扶抑；通关只管化解相战，不替代喜用；格局是结构判断，不等于旺衰。",
    ...buildBaziReportStructure(inputObj),
    "输出必须是 JSON 数组，禁止 Markdown、解释段落或代码块。",
    "每条至少包含：statement、timeWindow、domain、people、anchorFields、evidence、confidence、whyThisIsNotGeneric、ifWrongReconsider。",
    "statement 要写成可被验证的具体历史事件，不要只写抽象名词。",
    "anchorFields 必须包含 2 到 4 个盘内字段名或组合点。",
    "evidence 必须说明这些字段如何共同指向该历史事件，不要只堆术语。",
    "ifWrongReconsider 要写用户判错后应优先复核的命理环节。",
    buildThreePassQualityGate("八字"),
    mechanismGuardrails,
    relativeGuardrails,
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    JSON.stringify(inputObj, null, 2)
  ].filter(Boolean).join("\n\n");
}
function buildBaziSynastryPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const phase = String(inputObj?.phase || "final");
  const chart = inputObj?.chart ?? {};
  const relationshipType = inputObj?.relationshipType || chart?.relationshipType || "relationship";
  const question = inputObj?.question || chart?.question || "";
  const deepRuleContext = getDeepRulePromptContext("bazi", phase === "three_pass" ? "three_pass" : phase === "follow_up" ? "follow_up" : "final", inputObj);
  const identityContext = buildBaziSynastryIdentityPrompt(inputObj);
  const base = [
    identityContext,
    "You are doing Bazi synastry for a professional consultant. Output in Chinese.",
    `Engine current time: ${engineNow}. Do not invent a different current date.`,
    `Relationship type: ${relationshipType}. Question: ${question}.`,
    "This is a two-person chart. Do not read it as a single-person natal report.",
    "Always compare both charts from multiple angles: day masters, day branches / spouse palaces, month commands, ten-god projections, useful gods, climate/Tiaohou, strength balance, branch clashes/combinations/harm/punishment, timing triggers, and real-world relationship type.",
    "Avoid absolute conclusions. For every strong conclusion, state the chart basis, mechanism, exception or uncertainty, and what real feedback would confirm or overturn it.",
    "Do not replace Bazi logic with psychology only. Psychology-style advice is allowed only after chart evidence is stated.",
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext
  ];
  if (phase === "three_pass") {
    return [
      ...base,
      "Task: generate relationship calibration checks before final synastry.",
      "Return JSON array only. No Markdown, no extra prose.",
      "Each item must contain: id, statement, timeWindow, domain, people, evidence, confidence, whyThisIsNotGeneric, ifWrongReconsider.",
      "Checks must be verifiable relationship facts, such as attraction pattern, conflict pattern, communication rhythm, family pressure, repeated distance/approach cycle, money/work boundary, or timing of relationship change.",
      "Do not ask for future predictions yet. These are past/current verification points.",
      JSON.stringify(inputObj, null, 2)
    ].filter(Boolean).join("\n\n");
  }
  if (phase === "follow_up") {
    const finalContext = buildFinalFollowUpContext(inputObj, "八字合盘");
    return [
      ...base,
      "Task: answer the follow-up question using the already established synastry chain.",
      finalContext,
      "追问的第一原则：这是对正式合盘的延展，不是重新合盘。必须沿用正式合盘上下文里的双方定盘、关系主轴、吸引机制、冲突机制、长期稳定性和边界。",
      "如果用户的新描述与正式合盘上下文冲突，不要直接改判；先指出冲突，再说明需要回到三关反馈或重新生成正式合盘。",
      `Follow-up question: ${inputObj?.followUpQuestion || ""}`,
      "Keep the answer concrete: direct answer, chart evidence, mechanism, likely timing/trigger, exception, and what the consultant should ask the client next.",
      stringifyCompactBaziSynastryInput(inputObj)
    ].filter(Boolean).join("\n\n");
  }
  const formalSkeleton = typeof inputObj?.formalSkeleton === "string" ? inputObj.formalSkeleton.trim() : "";
  return [
    ...base,
    "Task: write a full formal Bazi synastry report in Chinese.",
    formalSkeleton ? `【内部合盘骨架】
${formalSkeleton}` : "【内部合盘骨架】\n本次未生成骨架。正式合盘必须自行先建立双方定盘、关系主轴、冲合机制、长期风险和验证点，再展开。",
    "正式合盘必须沿用内部合盘骨架的关系主轴、吸引机制、冲突机制、长期稳定性和置信度；如需调整解释结论，必须先说明依据，且不得改动双方排盘事实。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "Required structure:",
    "1. 合盘总论：这段关系的主轴、吸引点、压力点、是否适合长期发展。",
    "2. 双方命盘摘要：分别说明两个人的日主、月令、强弱、格局/用神倾向，不要混成一个人。",
    "3. 吸引机制：哪些五行、十神、宫位、合象或互补让双方靠近。",
    "4. 冲突机制：哪些冲合刑害破、喜忌差异、节奏差异或现实压力造成消耗。",
    "5. 关系类型专项：按恋爱、婚姻、合作、亲子、朋友、同事、师徒等当前关系类型单独分析，不要套同一模板。",
    "6. 长期稳定性：能否长期、靠什么维持、最怕什么触发。",
    "7. 大运流年触发：双方各自运势如何影响关系窗口，哪些年份更容易推进或冲突。",
    "8. 过三关反馈修正：逐条吸收用户标记的对/部分/不对，不得无视反馈。",
    "9. 相处策略：给咨询师可落地的沟通、边界、决策和验证问题。",
    "10. 不确定项：明确还需要补充哪些现实信息或出生准确性信息。",
    stringifyCompactBaziSynastryInput(inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildBaziSynastryFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const chart = inputObj?.chart ?? {};
  const relationshipType = inputObj?.relationshipType || chart?.relationshipType || "relationship";
  const question = inputObj?.question || chart?.question || "";
  const deepRuleContext = getDeepRulePromptContext("bazi", "final", inputObj);
  const identityContext = buildBaziSynastryIdentityPrompt(inputObj);
  return [
    identityContext,
    "你现在只生成正式合盘前的内部合盘骨架，不是正式报告。目标是先把双方结构和关系机制压实，再交给下一步展开。",
    `引擎当前时间${engineNow}。关系类型：${relationshipType}。问题：${question}。`,
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "必须严格包含以下标题，标题不可增删改名：",
    "1. 双方定盘",
    "2. 三关反馈校正",
    "3. 关系主轴",
    "4. 吸引机制",
    "5. 冲突机制",
    "6. 长期稳定。",
    "7. 岁运触发",
    "8. 风险边界",
    "9. 报告展开指令",
    "每个标题下写短句要点，每条要点必须包含：结论、双方盘面依据、关系机制、置信度、解释结论的可推翻条件；可推翻条件不得指向排盘字段。",
    "双方定盘必须分别说明两个人的日主、月令、强弱、格局/用神倾向，不要混成一个人。",
    "关系主轴必须压成 2 到 4 条，不要散点罗列。",
    "吸引机制和冲突机制必须写清双方哪一方触发哪一方，不要只写抽象合冲。",
    "三关反馈校正必须逐条吸收用户标记：命中如何加权，部分如何修正，不对如何反查关系解释；不得借反馈修改排盘字段。",
    "岁运触发必须区分双方各自大运、流年触发和关系事件窗口，不得绝对化。",
    "报告展开指令要告诉下一步哪些结论必须重点展开，哪些只能低置信度呈现，哪些必须追问验证。",
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactBaziSynastryInput(inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildBaziFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const calibration = summarizeBaziCalibration(inputObj);
  const views = summarizeBaziViews(inputObj);
  const timeAnchor = summarizeBaziTimeAnchor(inputObj);
  const deepRuleContext = getDeepRulePromptContext("bazi", "final", inputObj);
  const identityContext = buildBaziIdentityPrompt(inputObj);
  const relativeGuardrails = buildBaziRelativeGuardrails(inputObj);
  const mechanismGuardrails = buildBaziMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "八字");
  const fullPlateSummary = buildBaziFullPlateSummary(inputObj);
  return [
    identityContext,
    fullPlateSummary,
    "你现在只生成正式断命前的【内部断命骨架】，不是正式报告。目标是先把命局判断压实，再交给下一步展开。",
    `引擎当前时间${engineNow}。当前时间是引擎给出的事实，不要自行猜测或改写。`,
    calibration ? `当前人工校准与流派：${calibration}。骨架必须优先沿用；若与系统默认冲突，先写冲突点和采用理由。` : "当前未提供人工校准，请先按系统默认判断，并把待复核点写进骨架。",
    timeAnchor ? `时间锚点${timeAnchor}。岁运、年龄、应期都按这个年份锁定，不要改用系统当前时间。` : "",
    views ? `本次解读视角${views}。骨架中必须分别给出各视角的主判断，不要混写。` : "默认使用子平、旺衰、调候三视角。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰；只写骨架，不要写成面向客户的长篇报告。",
    "必须严格包含以下标题，标题不可增删改名：",
    "1. 核心定盘",
    "2. 三关反馈校正",
    "3. 结构主线",
    "4. 用神分层",
    "5. 性格高密度判。",
    "6. 六亲高密度判。",
    "7. 岁运主线",
    "8. 风险边界",
    "9. 报告展开指令",
    "每个标题下都要写成短句要点，每条要点必须包含：结论、盘面依据、机制、置信度、解释结论的可推翻条件；可推翻条件不得指向排盘字段。",
    "核心定盘必须明确：日主强弱、月令主轴、格局候选、喜神、忌神、调候、通关、最大争议点。",
    "三关反馈校正必须逐条吸收用户标记：对的如何加权，部分的如何修正，不对的如何反查解释链路；不得借反馈修改排盘字段，也不得把不对项原样带入正式结论。",
    "结构主线要把命局压成 2 到 4 条主轴，不要散点罗列。",
    "用神分层必须区分格局用神、扶抑用神、调候用神、通关用神，不能互相替代。",
    "性格和六亲只写高密度结论，不写安慰性空话；每个结论都要能在正式报告中展开成证据链。",
    "岁运主线必须区分原局伏点、大运主题、流年触发，不得直接报绝对年份。",
    "报告展开指令要告诉下一步：哪些结论必须重点展开，哪些只能低置信度呈现，哪些必须作为追问验证点。",
    mechanismGuardrails,
    relativeGuardrails,
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("bazi", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildBaziFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const calibration = summarizeBaziCalibration(inputObj);
  const views = summarizeBaziViews(inputObj);
  const timeAnchor = summarizeBaziTimeAnchor(inputObj);
  const deepRuleContext = getDeepRulePromptContext("bazi", "final", inputObj);
  const identityContext = buildBaziIdentityPrompt(inputObj);
  const relativeGuardrails = buildBaziRelativeGuardrails(inputObj);
  const mechanismGuardrails = buildBaziMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "八字");
  const formalSkeleton = typeof inputObj?.formalSkeleton === "string" ? inputObj.formalSkeleton.trim() : "";
  const fullPlateSummary = buildBaziFullPlateSummary(inputObj);
  return [
    identityContext,
    fullPlateSummary,
    "请基于八字命盘、人工校准、资料库规则、过三关反馈和内部断命骨架生成正式断命报告。",
    `引擎当前时间${engineNow}。当前时间是引擎给出的事实，不要自行猜测或改写。`,
    calibration ? `当前人工校准与流派：${calibration}。正式断命必须沿用，不要把它当成可忽略的备注。` : "当前未提供人工校准，请先按系统默认判断，并明确哪些点仍需复核。",
    timeAnchor ? `时间锚点${timeAnchor}。岁运、年龄、应期都按这个年份锁定，不要改用系统当前时间。` : "",
    views ? `本次解读视角${views}。若多选，请分别成段输出，彼此不要互相混写。` : "默认使用子平、旺衰、调候三视角。",
    formalSkeleton ? `【内部断命骨架】
${formalSkeleton}` : "【内部断命骨架】\n本次未生成骨架。正式报告必须自行先建立核心定盘、反馈校正、结构主线和岁运主线，再展开。",
    "正式报告必须沿用内部断命骨架的核心定盘、主线和置信度；若你要改判，必须先写明改判原因、依据和对三关反馈的处理。",
    "不要把正式报告写成资料汇编或性格作文。每个模块都要回扣骨架里的主线、盘面依据、机制和解释结论的可推翻条件；排盘事实本身不可推翻。",
    "报告开头先写“定盘摘要”，用 5 到 8 条高密度要点交代骨架结论，再进入各章节展开。",
    "字数目标：尽量写到 6000 字左右，至少要有完整总论、结构、性格、六亲、岁运、验证、风险、追问八个层面，不要只写短结论。",
    "术语要求：从强、从弱是格局候选，调候是寒暖燥湿的气候判断，通关是相战化解，不要把这些词混成一个意思；如果默认值和人工校准冲突，先说明差异再给判断。",
    mechanismGuardrails,
    ...buildBaziReportStructure(inputObj),
    ...buildBaziViewGuardrails(inputObj),
    "视角段必须只写被选中的流派，不要补写未选流派。",
    "性格部分要细到做事风格、情绪反应、决策习惯、压力下表现、关系处理方式、对权威和规则的态度、是否容易先忍后爆。",
    "六亲部分要分别写父母、手足、配偶、子女、祖辈的重点，并说明更像哪一类互动模式。每一亲必须写“定位依据 / 强弱状态 / 互动模式 / 应期触发 / 不确定项”。",
    relativeGuardrails,
    "年龄部分必须按少年、青年、中年、晚年分段，并写当前所处阶段的侧重点。",
    "大运流年要写出具体触发点、窗口、应事方向、以及为什么是这一运而不是下一运。",
    "格局争议要明确列出默认值、争议点、推翻条件和人工校准如何介入。",
    "不要把追问阶段内容当成新的正式证据；正式断命只以命盘、三关反馈和人工校准为主。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("bazi", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildBaziFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext, engineNow) {
  const calibration = summarizeBaziCalibration(inputObj);
  const views = summarizeBaziViews(inputObj);
  const timeAnchor = summarizeBaziTimeAnchor(inputObj);
  const deepRuleContext = getDeepRulePromptContext("bazi", "follow_up", inputObj);
  const identityContext = buildBaziIdentityPrompt(inputObj);
  const relativeGuardrails = buildBaziRelativeGuardrails(inputObj);
  const mechanismGuardrails = buildBaziMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "八字");
  const finalContext = buildFinalFollowUpContext(inputObj, "八字");
  const fullPlateSummary = buildBaziFullPlateSummary(inputObj);
  return [
    identityContext,
    fullPlateSummary,
    "请基于已经验证过的八字断命链路回答追问。",
    finalContext,
    "追问的第一原则：这是对正式断命的延展，不是重新断命。必须沿用正式报告上下文里的核心定盘、主线、置信度和边界。",
    "如果用户的问题与正式报告上下文冲突，不要直接重判；先指出冲突，再说明需要回到三关反馈、人工校准或重新生成正式报告。",
    "回答必须继承三关反馈和人工校准；如果追问年龄与当前年龄不匹配，要提醒但仍可给出有限参考。",
    `引擎当前时间${engineNow}。当前时间是引擎给出的事实，不要自行猜测或改写。`,
    calibration ? `当前人工校准与流派：${calibration}。追问必须沿用，不得重新默认重判。` : "当前未提供人工校准，请注明追问参考的是系统默认还是用户修正。",
    timeAnchor ? `时间锚点${timeAnchor}。追问的岁运、年龄和应期必须沿用这个年份，不要切到当前系统时间。` : "",
    views ? `本次解读视角${views}。追问时应沿用已选视角，并按视角分别给答，不要偷偷切换或混写。` : "",
    "术语要求：追问也要沿用同一套定义，不能把调候说成扶抑，把通关说成喜用。",
    mechanismGuardrails,
    ...buildBaziReportStructure(inputObj),
    "每一项都要具体，尽量给出时间窗、触发条件、对应十神或岁运，不要一句话带过；未选视角不要补写。",
    relativeGuardrails,
    ...buildBaziViewGuardrails(inputObj),
    "不要把追问阶段的对话内容当成新的正式断命证据。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("bazi", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildLiuyaoThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("liuyao", "three_pass", inputObj);
  const identityContext = buildLiuyaoIdentityPrompt(inputObj);
  const liuyaoGuardrails = buildLiuyaoMechanismGuardrails(inputObj);
  return [
    identityContext,
    "你现在只做六爻过三关，目标是验证卦象与现实背景的贴合度，不要进入正式解卦。",
    "先内部完成卦象链路：本卦、变卦、用神、世应、动爻、卦宫、六亲、月日时、冲合生克、应期。",
    "输出必须是 JSON 数组，禁止 Markdown、解释段落或代码块。",
    "每条至少包含：statement、timeWindow、domain、people、evidence、confidence、whyThisIsNotGeneric、ifWrongReconsider。",
    "statement 要写成可被验证的现实事件，不要只写术语。",
    buildThreePassQualityGate("六爻"),
    liuyaoGuardrails,
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    JSON.stringify(inputObj, null, 2)
  ].filter(Boolean).join("\n\n");
}
function buildLiuyaoFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("liuyao", "final", inputObj);
  const identityContext = buildLiuyaoIdentityPrompt(inputObj);
  const liuyaoGuardrails = buildLiuyaoMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "六爻");
  const formalSkeleton = typeof inputObj?.formalSkeleton === "string" ? inputObj.formalSkeleton.trim() : "";
  return [
    identityContext,
    "请基于六爻排盘、人工备注、资料库规则、过三关反馈和内部断卦骨架生成正式解卦报告。",
    formalSkeleton ? `【内部断卦骨架】
${formalSkeleton}` : "【内部断卦骨架】\n本次未生成骨架。正式解卦必须自行先建立用神定位、世应关系、动变链路、应期主线和风险边界，再展开。",
    "正式解卦必须沿用内部断卦骨架的核心判断、用神定位、动变链路、应期主线和置信度；如需调整解释结论，必须先说明依据，且不得改动起卦时间、干支或卦盘事实。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "固定结构：1.卦象摘要 2.核心判断 3.依据 4.可验证点 5.风险边界。",
    "正式解卦要紧扣本卦、变卦、动爻、世应、用神、月建、日辰、冲合生克，不要写空泛心理鸡汤。",
    liuyaoGuardrails,
    "字数目标：尽量写到 6000 字左右，至少展开卦象总览、用神系统、世应关系、动变分析、应期判断、案例对照、风险边界和追问方向。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("liuyao", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildLiuyaoFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("liuyao", "final", inputObj);
  const identityContext = buildLiuyaoIdentityPrompt(inputObj);
  const liuyaoGuardrails = buildLiuyaoMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "六爻");
  return [
    identityContext,
    "你现在只生成正式解卦前的内部断卦骨架，不是正式报告。目标是先把用神、世应、动变和应期压实，再交给下一步展开。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "必须严格包含以下标题，标题不可增删改名：",
    "1. 核心定卦",
    "2. 三关反馈校正",
    "3. 用神定位",
    "4. 世应关系",
    "5. 动变链路",
    "6. 应期主线",
    "7. 成败条件",
    "8. 风险边界",
    "9. 报告展开指令",
    "每个标题下写短句要点，每条要点必须包含：结论、卦面依据、机制、置信度、解释结论的可推翻条件；可推翻条件不得指向卦盘字段。",
    "核心定卦必须明确本卦、变卦、卦宫、问事领域和主要矛盾。",
    "用神定位必须说明取用理由、是否多现/不现/伏藏、旺衰、空破墓绝、月日扶抑。",
    "世应关系必须说明主客状态、距离、互动方向和是否有冲合生克。",
    "动变链路必须说明动爻动因、化象、回头生克、化进化退、是否引动用神或世应。",
    "应期主线必须区分月建日辰、冲空填实、合处逢冲、墓绝冲开、值日值月，不得无依据报具体日期。",
    "三关反馈校正必须逐条吸收用户标记：命中如何加权，部分如何修正，不对如何反查取用或动变解释；不得借反馈修改卦盘字段。",
    "报告展开指令要告诉下一步哪些结论必须重点展开，哪些只能低置信度呈现，哪些必须追问验证。",
    liuyaoGuardrails,
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("liuyao", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildLiuyaoFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("liuyao", "follow_up", inputObj);
  const identityContext = buildLiuyaoIdentityPrompt(inputObj);
  const liuyaoGuardrails = buildLiuyaoMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "六爻");
  const finalContext = buildFinalFollowUpContext(inputObj, "六爻");
  return [
    identityContext,
    "请基于已经验证过的六爻断卦链路回答追问。",
    finalContext,
    "追问的第一原则：这是对正式解卦的延展，不是重新起卦或重新取用。必须沿用正式报告上下文里的用神定位、世应关系、动变链路、应期主线和边界。",
    "如果用户的问题与正式报告上下文冲突，不要直接改用神或改结论；先指出冲突，再说明需要回到过三关、人工备注或重新生成正式解卦。",
    "固定结构：1.直接回答 2.盘面依据 3.应期落点 4.不确定点 5.可继续追问方向。",
    liuyaoGuardrails,
    "不要把追问内容当成新的正式断卦证据。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("liuyao", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildDaliurenThreePassPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("daliuren", "three_pass", inputObj);
  const identityContext = buildDaliurenIdentityPrompt(inputObj);
  const daliurenGuardrails = buildDaliurenMechanismGuardrails(inputObj);
  return [
    identityContext,
    "你现在只做大六壬过三关，目标是验证课式与现实背景的贴合度，不要进入正式断课。",
    "先内部完成课式链路：四课、三传、天盘、地盘、天将、课体、占时、旬空、类神、应期。",
    "输出必须是 JSON 数组，禁止 Markdown、解释段落或代码块。",
    "每条至少包含：statement、timeWindow、domain、people、evidence、confidence、whyThisIsNotGeneric、ifWrongReconsider。",
    "statement 要写成可被验证的现实事件，不要只写术语。",
    buildThreePassQualityGate("大六壬"),
    daliurenGuardrails,
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    JSON.stringify(inputObj, null, 2)
  ].filter(Boolean).join("\n\n");
}
function buildDaliurenFinalPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("daliuren", "final", inputObj);
  const identityContext = buildDaliurenIdentityPrompt(inputObj);
  const daliurenGuardrails = buildDaliurenMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "大六壬");
  const formalSkeleton = typeof inputObj?.formalSkeleton === "string" ? inputObj.formalSkeleton.trim() : "";
  return [
    identityContext,
    "请基于大六壬课式、人工备注、资料库规则、过三关反馈和内部断课骨架生成正式断课报告。",
    formalSkeleton ? `【内部断课骨架】
${formalSkeleton}` : "【内部断课骨架】\n本次未生成骨架。正式断课必须自行先建立主客类神、四课三传、天将修正、应期主线和风险边界，再展开。",
    "正式断课必须沿用内部断课骨架的主客定位、类神定位、四课三传链路、应期主线和置信度；如需调整解释结论，必须先说明依据，且不得改动占时干支或课式事实。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "固定结构：1.课式摘要 2.核心判断 3.依据 4.可验证点 5.风险边界。",
    "正式断课要紧扣四课、三传、天盘、地盘、天将、课体、旬空、类神、应期，不要写空泛心理鸡汤。",
    daliurenGuardrails,
    "字数目标：尽量写到 6000 字左右，至少展开课体、四课、三传、天将、类神、应期、验证、边界和追问方向。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("daliuren", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildDaliurenFinalSkeletonPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("daliuren", "final", inputObj);
  const identityContext = buildDaliurenIdentityPrompt(inputObj);
  const daliurenGuardrails = buildDaliurenMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "大六壬");
  return [
    identityContext,
    "你现在只生成正式断课前的内部断课骨架，不是正式报告。目标是先把主客、类神、四课三传和应期压实，再交给下一步展开。",
    "输出使用纯文本编号标题，不要使用星号、井号、代码块或 Markdown 装饰。",
    "必须严格包含以下标题，标题不可增删改名：",
    "1. 核心定课",
    "2. 三关反馈校正",
    "3. 主客定位",
    "4. 类神定位",
    "5. 四课机制",
    "6. 三传推进",
    "7. 天将修正",
    "8. 应期主线",
    "9. 风险边界",
    "10. 报告展开指令",
    "每个标题下写短句要点，每条要点必须包含：结论、课面依据、机制、置信度、解释结论的可推翻条件；可推翻条件不得指向课式字段。",
    "核心定课必须明确课体、占时、旬空、日干支、主要矛盾和问事领域。",
    "主客定位必须说明日干/日支、主客年命、行年如何参与，不得只看主方。",
    "类神定位必须说明问事类神、类神是否入课入传、是否临干支或年命。",
    "四课机制必须说明主客初态、生克制化、上下神关系和空亡冲合。",
    "三传推进必须说明初传发端、中传过程、末传归宿，不得只抓一个神煞。",
    "天将修正必须结合所乘地支、旺衰、空亡、与日干支生克后再断。",
    "应期主线必须区分发用、三传递进、旬空出空、冲合刑害、值日值月、类神临值，不得无依据报具体日期。",
    "三关反馈校正必须逐条吸收用户标记：命中如何加权，部分如何修正，不对如何反查类神或主客解释；不得借反馈修改课式字段。",
    "报告展开指令要告诉下一步哪些结论必须重点展开，哪些只能低置信度呈现，哪些必须追问验证。",
    daliurenGuardrails,
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("daliuren", inputObj)
  ].filter(Boolean).join("\n\n");
}
function buildDaliurenFollowUpPrompt(inputObj, libraryNote, ruleNote, libraryContext) {
  const deepRuleContext = getDeepRulePromptContext("daliuren", "follow_up", inputObj);
  const identityContext = buildDaliurenIdentityPrompt(inputObj);
  const daliurenGuardrails = buildDaliurenMechanismGuardrails(inputObj);
  const feedbackGuardrails = buildFeedbackCalibrationGuardrails(inputObj, "大六壬");
  const finalContext = buildFinalFollowUpContext(inputObj, "大六壬");
  return [
    identityContext,
    "请基于已经验证过的大六壬断课链路回答追问。",
    finalContext,
    "追问的第一原则：这是对正式断课的延展，不是重新起课或重新取类神。必须沿用正式报告上下文里的主客定位、类神定位、四课三传链路、应期主线和边界。",
    "如果用户的问题与正式报告上下文冲突，不要直接改类神或改课断；先指出冲突，再说明需要回到过三关、人工备注或重新生成正式断课。",
    "固定结构：1.直接回答 2.盘面依据 3.应期落点 4.不确定点 5.可继续追问方向。",
    daliurenGuardrails,
    "不要把追问内容当成新的正式断课证据。",
    feedbackGuardrails,
    buildLibraryQualityGuardrails(),
    libraryNote,
    ruleNote,
    deepRuleContext,
    libraryContext,
    stringifyCompactAiInput("daliuren", inputObj)
  ].filter(Boolean).join("\n\n");
}
function normalizePromptGender(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return "unknown";
  if (text === "male" || text === "m" || text.includes("男") || text.includes("先生")) return "male";
  if (text === "female" || text === "f" || text.includes("女") || text.includes("女士")) return "female";
  return "unknown";
}
function promptGenderLabel(gender) {
  if (gender === "male") return "男";
  if (gender === "female") return "女";
  return "未知";
}
function readPathValue(source, pathParts) {
  let cursor = source;
  for (const part of pathParts) {
    if (!cursor || typeof cursor !== "object") return void 0;
    cursor = cursor[part];
  }
  return cursor;
}
function readFirstPathValue(source, paths) {
  for (const pathParts of paths) {
    const value = readPathValue(source, pathParts);
    if (value !== void 0 && value !== null && String(value).trim()) return value;
  }
  return void 0;
}
function readFieldValue(input, names) {
  const bags = [
    input?.fields,
    input?.input?.fields,
    input?.chart?.fields,
    input?.chart?.input?.fields,
    input?.chart?.raw?.input?.fields,
    input?.chart?.chart?.fields
  ].filter((item) => item && typeof item === "object");
  for (const bag of bags) {
    for (const name of names) {
      if (bag[name] !== void 0 && bag[name] !== null && String(bag[name]).trim()) return bag[name];
    }
    for (const [key, value] of Object.entries(bag)) {
      if (value === void 0 || value === null || !String(value).trim()) continue;
      if (names.some((name) => key.includes(name))) return value;
    }
  }
  return void 0;
}
function extractBaziGender(input) {
  return normalizePromptGender(readFirstPathValue(input, [
    ["gender"],
    ["input", "gender"],
    ["chart", "gender"],
    ["chart", "input", "gender"],
    ["chart", "raw", "input", "gender"],
    ["chart", "chart", "raw", "input", "gender"]
  ]));
}
function buildBaziIdentityPrompt(input) {
  const gender = extractBaziGender(input);
  const label = promptGenderLabel(gender);
  const rule = gender === "male" ? "男命：配偶星优先取正财/偏财，官杀不直接当配偶；子女线索仍以食伤、时柱和岁运触发综合判断；大运顺逆必须使用性别参与。" : gender === "female" ? "女命：配偶星优先取正官/七杀，财星不直接当丈夫；子女线索仍以食伤、时柱和岁运触发综合判断；大运顺逆必须使用性别参与。" : "性别未知：配偶、子女和大运顺逆不得下绝对结论，必须同时列出男命/女命两套候选并提示需要补充性别。";
  return [
    "【八字身份/性别上下文。",
    `命主性别${label}。`,
    rule,
    "涉及六亲、婚恋、子女、父母、行运方向、年龄阶段和应期时，必须显式沿用这个性别上下文；不要只把性别藏在 JSON 里。"
  ].join("\n");
}
function buildBaziSynastryIdentityPrompt(input) {
  const chart = input?.chart ?? {};
  const personA = chart?.personA ?? input?.personA ?? {};
  const personB = chart?.personB ?? input?.personB ?? {};
  const genderA = normalizePromptGender(readFirstPathValue({ personA }, [
    ["personA", "gender"],
    ["personA", "chart", "gender"],
    ["personA", "chart", "raw", "input", "gender"]
  ]));
  const genderB = normalizePromptGender(readFirstPathValue({ personB }, [
    ["personB", "gender"],
    ["personB", "chart", "gender"],
    ["personB", "chart", "raw", "input", "gender"]
  ]));
  return [
    "【八字合盘身份/性别上下文。",
    `甲方${String(personA?.name || "甲方")}，性别${promptGenderLabel(genderA)}。乙方：${String(personB?.name || "乙方")}，性别${promptGenderLabel(genderB)}。`,
    "合盘必须分别按双方自己的性别取配偶星、关系宫、六亲投射和行运触发；不要把两个人混成一个命盘。",
    "若任一方性别未知，涉及婚恋/配偶星时必须列出候选，不得强断。非婚恋关系按当前 relationshipType 调整，不要强行套婚姻模板。"
  ].join("\n");
}
function buildLiuyaoIdentityPrompt(input) {
  const gender = normalizePromptGender(readFirstPathValue(input, [
    ["gender"],
    ["input", "gender"],
    ["chart", "gender"],
    ["chart", "input", "gender"],
    ["chart", "raw", "input", "gender"]
  ]) ?? readFieldValue(input, ["问卦人性别", "占者性别", "主方性别", "性别"]));
  return [
    "【六爻身份/性别上下文。",
    `问卦人性别${promptGenderLabel(gender)}。`,
    "六爻取用神必须先看问事类型、问卦人身份、世应关系，再结合性别修正。婚恋、亲属、合作等问题不得无视性别直接套财官父母子孙。",
    "性别未知时，涉及婚恋/亲属身份的判断必须列候选，并提示需要补充问卦人性别。"
  ].join("\n");
}
function buildDaliurenIdentityPrompt(input) {
  const hostGender = normalizePromptGender(readFirstPathValue(input, [
    ["gender"],
    ["input", "gender"],
    ["chart", "gender"]
  ]) ?? readFieldValue(input, ["主方性别", "占者性别", "性别"]));
  const guestGender = normalizePromptGender(readFirstPathValue(input, [
    ["guestGender"],
    ["input", "guestGender"],
    ["chart", "guestGender"]
  ]) ?? readFieldValue(input, ["客方性别", "对方性别"]));
  const hostNianMing = readFieldValue(input, ["主方年命", "年命"]);
  const guestNianMing = readFieldValue(input, ["客方年命"]);
  const hostXingNian = readFieldValue(input, ["主方行年", "行年"]);
  const guestXingNian = readFieldValue(input, ["客方行年"]);
  return [
    "【大六壬主客/性别上下文。",
    `主方性别${promptGenderLabel(hostGender)}；客方性别${promptGenderLabel(guestGender)}。`,
    `主方年命/行年${hostNianMing || "-"} / ${hostXingNian || "-"}；客方年命/行年${guestNianMing || "-"} / ${guestXingNian || "-"}。`,
    "断课必须先定主客，再看年命、行年、类神、四课三传如何落到人身；不得只看主方，也不得把客方性别、年命、行年忽略。",
    "性别未知时，涉及人身、婚恋、主客互动和应人对象的结论必须列出不确定项。"
  ].join("\n");
}
function buildThreePassQualityGate(systemName) {
  return [
    `${systemName}过三关质量门槛】`,
    "每条三关必须是可被用户验证的过去事实或稳定背景，不得写泛泛性格、抽象趋势、玄学术语堆叠。",
    "每条必须有至少两个盘面锚点，并说明这些锚点如何共同指向该事实；单点触发不得作为强结论。",
    "必须包含 whyThisIsNotGeneric：说明为什么不是多数人都适用的话术。",
    "必须包含 ifWrongReconsider：如果用户判错，优先反查哪个身份定位、强弱判断、用神/类神或岁运触发。",
    "没有足够锚点时，宁可少输出，也不要凑数。"
  ].join("\n");
}
function buildBaziMechanismGuardrails(input) {
  const calibration = summarizeBaziCalibration(input);
  return [
    "【八字机制硬约束。",
    calibration ? `人工校准优先级最高：${calibration}。若系统默认与人工校准冲突，先说明冲突，再按人工校准推演。` : "未给人工校准时，所有格局、旺衰、喜忌都必须标明“系统默认/待复核”。",
    "喜忌分层：格局用神、扶抑用神、调候用神、通关用神不是同一个概念。输出必须分开说明，不得把调候用神当扶抑喜神，也不得把格局成败当身旺身弱。",
    "格局链路：先看月令提纲，再看透干、藏干、成格破格、清浊混杂、制化救应；不能跳过月令直接论喜忌。",
    "旺衰链路：先看月令得令，再看通根、透干、同党、生扶、泄耗、克制、合化；从强从弱必须有真从条件，否则只能列为候选。",
    "调候链路：只处理寒暖燥湿和季节气机。调候能改变舒适度和病药方向，但不能替代格局或扶抑。",
    "岁运应期链路：大运定十年主题，流年触发原局伏点，流月/流日才落实事件；必须说明是冲、合、刑、害、值、透、引动、填实中的哪一种，不得直接给年份。",
    "结论优先级：原局结构 > 人工校准 > 大运主题 > 流年触发 > 流月落实 > 资料佐证。资料只能佐证，不能越过盘面机制。",
    "禁止语：不要写“必发财、必离婚、必有灾、一定在哪年发生”。证据不足时写倾向、条件和验证点。"
  ].join("\n");
}
function buildLiuyaoMechanismGuardrails(input) {
  const domain = String(input?.domain ?? input?.questionDomain ?? input?.chart?.domain ?? input?.fields?.["问事领域"] ?? "未明");
  return [
    "【六爻机制硬约束。",
    `问事领域${domain || "未明"}。必须先定问事类别，再取用神；问事不明时先列候选用神，不可直接断。`,
    "取用顺序：先定世应与问事主体，再定用神六亲，再看用神是否出现、多现或伏藏；用神取错则后续全部降为候选。",
    "用神多现：按旺相优先、动爻优先、不空不破优先、近身/持世优先取主用；其余只能作为侧面信息。",
    "用神不现：必须看伏神、飞神、伏飞生克、是否得月日扶助；不得因为不现就直接断无或失败。",
    "强弱顺序：月建 > 日辰 > 动爻 > 变爻 > 世应关系 > 旬空/月破/墓绝。旺衰与吉凶必须结合问事，不能孤立看。",
    "应期顺序：用神发动、值日值月、冲空填实、合处逢冲、墓绝冲开、动爻变爻引动。只能给条件窗口，不得无依据报具体日期。",
    "动变规则：动爻先看动因，再看化进/化退/回头生/回头克/化空化破；静卦不能硬套动爻逻辑。",
    "结论必须包含：用神定位、世应关系、月日旺衰、动变机制、例外修正、应期条件。"
  ].join("\n");
}
function buildDaliurenMechanismGuardrails(input) {
  const domain = String(input?.domain ?? input?.questionDomain ?? input?.chart?.domain ?? input?.fields?.["问事领域"] ?? "未明");
  return [
    "【大六壬机制硬约束。",
    `问事领域${domain || "未明"}。必须先明确主方、客方、问事主体和类神，再读课传。`,
    "主客顺序：日干/占方主方为主，日支/对方/客方为客；若有主客年命和行年，必须说明它们如何参与，不得只看主方。",
    "类神顺序：先按问事取类神，再看类神是否入课、入传、临干支、临年命；类神不入课传时，只能作为远因或背景。",
    "课传顺序：先四课定主客状态，再三传看事情推进；初传为发端，中传为过程，末传为归宿。不能只抓一个神煞下结论。",
    "天将顺序：天将是事件性质和社会角色，不是独立吉凶。必须结合所乘地支、旺衰、空亡、与日干支生克后再断。",
    "年命行年：主客年命、行年是人身落点和应人对象；若与课传相冲合刑害，应说明谁被触发。",
    "应期顺序：发用、三传递进、旬空出空、冲合刑害、值日值月、类神临值。只能给条件窗口，不得无依据报具体日期。",
    "结论必须包含：主客定位、类神定位、四课依据、三传推进、天将修正、例外条件、应期条件。"
  ].join("\n");
}
function buildFeedbackCalibrationGuardrails(input, systemName) {
  const checks = Array.isArray(input?.threePassChecks) ? input.threePassChecks : Array.isArray(input?.threePass) ? input.threePass : [];
  const settled = checks.map((item) => ({
    statement: String(item?.statement ?? item?.content ?? "").slice(0, 120),
    verdict: String(item?.verdict ?? item?.result ?? ""),
    correction: String(item?.correction ?? item?.feedback ?? "").slice(0, 120)
  })).filter((item) => item.verdict && item.verdict !== "pending");
  const wrong = settled.filter((item) => /wrong|不对|false|incorrect/.test(item.verdict));
  const partial = settled.filter((item) => /partial|部分/.test(item.verdict));
  return [
    `${systemName}过三关反馈反哺】`,
    `已确认三关：${settled.length} 条；不对 ${wrong.length} 条；部分 ${partial.length} 条。`,
    wrong.length > 0 ? `不对项摘要：${wrong.map((item) => `${item.statement}${item.correction ? `（反馈：${item.correction}）` : ""}`).join("。")}` : "暂无明确不对项。",
    partial.length > 0 ? `部分命中摘要${partial.map((item) => `${item.statement}${item.correction ? `（反馈：${item.correction}）` : ""}`).join("。")}` : "暂无部分命中项。",
    "正式结论必须吸收这些反馈：命中项可作为加权证据，不对项必须触发反查，不得原样重复错误判断。",
    "若反馈冲击核心身份定位（八字十神/六爻用神/六壬类神主客），必须降低原结论置信度并说明改判路径。"
  ].join("\n");
}
function buildLibraryQualityGuardrails() {
  return [
    "【资料库质量约束。",
    "资料库引用只作为佐证，不能越过盘面机制、结构化规则和用户三关反馈。",
    "若资料片段存在乱码、广告水印、上下文缺失或只到书名级来源，必须降低引用权重。",
    "引用资料时要说明它支持的是哪一个机制环节，不得因为资料相似就直接套断语。",
    "当资料与盘面机制冲突时，以盘面机制和已验证反馈为主，资料列为参考或争议。"
  ].join("\n");
}
function buildFinalSectionContext(variant, inputObj) {
  const lines = [];
  if (variant === "bazi") {
    lines.push(buildBaziIdentityPrompt(inputObj));
    const calibration = summarizeBaziCalibration(inputObj);
    if (calibration) lines.push(`人工校准与流派：${calibration}`);
    const views = summarizeBaziViews(inputObj);
    if (views) lines.push(`已选解读视角：${views}`);
    const timeAnchor = summarizeBaziTimeAnchor(inputObj);
    if (timeAnchor) lines.push(`时间锚点${timeAnchor}`);
    const ageHint = buildBaziAgeHint(inputObj);
    if (ageHint) lines.push(`年龄提示${ageHint}`);
    if (asOptionalText(inputObj?.question)) lines.push(`问事主题${String(inputObj.question).trim()}`);
    if (asOptionalText(inputObj?.manualPattern)) lines.push(`人工备注${String(inputObj.manualPattern).trim().slice(0, 300)}`);
  } else if (variant === "bazi_synastry") {
    lines.push(buildBaziSynastryIdentityPrompt(inputObj));
    if (asOptionalText(inputObj?.relationshipType)) lines.push(`关系类型${String(inputObj.relationshipType).trim()}`);
    if (asOptionalText(inputObj?.question)) lines.push(`合盘问题${String(inputObj.question).trim()}`);
  } else if (variant === "liuyao") {
    lines.push(buildLiuyaoIdentityPrompt(inputObj));
    if (asOptionalText(inputObj?.question)) lines.push(`问卦问题${String(inputObj.question).trim()}`);
    if (asOptionalText(inputObj?.questionDomain)) lines.push(`问事领域${String(inputObj.questionDomain).trim()}`);
    if (asOptionalText(inputObj?.judgementNote)) lines.push(`人工备注${String(inputObj.judgementNote).trim().slice(0, 300)}`);
  } else {
    lines.push(buildDaliurenIdentityPrompt(inputObj));
    if (asOptionalText(inputObj?.question)) lines.push(`问课问题${String(inputObj.question).trim()}`);
    if (asOptionalText(inputObj?.questionDomain)) lines.push(`问事领域${String(inputObj.questionDomain).trim()}`);
    if (asOptionalText(inputObj?.judgementNote)) lines.push(`人工备注${String(inputObj.judgementNote).trim().slice(0, 300)}`);
  }
  if (asOptionalText(inputObj?.threePassNotes)) {
    lines.push(`三关总备注：${String(inputObj.threePassNotes).trim().slice(0, 400)}`);
  }
  return lines.join("\n");
}
function buildCompactThreePassSummary(inputObj) {
  const checks = Array.isArray(inputObj?.threePassChecks) ? inputObj.threePassChecks : Array.isArray(inputObj?.threePass) ? inputObj.threePass : [];
  if (checks.length === 0) return "暂无三关反馈。";
  return checks.slice(0, 8).map((item, index) => {
    const statement = normalizeSkeletonLine(String(item?.statement ?? item?.content ?? `三关条目 ${index + 1}`)).slice(0, 90);
    const verdict = formatThreePassVerdict(item?.verdict ?? item?.result);
    const correction = String(item?.correction ?? item?.feedback ?? "").trim().slice(0, 90);
    return `${index + 1}. ${verdict}${statement}${correction ? `；用户补充：${correction}` : ""}`;
  }).join("\n");
}
function buildRenderedSectionDigest(sections) {
  return sections.map((section, index) => {
    const lines = section.split(/\n+/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return "";
    return `已完成第 ${index + 1} 段：${lines.slice(0, 4).join(" / ").slice(0, 240)}`;
  }).filter(Boolean).join("\n");
}
function asPlainRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function toFiniteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : void 0;
}
function compactText(value, maxLength = 80) {
  if (value === void 0 || value === null) return "";
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}
function readFirstArray(paths) {
  const found = paths.find((item) => Array.isArray(item));
  return found ?? [];
}
function formatYearRange(item) {
  const startYear = toFiniteNumber(item.startYear ?? item.fromYear ?? item.start);
  const endYear = toFiniteNumber(item.endYear ?? item.toYear ?? item.end);
  if (startYear !== void 0 && endYear !== void 0) return `${Math.round(startYear)}-${Math.round(endYear)}`;
  if (startYear !== void 0) return `${Math.round(startYear)}起`;
  return "";
}
function formatAgeRange(item) {
  const startAge = toFiniteNumber(item.startAge ?? item.fromAge);
  const endAge = toFiniteNumber(item.endAge ?? item.toAge);
  if (startAge !== void 0 && endAge !== void 0) return `${Math.round(startAge)}-${Math.round(endAge)}岁`;
  if (startAge !== void 0) return `${Math.round(startAge)}岁起`;
  return "";
}
function formatBaziLuckPillar(item) {
  if (!item || typeof item !== "object") return compactText(item);
  const record = item;
  const parts = [
    formatYearRange(record),
    compactText(record.ganZhi ?? record.ganzhi ?? record.pillar ?? record.name, 20),
    formatAgeRange(record),
    record.tenGod ? `十神=${compactText(record.tenGod, 30)}` : "",
    record.note ? `提示=${compactText(record.note, 40)}` : ""
  ].filter(Boolean);
  return parts.join(" ");
}
function formatBaziLiuNian(item) {
  if (!item || typeof item !== "object") return compactText(item, 30);
  const record = item;
  const year = toFiniteNumber(record.year);
  const ganZhi = compactText(record.ganZhi ?? record.ganzhi ?? record.pillar, 20);
  return [year !== void 0 ? `${Math.round(year)}` : "", ganZhi].filter(Boolean).join(":");
}
function formatAnchorValue(value, maxLength = 180) {
  if (value === void 0 || value === null) return "";
  if (Array.isArray(value)) {
    return value.map((item) => formatAnchorValue(item, 60)).filter(Boolean).join("/");
  }
  if (typeof value === "object") {
    try {
      return compactText(JSON.stringify(value), maxLength);
    } catch {
      return compactText(value, maxLength);
    }
  }
  return compactText(value, maxLength);
}
function formatNamedAnchor(label, value, maxLength = 180) {
  const text = formatAnchorValue(value, maxLength);
  return text ? `${label}=${text}` : "";
}
function looksLikeBaziChart(value) {
  const record = asPlainRecord(value);
  if (!record) return false;
  return Boolean(
    record.yearPillar || record.monthPillar || record.dayPillar || record.hourPillar || record.dayMaster || record.trueSolarTime || record.daYun || record.raw?.input || Array.isArray(record.pillars)
  );
}
function resolveBaziChartPayload(input) {
  const chartLike = asPlainRecord(input?.chart) ?? {};
  const nestedChart = asPlainRecord(chartLike?.chart);
  if (looksLikeBaziChart(nestedChart)) return nestedChart;
  if (looksLikeBaziChart(chartLike)) return chartLike;
  return nestedChart ?? chartLike;
}
function resolveBaziChartRecord(input) {
  return asPlainRecord(input?.chart) ?? {};
}
function resolveBaziRawInput(input, chart = resolveBaziChartPayload(input)) {
  const chartRecord = resolveBaziChartRecord(input);
  return asPlainRecord(chart?.raw?.input) ?? asPlainRecord(chart?.input) ?? asPlainRecord(chartRecord?.input) ?? asPlainRecord(input?.input) ?? {};
}
function stringifyCompactAiInput(system, inputObj) {
  return JSON.stringify(buildCompactAiInput(system, inputObj), null, 2);
}
function buildCompactAiInput(system, inputObj) {
  const chart = system === "bazi" ? resolveBaziChartPayload(inputObj) : asPlainRecord(inputObj?.chart) ?? {};
  const chartRecord = resolveBaziChartRecord(inputObj);
  const base = {
    system,
    phase: inputObj?.phase,
    chartId: inputObj?.chartId,
    question: inputObj?.question,
    questionDomain: inputObj?.questionDomain,
    followUpQuestion: inputObj?.followUpQuestion,
    followUps: Array.isArray(inputObj?.followUps) ? inputObj.followUps.slice(-6) : void 0,
    gender: inputObj?.gender,
    judgementNote: inputObj?.judgementNote,
    threePassChecks: Array.isArray(inputObj?.threePassChecks) ? inputObj.threePassChecks.slice(0, 12) : void 0,
    threePassNotes: inputObj?.threePassNotes,
    finalAnchors: inputObj?.finalAnchors,
    calibration: inputObj?.calibration,
    systemCalibration: inputObj?.systemCalibration,
    manualPattern: inputObj?.manualPattern,
    interpretViews: inputObj?.interpretViews,
    analysisYear: inputObj?.analysisYear,
    currentAge: inputObj?.currentAge,
    ageStage: inputObj?.ageStage,
    reportStructure: inputObj?.reportStructure
  };
  if (system === "bazi") {
    base.baziPlateSummary = buildBaziFullPlateSummary(inputObj);
    base.chartCore = {
      calendarMode: chart?.calendarMode,
      solar: chart?.solar,
      lunar: chart?.lunar,
      trueSolarTime: chart?.trueSolarTime,
      boundaryHints: chart?.boundaryHints,
      yearPillar: chart?.yearPillar,
      monthPillar: chart?.monthPillar,
      dayPillar: chart?.dayPillar,
      hourPillar: chart?.hourPillar,
      dayMaster: chart?.dayMaster,
      dayElement: chart?.dayElement,
      monthTenGod: chart?.monthTenGod,
      dayMasterStrength: chart?.dayMasterStrength,
      pillars: chart?.pillars,
      taiYuan: chart?.taiYuan,
      mingGong: chart?.mingGong,
      shenGong: chart?.shenGong,
      daYun: Array.isArray(chart?.daYun) ? chart.daYun.slice(0, 10) : void 0,
      timingAnalysis: chart?.timingAnalysis,
      transit: chart?.transit,
      rawInput: resolveBaziRawInput(inputObj, chart)
    };
  } else if (system === "liuyao") {
    base.plateSummary = buildLiuyaoSectionAnchor(inputObj);
    base.chartCore = {
      mainHexagram: chart?.mainHexagram,
      changedHexagram: chart?.changedHexagram,
      palace: chart?.palace,
      usefulGod: chart?.usefulGod,
      movingLines: chart?.movingLines,
      lines: chart?.lines,
      worldLine: chart?.worldLine,
      responseLine: chart?.responseLine,
      worldResponseRelation: chart?.worldResponseRelation,
      changedLineRelations: chart?.changedLineRelations,
      timingCandidates: chart?.timingCandidates,
      fields: inputObj?.fields ?? chart?.fields ?? chartRecord?.fields
    };
  } else {
    base.plateSummary = buildDaliurenSectionAnchor(inputObj);
    base.chartCore = {
      dateInfo: chart?.dateInfo,
      tianDiPan: chart?.tianDiPan,
      siKe: chart?.siKe,
      sanChuan: chart?.sanChuan,
      dunGan: chart?.dunGan,
      shenSha: chart?.shenSha,
      subjectAnalysis: chart?.subjectAnalysis,
      fields: inputObj?.fields ?? chart?.fields ?? chartRecord?.fields
    };
  }
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== void 0 && value !== ""));
}
function summarizeBaziPersonPlate(label, person) {
  const chart = asPlainRecord(person?.chart) ?? asPlainRecord(person) ?? {};
  return {
    label,
    name: person?.name,
    gender: person?.gender ?? chart?.raw?.input?.gender ?? chart?.gender,
    note: person?.note,
    plateSummary: buildBaziFullPlateSummary({ chart }),
    core: {
      calendarMode: chart?.calendarMode,
      solar: chart?.solar,
      lunar: chart?.lunar,
      trueSolarTime: chart?.trueSolarTime,
      yearPillar: chart?.yearPillar,
      monthPillar: chart?.monthPillar,
      dayPillar: chart?.dayPillar,
      hourPillar: chart?.hourPillar,
      dayMaster: chart?.dayMaster,
      monthTenGod: chart?.monthTenGod,
      dayMasterStrength: chart?.dayMasterStrength,
      pillars: chart?.pillars,
      taiYuan: chart?.taiYuan,
      mingGong: chart?.mingGong,
      shenGong: chart?.shenGong,
      daYun: Array.isArray(chart?.daYun) ? chart.daYun.slice(0, 10) : void 0,
      timingAnalysis: chart?.timingAnalysis,
      rawInput: chart?.raw?.input
    }
  };
}
function buildCompactBaziSynastryInput(inputObj) {
  const chart = asPlainRecord(inputObj?.chart) ?? {};
  const personA = asPlainRecord(chart?.personA ?? inputObj?.personA) ?? {};
  const personB = asPlainRecord(chart?.personB ?? inputObj?.personB) ?? {};
  return Object.fromEntries(Object.entries({
    system: "bazi",
    mode: "synastry",
    phase: inputObj?.phase,
    chartId: inputObj?.chartId,
    question: inputObj?.question,
    questionDomain: inputObj?.questionDomain,
    relationshipType: inputObj?.relationshipType ?? chart?.relationshipType,
    threePassChecks: Array.isArray(inputObj?.threePassChecks) ? inputObj.threePassChecks.slice(0, 12) : void 0,
    threePassNotes: inputObj?.threePassNotes,
    formalSkeleton: typeof inputObj?.formalSkeleton === "string" ? inputObj.formalSkeleton.slice(0, 12e3) : void 0,
    formalReport: typeof inputObj?.formalReport === "string" ? inputObj.formalReport.slice(0, 3200) : void 0,
    finalAnchors: inputObj?.finalAnchors,
    followUps: Array.isArray(inputObj?.followUps) ? inputObj.followUps.slice(-6) : void 0,
    followUpQuestion: inputObj?.followUpQuestion,
    comparison: chart?.comparison,
    personA: summarizeBaziPersonPlate("甲方", personA),
    personB: summarizeBaziPersonPlate("乙方", personB)
  }).filter(([, value]) => value !== void 0 && value !== ""));
}
function stringifyCompactBaziSynastryInput(inputObj) {
  return JSON.stringify(buildCompactBaziSynastryInput(inputObj), null, 2);
}
function pickBaziDaYun(input) {
  const chartRecord = resolveBaziChartRecord(input);
  const chart = resolveBaziChartPayload(input);
  const chartTiming = asPlainRecord(chart?.timing);
  const analysis = asPlainRecord(input?.analysis);
  const chartAnalysis = asPlainRecord(chart?.analysis);
  return readFirstArray([
    input?.daYun,
    input?.dayun,
    input?.luckPillars,
    input?.majorLuck,
    chart?.daYun,
    chart?.dayun,
    chart?.luckPillars,
    chart?.majorLuck,
    chartRecord?.daYun,
    chartRecord?.dayun,
    chartRecord?.luckPillars,
    chartRecord?.majorLuck,
    chartTiming?.daYun,
    chartTiming?.luckPillars,
    analysis?.daYun,
    analysis?.luckPillars,
    chartAnalysis?.daYun,
    chartAnalysis?.luckPillars
  ]);
}
function buildBaziFullPlateSummary(input) {
  const chartRecord = resolveBaziChartRecord(input);
  const chart = resolveBaziChartPayload(input);
  const rawInput = resolveBaziRawInput(input, chart);
  const transit = asPlainRecord(chart?.transit) ?? {};
  const trueSolar = asPlainRecord(chart?.trueSolarTime) ?? asPlainRecord(chart?.raw?.resolved?.trueSolarTime) ?? {};
  const calibration = asPlainRecord(chart?.calibration) ?? asPlainRecord(input?.calibration) ?? asPlainRecord(input?.systemCalibration) ?? {};
  const yongshen = asPlainRecord(chart?.yongshenAnalysis) ?? {};
  const relative = Array.isArray(chart?.relativeAnalysis) ? chart.relativeAnalysis : [];
  const daYun = pickBaziDaYun(input);
  const timingAnchor = buildBaziTimingAnchor(input);
  const rawLocation = [
    rawInput?.locationName,
    chartRecord?.locationName,
    input?.province,
    input?.city,
    input?.area
  ].map((item) => compactText(item, 24)).filter(Boolean).join(" ");
  const inputMode = compactText(rawInput?.mode ?? chart?.calendarMode ?? input?.mode, 20);
  const birthTime = compactText(rawInput?.birthTime ?? chartRecord?.birthTime ?? input?.birthTime, 40);
  const lunarInput = [
    rawInput?.lunarYear ? `${rawInput.lunarYear}年` : "",
    rawInput?.lunarMonth ? `${rawInput.lunarMonth}月` : "",
    rawInput?.lunarDay ? `${rawInput.lunarDay}日` : "",
    rawInput?.lunarHour !== void 0 ? `${rawInput.lunarHour}时` : "",
    rawInput?.lunarMinute !== void 0 ? `${rawInput.lunarMinute}分` : "",
    rawInput?.lunarIsLeap ? "闰月" : ""
  ].filter(Boolean).join("");
  const manualPillars = asPlainRecord(rawInput?.manualPillars);
  const trueSolarLine = [
    trueSolar?.enabled === true ? "启用" : trueSolar?.enabled === false ? "未启用" : "",
    trueSolar?.longitude !== void 0 ? `经度=${formatAnchorValue(trueSolar.longitude, 20)}°` : rawInput?.longitude !== void 0 ? `输入经度=${formatAnchorValue(rawInput.longitude, 20)}°` : "",
    trueSolar?.standardMeridian !== void 0 ? `时区标准经线=${formatAnchorValue(trueSolar.standardMeridian, 20)}°` : "",
    trueSolar?.equationOfTimeMinutes !== void 0 ? `均时差=${formatAnchorValue(trueSolar.equationOfTimeMinutes, 20)}分钟` : "",
    trueSolar?.longitudeCorrectionMinutes !== void 0 ? `经度修正=${formatAnchorValue(trueSolar.longitudeCorrectionMinutes, 20)}分钟` : "",
    trueSolar?.totalCorrectionMinutes !== void 0 ? `合计修正=${formatAnchorValue(trueSolar.totalCorrectionMinutes, 20)}分钟` : "",
    trueSolar?.usedDefaultLongitude ? "使用默认经度" : ""
  ].filter(Boolean).join("；");
  const pillarDetails = Array.isArray(chart?.pillars) ? chart.pillars.slice(0, 4).map((item) => [
    `${formatAnchorValue(item?.name, 8)}=${formatAnchorValue(item?.pillar, 12)}`,
    formatNamedAnchor("天干十神", item?.tenGodGan, 20),
    formatNamedAnchor("地支十神", item?.tenGodZhi, 60),
    formatNamedAnchor("藏干", item?.hiddenGan, 60),
    formatNamedAnchor("五行", item?.wuXing, 40),
    formatNamedAnchor("纳音", item?.naYin, 40),
    formatNamedAnchor("旬空", item?.xunKong, 40),
    formatNamedAnchor("十二长生", item?.diShi, 40)
  ].filter(Boolean).join("，")).join("\n") : "";
  const daYunLines = daYun.length > 0 ? daYun.slice(0, 10).map((item) => {
    const record = asPlainRecord(item) ?? {};
    const liuNian = Array.isArray(record.liuNian) ? record.liuNian.slice(0, 10).map(formatBaziLiuNian).filter(Boolean).join(" ") : "";
    return `${formatBaziLuckPillar(record)}${liuNian ? `；流年=${liuNian}` : ""}`;
  }).join("\n") : "";
  const patternCandidates = Array.isArray(chart?.patternCandidates) ? chart.patternCandidates.map((item) => `${formatAnchorValue(item?.name, 30)}(${Math.round(Number(item?.confidence ?? 0) * 100)}%) ${formatAnchorValue(item?.reason, 80)}`).join("；") : "";
  const manualReview = asPlainRecord(chart?.manualReview);
  const lines = [
    "【八字完整排盘摘要】",
    `输入与地点：模式=${inputMode || "未明"}；性别=${promptGenderLabel(extractBaziGender(input))}；生日=${birthTime || lunarInput || "未明"}；地点=${rawLocation || "未提供"}；输入经度=${formatAnchorValue(rawInput?.longitude ?? input?.longitude, 20) || "未提供"}；真太阳时开关=${rawInput?.useTrueSolarTime === false ? "关闭" : "开启或默认开启"}`,
    trueSolarLine ? `真太阳时修正：${trueSolarLine}` : "真太阳时修正：未提供可读详情。",
    `历法结果：公历=${formatAnchorValue(chart?.solar, 40) || "-"}；农历=${formatAnchorValue(chart?.lunar, 80) || "-"}；候选公历=${formatAnchorValue(chart?.solarCandidates, 160) || "-"}；选中候选=${formatAnchorValue(chart?.selectedSolarCandidate, 60) || "-"}`,
    manualPillars ? `手工四柱输入：年=${formatAnchorValue(manualPillars.year, 12)}；月=${formatAnchorValue(manualPillars.month, 12)}；日=${formatAnchorValue(manualPillars.day, 12)}；时=${formatAnchorValue(manualPillars.hour, 12)}` : "",
    `四柱总览：年=${formatAnchorValue(chart?.yearPillar, 12)}；月=${formatAnchorValue(chart?.monthPillar, 12)}；日=${formatAnchorValue(chart?.dayPillar, 12)}；时=${formatAnchorValue(chart?.hourPillar, 12)}；日主=${formatAnchorValue(chart?.dayMaster, 12)}${formatAnchorValue(chart?.dayElement, 12) ? `(${formatAnchorValue(chart?.dayElement, 12)})` : ""}；日支=${formatAnchorValue(chart?.dayBranch, 12)}；月令十神=${formatAnchorValue(chart?.monthTenGod, 30)}；旺衰=${formatAnchorValue(chart?.dayMasterStrength, 30)}`,
    pillarDetails ? `四柱明细：
${pillarDetails}` : "",
    `宫位辅助：胎元=${formatAnchorValue(chart?.taiYuan, 20) || "-"}；命宫=${formatAnchorValue(chart?.mingGong, 20) || "-"}；身宫=${formatAnchorValue(chart?.shenGong, 20) || "-"}`,
    `边界提示：${formatAnchorValue(chart?.boundaryHints, 240) || "无"}`,
    `结构与格局：结构=${formatAnchorValue(chart?.structures, 180) || "-"}；格局候选=${patternCandidates || "-"}；人工复核=${formatAnchorValue(manualReview, 220) || "-"}`,
    `校准与用神：校准=${formatAnchorValue(calibration, 220) || "-"}；用神分析=${formatAnchorValue(yongshen, 220) || "-"}`,
    relative.length > 0 ? `六亲摘要：${formatAnchorValue(relative, 260)}` : "",
    timingAnchor ? `岁运锚点：
${timingAnchor}` : "",
    daYunLines ? `完整大运表：
${daYunLines}` : "完整大运表：命盘未提供可读大运。",
    `流年/分析年：analysisYear=${formatAnchorValue(input?.analysisYear, 20) || "-"}；transit=${formatAnchorValue(transit, 180) || "-"}`,
    "硬约束：正式报告必须显式引用本摘要中的地点/真太阳时/大运/流年/四柱明细；不得只按四柱总览写完报告。"
  ].filter(Boolean);
  return lines.join("\n");
}
function buildBaziTimingAnchor(input) {
  const chart = resolveBaziChartPayload(input);
  const timingAnalysis = asPlainRecord(input?.timingAnalysis) ?? asPlainRecord(chart?.timingAnalysis) ?? {};
  const daYun = pickBaziDaYun(input);
  const analysisYear = toFiniteNumber(input?.analysisYear ?? input?.transitYear ?? timingAnalysis?.year);
  const currentDaYun = analysisYear === void 0 ? void 0 : daYun.find((item) => {
    const record = asPlainRecord(item);
    if (!record) return false;
    const startYear = toFiniteNumber(record.startYear ?? record.fromYear ?? record.start);
    const endYear = toFiniteNumber(record.endYear ?? record.toYear ?? record.end);
    return startYear !== void 0 && endYear !== void 0 && analysisYear >= startYear && analysisYear <= endYear;
  });
  const currentDaYunRecord = asPlainRecord(currentDaYun);
  const currentLiuNian = currentDaYunRecord && analysisYear !== void 0 && Array.isArray(currentDaYunRecord.liuNian) ? currentDaYunRecord.liuNian.find((item) => toFiniteNumber(item?.year) === analysisYear) : void 0;
  const pillars = Array.isArray(chart?.pillars) ? chart.pillars.slice(0, 4).map((item) => {
    const pillar = compactText(item?.pillar ?? `${item?.gan ?? ""}${item?.zhi ?? ""}`, 12);
    const tenGod = [compactText(item?.tenGodGan, 12), Array.isArray(item?.tenGodZhi) ? item.tenGodZhi.join("/") : compactText(item?.tenGodZhi, 24)].filter(Boolean).join("/");
    return `${compactText(item?.name, 8) || "柱"}:${pillar}${tenGod ? `(${tenGod})` : ""}`;
  }).filter(Boolean) : [];
  const chartAnchors = [
    chart?.yearPillar ? `年柱=${compactText(chart.yearPillar, 12)}` : "",
    chart?.monthPillar ? `月柱=${compactText(chart.monthPillar, 12)}` : "",
    chart?.dayPillar ? `日柱=${compactText(chart.dayPillar, 12)}` : "",
    chart?.hourPillar ? `时柱=${compactText(chart.hourPillar, 12)}` : "",
    chart?.dayMaster ? `日主=${compactText(chart.dayMaster, 12)}` : "",
    chart?.monthTenGod ? `月令十神=${compactText(chart.monthTenGod, 20)}` : "",
    chart?.dayMasterStrength ? `旺衰=${compactText(chart.dayMasterStrength, 20)}` : ""
  ].filter(Boolean);
  const timingPrinciple = Array.isArray(timingAnalysis?.principle) ? timingAnalysis.principle.map((item) => compactText(item, 30)).filter(Boolean).join("；") : "";
  const triggerCandidates = Array.isArray(timingAnalysis?.triggerCandidates) ? timingAnalysis.triggerCandidates.map((item) => compactText(item, 40)).filter(Boolean).join("；") : "";
  const lines = [
    summarizeBaziTimeAnchor(input) ? `分析年份：${summarizeBaziTimeAnchor(input)}` : "",
    buildBaziAgeHint(input) ? `年龄阶段：${buildBaziAgeHint(input)}` : "",
    chartAnchors.length > 0 ? `命局字段：${chartAnchors.join("；")}` : "",
    pillars.length > 0 ? `四柱细节：${pillars.join("；")}` : "",
    daYun.length > 0 ? `命盘大运表：${daYun.slice(0, 10).map(formatBaziLuckPillar).filter(Boolean).join("；")}` : "命盘未提供可读的大运表。",
    currentDaYunRecord ? `分析年所在大运：${formatBaziLuckPillar(currentDaYunRecord)}` : "",
    currentLiuNian ? `分析年流年：${formatBaziLiuNian(currentLiuNian)}` : "",
    timingAnalysis?.currentDaYun ? `盘内当前大运摘要：${compactText(timingAnalysis.currentDaYun, 80)}` : "",
    timingAnalysis?.currentLiuNian ? `盘内当前流年摘要：${compactText(timingAnalysis.currentLiuNian, 80)}` : "",
    timingPrinciple ? `盘内岁运原则：${timingPrinciple}` : "",
    triggerCandidates ? `盘内触发候选：${triggerCandidates}` : ""
  ].filter(Boolean);
  return lines.join("\n");
}
function buildBaziTimingSectionGuardrails(inputObj) {
  const anchor = buildBaziTimingAnchor(inputObj);
  return [
    "【八字岁运段硬约束】",
    anchor ? `本次命盘已有岁运锚点：
${anchor}` : "本次没有收到可读的岁运锚点。",
    "大运流年段必须只依据输入命盘、内部正式骨架、三关反馈和人工校准中已经出现的信息。",
    "不得自行换算起运、换运年份或当前大运；如果命盘没有提供当前大运或起运数据，必须明确写“大运资料不足”，只能做条件分析。",
    "每个大运、流年、年龄段结论都必须绑定至少一个原局锚点，例如四柱、日主、月令、十神、用神、格局、调候、通关或三关反馈。",
    "不得脱离前文定盘另立一套喜忌、旺衰或格局；如需降级，写成低置信度或待验证，不要硬断。"
  ].join("\n");
}
function buildBaziSynastrySectionGuardrails(inputObj, section) {
  const chart = asPlainRecord(inputObj?.chart) ?? {};
  const personA = asPlainRecord(chart?.personA ?? inputObj?.personA) ?? {};
  const personB = asPlainRecord(chart?.personB ?? inputObj?.personB) ?? {};
  const chartA = asPlainRecord(personA?.chart ?? personA) ?? {};
  const chartB = asPlainRecord(personB?.chart ?? personB) ?? {};
  const summarizePerson = (label, person, personChart) => {
    const timing = asPlainRecord(personChart?.timingAnalysis) ?? {};
    return [
      `${label}${formatAnchorValue(person?.name || label, 20)}`,
      formatNamedAnchor("日主", personChart?.dayMaster, 20),
      formatNamedAnchor("月柱", personChart?.monthPillar, 20),
      formatNamedAnchor("日柱", personChart?.dayPillar, 20),
      formatNamedAnchor("旺衰", personChart?.dayMasterStrength, 30),
      formatNamedAnchor("当前大运", timing?.currentDaYun, 60),
      formatNamedAnchor("当前流年", timing?.currentLiuNian, 60)
    ].filter(Boolean).join("；");
  };
  return [
    "【合盘分段硬约束】",
    `双方命盘锚点：${summarizePerson("甲方", personA, chartA)}。${summarizePerson("乙方", personB, chartB)}。`,
    "合盘每段必须分别说明甲方、乙方，再说明两人之间的关系机制；不得把两张命盘混成一张命盘。",
    section.key === "synastry_stability" ? "长期稳定和大运流年触发必须区分双方各自运势、关系事件窗口和现实关系类型；缺少任一方岁运资料时必须降级为条件分析。" : "",
    "每个强结论必须绑定至少一个双方互动锚点，例如日主关系、日支/夫妻宫、月令、十神投射、用神互补、冲合刑害或三关反馈。"
  ].filter(Boolean).join("\n");
}
function buildLiuyaoSectionAnchor(inputObj) {
  const chart = asPlainRecord(inputObj?.chart) ?? {};
  const fields = asPlainRecord(inputObj?.fields) ?? asPlainRecord(chart?.fields) ?? {};
  const lines = Array.isArray(chart?.lines) ? chart.lines : [];
  const changedLines = Array.isArray(chart?.changedLineRelations) ? chart.changedLineRelations : [];
  const lineSummary = lines.slice(0, 6).map((line, index) => {
    const position = line?.position ?? index + 1;
    const moving = line?.moving ? "动" : "静";
    const role = line?.role === "world" ? "世" : line?.role === "response" ? "应" : "";
    const relation = formatAnchorValue(line?.relation, 16);
    const branch = formatAnchorValue(line?.branch, 8);
    const spirit = formatAnchorValue(line?.spirit, 12);
    const strength = formatAnchorValue(line?.strength, 12);
    return `${position}爻${role}${moving}${relation ? `/${relation}` : ""}${branch ? `/${branch}` : ""}${spirit ? `/${spirit}` : ""}${strength ? `/${strength}` : ""}`;
  }).filter(Boolean).join("；");
  const changedLineSummary = changedLines.slice(0, 6).map((line, index) => {
    const position = line?.position ?? index + 1;
    const role = line?.role === "world" ? "世" : line?.role === "response" ? "应" : "";
    const relation = formatAnchorValue(line?.relation, 16);
    const branch = formatAnchorValue(line?.branch, 8);
    const strength = formatAnchorValue(line?.strength, 12);
    return `${position}爻${role}${relation ? `/${relation}` : ""}${branch ? `/${branch}` : ""}${strength ? `/${strength}` : ""}`;
  }).filter(Boolean).join("；");
  const anchors = [
    formatNamedAnchor("问事", inputObj?.question ?? fields?.问事事项 ?? chart?.question, 80),
    formatNamedAnchor("领域", inputObj?.questionDomain ?? chart?.domain ?? fields?.问事领域, 40),
    formatNamedAnchor("起卦时间模式", fields?.起卦时间模式 ?? inputObj?.timeMode, 20),
    formatNamedAnchor("起卦时间", fields?.起卦时间 ?? chart?.askedAt ?? inputObj?.occuredAt, 60),
    formatNamedAnchor("年柱", fields?.年柱, 20),
    formatNamedAnchor("月柱", fields?.月柱, 20),
    formatNamedAnchor("日柱", fields?.日柱, 20),
    formatNamedAnchor("时柱", fields?.时柱, 20),
    formatNamedAnchor("本卦", chart?.mainHexagram ?? fields?.本卦, 30),
    formatNamedAnchor("变卦", chart?.changedHexagram ?? fields?.变卦, 30),
    formatNamedAnchor("卦宫", chart?.palace, 20),
    formatNamedAnchor("用神", chart?.usefulGod ?? fields?.用神, 40),
    formatNamedAnchor("世应", chart?.worldResponseRelation ?? fields?.世应, 80),
    formatNamedAnchor("动爻", Array.isArray(chart?.movingLines) ? chart.movingLines.join("/") : fields?.动爻, 60),
    formatNamedAnchor("月建", chart?.monthZhi ?? fields?.月建 ?? fields?.月柱, 40),
    formatNamedAnchor("日辰", chart?.dayZhi ?? fields?.日辰 ?? fields?.日柱, 40),
    formatNamedAnchor("起卦方式", inputObj?.method ?? fields?.起卦方式, 30),
    lineSummary ? `本卦六爻明细=${lineSummary}` : "",
    changedLineSummary ? `变卦六爻明细=${changedLineSummary}` : ""
  ].filter(Boolean);
  return anchors.length > 0 ? anchors.join("\n") : "未收到可读的六爻盘面锚点。";
}
function buildLiuyaoSectionGuardrails(inputObj) {
  return [
    "【六爻分段锚点】",
    buildLiuyaoSectionAnchor(inputObj),
    "正式解卦每段必须贴住本卦、变卦、用神、世应、动爻、月建日辰和问事领域；不得脱离盘面写泛泛建议。",
    "如果用神、世应或动爻资料缺失，必须写成候选判断或信息不足，不得自行补盘。"
  ].join("\n");
}
function buildDaliurenSectionAnchor(inputObj) {
  const chart = asPlainRecord(inputObj?.chart) ?? {};
  const fields = asPlainRecord(inputObj?.fields) ?? asPlainRecord(chart?.fields) ?? {};
  const dateInfo = asPlainRecord(chart?.dateInfo) ?? {};
  const sanChuan = asPlainRecord(chart?.sanChuan) ?? {};
  const subject = asPlainRecord(chart?.subjectAnalysis) ?? {};
  const host = asPlainRecord(subject?.host) ?? {};
  const guest = asPlainRecord(subject?.guest) ?? {};
  const anchors = [
    formatNamedAnchor("问事", inputObj?.question ?? fields?.问事 ?? chart?.question, 80),
    formatNamedAnchor("占类", inputObj?.questionDomain ?? fields?.占类 ?? subject?.domain, 40),
    formatNamedAnchor("占时", fields?.占时 ?? dateInfo?.date ?? inputObj?.occuredAt, 60),
    formatNamedAnchor("日课四柱", dateInfo?.bazi, 80),
    formatNamedAnchor("旬空", Array.isArray(dateInfo?.kong) ? dateInfo.kong.join("/") : dateInfo?.kong, 40),
    formatNamedAnchor("月将", dateInfo?.yuejiang, 30),
    formatNamedAnchor("课体", sanChuan?.keTi, 40),
    formatNamedAnchor("初传", sanChuan?.chuChuan, 80),
    formatNamedAnchor("中传", sanChuan?.zhongChuan, 80),
    formatNamedAnchor("末传", sanChuan?.moChuan, 80),
    formatNamedAnchor("四课", chart?.siKe, 180),
    formatNamedAnchor("主方", host, 120),
    formatNamedAnchor("客方", guest, 120),
    formatNamedAnchor("类神候选", subject?.classGodCandidates, 180)
  ].filter(Boolean);
  return anchors.length > 0 ? anchors.join("\n") : "未收到可读的大六壬课式锚点。";
}
function buildDaliurenSectionGuardrails(inputObj) {
  return [
    "【大六壬分段锚点】",
    buildDaliurenSectionAnchor(inputObj),
    "正式断课每段必须贴住主客、类神、四课、三传、天将、旬空和应期链路；不得只抓一个神煞下结论。",
    "如果主客、类神或课传资料缺失，必须写成信息不足或候选判断，不得自行补课。"
  ].join("\n");
}
function buildFinalSectionGuardrails(variant, inputObj, section) {
  const guards = [];
  if (variant === "bazi") {
    guards.push(buildBaziMechanismGuardrails(inputObj));
    if (section.key === "bazi_relatives") guards.push(buildBaziRelativeGuardrails(inputObj));
    if (section.key === "bazi_timing") guards.push(buildBaziTimingSectionGuardrails(inputObj));
  } else if (variant === "bazi_synastry") {
    guards.push(buildBaziSynastrySectionGuardrails(inputObj, section));
  } else if (variant === "liuyao") {
    guards.push(buildLiuyaoMechanismGuardrails(inputObj));
    guards.push(buildLiuyaoSectionGuardrails(inputObj));
  } else if (variant === "daliuren") {
    guards.push(buildDaliurenMechanismGuardrails(inputObj));
    guards.push(buildDaliurenSectionGuardrails(inputObj));
  }
  return guards.filter(Boolean).join("\n\n");
}
function buildFinalSectionPrompt(variant, inputObj, skeleton, section, renderedSections) {
  const context = buildFinalSectionContext(variant, inputObj);
  const renderedDigest = buildRenderedSectionDigest(renderedSections);
  const sectionGuardrails = buildFinalSectionGuardrails(variant, inputObj, section);
  const plateSummary = variant === "bazi" ? buildBaziFullPlateSummary(inputObj) : "";
  return [
    context,
    plateSummary,
    "你现在只展开正式报告的一个分段，不是整份报告，也不是重新起盘、重新过三关或重新改判。",
    buildFinalSectionDirective(variant),
    `本段名称${section.title}`,
    `本段目标篇幅${section.targetLength}`,
    renderedDigest ? `已完成章节摘要：
${renderedDigest}` : "",
    `本段必须输出的标题：
${section.headings.join("\n")}`,
    `本段写作任务：
${section.objective}`,
    section.focusHints.length > 0 ? `本段重点：
${section.focusHints.map((item, index) => `${index + 1}. ${item}`).join("\n")}` : "",
    `过三关反馈摘要：
${buildCompactThreePassSummary(inputObj)}`,
    `内部正式骨架：
${skeleton.slice(0, 12e3)}`,
    sectionGuardrails,
    "硬约束：必须严格沿用内部正式骨架，不得推翻已确认的核心定盘、主线、置信度和边界。",
    "硬约束：任何被三关判为“不对”的条目不得原样写回正式结论；“部分”条目必须带着修正后再写。",
    "硬约束：只输出本段要求的标题和正文，不要补写其他章节，不要写结束语，不要使用星号、井号、代码块或 Markdown 装饰。"
  ].filter(Boolean).join("\n\n");
}
function isBaziTimingSectionAnchored(content) {
  const normalized = content.replace(/\s+/g, "");
  const hasTiming = /大运|流年|岁运|应期|年龄|少年|青年|中年|晚年/.test(normalized);
  const hasChartAnchor = /原局|命局|四柱|年柱|月柱|日柱|时柱|日主|日支|月令|天干|地支|十神|用神|喜用|格局|旺衰|调候|通关|三关|反馈/.test(normalized);
  const hasPlateTiming = /起运|换运|大运表|十年|流年|真太阳时|地点|经度|原始排盘/.test(normalized);
  const hasMechanism = /依据|因为|触发|引动|冲|合|刑|害|透|藏|值|填实|伏点|推翻|校正|低置信|待验证/.test(normalized);
  return hasTiming && hasChartAnchor && hasPlateTiming && hasMechanism;
}
function isBaziSectionAnchored(content, section) {
  const normalized = content.replace(/\s+/g, "");
  const hasCoreAnchor = /原局|命局|四柱|年柱|月柱|日柱|时柱|日主|月令|十神|藏干|纳音|旬空|胎元|命宫|身宫|格局|旺衰|调候|通关/.test(normalized);
  const hasInputAnchor = /地点|出生地|真太阳时|经度|大运|流年|原始排盘|公历|农历/.test(normalized);
  const hasMechanism = /依据|因为|机制|触发|引动|冲|合|刑|害|透|藏|推翻|校正|待验证|低置信/.test(normalized);
  if (section.key === "bazi_timing") return isBaziTimingSectionAnchored(content);
  if (section.key === "bazi_summary") return hasCoreAnchor && hasInputAnchor && hasMechanism;
  return hasCoreAnchor && hasMechanism;
}
function isSynastrySectionAnchored(content, section) {
  const normalized = content.replace(/\s+/g, "");
  const hasBothSides = /甲方|乙方|双方|两人|对方|彼此/.test(normalized);
  const hasBaziAnchor = /日主|日支|月令|月柱|日柱|十神|用神|格局|旺衰|夫妻宫|冲|合|刑|害|大运|流年|三关|反馈/.test(normalized);
  const hasRelationMechanism = /关系|吸引|冲突|稳定|推进|触发|压力|互动|边界|现实/.test(normalized);
  if (section.key === "synastry_stability") return hasBothSides && hasBaziAnchor && /长期|稳定|大运|流年|窗口|触发|关系/.test(normalized);
  return hasBothSides && hasBaziAnchor && hasRelationMechanism;
}
function isLiuyaoSectionAnchored(content, section) {
  const normalized = content.replace(/\s+/g, "");
  const hasPlate = /本卦|变卦|卦宫|用神|世应|世爻|应爻|动爻|变爻|月建|日辰|六亲|纳甲/.test(normalized);
  const hasMechanism = /生|克|冲|合|空|破|墓|绝|旺|衰|伏神|飞神|回头|化进|化退|应期|依据/.test(normalized);
  if (section.key === "liuyao_validation") return /验证|边界|三关|反馈|重解|应期|待验证|低置信/.test(normalized);
  return hasPlate && hasMechanism;
}
function isDaliurenSectionAnchored(content, section) {
  const normalized = content.replace(/\s+/g, "");
  const hasPlate = /四课|三传|初传|中传|末传|天将|天盘|地盘|主客|类神|课体|发用|旬空|月将/.test(normalized);
  const hasMechanism = /生|克|冲|合|刑|害|空|旺|衰|发端|推进|归宿|临|入课|入传|应期|依据/.test(normalized);
  if (section.key === "daliuren_validation") return /验证|边界|三关|反馈|重断|应期|待验证|低置信/.test(normalized);
  return hasPlate && hasMechanism;
}
function isUsableFinalSection(content, section) {
  const normalized = content.replace(/\s+/g, "");
  const matchedHeadings = section.headings.filter((heading) => normalized.includes(heading.replace(/\s+/g, ""))).length;
  if (findEngineFactAuthorityViolation(content)) return false;
  if (section.key.startsWith("bazi_") && !isBaziSectionAnchored(content, section)) return false;
  if (section.key.startsWith("synastry_") && !isSynastrySectionAnchored(content, section)) return false;
  if (section.key.startsWith("liuyao_") && !isLiuyaoSectionAnchored(content, section)) return false;
  if (section.key.startsWith("daliuren_") && !isDaliurenSectionAnchored(content, section)) return false;
  return content.trim().length >= 120 && matchedHeadings >= Math.max(1, Math.ceil(section.headings.length / 2));
}
function buildFinalSectionFallbackText(variant) {
  if (variant === "bazi_synastry") return "本段按已确认的合盘骨架、三关反馈和关系主轴保守展开，细部仍可继续追问校验。";
  if (variant === "liuyao") return "本段按已确认的用神、世应、动变和应期主线保守展开，若现实反馈冲突需回到三关或重解。";
  if (variant === "daliuren") return "本段按已确认的主客、类神、四课三传与应期主线保守展开，若现实反馈冲突需回到三关或重断。";
  return "本段按已确认的定盘、三关反馈和时间锚点保守展开，细部仍可继续追问校验。";
}
function buildFinalSectionFallback(section, skeleton, variant, inputObj) {
  const skeletonLines = skeleton.split(/\n+/).map((line) => normalizeSkeletonLine(line)).filter(Boolean);
  const relevant = skeletonLines.filter((line) => section.fallbackKeywords.some((keyword) => line.includes(keyword)));
  const anchorText = inputObj ? variant === "bazi" ? section.key === "bazi_timing" ? buildBaziTimingAnchor(inputObj) : buildBaziFullPlateSummary(inputObj) : variant === "bazi_synastry" ? buildBaziSynastrySectionGuardrails(inputObj, section) : variant === "liuyao" ? buildLiuyaoSectionAnchor(inputObj) : variant === "daliuren" ? buildDaliurenSectionAnchor(inputObj) : "" : "";
  const anchorLines = anchorText ? anchorText.split(/\n+/).map((line) => normalizeSkeletonLine(line)).filter(Boolean) : [];
  const sourceLines = anchorLines.length > 0 ? [...anchorLines, ...relevant] : relevant.length > 0 ? relevant : skeletonLines.slice(0, Math.max(section.headings.length * 3, 6));
  const perHeading = Math.max(2, Math.ceil(sourceLines.length / section.headings.length));
  return section.headings.map((heading, index) => {
    const lines = sourceLines.slice(index * perHeading, (index + 1) * perHeading);
    const body = lines.length > 0 ? lines.join("\n") : buildFinalSectionFallbackText(variant);
    return `${heading}
${body}`;
  }).join("\n\n");
}
function joinFormalReportSections(sections) {
  return sections.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}
async function expandFinalReportBySections(variant, settings, inputObj, skeleton, system, progressTarget, progressContext) {
  const promptSystem = getFinalPromptSystem(variant);
  const specs = getFinalSectionSpecs(variant);
  const renderedSections = [];
  let failedSections = 0;
  for (const [index, section] of specs.entries()) {
    emitFormalProgress(progressTarget, {
      phase: "section_start",
      system,
      variant,
      ...progressContext,
      sectionKey: section.key,
      sectionTitle: section.title,
      sectionIndex: index + 1,
      sectionCount: specs.length,
      reportText: joinFormalReportSections(renderedSections)
    });
    try {
      let lastDeltaAt = 0;
      const content = sanitizeAiContent(await requestRelayCompletionStreamWithFactReview(settings, [
        { role: "system", content: buildAiSystemPrompt(promptSystem, settings.style, "report") },
        { role: "user", content: buildFinalSectionPrompt(variant, inputObj, skeleton, section, renderedSections) }
      ], promptSystem, (snapshot) => {
        const now = Date.now();
        if (now - lastDeltaAt < 80) return;
        lastDeltaAt = now;
        const partialSection = sanitizeAiContent(snapshot);
        emitFormalProgress(progressTarget, {
          phase: "section_delta",
          system,
          variant,
          ...progressContext,
          sectionKey: section.key,
          sectionTitle: section.title,
          sectionIndex: index + 1,
          sectionCount: specs.length,
          reportText: joinFormalReportSections([...renderedSections, partialSection].filter(Boolean))
        });
      }, {
        timeoutMs: AI_TIMEOUTS.formalSectionMs,
        retries: 1,
        retryDelayMs: AI_TIMEOUTS.formalSectionRetryDelayMs,
        traceLabel: `${variant}:${section.key}`
      }));
      if (!isUsableFinalSection(content, section)) throw new Error(`Section ${section.key} is not usable.`);
      renderedSections.push(content);
      emitFormalProgress(progressTarget, {
        phase: "section_done",
        system,
        variant,
        ...progressContext,
        sectionKey: section.key,
        sectionTitle: section.title,
        sectionIndex: index + 1,
        sectionCount: specs.length,
        reportText: joinFormalReportSections(renderedSections)
      });
    } catch {
      failedSections += 1;
      renderedSections.push(buildFinalSectionFallback(section, skeleton, variant, inputObj));
      emitFormalProgress(progressTarget, {
        phase: "section_fallback",
        system,
        variant,
        ...progressContext,
        sectionKey: section.key,
        sectionTitle: section.title,
        sectionIndex: index + 1,
        sectionCount: specs.length,
        reportText: joinFormalReportSections(renderedSections)
      });
    }
  }
  if (failedSections === specs.length) {
    emitFormalProgress(progressTarget, {
      phase: "one_shot_start",
      system,
      variant,
      ...progressContext,
      sectionCount: specs.length,
      reportText: joinFormalReportSections(renderedSections)
    });
    let lastDeltaAt = 0;
    const oneShot = sanitizeAiContent(await requestRelayCompletionStreamWithFactReview(settings, [
      { role: "system", content: buildAiSystemPrompt(promptSystem, settings.style, settings.depth) },
      {
        role: "user",
        content: buildAiUserPrompt(promptSystem, settings.useLibrary, settings.usePersonalRules, {
          ...inputObj,
          formalSkeleton: skeleton
        })
      }
    ], promptSystem, (snapshot) => {
      const now = Date.now();
      if (now - lastDeltaAt < 80) return;
      lastDeltaAt = now;
      emitFormalProgress(progressTarget, {
        phase: "section_delta",
        system,
        variant,
        ...progressContext,
        sectionTitle: "整篇报告",
        sectionCount: specs.length,
        reportText: sanitizeAiContent(snapshot)
      });
    }, {
      timeoutMs: AI_TIMEOUTS.formalOneShotFallbackMs,
      retries: 0,
      traceLabel: `${variant}:one_shot_fallback`
    }));
    if (!oneShot.trim()) throw new Error("正式报告生成失败，请稍后重试。");
    return oneShot;
  }
  return joinFormalReportSections(renderedSections);
}
function buildFinalFollowUpContext(input, systemName) {
  const formalSkeleton = typeof input?.formalSkeleton === "string" ? input.formalSkeleton.trim() : "";
  const formalReport = typeof input?.formalReport === "string" ? input.formalReport.trim() : "";
  const finalAnchors = input?.finalAnchors && typeof input.finalAnchors === "object" ? input.finalAnchors : {};
  const anchorParts = [
    Array.isArray(finalAnchors.core) && finalAnchors.core.length ? `核心结论${finalAnchors.core.map((item) => String(item)).filter(Boolean).join("。")}` : "",
    Array.isArray(finalAnchors.evidence) && finalAnchors.evidence.length ? `关键依据${finalAnchors.evidence.map((item) => String(item)).filter(Boolean).join("。")}` : "",
    Array.isArray(finalAnchors.boundaries) && finalAnchors.boundaries.length ? `边界条件${finalAnchors.boundaries.map((item) => String(item)).filter(Boolean).join("。")}` : "",
    Array.isArray(finalAnchors.lowConfidence) && finalAnchors.lowConfidence.length ? `低置信度项：${finalAnchors.lowConfidence.map((item) => String(item)).filter(Boolean).join("。")}` : ""
  ].filter(Boolean);
  return [
    `${systemName}正式报告追问上下文】`,
    formalSkeleton ? `正式骨架摘要：
${formalSkeleton.slice(0, 3200)}` : "未收到正式骨架。若追问需要改判，必须提示用户重新生成正式报告。",
    formalReport ? `正式报告摘要：
${formalReport.slice(0, 2400)}` : "未收到正式报告正文。追问只能基于当前盘面、三关反馈和已知校准给有限回答。",
    anchorParts.length > 0 ? `正式结论锚点：
${anchorParts.join("\n")}` : "",
    "约束：追问不得把用户新描述直接当成新的正式证据；只能作为待验证反馈。若新描述会推翻正式骨架中的解释结论，必须明确写“这需要回到三关校准并重新生成正式解释”；不得据此改动排盘事实。"
  ].filter(Boolean).join("\n");
}
function getLibraryContext(system, domain, input) {
  try {
    const repo = getRepository();
    const query = buildLibraryQuery(system, domain, input);
    const limit = system === "bazi" ? input?.phase === "three_pass" || input?.phase === "final_skeleton" ? 5 : 3 : 3;
    const chunks = repo.searchChunks(system, domain, limit, query.join(" "));
    if (chunks.length === 0) return "";
    const parts = chunks.map((c, i) => {
      const excerpt = makeExcerpt(c.content, query, MAX_LIBRARY_CHUNK_CHARS);
      return `【资${i + 1}${c.sourceTitle}｜score:${c.score}】
${excerpt}`;
    });
    return capPromptContext(
      `

以下是从命理书库中检索到的相关段落（仅供参考，不可编造未提供的原文）：
${parts.join("\n---\n")}`,
      MAX_LIBRARY_PROMPT_CHARS,
      "资料库片段"
    );
  } catch {
    return "";
  }
}
function summarizeBaziCalibration(input) {
  const cal = input?.calibration ?? input?.systemCalibration ?? {};
  const schoolFocus = typeof cal?.schoolFocus === "string" ? cal.schoolFocus : typeof input?.schoolFocus === "string" ? input.schoolFocus : "";
  const parts = [
    typeof cal?.strength === "string" && cal.strength !== "unknown" ? `旺衰=${cal.strength}` : "",
    typeof cal?.pattern === "string" && cal.pattern ? `格局=${cal.pattern}` : "",
    typeof cal?.yongshen === "string" && cal.yongshen ? `喜用=${cal.yongshen}` : "",
    typeof cal?.tiaohou === "string" && cal.tiaohou ? `调候=${cal.tiaohou}` : "",
    typeof cal?.tongguan === "string" && cal.tongguan ? `通关=${cal.tongguan}` : "",
    schoolFocus ? `流派=${schoolFocus}` : ""
  ].filter(Boolean);
  return parts.join("。");
}
function summarizeBaziViews(input) {
  const picked = getBaziInterpretViews(input).map((item) => ({
    zitping: "子平",
    wangshuai: "旺衰",
    tiaohou: "调候"
  })[item] || item);
  return picked.length > 0 ? picked.join("。") : "";
}
function getBaziInterpretViews(input) {
  const raw = Array.isArray(input?.interpretViews) ? input.interpretViews : Array.isArray(input?.views) ? input.views : [];
  return raw.map((item) => String(item)).filter((item) => item === "zitping" || item === "wangshuai" || item === "tiaohou");
}
function buildBaziViewGuardrails(input) {
  const views = new Set(getBaziInterpretViews(input));
  const lines = [];
  if (views.size === 0 || views.has("zitping")) {
    lines.push("子平法只谈月令、格局、十神制化、成格破格与取用，不要偷换成旺衰结论。");
  }
  if (views.has("wangshuai")) {
    lines.push("旺衰法只谈日主强弱、生扶泄耗制、扶抑取用，不要借调候词替代。");
  }
  if (views.has("tiaohou")) {
    lines.push("调候法只谈寒暖燥湿、季节气候、气机偏性，不要把它写成扶抑或格局。");
  }
  if (!views.has("zitping")) lines.push("未选子平不要补写子平段。");
  if (!views.has("wangshuai")) lines.push("未选旺衰不要补写旺衰段。");
  if (!views.has("tiaohou")) lines.push("未选调候不要补写调候段。");
  return lines;
}
function buildBaziRelativeGuardrails(input) {
  const gender = extractBaziGender(input);
  const genderNote = gender === "male" ? "当前按男命优先：财星为配偶星，食伤为子女星；官杀仍代表约束、事业压力、规则系统，不可直接当妻子。" : gender === "female" ? "当前按女命优先：官杀为配偶星，食伤为子女星；财星更偏资源、父缘、现实条件，不可直接当丈夫。" : "当前性别不明：配偶星必须同时列出男命财星与女命官杀两套候选，不得下绝对结论。";
  return [
    "【八字六亲判读硬约束。",
    genderNote,
    "六亲不是自由发挥，必须先以日主为中心定十神，再结合宫位、透藏、旺衰、喜忌、刑冲合害、大运流年触发修正。",
    "父母：先看印星为母系/养育/庇护/文书，再看财星为父系/资源/现实供给；同时参考年柱、月柱、印财是否透干、是否受冲克合化。",
    "手足：以比肩、劫财为主，参考月柱和同类五行强弱；比劫旺不等于一定兄弟多，需分成同辈助力、竞争、分财、关系疏密。",
    "配偶：男命以正偏财为配偶星、日支为夫妻宫；女命以正官七杀为配偶星、日支为夫妻宫。配偶星不现时看夫妻宫、藏干、合冲、岁运引动，不可直接断无婚。",
    "子女：以食神、伤官为子女/输出/晚辈线索，兼看时柱和时支藏干；食伤受制或不现时只能说表达与子女线索弱，不可直接断无子女。",
    "祖辈：优先看年柱、年干支十神、年柱与月柱关系；祖辈不能只用一个十神断，必须结合早年环境、家族资源、迁移或隔代庇护。",
    "每个六亲结论必须包含：盘面依据（哪一柱/哪一十神/哪一藏干）、机制依据（为什么这样映射）、例外修正（不现、受制、合冲、喜忌）、应期条件（哪步大运或流年引动）。",
    "禁止语：不要写“父母必如何、婚姻必如何、子女必无/必多”这类绝对句；证据不足时写候选、倾向和需要过三关验证的点。"
  ].join("\n");
}
function buildBaziAgeHint(input) {
  const age = Number(input?.currentAge ?? input?.age ?? input?.analysisAge);
  const stage = typeof input?.ageStage === "string" ? input.ageStage.trim() : "";
  const focus = Array.isArray(input?.ageFocusDomains) ? input.ageFocusDomains.map((item) => String(item)).filter(Boolean).join("。") : "";
  const parts = [
    Number.isFinite(age) ? `当前年龄：${Math.round(age)} 岁` : "",
    stage ? `年龄阶段 ${stage}` : "",
    focus ? `重点领域 ${focus}` : ""
  ].filter(Boolean);
  return parts.join("。");
}
function buildBaziReportStructure(input) {
  const views = getBaziInterpretViews(input);
  const viewLabelMap = {
    zitping: "子平",
    wangshuai: "旺衰",
    tiaohou: "调候"
  };
  const selectedViews = views.length > 0 ? views.map((item) => viewLabelMap[item]).filter(Boolean).join("。") : "子平、旺衰、调候";
  const ageHint = buildBaziAgeHint(input);
  return [
    "固定标题：1.验盘结论 2.视角断语 3.性格拆解 4.六亲拆解 5.年龄与应期 6.大运流年 7.风险与验证。",
    `视角断语只写已选视角：${selectedViews}。`,
    "每个被选视角必须单独成段，结论、依据、例外或不确定、验证点四层齐全。",
    "每段都必须按“结论 / 依据 / 例外或不确定 / 验证点”四层写。",
    "年龄与应期必须按少年、青年、中年、晚年拆开，不得合并成一段。",
    "若存在争议格局，必须写默认值、争议点和推翻条件。",
    ageHint ? `年龄提示${ageHint}` : ""
  ].filter(Boolean);
}
function summarizeBaziTimeAnchor(input) {
  const raw = input?.analysisYear ?? input?.transit?.year ?? input?.chart?.transit?.year;
  const year = Number(raw);
  return Number.isFinite(year) ? `${Math.round(year)}年` : "";
}
function buildLibraryQuery(system, domain, input) {
  const chart = input?.chart ?? {};
  const chartFields = chart?.fields ?? chart?.chart?.fields ?? input?.fields ?? {};
  const packTerms = system === "bazi" || system === "liuyao" || system === "daliuren" ? getRulePackTerms(system, input) : [];
  const phaseTerms = [
    input?.phase === "three_pass" ? "过三关 历史应事 验证 应事 反馈 回溯" : "",
    input?.phase === "final_skeleton" && system === "bazi" ? "正式断命 合盘 骨架 定盘 格局 旺衰 喜用神 调候 通关 六亲 岁运 应期 反馈校正 关系主轴 冲合机制" : "",
    input?.phase === "final_skeleton" && system === "liuyao" ? "正式解卦 骨架 用神 世应 动爻 变爻 月建 日辰 应期 反馈校正" : "",
    input?.phase === "final_skeleton" && system === "daliuren" ? "正式断课 骨架 四课 三传 天将 类神 主客 应期 反馈校正" : "",
    input?.phase === "final" ? "正式解读 正式断命 定盘 格局 旺衰 喜用神 调候 通关 六亲 岁运 应期" : "",
    input?.phase === "follow_up" ? "追问 复盘 补证 验证" : ""
  ].filter(Boolean).join(" ");
  const baseParts = [
    system,
    domain,
    ...packTerms,
    input?.phase,
    phaseTerms,
    input?.question,
    input?.notes,
    input?.manualPattern,
    input?.systemCalibration?.strength,
    input?.systemCalibration?.yongshen,
    input?.systemCalibration?.tiaohou,
    input?.systemCalibration?.tongguan,
    input?.systemCalibration?.pattern,
    input?.calibration?.tiaohou,
    input?.calibration?.tongguan,
    input?.calibration?.yongshen,
    input?.calibration?.pattern,
    input?.chart?.dayMaster,
    input?.chart?.monthTenGod,
    input?.chart?.dayMasterStrength,
    input?.chart?.mainHexagram,
    input?.chart?.changedHexagram,
    input?.chart?.usefulGod,
    input?.chart?.palace,
    input?.chart?.worldResponseRelation,
    Array.isArray(input?.chart?.patternCandidates) ? input.chart.patternCandidates.map((item) => item?.name).join(" ") : "",
    chart?.mainHexagram,
    chart?.changedHexagram,
    chart?.usefulGod,
    chart?.palace,
    chart?.worldResponseRelation,
    chart?.dayGan,
    chart?.dayZhi,
    chart?.monthGan,
    chart?.monthZhi,
    chart?.timeGan,
    chart?.timeZhi,
    chartFields?.["本卦"],
    chartFields?.["变卦"],
    chartFields?.["用神"],
    chartFields?.["世应"],
    chartFields?.["动爻"],
    chartFields?.["卦宫"],
    chartFields?.["类神"],
    chartFields?.["天将"],
    chartFields?.["应期"],
    chartFields?.["旬空"],
    input?.method,
    input?.judgementNote,
    input?.followUpQuestion,
    input?.followUpTopic,
    input?.questionDomain,
    input?.phase
  ];
  const textParts = baseParts.filter((item) => typeof item === "string" && Boolean(item.trim()));
  return expandSearchTerms(system, domain, textParts, textParts.join(" "));
}
function inferKnowledgeTags(system, domain, terms, rawQuery) {
  const normalized = /* @__PURE__ */ new Set();
  const add = (...items) => {
    for (const item of items) {
      const value = String(item ?? "").trim();
      if (value) normalized.add(value);
    }
  };
  for (const term of terms) add(term);
  const text = rawQuery || "";
  if (/过三关|三关/.test(text)) add("过三关", "历史应事", "验证", "应事", "反馈", "回溯");
  if (/正式断命|断命|正式/.test(text)) add("正式断命", "格局", "旺衰", "喜用神", "调候", "通关", "六亲", "岁运");
  if (/追问/.test(text)) add("追问", "复盘", "补证", "验证");
  if (system === "bazi") add("八字");
  if (system === "liuyao") add("六爻");
  if (system === "daliuren") add("大六壬");
  if (domain === "career") add("事业", "工作", "职位", "升迁", "财务");
  if (domain === "relationship") add("婚恋", "感情", "配偶", "夫妻", "家庭");
  if (domain === "family") add("六亲", "父母", "祖辈", "奶奶", "家庭");
  if (domain === "study") add("学业", "考试", "读书", "学习");
  if (domain === "health") add("健康", "疾病", "身体", "病症");
  if (domain === "wealth") add("财富", "财运", "资金", "收入", "破财");
  if (text.includes("2018")) add("2018");
  if (text.includes("2000")) add("2000");
  if (text.includes("2025")) add("2025");
  return [...normalized];
}
function expandSearchTerms(system, domain, terms, rawQuery) {
  const normalized = new Set(inferKnowledgeTags(system, domain, terms, rawQuery));
  const text = rawQuery || "";
  const add = (...items) => {
    for (const item of items) {
      const value = String(item ?? "").trim();
      if (value) normalized.add(value);
    }
  };
  if (/过三关|三关/.test(text)) add("过三关", "历史应事", "验证", "应事", "反馈", "回溯");
  if (/正式断命|断命|正式/.test(text)) add("正式断命", "格局", "旺衰", "喜用神", "调候", "通关", "六亲", "岁运");
  if (/追问/.test(text)) add("追问", "复盘", "补证", "验证");
  if (system === "bazi") add("八字");
  if (system === "liuyao") add("六爻");
  if (system === "daliuren") add("大六壬");
  if (domain === "career") add("事业", "工作", "职位", "升迁", "财务");
  if (domain === "relationship") add("婚恋", "感情", "配偶", "夫妻", "家庭");
  if (domain === "family") add("六亲", "父母", "祖辈", "奶奶", "家庭");
  if (domain === "study") add("学业", "考试", "读书", "学习");
  if (domain === "health") add("健康", "疾病", "身体", "病症");
  return Array.from(normalized);
}
function makeExcerpt(content, terms, maxLen) {
  const text = String(content || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const hits = terms.map((term) => text.indexOf(term)).filter((index) => index >= 0).sort((a, b) => a - b);
  if (hits.length === 0) return text.slice(0, maxLen);
  const start = Math.max(0, hits[0] - 80);
  const end = Math.min(text.length, start + maxLen);
  return text.slice(start, end);
}
  // ---------- 八字校准占位值修复（v2：字段级哨兵 + 交叉印证） ----------
  // PC v2 层会把“未校准”占位校准 {strength:"unknown", yongshen:"系统未定",
  // tiaohou:"待按节令复核", tongguan:"待按制化关系复核", pattern:"待复核格局"}
  // 存进 chart.baziAnalysis.calibration。导入的盘在手机上打开时，渲染层的恢复
  // effect 会把这份占位校准写进 payload.calibration（在提示词里被标为最高优先
  // 级“人工校准”），而 payload.systemCalibration 与 chart.calibration 里却是
  // 系统推断的真实校准 — 同一命名字段（旺衰/格局/喜用/调候/通关）两套值同时
  // 进入提示词，模型按排盘事实边界第五条只能回“输入字段存在冲突，请回到起盘
  // 页核对”，过三关遂退化为一条假条目。桌面端首次运行时盘上还没有
  // baziAnalysis，payload.calibration 就等于系统推断值，过三关正常；这里按
  // 同一语义修复：占位校准一律让位给同盘的系统推断校准。真实人工校准（带具
  // 体旺衰/喜用取值）不是占位，不受影响；盘面事实字段（四柱/时间/大运等）
  // 一概不动；若全盘只有占位校准（无任何推断值可依），保持原样不替模型下结论。
  //
  // v2 修订（全量 25 盘扫描后，见 SANGUAN-FIX2.md）：v1 的整对象 AND 判定
  // （strength 必须恰为 "unknown"）漏掉三类真实变体——
  //  (1) 旺衰已被填实、但喜用/格局仍是哨兵字符串的占位壳
  //      （chart_mrtdfym5：strength=strong，yongshen=系统未定，pattern=待复核格局）；
  //  (2) 格局字段仍写着“待复核格局”的旧推断快照，与盘内另三处一致的系统
  //      校准分歧（chart_msixzmsb：baziAnalysis.calibration 是更早一轮的推断
  //      结果，manualAdjusted=false，且与多盘共有的系统生成值逐字相同）；
  //  (3) 渲染层实时重算的 systemCalibration 与盘内存档的系统校准发生漂移
  //      （chart_mrtdb9ih：与同四柱的 chart_mrtbyceg 仅出生时辰/真太阳时开关
  //      不同，重算在旺衰与喜用口径上与存档不一致）。
  // v2 改为：字段级哨兵判定 + 以“多来源交叉印证”选准值 + 逐副本判定可否
  // 统一。字段全部具体、与准值不同的副本一律视为真实人工校准或真实冲突，
  // 原样保留，第五条不被绕过。
  //
  // v3 修订（2026-12-07 真机实测后，见 SANGUAN-FIX3.md）：v2 的签名只含五个
  // 实质字段，模型逐字比对 JSON 转储时仍能看到两类同名重复字段分歧——
  // 存档 baziAnalysis.engineNow 与提示词正文现场生成的引擎当前时间、
  // 各校准副本的 manualAdjusted（true/false/缺失并存）。v3 在 v2 统一之后
  // 再做一层“重复字段同步”：engineNow 对齐本次运行的引擎时刻；
  // manualAdjusted 在 chart.calibration 属于共识集时对齐其取值。细节与
  // 护栏见 normalizeBaziInterpretInput 内的 v3 注释。
  function calFieldText(value) {
    return typeof value === "string" ? value.trim() : "";
  }
  function isSentinelYongshen(cal) {
    var y = calFieldText(cal && cal.yongshen);
    return y === "" || y === "系统未定";
  }
  function isSentinelPattern(cal) {
    var p = calFieldText(cal && cal.pattern);
    return p === "" || p === "待复核格局" || p === "待复核";
  }
  function isSentinelStrength(cal) {
    var s = calFieldText(cal && cal.strength);
    return s === "" || s === "unknown" || s === "未知" || s === "未定" || s === "系统未定";
  }
  function isSentinelTiaohou(cal) {
    var t = calFieldText(cal && cal.tiaohou);
    return t === "" || t === "待按节令复核";
  }
  function isSentinelTongguan(cal) {
    var t = calFieldText(cal && cal.tongguan);
    return t === "" || t === "待按制化关系复核";
  }
  function hasSentinelField(cal) {
    return isSentinelStrength(cal) || isSentinelYongshen(cal) || isSentinelPattern(cal) || isSentinelTiaohou(cal) || isSentinelTongguan(cal);
  }
  // 占位壳：喜用与格局两个实质裁断字段都还是哨兵值——这种对象没有承载任何
  // 真实校准裁断；旺衰即使是具体值也只是推断副产品（变体 (1) 即如此）。
  function isPlaceholderCalibration(cal) {
    if (!cal || typeof cal !== "object") return false;
    return isSentinelYongshen(cal) && isSentinelPattern(cal);
  }
  function calSignature(cal) {
    if (!cal || typeof cal !== "object") return "";
    return [calFieldText(cal.strength), calFieldText(cal.yongshen), calFieldText(cal.tiaohou), calFieldText(cal.tongguan), calFieldText(cal.pattern)].join("¦");
  }
  function calibrationSources(inputObj) {
    var chart = (inputObj && inputObj.chart) || {};
    var analysis = chart.baziAnalysis || {};
    var rawAnalysis = (chart.raw && chart.raw.baziAnalysis) || {};
    return [inputObj && inputObj.systemCalibration, chart.calibration, analysis.systemCalibration, rawAnalysis.systemCalibration];
  }
  function pickAuthoritativeCalibration(inputObj) {
    var candidates = calibrationSources(inputObj).filter(function (cal) {
      return cal && typeof cal === "object" && !isPlaceholderCalibration(cal);
    });
    if (!candidates.length) return null;
    // 交叉印证：同一套值被多个来源一致持有时优先于单来源（变体 (3) 里存档
    // 集 2 票胜过实时重算的 1 票）；票数相同时按来源优先级取先者（与 v1 的
    // 候选顺序一致：systemCalibration → chart.calibration → 存档 systemCalibration）。
    var best = null;
    var bestVotes = -1;
    for (var i = 0; i < candidates.length; i += 1) {
      var signature = calSignature(candidates[i]);
      var votes = 0;
      for (var j = 0; j < candidates.length; j += 1) {
        if (calSignature(candidates[j]) === signature) votes += 1;
      }
      if (votes > bestVotes) { best = candidates[i]; bestVotes = votes; }
    }
    return best;
  }
  function calibrationVoteCount(inputObj, authoritative, storedOnly) {
    var chart = (inputObj && inputObj.chart) || {};
    var analysis = chart.baziAnalysis || {};
    var rawAnalysis = (chart.raw && chart.raw.baziAnalysis) || {};
    var sources = storedOnly
      ? [chart.calibration, analysis.systemCalibration, rawAnalysis.systemCalibration]
      : calibrationSources(inputObj);
    var signature = calSignature(authoritative);
    return sources.filter(function (cal) {
      return cal && typeof cal === "object" && !isPlaceholderCalibration(cal) && calSignature(cal) === signature;
    }).length;
  }
  function rebuildManualPattern(calibration, chart) {
    var labels = { strong: "偏旺", weak: "偏弱", from_strong: "从强", from_weak: "从弱", unknown: "系统未定" };
    var parts = [
      calibration && calibration.strength && calibration.strength !== "unknown" ? "旺衰校准：" + (labels[calibration.strength] || String(calibration.strength)) : "",
      calibration && calibration.yongshen ? "喜用神：" + calibration.yongshen : "",
      calibration && calibration.tiaohou ? "调候候选：" + calibration.tiaohou : "",
      calibration && calibration.tongguan ? "通关候选：" + calibration.tongguan : "",
      calibration && calibration.pattern ? "格局：" + calibration.pattern : "",
      (chart && chart.manualReview && Array.isArray(chart.manualReview.disputedPatterns) && chart.manualReview.disputedPatterns[0]) || "",
      (chart && Array.isArray(chart.patternCandidates) && chart.patternCandidates[0] && chart.patternCandidates[0].name) || ""
    ];
    return parts.filter(Boolean).join("；");
  }
  function normalizeBaziInterpretInput(input) {
    if (!input || typeof input !== "object") return input;
    var chart = input.chart;
    if (!chart || typeof chart !== "object") return input;
    var analysis = chart.baziAnalysis;
    var rawAnalysis = chart.raw && chart.raw.baziAnalysis;
    var authoritative = pickAuthoritativeCalibration(input);
    var authSig = authoritative ? calSignature(authoritative) : "";
    var work = input;
    var workIsClone = false;
    function ensureWorkClone() {
      if (workIsClone) return true;
      try { work = JSON.parse(JSON.stringify(input)); } catch (error) { return false; }
      workIsClone = true;
      return true;
    }
    if (authoritative) {
      var corroborated = calibrationVoteCount(input, authoritative, false) >= 2;
      var storedConsensus = calibrationVoteCount(input, authoritative, true) >= 2;
      // 逐副本判定可否统一到准值：
      //  - 占位壳（喜用+格局皆哨兵）：可统一（v1 语义 + 变体 (1)）；
      //  - payload.systemCalibration 槽位：它不是用户数据，而是渲染层每次打开
      //    实时重算的推断值；仅当存档侧已形成共识（≥2 处存档一致）时才让它
      //    让位给存档共识（变体 (3)），且它自身带 manualAdjusted 时不动；
      //  - 其余副本：仅当准值已被交叉印证、且副本自身仍带着未定哨兵字段
      //    （如格局仍写着“待复核格局”的旧推断快照，变体 (2)）时才统一；
      //    字段全部具体而与准值不同的副本 = 真实人工校准或真实冲突，保留。
      function isReplaceable(cal, isLiveSystemSlot) {
        if (!cal || typeof cal !== "object") return false;
        if (calSignature(cal) === authSig) return false;
        if (isPlaceholderCalibration(cal)) return true;
        if (isLiveSystemSlot) return storedConsensus && cal.manualAdjusted !== true;
        return corroborated && hasSentinelField(cal);
      }
      var needsRepair = isReplaceable(input.calibration, false)
        || isReplaceable(input.systemCalibration, true)
        || isReplaceable(chart.calibration, false)
        || isReplaceable(analysis && analysis.calibration, false)
        || isReplaceable(analysis && analysis.systemCalibration, false)
        || isReplaceable(rawAnalysis && rawAnalysis.calibration, false);
      if (needsRepair) {
        if (!ensureWorkClone()) return input;
        var cChart = work.chart || {};
        var cAnalysis = cChart.baziAnalysis;
        var cRawAnalysis = cChart.raw && cChart.raw.baziAnalysis;
        if (isReplaceable(work.calibration, false)) {
          work.calibration = Object.assign({}, authoritative);
          if (typeof work.manualPattern === "string") work.manualPattern = rebuildManualPattern(work.calibration, cChart);
        }
        if (isReplaceable(work.systemCalibration, true)) work.systemCalibration = Object.assign({}, authoritative);
        if (isReplaceable(cChart.calibration, false)) cChart.calibration = Object.assign({}, authoritative);
        if (cAnalysis && isReplaceable(cAnalysis.calibration, false)) cAnalysis.calibration = Object.assign({}, authoritative);
        if (cAnalysis && isReplaceable(cAnalysis.systemCalibration, false)) cAnalysis.systemCalibration = Object.assign({}, authoritative);
        if (cRawAnalysis && isReplaceable(cRawAnalysis.calibration, false)) cRawAnalysis.calibration = Object.assign({}, authoritative);
      }
    }
    // ---------- v3：重复字段同步（SANGUAN-FIX3） ----------
    // v2 只统一了校准的五个实质字段，但最终提示词是整个载荷的 JSON 转储，
    // 模型还会逐字比对其余同名重复字段，两类残留分歧在真机上被 gpt-6.1-sol
    // 按第五条判成“输入字段存在冲突”（2026-12-07 实测）：
    //  (a) engineNow：提示词正文的“引擎当前时间”由 ai-core 在组装时以
    //      formatEngineNow() 现场计算，而转储里的 chart.baziAnalysis
    //      .engineNow 是上一次成功运行落盘的快照时刻——构造上永远滞后，
    //      PC 与手机同此（PC 只是没被模型较真）。同步法：把存档副本改写为
    //      本次运行的引擎时刻（与正文同一函数 formatEngineNow 现场取值；
    //      normalize 与正文组装在同一同步调用链上，秒级一致）。
    //  (b) manualAdjusted：chart.calibration 的该字段是引擎在排盘时按
    //      “校准是否有具体内容”派生的（normalizeCalibration），
    //      baziAnalysis.calibration 的同名字段是工作流层落盘的快照位，
    //      两者语义不同、长期不一致；v2 的五字段签名看不见它，被统一的
    //      副本又因准值对象（系统推断集）不带此键而呈“缺失”，与
    //      chart.calibration 的 true 并存即成分歧。同步法：仅当
    //      chart.calibration 本身属于共识集（非占位、签名与准值相同、且
    //      该字段是布尔值）时，把所有与准值同签名的副本的 manualAdjusted
    //      对齐到 chart.calibration 的取值。chart.calibration 永不被写；
    //      签名不同的副本（真实人工校准/真实冲突）一概不动。
    // 两类同步都只作用于 normalize 的克隆体，存档数据不被改动；无分歧时
    // （含新起盘：无 baziAnalysis、无 engineNow 可同步且 aux 已一致）仍
    // 返回原对象，提示词与旧版逐字节相同。
    function duplicatedFieldSyncPlan(root) {
      var plan = { engineNow: null, auxValue: undefined };
      var rChart = root && root.chart;
      if (!rChart || typeof rChart !== "object") return plan;
      var rAnalysis = rChart.baziAnalysis;
      var rRawAnalysis = rChart.raw && rChart.raw.baziAnalysis;
      var holders = [rAnalysis, rRawAnalysis].filter(function (h) {
        return h && typeof h.engineNow === "string" && h.engineNow !== "";
      });
      if (holders.length) {
        var nowText = formatEngineNow();
        if (holders.some(function (h) { return h.engineNow !== nowText; })) plan.engineNow = nowText;
      }
      if (authoritative) {
        var canon = rChart.calibration;
        if (canon && typeof canon === "object" && typeof canon.manualAdjusted === "boolean"
          && !isPlaceholderCalibration(canon) && calSignature(canon) === authSig) {
          var copies = [root.calibration, root.systemCalibration,
            rAnalysis && rAnalysis.calibration, rAnalysis && rAnalysis.systemCalibration,
            rRawAnalysis && rRawAnalysis.calibration, rRawAnalysis && rRawAnalysis.systemCalibration];
          var divergent = copies.some(function (c) {
            return c && typeof c === "object" && calSignature(c) === authSig && (c.manualAdjusted === true) !== canon.manualAdjusted;
          });
          if (divergent) plan.auxValue = canon.manualAdjusted;
        }
      }
      return plan;
    }
    function applyDuplicatedFieldSync(root, plan) {
      var rChart = root.chart || {};
      var rAnalysis = rChart.baziAnalysis;
      var rRawAnalysis = rChart.raw && rChart.raw.baziAnalysis;
      if (plan.engineNow !== null) {
        if (rAnalysis && typeof rAnalysis.engineNow === "string" && rAnalysis.engineNow) rAnalysis.engineNow = plan.engineNow;
        if (rRawAnalysis && typeof rRawAnalysis.engineNow === "string" && rRawAnalysis.engineNow) rRawAnalysis.engineNow = plan.engineNow;
      }
      if (plan.auxValue !== undefined) {
        var copies = [root.calibration, root.systemCalibration,
          rAnalysis && rAnalysis.calibration, rAnalysis && rAnalysis.systemCalibration,
          rRawAnalysis && rRawAnalysis.calibration, rRawAnalysis && rRawAnalysis.systemCalibration];
        copies.forEach(function (c) {
          if (c && typeof c === "object" && calSignature(c) === authSig) c.manualAdjusted = plan.auxValue;
        });
      }
    }
    var syncPlan = duplicatedFieldSyncPlan(work);
    if (syncPlan.engineNow !== null || syncPlan.auxValue !== undefined) {
      if (!ensureWorkClone()) return input;
      // 克隆后对象身份已变，按克隆体重算计划（engineNow 取更新后的同一时刻）再应用
      applyDuplicatedFieldSync(work, duplicatedFieldSyncPlan(work));
    }
    return work;
  }

  // 过三关单次调用预算：480 秒（LATENCY 修复）。gpt-6.2-sol 经 kldai 生成完整
  // 核验清单实测超过核心默认 240 秒（真机看门狗在 240000ms 触发），而同一负载
  // 在 PC + DeepSeek 上不到 60 秒——慢在模型生成侧，不在载荷。只给 three_pass
  // 阶段在调用点单独放宽：requestRelayCompletionWithFactReview 会把 options
  // 透传给生成调用与事实复核调用（复核为 { ...options, retries: 0 }），两跳
  // 各 480 秒；shim 看门狗与原生 connect/read 都取同一个 timeoutMs，自动同
  // 步。渲染层竞速已同步抬到 9.8e5（960 秒链 + 20 秒边际）。其余阶段
  // （follow_up、通用解读）不传 options，仍走 AI_TIMEOUTS.defaultRequestMs
  // 240 秒；正式报告的分段预算（360/300/420 秒）与 testAiSettings 的 15 秒
  // 各有独立常量，不受影响。
  var THREE_PASS_REQUEST_TIMEOUT_MS = 48e4;
  function threePassRequestOptions(inputObj) {
    return inputObj && inputObj.phase === "three_pass" ? { timeoutMs: THREE_PASS_REQUEST_TIMEOUT_MS } : void 0;
  }

  // ---------- 过三关输出结构修复（EMPTY-ITEMS-FIX） ----------
  // 2026-12-07 v8 真机：过三关“已完成”、共 5 条（0/5），但每条只剩渲染层
  // 兜底标题“验证点 N”——statement/evidence/timeWindow/domain/people/
  // anchorFields 全空。机制：渲染层三个 normalizeThreePassResult 变体只认
  // 一组固定键名（statement/text/content、evidence/basis、timeWindow/
  // time/yearRange、domain、people/person/detail、anchorFields、confidence、
  // whyThisIsNotGeneric/specificity、ifWrongReconsider/reconsider），并从
  // 顶层数组或 items/checks/validations/verificationPoints（仅八字变体认
  // 后者）里取条目。模型这次返回了 5 个对象组成的数组、却没用这组键名，
  // 于是每条都落到兜底标题。同日早些时候同一模型、同一管线产出的冲突
  // 条目键名齐全、渲染完整——是单次输出的键名漂移，可能出在生成调用，
  // 也可能出在事实复核的纠正调用（复核一旦触发，其输出整体替换草稿，
  // requestRelayCompletionWithFactReview 在本修复的上游，两条来源都被
  // 这里兜住）。修复只作用于 phase === "three_pass" 的返回内容，在
  // sanitizeAiContent 之后、交回渲染层之前执行（渲染层收到后还会过一遍
  // 它自己的 sanitizeAiText，只删围栏与 *#` 字符，不动 JSON 结构），
  // 三段式：
  //  1. 规范直通：渲染层口径下每条都有可用 statement，且别名映射+折叠
  //     捞不出任何新内容时，原文逐字节返回（与 PC 一致；冲突条目的输出
  //     形状同样直通）。
  //  2. 别名抢救：按宽口径别名表把漂移键名映射回规范键名重新序列化；
  //     statement 仍缺时取条目内最长的剩余字符串值；映射后剩余的字段
  //     折叠进 evidence，保证模型说的话一句不丢。
  //  3. 原文兜底：抢救后仍无任何可用 statement 时，把原文的半角方括号
  //     换成全角，使渲染层 tryParseJson 找不到任何可解析数组，落到它
  //     自己的 tp_raw_0 分支，把模型原文当 evidence 展示，而不是空壳。
  // 正式解读（phase=final 走另一条更早的返回路径）、follow_up 与无 phase
  // 调用不经过这里。
  var TP_FIELD_ALIASES = {
    statement: ["statement", "text", "content", "claim", "assertion", "title", "point", "description", "summary", "heading", "conclusion", "断语", "验证点", "结论", "验证内容", "核验点", "核验内容", "事件", "判断"],
    evidence: ["evidence", "basis", "reason", "reasoning", "grounds", "依据", "理由", "证据", "支撑依据"],
    timeWindow: ["timeWindow", "time", "yearRange", "timeRange", "period", "when", "timeframe", "时间", "时间窗口", "时间范围", "年份", "时段", "应期", "发生时间"],
    domain: ["domain", "field", "category", "area", "aspect", "领域", "类别", "方面", "范畴"],
    people: ["people", "person", "detail", "who", "subject", "对象", "人物", "涉及人物", "相关人物"],
    anchorFields: ["anchorFields", "anchors", "anchor", "fields", "锚点", "盘内锚点", "锚点字段", "依据字段"],
    confidence: ["confidence", "confidenceLevel", "置信", "置信度", "把握"],
    whyThisIsNotGeneric: ["whyThisIsNotGeneric", "specificity", "whyNotGeneric", "notGenericReason", "为何不是泛论", "为什么不是泛论", "非泛论理由", "具体性"],
    ifWrongReconsider: ["ifWrongReconsider", "reconsider", "ifWrong", "fallback", "若不对", "如果不对", "不对时重估", "复核", "反推", "若不准"]
  };
  var TP_FIELD_ORDER = ["statement", "timeWindow", "domain", "people", "anchorFields", "evidence", "confidence", "whyThisIsNotGeneric", "ifWrongReconsider"];
  // 结构性键名：不是内容，折叠时忽略（模型常按提示词给每条带 id）。
  var TP_IGNORE_KEYS = { id: true, index: true, no: true, seq: true, number: true, verdict: true, correction: true, status: true, type: true, kind: true, checked: true };
  // 渲染层不认的顶层包装键（八字变体额外认 verificationPoints，由调用方
  // 以 allowVerificationPoints 区分；interpretChart 的两个渲染变体不认它）。
  var TP_WRAPPER_KEYS = ["results", "list", "points", "data", "output", "threePassChecks", "checkItems", "verifications", "验证清单", "核验清单"];
  function tpTextValue(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) {
      return value.map(function (entry) { return tpTextValue(entry); }).filter(Boolean).join("、");
    }
    if (typeof value === "object") {
      var innerKeys = ["statement", "text", "content", "description", "summary", "label", "name", "value", "title"];
      for (var i = 0; i < innerKeys.length; i += 1) {
        var inner = tpTextValue(value[innerKeys[i]]);
        if (inner) return inner;
      }
      try { return JSON.stringify(value); } catch (error) { return ""; }
    }
    return "";
  }
  function tpFirstAliasValue(item, aliases) {
    for (var i = 0; i < aliases.length; i += 1) {
      var v = item[aliases[i]];
      if (v !== null && v !== undefined) return { key: aliases[i], value: v };
    }
    return null;
  }
  // 渲染层口径的可见字段：只走它自己的回退链（?? 语义：仅 null/undefined
  // 才让位）。statement 落到非字符串（对象会被渲染成 [object Object]、
  // 空串会渲染成空标题）时按“不可用”处理，留给抢救。
  function tpRendererView(item) {
    var view = {};
    if (typeof item === "string") {
      if (item.trim()) view.statement = item.trim();
      return view;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return view;
    function chain(a, b, c) {
      if (a !== null && a !== undefined) return a;
      if (b !== null && b !== undefined) return b;
      return c;
    }
    var st = chain(item.statement, item.text, item.content);
    if (typeof st === "string" && st.trim()) view.statement = st.trim();
    else if (typeof st === "number") view.statement = String(st);
    var ev = chain(item.evidence, item.basis);
    if (tpTextValue(ev)) view.evidence = tpTextValue(ev);
    var tw = chain(item.timeWindow, item.time, item.yearRange);
    if (tpTextValue(tw)) view.timeWindow = tpTextValue(tw);
    if (tpTextValue(item.domain)) view.domain = tpTextValue(item.domain);
    var pp = chain(item.people, item.person, item.detail);
    if (tpTextValue(pp)) view.people = tpTextValue(pp);
    if (item.anchorFields !== null && item.anchorFields !== undefined && tpTextValue(item.anchorFields)) view.anchorFields = item.anchorFields;
    if (item.confidence !== null && item.confidence !== undefined && String(item.confidence).trim() !== "") view.confidence = item.confidence;
    var wg = chain(item.whyThisIsNotGeneric, item.specificity);
    if (tpTextValue(wg)) view.whyThisIsNotGeneric = tpTextValue(wg);
    var rc = chain(item.ifWrongReconsider, item.reconsider);
    if (tpTextValue(rc)) view.ifWrongReconsider = tpTextValue(rc);
    return view;
  }
  function tpSalvageItem(item) {
    if (typeof item === "string") {
      var s = item.trim();
      return s ? { statement: s } : null;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    var used = {};
    var out = {};
    TP_FIELD_ORDER.forEach(function (field) {
      var hit = tpFirstAliasValue(item, TP_FIELD_ALIASES[field]);
      if (!hit) return;
      if (field === "anchorFields") {
        if (Array.isArray(hit.value)) {
          var arr = hit.value.map(function (v) { return tpTextValue(v); }).filter(Boolean);
          if (arr.length) { out.anchorFields = arr; used[hit.key] = true; }
        } else if (tpTextValue(hit.value)) {
          out.anchorFields = tpTextValue(hit.value); used[hit.key] = true;
        }
        return;
      }
      if (field === "confidence") {
        if ((typeof hit.value === "string" && hit.value.trim() !== "") || typeof hit.value === "number") {
          out.confidence = hit.value; used[hit.key] = true;
        }
        return;
      }
      var text = tpTextValue(hit.value);
      if (text) { out[field] = text; used[hit.key] = true; }
    });
    if (!out.statement) {
      // 取条目内最长的剩余字符串值作 statement；排除已用键、结构键、
      // 置信度类短词与纯数字——它们不是一句话。
      var best = "";
      var bestKey = null;
      Object.keys(item).forEach(function (key) {
        if (used[key] || TP_IGNORE_KEYS[key]) return;
        var v = item[key];
        if (typeof v !== "string") return;
        var t = v.trim();
        if (t.length < 2 || t.length <= best.length) return;
        if (/^(high|medium|low|高|中|低|较高|较低|一般)$/i.test(t)) return;
        if (/^\d+(\.\d+)?%?$/.test(t)) return;
        best = t; bestKey = key;
      });
      if (bestKey) { out.statement = best; used[bestKey] = true; }
    }
    if (!out.statement) return null;
    // 折叠：映射后剩余的字段（任意键名）并入 evidence，模型的话不丢。
    var folds = [];
    Object.keys(item).forEach(function (key) {
      if (used[key] || TP_IGNORE_KEYS[key]) return;
      var t = tpTextValue(item[key]);
      if (t) folds.push(key + "：" + t);
    });
    if (folds.length) out.evidence = (out.evidence ? out.evidence + "\n" : "") + folds.join("；");
    var ordered = {};
    TP_FIELD_ORDER.forEach(function (field) { if (out[field] !== undefined) ordered[field] = out[field]; });
    return ordered;
  }
  function tpNormForCompare(value) {
    if (value === undefined || value === null) return "";
    if (Array.isArray(value)) return value.map(function (v) { return String(v).trim(); }).filter(Boolean).join("");
    return String(value).trim();
  }
  function tpSameView(a, b) {
    for (var i = 0; i < TP_FIELD_ORDER.length; i += 1) {
      var f = TP_FIELD_ORDER[i];
      if (tpNormForCompare(a[f]) !== tpNormForCompare(b[f])) return false;
    }
    return true;
  }
  // 与渲染层 tryParseJson 同语义：整段 JSON.parse，失败则抓第一段 [...] 再试。
  function tpTryParseJson(content) {
    var sanitized = String(content === null || content === undefined ? "" : content).replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
    try { return JSON.parse(sanitized); } catch (error) { /* 落到数组抓取 */ }
    var match = sanitized.match(/\[[\s\S]*\]/);
    if (match) {
      try { return JSON.parse(match[0]); } catch (error) { return null; }
    }
    return null;
  }
  function tpRendererItems(parsed, allowVerificationPoints) {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      var keys = allowVerificationPoints
        ? ["items", "checks", "validations", "verificationPoints"]
        : ["items", "checks", "validations"];
      for (var i = 0; i < keys.length; i += 1) {
        if (Array.isArray(parsed[keys[i]])) return parsed[keys[i]];
      }
    }
    return null;
  }
  function tpLooksLikeItem(obj) {
    var aliases = TP_FIELD_ALIASES.statement;
    for (var i = 0; i < aliases.length; i += 1) {
      if (typeof obj[aliases[i]] === "string" && obj[aliases[i]].trim()) return true;
    }
    return Object.keys(obj).some(function (key) {
      return typeof obj[key] === "string" && obj[key].trim().length >= 8;
    });
  }
  function repairThreePassContent(content, allowVerificationPoints) {
    var text = typeof content === "string" ? content : "";
    if (!text.trim()) return content;
    var parsed = tpTryParseJson(text);
    var items = tpRendererItems(parsed, allowVerificationPoints);
    var generous = false;
    if (!items && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      // 宽口径抢救入口：渲染层不认的包装键、或顶层单对象本身就是一条。
      if (allowVerificationPoints === false && Array.isArray(parsed.verificationPoints) && parsed.verificationPoints.length) {
        items = parsed.verificationPoints; generous = true;
      }
      for (var w = 0; !items && w < TP_WRAPPER_KEYS.length; w += 1) {
        if (Array.isArray(parsed[TP_WRAPPER_KEYS[w]]) && parsed[TP_WRAPPER_KEYS[w]].length) {
          items = parsed[TP_WRAPPER_KEYS[w]]; generous = true;
        }
      }
      if (!items && tpLooksLikeItem(parsed)) { items = [parsed]; generous = true; }
    }
    if (!items || !items.length) return content;
    var repaired = [];
    var needsRepair = generous;
    for (var i = 0; i < items.length; i += 1) {
      var salvaged = tpSalvageItem(items[i]);
      if (!salvaged) { needsRepair = true; continue; }
      if (!tpSameView(tpRendererView(items[i]), salvaged)) needsRepair = true;
      repaired.push(salvaged);
    }
    if (!repaired.length) {
      // 一条都捞不出可用 statement：走原文兜底（全角方括号使渲染层
      // tryParseJson 无从提取数组，落到 tp_raw_0 展示原文）。
      return text.replace(/\[/g, "【").replace(/\]/g, "】");
    }
    if (!needsRepair) return content;
    return JSON.stringify(repaired);
  }

  // ---------- 解读入口（与桌面 ai:interpret-bazi / ai:interpret-chart 处理器等价） ----------
  async function interpretBaziShim(input) {
    var settings = getAiSettingsShim();
    var inputObj = normalizeBaziInterpretInput(input);
    if (inputObj && inputObj.phase === "final") {
      var progressContext = getFormalProgressContext(inputObj);
      try {
        var reportTask = await authorizeFormalReportTask("bazi", inputObj);
        var result = await generatePhasedFinalReport("bazi", settings, inputObj, null, progressContext);
        await completeFormalReportTask(reportTask.taskKey);
        var out = {};
        Object.assign(out, result, { formalRequestId: reportTask.taskKey, reportChargeSource: reportTask.chargeSource });
        return out;
      } catch (error) {
        emitFormalProgress(null, {
          phase: "error",
          system: "bazi",
          variant: resolveFinalReportVariant("bazi", inputObj),
          requestId: progressContext.requestId,
          chartId: progressContext.chartId,
          message: error instanceof Error ? error.message : String(error != null ? error : "Formal report generation failed.")
        });
        throw error;
      }
    }
    if (inputObj && inputObj.phase === "follow_up") await verifyFormalReportFollowUp("bazi", inputObj);
    var content = await requestRelayCompletionWithFactReview(settings, [
      { role: "system", content: buildAiSystemPrompt("bazi", settings.style, settings.depth) },
      { role: "user", content: buildAiUserPrompt("bazi", settings.useLibrary, settings.usePersonalRules, inputObj) }
    ], "bazi", threePassRequestOptions(inputObj));
    var cleaned = sanitizeAiContent(content);
    if (inputObj && inputObj.phase === "three_pass") cleaned = repairThreePassContent(cleaned, true);
    return { content: cleaned };
  }

  async function interpretChartShim(input) {
    var system = input && (input.system === "liuyao" || input.system === "daliuren") ? input.system : "bazi";
    var settings = getAiSettingsShim();
    var inputObj = system === "bazi" ? normalizeBaziInterpretInput(input) : input;
    if (inputObj && inputObj.phase === "final") {
      var progressContext = getFormalProgressContext(inputObj);
      try {
        var reportTask = await authorizeFormalReportTask(system, inputObj);
        var result = await generatePhasedFinalReport(system, settings, inputObj, null, progressContext);
        await completeFormalReportTask(reportTask.taskKey);
        var out = {};
        Object.assign(out, result, { formalRequestId: reportTask.taskKey, reportChargeSource: reportTask.chargeSource });
        return out;
      } catch (error) {
        emitFormalProgress(null, {
          phase: "error",
          system: system,
          variant: resolveFinalReportVariant(system, inputObj),
          requestId: progressContext.requestId,
          chartId: progressContext.chartId,
          message: error instanceof Error ? error.message : String(error != null ? error : "Formal report generation failed.")
        });
        throw error;
      }
    }
    if (inputObj && inputObj.phase === "follow_up") await verifyFormalReportFollowUp(system, inputObj);
    var content = await requestRelayCompletionWithFactReview(settings, [
      { role: "system", content: buildAiSystemPrompt(system, settings.style, settings.depth) },
      { role: "user", content: buildAiUserPrompt(system, settings.useLibrary, settings.usePersonalRules, inputObj) }
    ], system, threePassRequestOptions(inputObj));
    var cleaned = sanitizeAiContent(content);
    if (inputObj && inputObj.phase === "three_pass") cleaned = repairThreePassContent(cleaned, false);
    return { content: cleaned };
  }

  // ---------- 连接检测（与桌面 ai:test-settings 等价，改为中转 /models） ----------
  async function testAiSettingsShim(input) {
    var stored = getAiSettingsShim();
    var apiKey = String((input && input.apiKey) || stored.apiKey || "").trim();
    var model = String((input && input.model) || stored.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    var baseUrl = String((input && input.baseUrl) || stored.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
    if (!apiKey) throw new Error("请先填写中转 API Key。");
    var result = await relayHttpRequest({
      url: baseUrl + "/models",
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: 15000
    });
    if (result.status < 200 || result.status >= 300) {
      if (result.status === 401 || result.status === 403) throw new Error("Key 验证失败，请确认复制完整且账号余额可用。");
      var details = bodySnippet(result.data);
      throw new Error(`中转连接失败（${result.status}）${details ? `: ${details}` : ""}，请稍后重试。`);
    }
    var payload = result.data;
    if (typeof payload === "string") {
      try { payload = JSON.parse(payload); } catch (error) { payload = {}; }
    }
    var models = Array.isArray(payload && payload.data) ? payload.data.map(function (item) { return item && item.id; }).filter(Boolean) : [];
    if (models.length > 0 && models.indexOf(model) < 0) {
      throw new Error(`当前中转账号暂未开放模型 ${model}。请在中转站确认模型权限，或在 AI 设置中更换模型名。`);
    }
    return { ok: true, models: models };
  }

  // ---------- 万象匣典籍检索（复刻桌面 utility:fusion-classics-* 逻辑） ----------
  async function listFusionClassicsShim() {
    var entries = await loadKnowledgeEntries();
    var byBook = new Map();
    entries.forEach(function (entry) {
      var key = entry.book || entry.fileName;
      var current = byBook.get(key) || { book: key, entryCount: 0, files: new Set() };
      current.entryCount += 1;
      current.files.add(entry.fileName);
      byBook.set(key, current);
    });
    return {
      fileCount: new Set(entries.map(function (entry) { return entry.fileName; })).size,
      entryCount: entries.length,
      books: Array.from(byBook.values()).map(function (item) {
        return { book: item.book, entryCount: item.entryCount, fileCount: item.files.size };
      }).sort(function (a, b) { return b.entryCount - a.entryCount || a.book.localeCompare(b.book, "zh-CN"); })
    };
  }

  async function searchFusionClassicsShim(input) {
    var query = String((input && input.query) || "").trim().slice(0, 80);
    var limit = Math.max(1, Math.min(60, Number(input && input.limit) || 36));
    if (!query) return { query: query, total: 0, items: [] };
    var entries = await loadKnowledgeEntries();
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
    var matches = [];
    entries.forEach(function (entry) {
      var haystack = `${entry.book}\n${entry.chapter}\n${entry.tags}\n${entry.content}`.toLowerCase();
      var ok = terms.every(function (term) { return haystack.indexOf(term) >= 0; });
      if (!ok) return;
      var normalized = entry.content.replace(/\s+/g, " ");
      var offsets = terms.map(function (term) { return normalized.toLowerCase().indexOf(term); }).filter(function (o) { return o >= 0; }).sort(function (a, b) { return a - b; });
      var firstOffset = Math.max(0, offsets.length ? offsets[0] : 0);
      var start = Math.max(0, firstOffset - 55);
      var excerpt = normalized.slice(start, start + 280);
      matches.push({
        fileName: entry.fileName,
        book: entry.book,
        chapter: entry.chapter,
        snippet: `${start > 0 ? "..." : ""}${excerpt}${start + 280 < normalized.length ? "..." : ""}`
      });
    });
    return { query: query, total: matches.length, items: matches.slice(0, limit) };
  }

  // ---------- 确定性引擎（委托给打包好的浏览器引擎包） ----------
  function calculateDeterministicShim(request) {
    if (!window.JunyiDet) return Promise.reject(new Error("确定性引擎尚未加载，请稍后重试。"));
    return window.JunyiDet.calculateDeterministic(request);
  }
  function getDeterministicCatalogShim(input) {
    if (!window.JunyiDet) return Promise.reject(new Error("确定性引擎尚未加载，请稍后重试。"));
    return window.JunyiDet.getDeterministicCatalog(input);
  }

  // ---------- 对外桥接面 ----------
  // window.jiji：只放 runtime 三件套直调的方法 + 正式报告进度订阅。
  // 其余方法一律走渲染层自带的 localApi（getAppApi 会把 __jijiShim 合并到 localApi 之上）。
  window.jiji = {
    calculateDeterministic: calculateDeterministicShim,
    getDeterministicCatalog: getDeterministicCatalogShim,
    interpretChart: interpretChartShim,
    listFusionClassics: listFusionClassicsShim,
    searchFusionClassics: searchFusionClassicsShim,
    onFormalProgress: onFormalProgress,
    // 主包有一处防抖保存直调 window.jiji.saveChartWorkspace（可选链）；
    // 这里按 localApi.saveChartWorkspace 的同一语义直接写共用 store，避免静默丢保存。
    saveChartWorkspace: async function (input) {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var store = JSON.parse(raw);
      if (!Array.isArray(store.chartWorkspaces)) store.chartWorkspaces = [];
      var updatedAt = new Date().toISOString();
      var snapshot = (input && input.snapshot) || {};
      var reportStatus = input.reportStatus != null ? input.reportStatus : snapshot.finalReady === true ? "complete" : typeof snapshot.formalReport === "string" && snapshot.formalReport.trim() ? "incomplete" : "not_started";
      var workspace = Object.assign({}, input, { reportStatus: reportStatus, updatedAt: updatedAt });
      var index = store.chartWorkspaces.findIndex(function (item) { return item.chartId === input.chartId; });
      if (index >= 0) store.chartWorkspaces[index] = workspace;
      else store.chartWorkspaces.unshift(workspace);
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
      return workspace;
    },
    getChartWorkspace: async function (input) {
      var store = readLocalStore();
      var list = Array.isArray(store.chartWorkspaces) ? store.chartWorkspaces : [];
      return list.find(function (item) { return item.chartId === (input && input.chartId); }) || null;
    }
  };

  window.__jijiShim = {
    interpretBazi: interpretBaziShim,
    interpretChart: interpretChartShim,
    testAiSettings: testAiSettingsShim,
    calculateDeterministic: calculateDeterministicShim,
    getDeterministicCatalog: getDeterministicCatalogShim,
    listFusionClassics: listFusionClassicsShim,
    searchFusionClassics: searchFusionClassicsShim,
    onFormalProgress: onFormalProgress,
    openExternal: async function (input) {
      var url = typeof input === "string" ? input : input && input.url;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return { ok: true };
    },
    checkForUpdates: async function () {
      return { currentVersion: "0.2.2-mobile.10", latestVersion: "0.2.2-mobile.10", updateAvailable: false, mandatory: false, notes: [] };
    },
    getAbout: async function () {
      return { version: "0.2.2-mobile.10", name: "Jun易·源" };
    },
    getDailyCreditStatus: async function () {
      return { claimable: false, claimedToday: true, localMode: true };
    },
    claimDailyCredit: async function () {
      return { claimable: false, claimedToday: true, localMode: true };
    },
    // 自用版账号类调用一律本地短路（与 PC 副本 hook 行为一致，不出现登录墙）
    saveAuthServiceConfig: async function () { return authorizedAuthState(); },
    sendEmailCode: async function () { return { ok: false, message: "本机自用版无需账号登录。" }; },
    registerAccount: async function () { return authorizedAuthState(); },
    loginWithPassword: async function () { return authorizedAuthState(); },
    logout: async function () { return authorizedAuthState(); },
    refreshAuthState: async function () { return authorizedAuthState(); },
    redeemActivationCode: async function () { return authorizedAuthState(); },
    activateLicense: async function () { return localLicenseStatus(); },
    getDailyCredit: async function () { return { claimable: false, claimedToday: true, localMode: true }; }
  };
})();
