import type { ChatSession, GenerationOptions } from "../types";

export function generationControls(doc: Document, session: ChatSession, busy: boolean, save: () => Promise<void>) {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];
  const panel = el("details");
  panel.className = "cr-generation";
  const header = el("summary");
  header.textContent = "回答设置";
  const grid = el("div");
  const options = session.generation ??= {};
  const status = el("small");
  status.textContent = "仅作用于本对话。可选参数需模型支持，留空使用服务端默认值。";
  const field = (key: keyof GenerationOptions, title: string, choices?: string[][], min = 1, max = 1000000, step = 1) => {
    const label = el("label");
    label.textContent = title;
    const control = choices ? el("select") : el("input");
    if ("options" in control) {
      for (const [value, name] of choices ?? []) {
        const option = el("option");
        option.value = value;
        option.textContent = name;
        control.appendChild(option);
      }
    } else {
      control.type = "number";
      control.placeholder = key === "toolLimit" ? "12" : "默认";
      control.min = String(min);
      control.max = String(max);
      control.step = String(step);
    }
    control.value = String(options[key] ?? "");
    control.disabled = busy;
    control.onchange = async () => {
      if (!control.reportValidity()) {
        control.value = String(options[key] ?? "");
        return;
      }
      if (!control.value) delete options[key];
      else Object.assign(options, { [key]: choices ? control.value : Number(control.value) });
      try { await save(); } catch { status.textContent = "无法保存回答设置，请检查数据目录。"; }
    };
    label.appendChild(control);
    grid.appendChild(label);
  };
  field("mode", "响应", [["","流式 + 用量"],["stream","仅流式"],["json","非流式"]]);
  field("effort", "推理强度", [["","默认"],["low","低"],["medium","中"],["high","高"]]);
  field("temperature", "温度", undefined, 0, 2, 0.1);
  field("limitField", "输出参数", [["","max_completion_tokens"],["max_tokens","max_tokens"]]);
  field("limit", "输出上限 (tokens)");
  field("toolLimit", "每轮查阅次数 (1–48)", undefined, 1, 48);
  panel.append(header, grid, status);
  return panel;
}
