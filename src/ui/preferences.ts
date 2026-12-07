import type { ApiProfile } from "../types";
import { createId } from "../services/storage";
import { testProfileConnection } from "../services/llm/openaiClient";
import { DEFAULT_SYSTEM_PROMPT, loadSettings, saveSettings } from "../utils/prefs";

export function renderPreferencesPane(win: Window): void {
  const doc = win.document;
  const container = doc.getElementById("coreader-prefs-container");
  if (!container) return;

  let settings = loadSettings();
  let selectedProfileId = settings.activeProfileId || settings.profiles[0]?.id || "";

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];

  const render = (statusText = "") => {
    container.replaceChildren();
    settings = loadSettings();

    const activeProfile =
      settings.profiles.find((p) => p.id === selectedProfileId) ??
      settings.profiles[0] ??
      null;
    selectedProfileId = activeProfile?.id ?? "";

    // Card 1: API Provider Profiles (BYOK)
    const cardApi = el("div");
    cardApi.className = "cr-pref-card";

    const h1 = el("h3");
    h1.textContent = "AI 模型供应商配置（OpenAI 兼容接口 / BYOK）";
    h1.style.margin = "0";
    cardApi.appendChild(h1);

    const rowSelect = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    rowSelect.className = "cr-pref-row";

    const profileSelect = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "select",
    ) as HTMLSelectElement;
    profileSelect.className = "cr-pref-select";
    if (settings.profiles.length === 0) {
      const opt = doc.createElementNS("http://www.w3.org/1999/xhtml", "option") as HTMLOptionElement;
      opt.value = "";
      opt.textContent = "（尚未添加供应商，请点击右侧「新增供应商」）";
      profileSelect.appendChild(opt);
    } else {
      for (const p of settings.profiles) {
        const opt = doc.createElementNS("http://www.w3.org/1999/xhtml", "option") as HTMLOptionElement;
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.baseUrl})`;
        opt.selected = p.id === selectedProfileId;
        profileSelect.appendChild(opt);
      }
    }
    profileSelect.addEventListener("change", () => {
      selectedProfileId = profileSelect.value;
      saveSettings({ activeProfileId: selectedProfileId });
      render();
    });

    const addBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button") as HTMLButtonElement;
    addBtn.className = "cr-pref-btn cr-pref-btn-primary";
    addBtn.textContent = "+ 新增供应商";
    addBtn.addEventListener("click", () => {
      const newProfile: ApiProfile = {
        id: createId("prof"),
        name: "OpenAI / DeepSeek",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "",
        models: ["gpt-4o-mini", "gpt-4o"],
      };
      const nextProfiles = [...settings.profiles, newProfile];
      selectedProfileId = newProfile.id;
      saveSettings({
        profiles: nextProfiles,
        activeProfileId: newProfile.id,
        activeModel: newProfile.models[0],
      });
      render("已新增供应商，请填写 API Key 并保存。");
    });

    const delBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button") as HTMLButtonElement;
    delBtn.className = "cr-pref-btn";
    delBtn.textContent = "删除当前";
    delBtn.disabled = !activeProfile;
    delBtn.addEventListener("click", () => {
      if (!activeProfile) return;
      const nextProfiles = settings.profiles.filter((p) => p.id !== activeProfile.id);
      selectedProfileId = nextProfiles[0]?.id ?? "";
      saveSettings({
        profiles: nextProfiles,
        activeProfileId: selectedProfileId,
        activeModel: nextProfiles[0]?.models[0] ?? "",
      });
      render("已删除供应商。");
    });

    rowSelect.append(profileSelect, addBtn, delBtn);
    cardApi.appendChild(rowSelect);

    if (activeProfile) {
      const makeField = (
        label: string,
        value: string,
        type: "text" | "password" = "text",
        placeholder = "",
      ) => {
        const row = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
        row.className = "cr-pref-row";
        const lbl = doc.createElementNS("http://www.w3.org/1999/xhtml", "label");
        lbl.className = "cr-pref-label";
        lbl.textContent = label;
        const input = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "input",
        ) as HTMLInputElement;
        input.className = "cr-pref-input";
        input.type = type;
        input.value = value;
        input.placeholder = placeholder;
        row.append(lbl, input);
        cardApi.appendChild(row);
        return input;
      };

      const nameInput = makeField("供应商名称", activeProfile.name, "text", "例如 DeepSeek / OpenAI");
      const urlInput = makeField(
        "API Base URL",
        activeProfile.baseUrl,
        "text",
        "https://api.openai.com/v1",
      );
      const keyInput = makeField("API Key", activeProfile.apiKey, "password", "sk-...");
      const modelsInput = makeField(
        "可用模型（逗号分隔）",
        activeProfile.models.join(", "),
        "text",
        "gpt-4o, deepseek-chat",
      );

      const actionRow = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
      actionRow.className = "cr-pref-row";

      const saveBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button") as HTMLButtonElement;
      saveBtn.className = "cr-pref-btn cr-pref-btn-primary";
      saveBtn.textContent = "保存供应商配置";

      const testBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button") as HTMLButtonElement;
      testBtn.className = "cr-pref-btn";
      testBtn.textContent = "测试连接";

      const statusEl = el("span");
      statusEl.className = "cr-pref-status";
      statusEl.textContent = statusText;

      const buildEditedProfile = (): ApiProfile => {
        const models = modelsInput.value
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        return {
          id: activeProfile.id,
          name: nameInput.value.trim() || "未命名供应商",
          baseUrl: urlInput.value.trim(),
          apiKey: keyInput.value.trim(),
          models: models.length ? models : ["gpt-4o-mini"],
        };
      };

      saveBtn.addEventListener("click", () => {
        const updated = buildEditedProfile();
        const nextProfiles = settings.profiles.map((p) =>
          p.id === updated.id ? updated : p,
        );
        const nextModel = updated.models.includes(settings.activeModel)
          ? settings.activeModel
          : updated.models[0];
        saveSettings({
          profiles: nextProfiles,
          activeProfileId: updated.id,
          activeModel: nextModel,
        });
        render("已保存供应商配置。");
      });

      testBtn.addEventListener("click", async () => {
        const updated = buildEditedProfile();
        statusEl.textContent = "正在测试连接...";
        const res = await testProfileConnection(updated, updated.models[0]);
        statusEl.textContent = res.message;
        statusEl.style.color = res.ok ? "#16a34a" : "#dc2626";
      });

      actionRow.append(saveBtn, testBtn, statusEl);
      cardApi.appendChild(actionRow);
    }

    container.appendChild(cardApi);

    // Card 2: Context Budget & Permissions
    const cardBehavior = el("div");
    cardBehavior.className = "cr-pref-card";

    const h2 = el("h3");
    h2.textContent = "阅读伴读与上下文设置";
    h2.style.margin = "0";
    cardBehavior.appendChild(h2);

    const budgetRow = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    budgetRow.className = "cr-pref-row";
    const budgetLbl = doc.createElementNS("http://www.w3.org/1999/xhtml", "label");
    budgetLbl.className = "cr-pref-label";
    budgetLbl.textContent = "默认上下文上限 (Tokens)";
    const budgetInput = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "input",
    ) as HTMLInputElement;
    budgetInput.className = "cr-pref-input";
    budgetInput.type = "number";
    budgetInput.min = "4000";
    budgetInput.step = "4000";
    budgetInput.value = String(settings.defaultContextBudget);
    budgetInput.addEventListener("change", () => {
      saveSettings({ defaultContextBudget: Number(budgetInput.value) || 32000 });
    });
    budgetRow.append(budgetLbl, budgetInput);
    cardBehavior.appendChild(budgetRow);

    const makeCheckbox = (
      label: string,
      checked: boolean,
      onChange: (val: boolean) => void,
    ) => {
      const row = el("label");
      row.className = "cr-pref-row";
      row.style.cursor = "pointer";
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.addEventListener("change", () => onChange(cb.checked));
      const span = el("span");
      span.textContent = label;
      row.append(cb, span);
      cardBehavior.appendChild(row);
    };

    makeCheckbox("默认允许 AI 自主查阅 PDF 全文（search_pdf / read_pdf_page）", settings.allowPdfRead, (v) =>
      saveSettings({ allowPdfRead: v }),
    );
    makeCheckbox("默认允许 AI 自主截取 PDF 图表（render_pdf_region，需视觉模型）", settings.allowPdfScreenshot, (v) =>
      saveSettings({ allowPdfScreenshot: v }),
    );
    makeCheckbox("发送消息时自动在当前 PDF 页面放置 📌 大头针关联", settings.autoPinOnSend, (v) =>
      saveSettings({ autoPinOnSend: v }),
    );

    const promptRow = el("div");
    promptRow.className = "cr-pref-row";
    promptRow.style.alignItems = "flex-start";
    const promptLbl = doc.createElementNS("http://www.w3.org/1999/xhtml", "label");
    promptLbl.className = "cr-pref-label";
    promptLbl.textContent = "系统提示词";
    const promptArea = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "textarea",
    ) as HTMLTextAreaElement;
    promptArea.className = "cr-pref-textarea";
    promptArea.value = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    promptArea.addEventListener("change", () => {
      saveSettings({ systemPrompt: promptArea.value.trim() || DEFAULT_SYSTEM_PROMPT });
    });
    promptRow.append(promptLbl, promptArea);
    cardBehavior.appendChild(promptRow);

    container.appendChild(cardBehavior);
  };

  render();
}
