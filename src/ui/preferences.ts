import pkg from "../../package.json";
import { testProfileConnection } from "../services/llm/openaiClient";
import { DEFAULT_SYSTEM_PROMPT, loadSettings, saveSettings } from "../utils/prefs";
import { openProfileManagerDialog } from "./profileManager";

const BUDGET_PRESETS = [
  { label: "16K", value: 16000 },
  { label: "32K", value: 32000 },
  { label: "64K", value: 64000 },
  { label: "128K", value: 128000 },
];

export function renderPreferencesPane(win: Window): void {
  const doc = win.document;
  const container = doc.getElementById("coreader-prefs-container");
  if (!container) return;

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      tag,
    ) as HTMLElementTagNameMap[K];

  let testStatus = "";
  let testState: "" | "ok" | "error" = "";
  let testDetails = "";
  let testing = false;
  let promptSavedNotice = "";

  const openCards = {
    profiles: true,
    behavior: true,
    prompt: false,
  };

  const makeCard = (
    key: keyof typeof openCards,
    icon: string,
    title: string,
    note: string,
  ): { card: HTMLDetailsElement; section: HTMLElement } => {
    const card = el("details");
    card.className = "cr-pref-card";
    card.open = openCards[key];
    card.addEventListener("toggle", () => {
      openCards[key] = card.open;
    });

    const summary = el("summary");
    const iconSpan = el("span");
    iconSpan.className = "cr-pref-card-icon";
    iconSpan.textContent = icon;
    const titleSpan = el("span");
    titleSpan.className = "cr-pref-card-title";
    titleSpan.textContent = title;
    const noteSpan = el("span");
    noteSpan.className = "cr-pref-card-note";
    noteSpan.textContent = note;
    const chevron = el("span");
    chevron.className = "cr-pref-chevron";
    chevron.textContent = "▸";

    summary.append(iconSpan, titleSpan, noteSpan, chevron);
    const section = el("section");
    section.className = "cr-pref-section";
    card.append(summary, section);
    return { card, section };
  };

  const render = () => {
    container.replaceChildren();
    const settings = loadSettings();
    const activeProfile =
      settings.profiles.find((p) => p.id === settings.activeProfileId) ??
      settings.profiles[0] ??
      null;
    const activeModel =
      settings.activeModel && activeProfile?.models.includes(settings.activeModel)
        ? settings.activeModel
        : activeProfile?.models[0] ?? "";

    // 1. Header & Version / Status Strip
    const header = el("div");
    header.className = "cr-pref-header";

    const headingRow = el("div");
    headingRow.className = "cr-pref-heading";
    const h1 = el("h1");
    h1.className = "cr-pref-title";
    h1.textContent = "Co-Reader 伴读设置";

    const helpBtn = el("button");
    helpBtn.type = "button";
    helpBtn.className = "cr-pref-help-btn";
    helpBtn.textContent = "📖 使用文档";
    helpBtn.addEventListener("click", () => {
      try {
        (Zotero as any).launchURL?.(pkg.homepage);
      } catch {
        // ignore
      }
    });
    headingRow.append(h1, helpBtn);

    const versionStrip = el("div");
    versionStrip.className = "cr-version-strip";

    const verItem = el("span");
    verItem.className = "cr-version-item";
    verItem.textContent = `插件版本：v${pkg.version}`;

    const statusPill = el("span");
    statusPill.className = "cr-status-pill";
    if (!activeProfile) {
      statusPill.dataset.state = "warn";
      statusPill.textContent = "尚未添加 AI 供应商配置";
    } else if (!activeProfile.apiKey.trim() && !activeProfile.baseUrl.includes("11434")) {
      statusPill.dataset.state = "warn";
      statusPill.textContent = `${activeProfile.name} · 未填写 API Key`;
    } else {
      statusPill.dataset.state = "ok";
      statusPill.textContent = `当前生效：${activeProfile.name} · ${activeModel || "未选模型"}`;
    }

    versionStrip.append(verItem, statusPill);
    header.append(headingRow, versionStrip);
    container.appendChild(header);

    // 2. Card 1: AI Provider Profiles (Quick Switch + Standalone Manager)
    const profileNote = activeProfile
      ? `${activeProfile.name} · ${activeModel || "未选模型"}`
      : "未配置";
    const { card: cardProfiles, section: secProfiles } = makeCard(
      "profiles",
      "🤖",
      "AI 模型与供应商配置",
      profileNote,
    );

    const lblProfile = el("label");
    lblProfile.className = "cr-pref-field-label";
    lblProfile.textContent = "当前使用的配置与默认模型";
    secProfiles.appendChild(lblProfile);

    const toolbar = el("div");
    toolbar.className = "cr-pref-toolbar";

    const profileSelect = el("select");
    profileSelect.className = "cr-pref-select";
    if (settings.profiles.length === 0) {
      const opt = el("option");
      opt.value = "";
      opt.textContent = "（暂无配置，请点击右侧「管理配置」新增）";
      profileSelect.appendChild(opt);
      profileSelect.disabled = true;
    } else {
      for (const p of settings.profiles) {
        const opt = el("option");
        opt.value = p.id;
        opt.textContent = `${p.name}（${p.models.length} 个模型）`;
        opt.selected = p.id === activeProfile?.id;
        profileSelect.appendChild(opt);
      }
      profileSelect.addEventListener("change", () => {
        const nextProfile = settings.profiles.find(
          (p) => p.id === profileSelect.value,
        );
        saveSettings({
          activeProfileId: nextProfile?.id ?? "",
          activeModel: nextProfile?.models[0] ?? "",
        });
        testStatus = "";
        testState = "";
        testDetails = "";
        render();
      });
    }

    const modelSelect = el("select");
    modelSelect.className = "cr-pref-select";
    if (!activeProfile || activeProfile.models.length === 0) {
      const opt = el("option");
      opt.value = "";
      opt.textContent = "无可用模型";
      modelSelect.appendChild(opt);
      modelSelect.disabled = true;
    } else {
      for (const m of activeProfile.models) {
        const opt = el("option");
        opt.value = m;
        opt.textContent = m;
        opt.selected = m === activeModel;
        modelSelect.appendChild(opt);
      }
      modelSelect.addEventListener("change", () => {
        saveSettings({ activeModel: modelSelect.value });
        testStatus = "";
        testState = "";
        testDetails = "";
        render();
      });
    }

    const manageBtn = el("button");
    manageBtn.type = "button";
    manageBtn.className = "cr-pref-btn cr-pref-btn-primary";
    manageBtn.textContent = "⚙ 管理配置...";
    manageBtn.addEventListener("click", () => {
      openProfileManagerDialog(() => {
        render();
      });
    });

    const testBtn = el("button");
    testBtn.type = "button";
    testBtn.className = "cr-pref-btn";
    testBtn.disabled = !activeProfile || !activeModel || testing;
    testBtn.textContent = testing ? "测试中..." : "测试连接";
    testBtn.addEventListener("click", async () => {
      if (!activeProfile || !activeModel) return;
      testing = true;
      testStatus = `正在测试 ${activeProfile.name} (${activeModel})...`;
      testState = "";
      testDetails = "";
      render();

      const res = await testProfileConnection(activeProfile, activeModel);
      testing = false;
      testStatus = res.message;
      testState = res.ok ? "ok" : "error";
      testDetails = res.details ?? "";
      render();
    });

    toolbar.append(profileSelect, modelSelect, manageBtn, testBtn);
    secProfiles.appendChild(toolbar);

    const summaryP = el("p");
    summaryP.className = "cr-pref-summary";
    if (activeProfile) {
      const hasKey = activeProfile.apiKey.trim().length > 0;
      const protocol = activeProfile.protocol === "responses" ? "Responses API" : "Chat Completions";
      summaryP.textContent = `${protocol} · ${activeProfile.baseUrl} · ${activeProfile.models.length} 个常用模型 · API Key ${hasKey ? "已填写" : "未填写"}`;
    } else {
      summaryP.textContent =
        "点击「⚙ 管理配置...」可从 OpenAI、DeepSeek、Gemini、OpenRouter、硅基流动、通义千问、Ollama 等平台预设快速创建配置，并支持一键拉取模型列表。";
    }
    secProfiles.appendChild(summaryP);

    if (testStatus) {
      const resBox = el("p");
      resBox.className = "cr-pref-result";
      if (testState) resBox.dataset.state = testState;
      resBox.textContent = testStatus;
      secProfiles.appendChild(resBox);
    }

    if (testDetails) {
      const det = el("details");
      det.className = "cr-pref-details";
      const sum = el("summary");
      sum.textContent = "查看错误详情";
      const pre = el("pre");
      pre.textContent = testDetails;
      det.append(sum, pre);
      secProfiles.appendChild(det);
    }

    container.appendChild(cardProfiles);

    // 3. Card 2: Reading Behavior & Context Budget
    const budgetK = Math.round(settings.defaultContextBudget / 1000);
    const enabledCount = [
      settings.allowPdfRead,
      settings.allowPdfScreenshot,
      settings.autoPinOnSend,
    ].filter(Boolean).length;
    const { card: cardBehavior, section: secBehavior } = makeCard(
      "behavior",
      "🎛️",
      "伴读行为与上下文控制",
      `预算 ${budgetK}K Tokens · 已开启 ${enabledCount}/3 项能力`,
    );

    const budgetLbl = el("label");
    budgetLbl.className = "cr-pref-field-label";
    budgetLbl.textContent = "默认会话上下文上限（超出时自动摘要压缩较早对话）";
    secBehavior.appendChild(budgetLbl);

    const budgetToolbar = el("div");
    budgetToolbar.className = "cr-pref-toolbar";

    const budgetInput = el("input");
    budgetInput.className = "cr-pref-input";
    budgetInput.type = "number";
    budgetInput.min = "4000";
    budgetInput.step = "4000";
    budgetInput.value = String(settings.defaultContextBudget);
    budgetInput.addEventListener("change", () => {
      saveSettings({
        defaultContextBudget: Math.max(4000, Number(budgetInput.value) || 32000),
      });
      render();
    });

    const chipGroup = el("div");
    chipGroup.className = "cr-chip-group";
    for (const preset of BUDGET_PRESETS) {
      const chip = el("button");
      chip.type = "button";
      chip.className = `cr-chip${settings.defaultContextBudget === preset.value ? " is-active" : ""}`;
      chip.textContent = preset.label;
      chip.addEventListener("click", () => {
        saveSettings({ defaultContextBudget: preset.value });
        render();
      });
      chipGroup.appendChild(chip);
    }

    budgetToolbar.append(budgetInput, chipGroup);
    secBehavior.appendChild(budgetToolbar);

    const toggleList = el("div");
    toggleList.className = "cr-toggle-list";

    const addToggle = (
      title: string,
      desc: string,
      checked: boolean,
      onChange: (v: boolean) => void,
    ) => {
      const row = el("label");
      row.className = "cr-toggle-row";
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.addEventListener("change", () => {
        onChange(cb.checked);
        render();
      });
      const textWrap = el("div");
      textWrap.className = "cr-toggle-text";
      const t = el("span");
      t.className = "cr-toggle-title";
      t.textContent = title;
      const d = el("span");
      d.className = "cr-toggle-desc";
      d.textContent = desc;
      textWrap.append(t, d);
      row.append(cb, textWrap);
      toggleList.appendChild(row);
    };

    addToggle(
      "默认允许 AI 自主查阅 PDF 全文",
      "启用 search_pdf 与 read_pdf_page 工具，AI 可按需检索全文与精读双栏页内容",
      settings.allowPdfRead,
      (v) => saveSettings({ allowPdfRead: v }),
    );
    addToggle(
      "默认允许 AI 自主截取 PDF 图表",
      "启用 render_pdf_region 工具，让支持视觉的模型主动渲染页面图表与公式区域",
      settings.allowPdfScreenshot,
      (v) => saveSettings({ allowPdfScreenshot: v }),
    );
    addToggle(
      "发送消息时自动放置 📌 大头针关联",
      "提问时自动在当前 PDF 页放置锚点，双击大头针即可跳回对应侧栏消息",
      settings.autoPinOnSend,
      (v) => saveSettings({ autoPinOnSend: v }),
    );

    secBehavior.appendChild(toggleList);
    container.appendChild(cardBehavior);

    // 4. Card 3: System Prompt
    const isCustomPrompt =
      settings.systemPrompt.trim() !== DEFAULT_SYSTEM_PROMPT.trim();
    const { card: cardPrompt, section: secPrompt } = makeCard(
      "prompt",
      "📝",
      "系统提示词（System Prompt）",
      isCustomPrompt ? "已自定义" : "使用默认提示词",
    );

    const promptArea = el("textarea");
    promptArea.className = "cr-pref-textarea";
    promptArea.value = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    promptArea.addEventListener("change", () => {
      saveSettings({
        systemPrompt: promptArea.value.trim() || DEFAULT_SYSTEM_PROMPT,
      });
      promptSavedNotice = "已保存系统提示词。";
      render();
    });
    secPrompt.appendChild(promptArea);

    const promptFooter = el("div");
    promptFooter.className = "cr-pref-footer-row";
    const promptHint = el("span");
    promptHint.className = "cr-pref-summary";
    promptHint.textContent =
      promptSavedNotice || "修改失焦后自动保存，控制 AI 伴读的回答风格与引用规范。";

    const resetPromptBtn = el("button");
    resetPromptBtn.type = "button";
    resetPromptBtn.className = "cr-pref-btn";
    resetPromptBtn.disabled = !isCustomPrompt;
    resetPromptBtn.textContent = "恢复默认提示词";
    resetPromptBtn.addEventListener("click", () => {
      saveSettings({ systemPrompt: DEFAULT_SYSTEM_PROMPT });
      promptSavedNotice = "已恢复默认系统提示词。";
      render();
    });

    promptFooter.append(promptHint, resetPromptBtn);
    secPrompt.appendChild(promptFooter);
    container.appendChild(cardPrompt);
  };

  render();
}
