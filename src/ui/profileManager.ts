import { config } from "../../package.json";
import type { ApiProfile } from "../types";
import {
  fetchProfileModels,
  testProfileConnection,
} from "../services/llm/openaiClient";
import { completionUrl } from "../services/llm/transport";
import { createId } from "../services/storage";
import { loadSettings, saveSettings } from "../utils/prefs";
import {
  PRESET_CATEGORIES,
  PROVIDER_PRESETS,
  type PresetCategory,
  type ProviderPreset,
  findPresetById,
  inferPresetFromBaseUrl,
} from "../utils/presets";
import { getMainWindow } from "../utils/runtime";

interface ProfileManagerArgs {
  onChanged?: () => void;
}

let activeManagerWindow: Window | null = null;
let pendingOnChanged: (() => void) | null = null;

export function openProfileManagerDialog(onChanged?: () => void): void {
  pendingOnChanged = onChanged ?? null;
  try {
    if (activeManagerWindow && !activeManagerWindow.closed) {
      activeManagerWindow.focus();
      return;
    }
  } catch {
    activeManagerWindow = null;
  }

  const main = getMainWindow();
  if (!main || typeof main.openDialog !== "function") return;

  const url = `chrome://${config.addonRef}/content/profileManager.xhtml`;
  const availW = main.screen?.availWidth ?? 1280;
  const availH = main.screen?.availHeight ?? 800;
  const width = Math.min(960, Math.max(720, availW - 120));
  const height = Math.min(680, Math.max(520, availH - 120));

  const args: ProfileManagerArgs = { onChanged };
  const dialogWin = main.openDialog(
    url,
    "coreader-profile-manager",
    `chrome,centerscreen,resizable,dialog=no,width=${width},height=${height}`,
    args,
  );
  activeManagerWindow = dialogWin;
  if (dialogWin) {
    const mount = () => {
      try {
        renderProfileManagerWindow(dialogWin);
      } catch (err) {
        Zotero.logError(err as Error);
      }
    };
    if (dialogWin.document?.readyState === "complete" && dialogWin.document.getElementById("pm-list")) {
      mount();
    } else {
      dialogWin.addEventListener("load", mount, { once: true });
    }
  }
}

interface EditorDraft extends ApiProfile {
  isNew: boolean;
}

