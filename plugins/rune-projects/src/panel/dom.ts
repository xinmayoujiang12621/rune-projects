/**
 * 极简 DOM 构造器：用户数据一律经 textContent 写入，天然免疫注入。
 * 带连字符的键（data-*、aria-* 等）一律按 HTML 属性写入；DOM 属性名没有连字符，不存在歧义。
 */

export type Child = Node | string | number | null | undefined | false | Child[];

export interface Attrs {
  [key: string]: unknown;
}

function append(node: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(node, child);
    else if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
}

function apply(node: HTMLElement, attrs: Attrs): void {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "dataset") {
      for (const [name, data] of Object.entries(value as Record<string, string>)) node.dataset[name] = data;
    } else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (value === true) node.setAttribute(key, "");
    else if (key.includes("-")) node.setAttribute(key, String(value));
    else Object.assign(node, { [key]: value });
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) apply(node, attrs);
  append(node, children);
  return node;
}

export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function fill<T extends Element>(node: T, ...children: Child[]): T {
  clear(node);
  append(node, children);
  return node;
}

export function icon(name: string): HTMLElement {
  return el("span", { class: `icon icon-${name}`, "aria-hidden": "true" }, ICONS[name] ?? "");
}

const ICONS: Record<string, string> = {
  play: "▶",
  stop: "■",
  restart: "⟳",
  edit: "✎",
  trash: "🗑",
  back: "←",
  plus: "+",
  refresh: "↻",
  check: "✓",
  warn: "⚠",
  copy: "⧉",
  chevron: "›",
  external: "↗",
};

export function button(
  label: Child,
  onClick: (event: MouseEvent) => void,
  options: { class?: string; title?: string; disabled?: boolean } = {},
): HTMLButtonElement {
  return el(
    "button",
    {
      type: "button",
      class: `btn ${options.class ?? ""}`.trim(),
      title: options.title,
      disabled: options.disabled,
      onClick: (event: MouseEvent) => {
        event.stopPropagation();
        onClick(event);
      },
    },
    label,
  );
}

export function badge(text: string, className: string): HTMLElement {
  return el("span", { class: `badge ${className}`.trim() }, text);
}

export function emptyHint(text: string): HTMLElement {
  return el("div", { class: "empty" }, text);
}
