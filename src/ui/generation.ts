import type { ApiProfile, HostedIndex, ModelOptions } from "../types";
import { resolveOptions, searchEnabled, splitList } from "../services/llm/modelOptions";
import { selectStore } from "../services/llm/vectorStores";
import type { IndexAction, StorePage } from "./indexActions";

type ControlParams = {
  profile: ApiProfile;
  options: ModelOptions;
  index?: HostedIndex;
  page?: StorePage;
  isPdf: boolean;
  busy: boolean;
  save: () => Promise<void>;
  redraw: () => void;
  onIndex: (action: IndexAction) => void;
};

export function generationControls(doc: Document, params: ControlParams) {
  const { options, profile, index, page, busy, onIndex } = params;
  const effective = resolveOptions(profile, options);
  const responses = effective.protocol === "responses";
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];
  const panel = el("details");
  panel.className = "cr-generation";
  const header = el("summary");
  header.textContent = [
    "回答与检索",
    responses ? "Responses" : "Chat 兼容",
    (responses ? options.web : options.chatSearch) && "联网",
    responses && options.files && "文件检索",
    options.pdfTools === "off" && "不调用 PDF",
  ]
    .filter(Boolean)
    .join(" · ");
  const grid = el("div");
  panel.append(header, grid);

  function save(redraw = false) {
    void params.save().catch(() => {
      const error = el("small");
      error.textContent = "无法保存回答设置，请检查数据目录。";
      panel.appendChild(error);
    });
    if (redraw) params.redraw();
  }

  function select(
    parent: HTMLElement,
    key: keyof ModelOptions,
    title: string,
    choices: string[][],
    redraw = false,
  ) {
    const label = el("label");
    label.textContent = title;
    const control = el("select");
    control.name = key;
    for (const [value, name] of choices) {
      const option = el("option");
      option.value = value;
      option.textContent = name;
      control.appendChild(option);
    }
    const value = String(options[key] || "");
    control.value = choices.some(([key]) => key === value) ? value : "";
    control.disabled = busy;
    control.onchange = () => {
      if (!control.value) delete options[key];
      else Object.assign(options, { [key]: control.value === "true" ? true : control.value });
      if (
        (!options.files && options.searchPolicy === "file") ||
        (!options.web && options.searchPolicy === "web")
      )
        delete options.searchPolicy;
      save(redraw);
    };
    label.appendChild(control);
    parent.appendChild(label);
  }

  function input(
    parent: HTMLElement,
    key: keyof ModelOptions,
    title: string,
    placeholder: string,
    min?: number,
    max = 1_000_000,
    step = 1,
  ) {
    const label = el("label");
    label.textContent = title;
    const control = el("input");
    control.name = key;
    control.type = min === undefined ? "text" : "number";
    control.placeholder = placeholder;
    control.spellcheck = false;
    if (min !== undefined) {
      control.min = String(min);
      control.max = String(max);
      control.step = String(step);
    } else if (key === "storeIds") {
      label.className = "cr-wide";
    }
    control.value = String(options[key] ?? "");
    control.disabled = busy;
    control.onchange = () => {
      if (!control.reportValidity()) {
        control.value = String(options[key] ?? "");
        return;
      }
      const value = control.value.trim();
      if (!value) delete options[key];
      else Object.assign(options, { [key]: min === undefined ? value : Number(value) });
      save();
    };
    label.appendChild(control);
    parent.appendChild(label);
  }

  function hint(parent: HTMLElement, text: string) {
    const note = el("small");
    note.className = "cr-wide";
    note.textContent = text;
    parent.appendChild(note);
  }

  const defaultName = profile.protocol === "responses" ? "Responses" : "Chat";
  select(
    grid,
    "protocol",
    "接口",
    [
      ["", "跟随配置 · " + defaultName],
      ["chat", "Chat Completions"],
      ["responses", "Responses API"],
    ],
    true,
  );
  select(
    grid,
    "pdfTools",
    "本地 PDF 工具",
    [
      ["", "跟随上方权限"],
      ["text", "仅文本"],
      ["off", "不调用"],
    ],
    true,
  );
  if (responses) {
    select(
      grid,
      "web",
      "联网搜索",
      [
        ["", "关闭"],
        ["web_search", "标准搜索"],
        ["web_search_preview", "预览版搜索"],
      ],
      true,
    );
    select(
      grid,
      "files",
      "文件检索",
      [
        ["", "关闭"],
        ["true", "使用向量库"],
      ],
      true,
    );
    if (options.web === "web_search_preview") hint(grid, "预览版搜索不支持限定网站和仅使用缓存。");
  } else {
    select(
      grid,
      "chatSearch",
      "联网搜索",
      [
        ["", "关闭"],
        ["openai", "OpenAI 搜索模型"],
        ["dashscope", "通义千问 / 百炼"],
        ["openrouter", "OpenRouter"],
        ["zhipu", "智谱 Search Pro"],
      ],
      true,
    );
    if (!options.chatSearch) hint(grid, "切换到 Responses 可启用原生联网搜索和文件检索。");
  }
  if (searchEnabled(effective)) {
    const policies = [
      ["", "由模型判断"],
      ["prefer", "优先检索核实"],
    ];
    if (responses && options.web) policies.push(["web", "首轮必须搜网页"]);
    if (responses && options.files) policies.push(["file", "首轮必须查文件"]);
    select(grid, "searchPolicy", "检索偏好", policies);
    if (responses ? options.web === "web_search" : options.chatSearch === "openrouter") {
      input(grid, "domains", "限定网站（可选）", "arxiv.org, nature.com");
    }
    hint(grid, "检索词可能包含论文片段，搜索和存储可能收费。");
    if (!responses && options.chatSearch === "openai")
      hint(grid, "需要专用搜索模型。如模型拒绝函数调用，请关闭本地 PDF 工具。");
  }
  if (responses && (options.files || index)) {
    const library = el("div");
    library.className = "cr-library";
    const actions = el("div");
    actions.className = "cr-index-actions cr-wide";
    function button(title: string, run: () => void) {
      const btn = el("button");
      btn.className = "cr-btn";
      btn.type = "button";
      btn.textContent = title;
      btn.disabled = busy;
      btn.onclick = run;
      actions.appendChild(btn);
      return btn;
    }
    if (options.files) {
      input(library, "storeIds", "向量库 ID（可选多个）", "vs_…，用逗号分隔");
      button("获取向量库", () => onIndex("list"));
      if (page?.next) button("加载更多", () => onIndex("more"));
      if (page?.choices.length) {
        const label = el("label");
        label.className = "cr-wide";
        label.textContent = "从当前账号添加向量库";
        const picker = el("select");
        picker.name = "storePicker";
        picker.disabled = busy;
        const prompt = el("option");
        prompt.value = "";
        prompt.textContent = "选择已有向量库…";
        picker.appendChild(prompt);
        for (const choice of page.choices) {
          const option = el("option");
          option.value = choice.id;
          option.textContent = [choice.name, choice.id, choice.status].filter(Boolean).join(" · ");
          option.disabled = Boolean(choice.status && choice.status !== "completed");
          picker.appendChild(option);
        }
        picker.onchange = () => {
          if (!picker.value) return;
          selectStore(options, picker.value);
          save(true);
        };
        label.appendChild(picker);
        library.appendChild(label);
      }
      if (params.isPdf && !index) button("上传并索引当前 PDF", () => onIndex("upload"));
      if (!index)
        hint(library, "选择已有库无需上传论文。只有在确认上传后，插件才会将整份 PDF 发送到云端。");
    }
    if (index) {
      const status = {
        uploaded: "已上传",
        in_progress: "建立中",
        completed: "已就绪",
        failed: "处理失败",
      };
      const expired = !!index.expiresAt && index.expiresAt <= Date.now();
      const expiry = index.expiresAt
        ? " · 预计 " + new Date(index.expiresAt).toLocaleDateString() + " 文件过期"
        : "";
      hint(
        library,
        "当前 PDF · " +
          (expired ? "已到期" : status[index.status]) +
          expiry +
          "\n" +
          [index.storeId, index.fileId].filter(Boolean).join(" · "),
      );
      if (!expired) {
        if (!index.storeId) button("继续建立索引", () => onIndex("resume"));
        else if (index.status !== "completed") button("刷新索引状态", () => onIndex("check"));
        else if (!options.files || !splitList(options.storeIds).includes(index.storeId)) {
          const id = index.storeId;
          button("使用此索引", () => {
            selectStore(options, id);
            save(true);
          });
        }
      }
      button("清理云端", () => onIndex("remove")).classList.add("cr-btn-danger");
    }
    library.appendChild(actions);
    panel.appendChild(library);
  }

  const advanced = el("details");
  advanced.className = "cr-advanced";
  const title = el("summary");
  title.textContent = "高级参数";
  const fields = el("div");
  advanced.append(title, fields);
  select(fields, "mode", "响应格式", [
    ["", responses ? "流式" : "流式 + 用量"],
    ...(!responses ? [["stream", "仅流式"]] : []),
    ["json", "非流式"],
  ]);
  if (responses ? options.web : options.chatSearch === "openai" || options.chatSearch === "openrouter") {
    select(fields, "searchContext", "网页检索上下文", [
      ["", "默认"],
      ["low", "少"],
      ["medium", "中"],
      ["high", "多"],
    ]);
  }
  if (responses && options.web === "web_search") {
    select(fields, "cacheOnly", "网页数据", [
      ["", "允许实时访问"],
      ["true", "仅服务商缓存"],
    ]);
  }
  select(fields, "effort", "推理强度", [
    ["", "默认"],
    ["none", "none"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
    ["max", "max"],
  ]);
  if (responses) {
    select(fields, "verbosity", "回答详略", [
      ["", "默认"],
      ["low", "简洁"],
      ["medium", "适中"],
      ["high", "详细"],
    ]);
    if (options.files) input(fields, "maxResults", "文件结果数 (1–50)", "默认", 1, 50);
    if (searchEnabled(effective)) input(fields, "hostedLimit", "单次请求云端调用上限", "默认", 1);
  } else {
    select(
      fields,
      "thinking",
      "服务商思考模式",
      [
        ["", "默认"],
        ["enabled", "DeepSeek / GLM 开"],
        ["disabled", "DeepSeek / GLM 关"],
        ["qwen-on", "千问 开"],
        ["qwen-off", "千问 关"],
        ["openrouter", "OpenRouter 推理"],
      ],
      true,
    );
    if (options.thinking === "qwen-on") input(fields, "thinkingBudget", "千问思考上限", "默认", 1);
    select(fields, "limitField", "输出参数", [
      ["", "max_completion_tokens"],
      ["max_tokens", "max_tokens"],
    ]);
  }
  input(fields, "temperature", "温度", "默认", 0, 2, 0.1);
  input(fields, "limit", "输出上限 (tokens)", "默认", 1);
  input(fields, "toolLimit", "每轮 PDF 调用 (1–48)", "12", 1, 48);
  hint(fields, "按对话和模型保存。仅设置服务商支持的参数，留空采用默认值。");
  panel.appendChild(advanced);
  return panel;
}