export function renderProfileManagerWindow(win: Window): void {
  activeManagerWindow = win;
  const doc = win.document;
  const dialogArgs = ((win as any).arguments?.[0] ?? {}) as ProfileManagerArgs;
  const notifyChanged = () => {
    try {
      dialogArgs.onChanged?.();
    } catch {
      // ignore
    }
    try {
      pendingOnChanged?.();
    } catch {
      // ignore
    }
  };

  win.addEventListener("unload", () => {
    if (activeManagerWindow === win) {
      activeManagerWindow = null;
    }
  });

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      tag,
    ) as HTMLElementTagNameMap[K];

  const listEl = doc.getElementById("pm-list") as HTMLElement | null;
  const mainEl = doc.getElementById("pm-main") as HTMLElement | null;
  const searchInput = doc.getElementById("pm-search") as HTMLInputElement | null;
  const addBtn = doc.getElementById("pm-add-btn") as HTMLButtonElement | null;
  if (!listEl || !mainEl || !searchInput || !addBtn) return;

  let settings = loadSettings();
  let searchQuery = "";
  let viewMode: "editor" | "picker" =
    settings.profiles.length > 0 ? "editor" : "picker";
  let pickerPurpose: "create" | "change" =
    settings.profiles.length > 0 ? "change" : "create";
  let pickerCategory: "all" | PresetCategory = "all";

  let draft: EditorDraft | null = null;
  let dirty = false;
  let revealKey = false;
  let fetchedModels: string[] = [];
  let fetchedFilter = "";
  let showFetchedBox = false;
  let busyFetching = false;
  let busyTesting = false;
  let statusMessage = "";
  let statusState: "" | "ok" | "error" = "";
  let statusDetails = "";

  const loadDraftFromProfile = (profile: ApiProfile | null) => {
    if (!profile) {
      draft = null;
      dirty = false;
      return;
    }
    const inferred =
      findPresetById(profile.presetId) ?? inferPresetFromBaseUrl(profile.baseUrl);
    draft = {
      ...profile,
      isNew: false,
      models: profile.models.length ? [...profile.models] : ["gpt-4o-mini"],
      presetId: inferred?.id ?? profile.presetId,
    };
    dirty = false;
    revealKey = false;
    fetchedModels = [];
    fetchedFilter = "";
    showFetchedBox = false;
    statusMessage = "";
    statusState = "";
    statusDetails = "";
  };

  const initialProfile =
    settings.profiles.find((p) => p.id === settings.activeProfileId) ??
    settings.profiles[0] ??
    null;
  loadDraftFromProfile(initialProfile);

  const createDraftFromPreset = (preset: ProviderPreset) => {
    draft = {
      id: createId("prof"),
      isNew: true,
      name: preset.name,
      baseUrl: preset.baseUrl,
      apiKey: "",
      models: [...preset.defaultModels],
      presetId: preset.id,
    };
    dirty = true;
    revealKey = false;
    fetchedModels = [];
    fetchedFilter = "";
    showFetchedBox = false;
    statusMessage = `已应用「${preset.name}」预设，请填写 API Key 后保存。`;
    statusState = "";
    statusDetails = "";
    viewMode = "editor";
    renderAll();
  };

  const applyPresetToCurrentDraft = (preset: ProviderPreset) => {
    if (!draft) {
      createDraftFromPreset(preset);
      return;
    }
    if (draft.baseUrl !== preset.baseUrl) {
      draft.apiKey = "";
      draft.protocol = "chat";
      revealKey = false;
      draft.models = [...preset.defaultModels];
    }
    draft.presetId = preset.id;
    draft.baseUrl = preset.baseUrl;
    if (!draft.name.trim() || PROVIDER_PRESETS.some((p) => p.name === draft?.name)) {
      draft.name = preset.name;
    }
    if (draft.models.length === 0) {
      draft.models = [...preset.defaultModels];
    }
    dirty = true;
    fetchedModels = [];
    showFetchedBox = false;
    statusMessage = `已切换为「${preset.name}」平台预设。`;
    statusState = "";
    statusDetails = "";
    viewMode = "editor";
    renderAll();
  };

  const commitDraft = (activate: boolean): boolean => {
    if (!draft) return false;
    const baseUrl = draft.baseUrl.trim();
    if (!baseUrl) {
      statusMessage = "请先填写 API 地址（Base URL）。";
      statusState = "error";
      statusDetails = "";
      renderMain();
      return false;
    }
    const cleanedModels = Array.from(
      new Set(draft.models.map((m) => m.trim()).filter(Boolean)),
    );
    if (cleanedModels.length === 0) {
      statusMessage = "请至少添加 1 个模型名称。";
      statusState = "error";
      statusDetails = "";
      renderMain();
      return false;
    }

    const savedProfile: ApiProfile = {
      id: draft.id,
      name: draft.name.trim() || "未命名供应商",
      baseUrl,
      apiKey: draft.apiKey.trim(),
      models: cleanedModels,
      presetId: draft.presetId,
      protocol: draft.protocol ?? "chat",
    };

    settings = loadSettings();
    const previous = settings.profiles.find((p) => p.id === savedProfile.id);
    savedProfile.scopeId = previous && (previous.apiKey !== savedProfile.apiKey || previous.baseUrl !== baseUrl)
      ? createId("scope") : previous?.scopeId;
    const nextProfiles = previous
      ? settings.profiles.map((p) => (p.id === savedProfile.id ? savedProfile : p))
      : [...settings.profiles, savedProfile];

    const shouldActivate =
      activate || !settings.activeProfileId || nextProfiles.length === 1;
    const nextActiveId = shouldActivate
      ? savedProfile.id
      : settings.activeProfileId;

    let nextActiveModel = settings.activeModel;
    if (nextActiveId === savedProfile.id) {
      nextActiveModel =
        activate || !savedProfile.models.includes(settings.activeModel)
          ? savedProfile.models[0]
          : settings.activeModel;
    }

    settings = saveSettings({
      profiles: nextProfiles,
      activeProfileId: nextActiveId,
      activeModel: nextActiveModel,
    });

    draft = {
      ...savedProfile,
      models: [...savedProfile.models],
      isNew: false,
    };
    dirty = false;
    statusMessage = shouldActivate
      ? `已保存并设为当前使用配置（默认模型：${savedProfile.models[0]}）。`
      : "已保存配置。";
    statusState = "ok";
    statusDetails = "";
    notifyChanged();
    renderAll();
    return true;
  };

  const duplicateProfile = (profile: ApiProfile) => {
    const copy: ApiProfile = {
      ...profile,
      id: createId("prof"),
      scopeId: undefined,
      name: `${profile.name} (副本)`,
      models: [...profile.models],
    };
    settings = loadSettings();
    settings = saveSettings({
      profiles: [...settings.profiles, copy],
    });
    loadDraftFromProfile(copy);
    viewMode = "editor";
    statusMessage = `已复制配置「${profile.name}」。`;
    statusState = "ok";
    notifyChanged();
    renderAll();
  };

  const deleteProfile = (profile: ApiProfile) => {
    if (!win.confirm("删除配置「" + profile.name + "」？")) return;
    settings = loadSettings();
    const nextProfiles = settings.profiles.filter((p) => p.id !== profile.id);
    const nextActiveId =
      settings.activeProfileId === profile.id
        ? nextProfiles[0]?.id ?? ""
        : settings.activeProfileId;
    const nextActiveProfile = nextProfiles.find((p) => p.id === nextActiveId);
    const nextActiveModel =
      nextActiveProfile && nextActiveProfile.models.includes(settings.activeModel)
        ? settings.activeModel
        : nextActiveProfile?.models[0] ?? "";

    settings = saveSettings({
      profiles: nextProfiles,
      activeProfileId: nextActiveId,
      activeModel: nextActiveModel,
    });

    if (draft?.id === profile.id) {
      if (nextProfiles.length > 0) {
        loadDraftFromProfile(nextActiveProfile ?? nextProfiles[0]);
        viewMode = "editor";
      } else {
        loadDraftFromProfile(null);
        pickerPurpose = "create";
        viewMode = "picker";
      }
    }
    notifyChanged();
    renderAll();
  };

  const renderSidebarList = () => {
    settings = loadSettings();
    listEl.replaceChildren();

    const q = searchQuery.trim().toLowerCase();
    const items: Array<{ profile: ApiProfile; isDraftOnly?: boolean }> =
      settings.profiles.map((p) => ({ profile: p }));
    if (draft?.isNew) {
      items.unshift({
        profile: {
          id: draft.id,
          name: draft.name || "新建配置",
          baseUrl: draft.baseUrl,
          apiKey: draft.apiKey,
          models: draft.models,
          presetId: draft.presetId,
        },
        isDraftOnly: true,
      });
    }

    const filtered = items.filter(({ profile }) => {
      if (!q) return true;
      return (
        profile.name.toLowerCase().includes(q) ||
        profile.baseUrl.toLowerCase().includes(q) ||
        profile.models.some((m) => m.toLowerCase().includes(q))
      );
    });

    if (filtered.length === 0) {
      const empty = el("div");
      empty.className = "pm-list-empty";
      empty.textContent =
        items.length === 0
          ? "暂无供应商配置。\n请在右侧选择一个平台预设开始创建。"
          : "未找到匹配的配置。";
      listEl.appendChild(empty);
      return;
    }

    for (const { profile, isDraftOnly } of filtered) {
      const isSelected = draft?.id === profile.id && viewMode === "editor";
      const isActive = settings.activeProfileId === profile.id;

      const row = el("div");
      row.className = `pm-row${isSelected ? " is-selected" : ""}`;

      const selectBtn = el("button");
      selectBtn.type = "button";
      selectBtn.className = "pm-row-select";
      selectBtn.addEventListener("click", () => {
        if (isDraftOnly) {
          viewMode = "editor";
          renderAll();
          return;
        }
        loadDraftFromProfile(profile);
        viewMode = "editor";
        renderAll();
      });

      const titleLine = el("div");
      titleLine.className = "pm-row-title";
      const nameSpan = el("span");
      nameSpan.className = "pm-row-name";
      nameSpan.textContent = profile.name;
      titleLine.appendChild(nameSpan);

      if (isSelected && dirty) {
        const dot = el("span");
        dot.className = "pm-dirty-dot";
        dot.title = "有未保存修改";
        titleLine.appendChild(dot);
      }
      if (isActive) {
        const badge = el("span");
        badge.className = "pm-badge";
        badge.textContent = "使用中";
        titleLine.appendChild(badge);
      } else if (isDraftOnly) {
        const badge = el("span");
        badge.className = "pm-badge";
        badge.textContent = "新建";
        titleLine.appendChild(badge);
      }

      const sub = el("div");
      sub.className = "pm-row-sub";
      sub.textContent = `${profile.models.length} 个模型 · ${profile.baseUrl.replace(/^https?:\/\//, "")}`;

      selectBtn.append(titleLine, sub);
      row.appendChild(selectBtn);

      if (!isDraftOnly) {
        const actions = el("div");
        actions.className = "pm-row-actions";

        const copyBtn = el("button");
        copyBtn.type = "button";
        copyBtn.className = "pm-icon-btn";
        copyBtn.title = "复制配置";
        copyBtn.textContent = "⧉";
        copyBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          duplicateProfile(profile);
        });

        const delBtn = el("button");
        delBtn.type = "button";
        delBtn.className = "pm-icon-btn is-danger";
        delBtn.title = "删除配置";
        delBtn.textContent = "✕";
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          deleteProfile(profile);
        });

        actions.append(copyBtn, delBtn);
        row.appendChild(actions);
      }

      listEl.appendChild(row);
    }
  };

  const renderPickerView = () => {
    const picker = el("section");
    picker.className = "pm-picker";

    const header = el("div");
    header.className = "pm-picker-header";
    const h2 = el("h2");
    h2.textContent =
      pickerPurpose === "create"
        ? "选择 AI 平台预设以新建配置"
        : "更换当前配置的平台预设";
    header.appendChild(h2);

    if (draft) {
      const backBtn = el("button");
      backBtn.type = "button";
      backBtn.className = "pm-btn";
      backBtn.textContent = "返回编辑";
      backBtn.addEventListener("click", () => {
        viewMode = "editor";
        renderAll();
      });
      header.appendChild(backBtn);
    }
    picker.appendChild(header);

    const tabs = el("div");
    tabs.className = "pm-tabs";
    for (const cat of PRESET_CATEGORIES) {
      const tab = el("button");
      tab.type = "button";
      tab.className = `pm-tab${pickerCategory === cat.id ? " is-active" : ""}`;
      tab.textContent = cat.label;
      tab.addEventListener("click", () => {
        pickerCategory = cat.id;
        renderMain();
      });
      tabs.appendChild(tab);
    }
    picker.appendChild(tabs);

    const grid = el("div");
    grid.className = "pm-preset-grid";
    const visiblePresets = PROVIDER_PRESETS.filter(
      (p) => pickerCategory === "all" || p.category === pickerCategory,
    );
    for (const preset of visiblePresets) {
      const card = el("button");
      card.type = "button";
      card.className = "pm-preset-card";
      card.addEventListener("click", () => {
        if (pickerPurpose === "create") {
          createDraftFromPreset(preset);
        } else {
          applyPresetToCurrentDraft(preset);
        }
      });

      const name = el("div");
      name.className = "pm-preset-name";
      name.textContent = preset.name;
      const desc = el("div");
      desc.className = "pm-preset-desc";
      desc.textContent = preset.description;
      const url = el("div");
      url.className = "pm-preset-url";
      url.textContent = preset.baseUrl;

      card.append(name, desc, url);
      grid.appendChild(card);
    }
    picker.appendChild(grid);
    mainEl.appendChild(picker);
  };

  const renderEditorView = () => {
    if (!draft) {
      const empty = el("div");
      empty.className = "pm-empty-state";
      const p = el("p");
      p.textContent = "请从左侧选择一个配置，或点击「+ 新建」创建 AI 供应商配置。";
      const btn = el("button");
      btn.type = "button";
      btn.className = "pm-btn pm-btn-primary";
      btn.textContent = "+ 选择平台预设新建";
      btn.addEventListener("click", () => {
        pickerPurpose = "create";
        viewMode = "picker";
        renderAll();
      });
      empty.append(p, btn);
      mainEl.appendChild(empty);
      return;
    }

    const currentDraft = draft;
    const preset =
      findPresetById(currentDraft.presetId) ??
      inferPresetFromBaseUrl(currentDraft.baseUrl);

    const form = el("form");
    form.className = "pm-editor";
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      commitDraft(true);
    });

    const scroll = el("div");
    scroll.className = "pm-editor-scroll";

    // Heading
    const heading = el("div");
    heading.className = "pm-editor-heading";
    const title = el("h2");
    title.textContent = preset ? `${preset.name} 配置` : "OpenAI 兼容配置";
    const changePresetBtn = el("button");
    changePresetBtn.type = "button";
    changePresetBtn.className = "pm-btn";
    changePresetBtn.textContent = "更换平台预设";
    changePresetBtn.addEventListener("click", () => {
      pickerPurpose = "change";
      viewMode = "picker";
      renderAll();
    });
    heading.append(title, changePresetBtn);
    scroll.appendChild(heading);

    // 1. Name
    const nameField = el("div");
    nameField.className = "pm-field";
    const nameLbl = el("label");
    nameLbl.textContent = "配置名称";
    const nameBody = el("div");
    nameBody.className = "pm-field-body";
    const nameInput = el("input");
    nameInput.className = "pm-input";
    nameInput.type = "text";
    nameInput.value = currentDraft.name;
    nameInput.placeholder = "例如：DeepSeek 官方 / OpenAI 主力";
    nameInput.addEventListener("input", () => {
      currentDraft.name = nameInput.value;
      dirty = true;
      renderSidebarList();
    });
    nameBody.appendChild(nameInput);
    nameField.append(nameLbl, nameBody);
    scroll.appendChild(nameField);

    // 2. API Key with Show/Hide
    const keyField = el("div");
    keyField.className = "pm-field";
    const keyLbl = el("label");
    keyLbl.textContent = "API Key";
    const keyBody = el("div");
    keyBody.className = "pm-field-body";
    const keyRow = el("div");
    keyRow.className = "pm-inline";
    const keyInput = el("input");
    keyInput.className = "pm-input";
    keyInput.type = revealKey ? "text" : "password";
    keyInput.autocomplete = "off";
    keyInput.spellcheck = false;
    keyInput.value = currentDraft.apiKey;
    keyInput.placeholder = preset?.keyPlaceholder ?? "sk-...";
    keyInput.addEventListener("input", () => {
      currentDraft.apiKey = keyInput.value;
      dirty = true;
      renderSidebarList();
    });
    const revealBtn = el("button");
    revealBtn.type = "button";
    revealBtn.className = "pm-btn";
    revealBtn.textContent = revealKey ? "隐藏" : "显示";
    revealBtn.addEventListener("click", () => {
      revealKey = !revealKey;
      keyInput.type = revealKey ? "text" : "password";
      revealBtn.textContent = revealKey ? "隐藏" : "显示";
    });
    keyRow.append(keyInput, revealBtn);
    keyBody.appendChild(keyRow);
    if (preset && !preset.requiresApiKey) {
      const keyHint = el("p");
      keyHint.className = "pm-hint";
      keyHint.textContent = "本地服务通常无需 API Key，留空即可。";
      keyBody.appendChild(keyHint);
    }
    keyField.append(keyLbl, keyBody);
    scroll.appendChild(keyField);

    // 3. Base URL
    const urlField = el("div");
    urlField.className = "pm-field";
    const urlLbl = el("label");
    urlLbl.textContent = "API 地址";
    const urlBody = el("div");
    urlBody.className = "pm-field-body";
    const urlInput = el("input");
    urlInput.className = "pm-input";
    urlInput.type = "text";
    urlInput.autocomplete = "off";
    urlInput.spellcheck = false;
    urlInput.value = currentDraft.baseUrl;
    urlInput.placeholder = "https://api.openai.com/v1";
    const urlHint = el("p");
    urlHint.className = "pm-hint";
    const updateUrlHint = () => {
      const resolved = completionUrl(currentDraft.baseUrl, currentDraft.protocol);
      urlHint.textContent = resolved
        ? `实际请求地址：${resolved}`
        : "请输入完整的 OpenAI 兼容接口地址（例如 https://api.deepseek.com/v1）";
    };
    updateUrlHint();
    urlInput.addEventListener("input", () => {
      currentDraft.baseUrl = urlInput.value;
      dirty = true;
      updateUrlHint();
      renderSidebarList();
    });
    urlBody.append(urlInput, urlHint);
    urlField.append(urlLbl, urlBody);
    scroll.appendChild(urlField);

    const protocolField = el("div");
    protocolField.className = "pm-field";
    const protocolLabel = el("label");
    protocolLabel.textContent = "默认接口";
    protocolLabel.htmlFor = "pm-protocol";
    const protocolBody = el("div");
    protocolBody.className = "pm-field-body";
    const protocol = el("select");
    protocol.id = "pm-protocol";
    protocol.className = "pm-input";
    for (const [value, text] of [["chat", "Chat Completions（兼容模式）"], ["responses", "Responses API"]]) {
      const option = el("option");
      option.value = value;
      option.textContent = text;
      protocol.appendChild(option);
    }
    protocol.value = currentDraft.protocol ?? "chat";
    protocol.onchange = () => {
      currentDraft.protocol = protocol.value === "responses" ? "responses" : "chat";
      dirty = true;
      updateUrlHint();
    };
    const hint = el("p");
    hint.className = "pm-hint";
    hint.textContent = "测试连接使用此接口。可在每个对话中单独切换。更换地址或密钥后需重新选择检索设置，建议先清理旧账号的临时索引。";
    protocolBody.append(protocol, hint);
    protocolField.append(protocolLabel, protocolBody);
    scroll.appendChild(protocolField);

    // 4. Models (Multi-model chips + Default star + Manual add + Fetch /models checklist)
    const modelField = el("div");
    modelField.className = "pm-field";
    const modelLbl = el("label");
    modelLbl.textContent = "常用模型";
    const modelBody = el("div");
    modelBody.className = "pm-field-body";

    const chipsWrap = el("div");
    chipsWrap.className = "pm-model-chips";
    if (currentDraft.models.length === 0) {
      const emptyHint = el("span");
      emptyHint.className = "pm-hint";
      emptyHint.textContent = "尚未添加模型，请在下方手动输入或点击「获取模型列表」。";
      chipsWrap.appendChild(emptyHint);
    } else {
      currentDraft.models.forEach((modelName, idx) => {
        const chip = el("span");
        chip.className = `pm-model-chip${idx === 0 ? " is-default" : ""}`;

        const mainBtn = el("button");
        mainBtn.type = "button";
        mainBtn.className = "pm-chip-main";
        mainBtn.title = idx === 0 ? "当前默认模型" : "点击设为该配置的默认模型";
        mainBtn.textContent = idx === 0 ? `★ ${modelName}` : modelName;
        mainBtn.addEventListener("click", () => {
          if (idx === 0) return;
          const rest = currentDraft.models.filter((m) => m !== modelName);
          currentDraft.models = [modelName, ...rest];
          dirty = true;
          renderAll();
        });

        const rmBtn = el("button");
        rmBtn.type = "button";
        rmBtn.className = "pm-chip-remove";
        rmBtn.title = "移除模型";
        rmBtn.textContent = "×";
        rmBtn.addEventListener("click", () => {
          currentDraft.models = currentDraft.models.filter((m) => m !== modelName);
          dirty = true;
          renderAll();
        });

        chip.append(mainBtn, rmBtn);
        chipsWrap.appendChild(chip);
      });
    }
    modelBody.appendChild(chipsWrap);

    const modelTip = el("p");
    modelTip.className = "pm-hint";
    modelTip.textContent =
      "点击模型标签可设为默认模型（带 ★ 标记）；侧边栏顶部可随时在已添加的多个模型间切换。";
    modelBody.appendChild(modelTip);

    const addModelRow = el("div");
    addModelRow.className = "pm-inline";
    const addModelInput = el("input");
    addModelInput.className = "pm-input";
    addModelInput.type = "text";
    addModelInput.placeholder = "手动输入模型名（可用逗号分隔多个）...";
    addModelInput.spellcheck = false;

    const addManualModels = () => {
      const added = addModelInput.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (added.length === 0) return;
      for (const m of added) {
        if (!currentDraft.models.includes(m)) {
          currentDraft.models.push(m);
        }
      }
      addModelInput.value = "";
      dirty = true;
      renderAll();
    };

    addModelInput.addEventListener("keydown", (rawEv: Event) => {
      const ev = rawEv as KeyboardEvent;
      if (ev.key === "Enter") {
        ev.preventDefault();
        addManualModels();
      }
    });

    const addModelBtn = el("button");
    addModelBtn.type = "button";
    addModelBtn.className = "pm-btn";
    addModelBtn.textContent = "+ 添加";
    addModelBtn.addEventListener("click", addManualModels);

    const fetchBtn = el("button");
    fetchBtn.type = "button";
    fetchBtn.className = "pm-btn";
    fetchBtn.disabled = busyFetching;
    fetchBtn.textContent = busyFetching ? "获取中..." : "获取模型列表";
    fetchBtn.addEventListener("click", async () => {
      busyFetching = true;
      statusMessage = "正在从供应商拉取可用模型列表...";
      statusState = "";
      statusDetails = "";
      renderMain();

      const res = await fetchProfileModels({
        baseUrl: currentDraft.baseUrl,
        apiKey: currentDraft.apiKey,
      });
      busyFetching = false;
      statusMessage = res.message;
      statusState = res.ok ? "ok" : "error";
      statusDetails = res.details ?? "";
      if (res.ok) {
        fetchedModels = res.models;
        fetchedFilter = "";
        showFetchedBox = true;
      }
      renderMain();
    });

    addModelRow.append(addModelInput, addModelBtn, fetchBtn);
    modelBody.appendChild(addModelRow);

    if (showFetchedBox && fetchedModels.length > 0) {
      const box = el("div");
      box.className = "pm-fetched-box";

      const fHeader = el("div");
      fHeader.className = "pm-fetched-header";
      const fSearch = el("input");
      fSearch.className = "pm-input";
      fSearch.type = "search";
      fSearch.placeholder = `筛选模型（共 ${fetchedModels.length} 个）...`;
      fSearch.value = fetchedFilter;

      const fClose = el("button");
      fClose.type = "button";
      fClose.className = "pm-btn";
      fClose.textContent = "收起";
      fClose.addEventListener("click", () => {
        showFetchedBox = false;
        renderMain();
      });

      fHeader.append(fSearch, fClose);
      box.appendChild(fHeader);

      const fList = el("div");
      fList.className = "pm-fetched-list";

      const populateFetchedList = () => {
        fList.replaceChildren();
        const fq = fetchedFilter.trim().toLowerCase();
        const matched = fetchedModels.filter(
          (m) => !fq || m.toLowerCase().includes(fq),
        );
        for (const m of matched.slice(0, 120)) {
          const itemLbl = el("label");
          itemLbl.className = "pm-fetched-item";
          itemLbl.title = m;
          const cb = el("input");
          cb.type = "checkbox";
          cb.checked = currentDraft.models.includes(m);
          cb.addEventListener("change", () => {
            if (cb.checked) {
              if (!currentDraft.models.includes(m)) {
                currentDraft.models.push(m);
              }
            } else {
              currentDraft.models = currentDraft.models.filter((x) => x !== m);
            }
            dirty = true;
            renderAll();
          });
          const text = el("span");
          text.textContent = m;
          itemLbl.append(cb, text);
          fList.appendChild(itemLbl);
        }
        if (matched.length > 120) {
          const more = el("div");
          more.className = "pm-hint";
          more.textContent = `仅展示前 120 项，请输入关键词进一步筛选（共匹配 ${matched.length} 项）`;
          fList.appendChild(more);
        }
      };

      fSearch.addEventListener("input", () => {
        fetchedFilter = fSearch.value;
        populateFetchedList();
      });
      populateFetchedList();
      box.appendChild(fList);
      modelBody.appendChild(box);
    }

    modelField.append(modelLbl, modelBody);
    scroll.appendChild(modelField);

    form.appendChild(scroll);

    // Sticky Footer
    const footer = el("footer");
    footer.className = "pm-footer";

    if (statusMessage) {
      const st = el("p");
      st.className = "pm-status";
      if (statusState) st.dataset.state = statusState;
      st.textContent = statusMessage;
      footer.appendChild(st);
    }

    if (statusDetails) {
      const det = el("details");
      det.className = "pm-status-details";
      const sum = el("summary");
      sum.textContent = "查看错误详情";
      const pre = el("pre");
      pre.textContent = statusDetails;
      det.append(sum, pre);
      footer.appendChild(det);
    }

    const actions = el("div");
    actions.className = "pm-footer-actions";

    const testBtn = el("button");
    testBtn.type = "button";
    testBtn.className = "pm-btn";
    testBtn.disabled = busyTesting;
    testBtn.textContent = busyTesting ? "测试中..." : "测试连接";
    testBtn.addEventListener("click", async () => {
      const testModel = currentDraft.models[0] ?? "";
      busyTesting = true;
      statusMessage = `正在测试连接（模型：${testModel || "未指定"}）...`;
      statusState = "";
      statusDetails = "";
      renderMain();

      const res = await testProfileConnection({ ...currentDraft }, testModel);
      busyTesting = false;
      statusMessage = res.message;
      statusState = res.ok ? "ok" : "error";
      statusDetails = res.details ?? "";
      renderMain();
    });

    const spacer = el("span");
    spacer.className = "pm-spacer";

    const saveOnlyBtn = el("button");
    saveOnlyBtn.type = "button";
    saveOnlyBtn.className = "pm-btn";
    saveOnlyBtn.textContent = "仅保存";
    saveOnlyBtn.addEventListener("click", () => {
      commitDraft(false);
    });

    const saveUseBtn = el("button");
    saveUseBtn.type = "submit";
    saveUseBtn.className = "pm-btn pm-btn-primary";
    saveUseBtn.textContent = "保存并使用";

    actions.append(testBtn, spacer, saveOnlyBtn, saveUseBtn);
    footer.appendChild(actions);
    form.appendChild(footer);

    mainEl.appendChild(form);
  };

  const renderMain = () => {
    mainEl.replaceChildren();
    if (viewMode === "picker") {
      renderPickerView();
    } else {
      renderEditorView();
    }
  };

  const renderAll = () => {
    renderSidebarList();
    renderMain();
  };

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderSidebarList();
  });

  addBtn.addEventListener("click", () => {
    pickerPurpose = "create";
    viewMode = "picker";
    renderAll();
  });

  renderAll();
}
