// Live Markdown WYSIWYG editor for the Notes card.
//
// Stores standard Markdown in Note.text (# heading, **bold**, *italic*,
// ~~strike~~, `code`, - bullet, 1. ordered, - [ ] checklist, > quote, ---)
// while rendering and applying styles live as the user types, hiding the raw
// syntax delimiters once matched. Built purely with DOM nodes (textContent /
// createTextNode), never innerHTML.

export type LineKind = "p" | "h1" | "h2" | "h3" | "bullet" | "ordered" | "check" | "quote" | "hr";

export interface ParsedLine {
  kind: LineKind;
  text: string;
  checked?: boolean;
  num?: string;
}

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "em"; text: string }
  | { kind: "del"; text: string }
  | { kind: "code"; text: string };

/**
 * Matches inline Markdown tokens: `code`, **bold**, __bold__, ~~strike~~,
 * *italic*, _italic_. No lookbehind for compatibility.
 */
const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|\*([^*\s\n][^*\n]*?)\*|_([^_\s\n][^_\n]*?)_(?!\w)/g;

export function parseInlineTokens(raw: string): InlineToken[] {
  const out: InlineToken[] = [];
  const re = new RegExp(INLINE_RE.source, "g");
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    // Avoid matching _italic_ in the middle of snake_case_identifiers.
    if (m[6] !== undefined && m.index > 0 && /\w/.test(raw[m.index - 1])) {
      re.lastIndex = m.index + 1;
      continue;
    }
    if (m.index > at) out.push({ kind: "text", text: raw.slice(at, m.index) });
    if (m[1] !== undefined) out.push({ kind: "code", text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "strong", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "strong", text: m[3] });
    else if (m[4] !== undefined) out.push({ kind: "del", text: m[4] });
    else if (m[5] !== undefined) out.push({ kind: "em", text: m[5] });
    else if (m[6] !== undefined) out.push({ kind: "em", text: m[6] });
    at = re.lastIndex;
  }
  if (at < raw.length) out.push({ kind: "text", text: raw.slice(at) });
  return out;
}

export function parseMarkdownLine(line: string): ParsedLine {
  const trimmed = line.trim();
  if (trimmed === "---" || trimmed === "***" || trimmed === "___") {
    return { kind: "hr", text: "" };
  }
  const hMatch = /^(#{1,3})\s+(.*)$/.exec(line);
  if (hMatch) {
    const level = hMatch[1].length;
    return { kind: level === 1 ? "h1" : level === 2 ? "h2" : "h3", text: hMatch[2] };
  }
  const checkMatch = /^(?:[-*+]\s+)?\[([ xX])\]\s+(.*)$/.exec(line);
  if (checkMatch) {
    return { kind: "check", checked: checkMatch[1].toLowerCase() === "x", text: checkMatch[2] };
  }
  const bulletMatch = /^[-*+]\s+(.*)$/.exec(line);
  if (bulletMatch) {
    return { kind: "bullet", text: bulletMatch[1] };
  }
  const ordMatch = /^(\d+\.)\s+(.*)$/.exec(line);
  if (ordMatch) {
    return { kind: "ordered", num: ordMatch[1], text: ordMatch[2] };
  }
  const quoteMatch = /^>\s?(.*)$/.exec(line);
  if (quoteMatch) {
    return { kind: "quote", text: quoteMatch[1] };
  }
  return { kind: "p", text: line };
}

export function parseMarkdownLines(md: string): ParsedLine[] {
  const normalized = md.replace(/\r\n?/g, "\n");
  if (normalized === "") return [{ kind: "p", text: "" }];
  return normalized.split("\n").map(parseMarkdownLine);
}

/** Strips Markdown syntax for a clean single-line preview in the note list. */
export function stripMarkdownPreview(md: string): string {
  const firstLine = md.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).find((l) => l.length > 0 && l !== "---" && l !== "***" && l !== "___");
  if (!firstLine) return "";
  const parsed = parseMarkdownLine(firstLine);
  const plain = parseInlineTokens(parsed.text).map((tok) => tok.text).join("");
  const prefix = parsed.kind === "check" ? (parsed.checked ? "☑ " : "☐ ") : parsed.kind === "bullet" ? "• " : "";
  return `${prefix}${plain}`.replace(/\s+/g, " ").trim().slice(0, 90);
}

/**
 * Matches an inline formatting trigger right before the caret inside a text node.
 * Returns the replacement token and slice bounds if a closing delimiter was just completed.
 */
export function matchInlineAtCaret(
  textBeforeCaret: string,
): { start: number; end: number; kind: "strong" | "em" | "del" | "code"; inner: string } | null {
  const rules: Array<{ re: RegExp; kind: "strong" | "em" | "del" | "code" }> = [
    { re: /\*\*([^*\n]+?)\*\*$/, kind: "strong" },
    { re: /__([^_\n]+?)__$/, kind: "strong" },
    { re: /~~([^~\n]+?)~~$/, kind: "del" },
    { re: /`([^`\n]+?)`$/, kind: "code" },
    // Single *italic*: ensure it is not preceded by * (which would be **bold**).
    { re: /(?:^|[^*])\*([^*\s\n][^*\n]*?)\*$/, kind: "em" },
    // Single _italic_: ensure not inside a word or __bold__.
    { re: /(?:^|[^\w_])_([^_\s\n][^_\n]*?)_$/, kind: "em" },
  ];

  for (const rule of rules) {
    const m = rule.re.exec(textBeforeCaret);
    if (!m) continue;
    const inner = m[1];
    if (!inner || !inner.trim()) continue;
    const delimLen = rule.kind === "strong" || rule.kind === "del" ? 2 : 1;
    const fullLen = inner.length + delimLen * 2;
    const start = textBeforeCaret.length - fullLen;
    return { start, end: textBeforeCaret.length, kind: rule.kind, inner };
  }
  return null;
}

/**
 * Matches a block prefix typed at the start of a paragraph (e.g. "# ", "- ", "> ", "[ ] ").
 */
export function matchBlockTrigger(
  text: string,
): { kind: LineKind; rest: string; checked?: boolean; num?: string } | null {
  const clean = text.replace(/\u00a0/g, " ");
  const hMatch = /^(#{1,3}) (.*)$/.exec(clean);
  if (hMatch) {
    const level = hMatch[1].length;
    return { kind: level === 1 ? "h1" : level === 2 ? "h2" : "h3", rest: hMatch[2] };
  }
  const chkMatch = /^(?:[-*+] )?\[([ xX]?)\] (.*)$/.exec(clean);
  if (chkMatch) {
    return { kind: "check", checked: chkMatch[1].toLowerCase() === "x", rest: chkMatch[2] };
  }
  const bulMatch = /^[-*+] (.*)$/.exec(clean);
  if (bulMatch) {
    return { kind: "bullet", rest: bulMatch[1] };
  }
  const ordMatch = /^(\d+\.) (.*)$/.exec(clean);
  if (ordMatch) {
    return { kind: "ordered", num: ordMatch[1], rest: ordMatch[2] };
  }
  const qMatch = /^> (.*)$/.exec(clean);
  if (qMatch) {
    return { kind: "quote", rest: qMatch[1] };
  }
  return null;
}

const ZERO_WIDTH = /\u200b/g;

function cleanText(s: string): string {
  return s.replace(ZERO_WIDTH, "").replace(/\u00a0/g, " ");
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === 3) {
    return cleanText(node.textContent ?? "");
  }
  if (node.nodeType !== 1) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toUpperCase();
  if (tag === "BR") return "";
  let inner = "";
  for (const child of Array.from(el.childNodes)) inner += serializeInlineNode(child);
  if (!inner) return "";
  if (tag === "STRONG" || tag === "B") return `**${inner}**`;
  if (tag === "EM" || tag === "I") return `*${inner}*`;
  if (tag === "DEL" || tag === "S" || tag === "STRIKE") return `~~${inner}~~`;
  if (tag === "CODE") return `\`${inner}\``;
  return inner;
}

function lineKindOf(el: HTMLElement): LineKind {
  const k = el.dataset?.mdKind as LineKind | undefined;
  return k ?? "p";
}

export function serializeLineElement(el: HTMLElement): string {
  const kind = lineKindOf(el);
  if (kind === "hr") return "---";
  let body = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1 && (child as HTMLElement).classList?.contains("md-check-box")) continue;
    body += serializeInlineNode(child);
  }
  switch (kind) {
    case "h1": return `# ${body}`;
    case "h2": return `## ${body}`;
    case "h3": return `### ${body}`;
    case "bullet": return `- ${body}`;
    case "ordered": return `${el.dataset?.mdNum || "1."} ${body}`;
    case "check": return `- [${el.dataset?.mdChecked === "true" ? "x" : " "}] ${body}`;
    case "quote": return `> ${body}`;
    default: return body;
  }
}

export function serializeEditorRoot(root: HTMLElement): string {
  const lines: string[] = [];
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      const t = cleanText(child.textContent ?? "");
      if (t) lines.push(t);
    } else if (child.nodeType === 1) {
      const el = child as HTMLElement;
      if (el.tagName.toUpperCase() === "BR") {
        lines.push("");
      } else {
        lines.push(serializeLineElement(el));
      }
    }
  }
  // Drop trailing single empty line if the editor is completely empty.
  if (lines.length === 1 && lines[0] === "") return "";
  return lines.join("\n");
}

function applyLineKind(div: HTMLElement, kind: LineKind, opts?: { checked?: boolean; num?: string }) {
  div.className = `md-line md-${kind}`;
  div.dataset.mdKind = kind;
  if (kind === "ordered") {
    div.dataset.mdNum = opts?.num ?? "1.";
  } else {
    delete div.dataset.mdNum;
  }
  if (kind === "check") {
    div.dataset.mdChecked = opts?.checked ? "true" : "false";
  } else {
    delete div.dataset.mdChecked;
  }
}

function buildInlineNodes(raw: string): Node[] {
  const tokens = parseInlineTokens(raw);
  const nodes: Node[] = [];
  for (const tok of tokens) {
    if (tok.kind === "text") {
      nodes.push(document.createTextNode(tok.text));
    } else {
      const tag = tok.kind === "strong" ? "strong" : tok.kind === "em" ? "em" : tok.kind === "del" ? "del" : "code";
      const el = document.createElement(tag);
      el.textContent = tok.text;
      nodes.push(el);
    }
  }
  return nodes;
}

function buildLineElement(parsed: ParsedLine): HTMLElement {
  const div = document.createElement("div");
  applyLineKind(div, parsed.kind, { checked: parsed.checked, num: parsed.num });
  if (parsed.kind === "hr") {
    div.append(document.createElement("br"));
    return div;
  }
  const nodes = buildInlineNodes(parsed.text);
  if (nodes.length === 0) {
    div.append(document.createElement("br"));
  } else {
    for (const n of nodes) div.append(n);
  }
  return div;
}

function isLineEmpty(line: HTMLElement): boolean {
  for (const child of Array.from(line.childNodes)) {
    if (child.nodeType === 1 && (child as HTMLElement).tagName.toUpperCase() === "BR") continue;
    if (cleanText(child.textContent ?? "").length > 0) return false;
  }
  return true;
}

function pruneEmptyNodes(container: Node) {
  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3) {
      if (cleanText(child.textContent ?? "") === "" && (child as Text).data !== "\u200b") {
        child.remove();
      }
    } else if (child.nodeType === 1) {
      const tag = (child as HTMLElement).tagName.toUpperCase();
      if (tag === "BR") continue;
      if (cleanText(child.textContent ?? "") === "" && !(child.textContent ?? "").includes("\u200b")) {
        child.remove();
      }
    }
  }
}

function ensureLineBreak(line: HTMLElement) {
  const brs = Array.from(line.childNodes).filter(
    (n) => n.nodeType === 1 && (n as HTMLElement).tagName.toUpperCase() === "BR",
  );
  const hasRealContent = Array.from(line.childNodes).some((n) => {
    if (n.nodeType === 1 && (n as HTMLElement).tagName.toUpperCase() === "BR") return false;
    return (n.textContent ?? "").length > 0;
  });
  if (hasRealContent) {
    for (const br of brs) br.remove();
  } else if (brs.length === 0) {
    line.append(document.createElement("br"));
  } else if (brs.length > 1) {
    for (const br of brs.slice(1)) br.remove();
  }
}

export interface ActiveFormats {
  strong: boolean;
  em: boolean;
  code: boolean;
  heading: boolean;
  bullet: boolean;
  check: boolean;
}

export interface NoteEditorHost {
  el: HTMLElement;
  getValue(): string;
  setValue(markdown: string): void;
  focus(atEnd?: boolean): void;
  applyInline(tag: "strong" | "em" | "code"): void;
  toggleBlock(kind: "heading" | "bullet" | "check"): void;
  getActiveFormats(): ActiveFormats;
}

export function createNoteEditor(opts: {
  placeholder: string;
  maxLength: number;
  onSave: () => void;
  onEscape: () => void;
  onChange?: () => void;
  onFormatsChange?: (formats: ActiveFormats) => void;
}): NoteEditorHost {
  const el = document.createElement("div");
  el.className = "tk-input tk-md-editor";
  el.setAttribute("contenteditable", "true");
  el.setAttribute("role", "textbox");
  el.setAttribute("aria-multiline", "true");
  el.setAttribute("spellcheck", "false");
  el.dataset.placeholder = opts.placeholder;

  function updateEmptyAttr() {
    const empty = el.childNodes.length === 0 || (el.childNodes.length === 1 && isLineEmpty(el.firstChild as HTMLElement) && lineKindOf(el.firstChild as HTMLElement) === "p");
    el.dataset.empty = empty ? "true" : "false";
  }

  function ensureAtLeastOneLine(): HTMLElement {
    if (el.childNodes.length === 0) {
      const p = buildLineElement({ kind: "p", text: "" });
      el.append(p);
      return p;
    }
    // Wrap any stray top-level text nodes or <br> into a .md-line div.
    const children = Array.from(el.childNodes);
    for (const child of children) {
      if (child.nodeType === 3 || (child.nodeType === 1 && (child as HTMLElement).tagName.toUpperCase() !== "DIV")) {
        const div = document.createElement("div");
        applyLineKind(div, "p");
        el.insertBefore(div, child);
        div.append(child);
      } else if (child.nodeType === 1) {
        const div = child as HTMLElement;
        if (!div.dataset.mdKind) applyLineKind(div, "p");
      }
    }
    return el.firstChild as HTMLElement;
  }

  function currentLine(node: Node | null): HTMLElement | null {
    let cur = node;
    while (cur && cur !== el) {
      if (cur.parentNode === el && cur.nodeType === 1) return cur as HTMLElement;
      cur = cur.parentNode;
    }
    return null;
  }

  function placeCaret(node: Node, offset: number) {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function placeCaretAtStart(line: HTMLElement) {
    const first = line.firstChild;
    if (first && first.nodeType === 3) {
      placeCaret(first, 0);
    } else {
      placeCaret(line, 0);
    }
  }

  function placeCaretAtEnd(line: HTMLElement) {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    if (isLineEmpty(line)) {
      range.setStart(line, 0);
      range.collapse(true);
    } else {
      range.selectNodeContents(line);
      range.collapse(false);
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function isCaretAtLineStart(line: HTMLElement, range: Range): boolean {
    if (!range.collapsed) return false;
    const pre = document.createRange();
    pre.setStart(line, 0);
    pre.setEnd(range.startContainer, range.startOffset);
    return cleanText(pre.toString()).length === 0;
  }

  function tryBlockTransform(line: HTMLElement): boolean {
    if (lineKindOf(line) !== "p") return false;
    // Only transform plain-text lines (no formatted children yet).
    const hasFormatted = Array.from(line.childNodes).some((n) => n.nodeType === 1 && (n as HTMLElement).tagName.toUpperCase() !== "BR");
    if (hasFormatted) return false;
    const raw = cleanText(line.textContent ?? "");
    const match = matchBlockTrigger(raw);
    if (!match) return false;

    applyLineKind(line, match.kind, { checked: match.checked, num: match.num });
    for (const child of Array.from(line.childNodes)) child.remove();
    if (match.rest) {
      const textNode = document.createTextNode(match.rest);
      line.append(textNode);
      placeCaret(textNode, match.rest.length);
    } else {
      line.append(document.createElement("br"));
      placeCaretAtStart(line);
    }
    return true;
  }

  function tryInlineTransform(): boolean {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    if (range.startContainer.nodeType !== 3) return false;
    const textNode = range.startContainer as Text;
    // Do not nest inside an existing inline style element.
    const parentTag = textNode.parentElement?.tagName.toUpperCase();
    if (parentTag && ["STRONG", "B", "EM", "I", "DEL", "S", "CODE"].includes(parentTag)) return false;

    const full = textNode.data;
    const caret = range.startOffset;
    const before = full.slice(0, caret);
    const match = matchInlineAtCaret(before);
    if (!match) return false;

    const leading = before.slice(0, match.start);
    const trailing = full.slice(caret);
    const parent = textNode.parentNode;
    if (!parent) return false;

    const tag = match.kind === "strong" ? "strong" : match.kind === "em" ? "em" : match.kind === "del" ? "del" : "code";
    const styled = document.createElement(tag);
    styled.textContent = match.inner;

    // Put a clean text node after the styled element so subsequent typing exits the style.
    const afterNode = document.createTextNode(trailing.length > 0 ? trailing : "\u200b");
    if (leading) {
      textNode.data = leading;
      parent.insertBefore(styled, textNode.nextSibling);
      parent.insertBefore(afterNode, styled.nextSibling);
    } else {
      parent.insertBefore(styled, textNode);
      parent.insertBefore(afterNode, styled.nextSibling);
      textNode.remove();
    }
    placeCaret(afterNode, trailing.length > 0 ? 0 : 1);
    return true;
  }

  function matchesInlineTag(elNode: HTMLElement, tag: "strong" | "em" | "code"): boolean {
    const name = elNode.tagName.toUpperCase();
    if (tag === "strong") return name === "STRONG" || name === "B";
    if (tag === "em") return name === "EM" || name === "I";
    return name === "CODE";
  }

  function findInlineAncestor(node: Node | null, tag: "strong" | "em" | "code", stopAt: HTMLElement): HTMLElement | null {
    let cur: Node | null = node;
    while (cur && cur !== stopAt && cur !== el) {
      if (cur.nodeType === 1 && matchesInlineTag(cur as HTMLElement, tag)) {
        return cur as HTMLElement;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  function wrapSelection(tag: "strong" | "em" | "code") {
    el.focus();
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const line = currentLine(range.startContainer);
    if (!line || line !== currentLine(range.endContainer)) return;

    const startAnc = findInlineAncestor(range.startContainer, tag, line);
    const endAnc = findInlineAncestor(range.endContainer, tag, line);

    if (range.collapsed) {
      if (startAnc) {
        const parent = startAnc.parentNode;
        if (!parent) return;
        const fullText = cleanText(startAnc.textContent ?? "");
        // Empty styled span: remove it and return caret to plain text.
        if (!fullText) {
          const plain = document.createTextNode("\u200b");
          parent.insertBefore(plain, startAnc);
          startAnc.remove();
          placeCaret(plain, 1);
          updateEmptyAttr();
          opts.onChange?.();
          return;
        }
        // Compute text before and after caret inside this styled element.
        const beforeRange = document.createRange();
        beforeRange.setStart(startAnc, 0);
        beforeRange.setEnd(range.startContainer, range.startOffset);
        const beforeText = cleanText(beforeRange.toString());
        const afterRange = document.createRange();
        afterRange.setStart(range.startContainer, range.startOffset);
        afterRange.setEnd(startAnc, startAnc.childNodes.length);
        const afterText = cleanText(afterRange.toString());

        const plain = document.createTextNode("\u200b");
        if (!afterText) {
          // Caret at end: exit styled element into a fresh plain text node right after it.
          parent.insertBefore(plain, startAnc.nextSibling);
          placeCaret(plain, 1);
        } else if (!beforeText) {
          // Caret at start: exit before styled element.
          parent.insertBefore(plain, startAnc);
          placeCaret(plain, 1);
        } else {
          // Caret in the middle: split styled element so typing continues plain.
          startAnc.textContent = beforeText;
          const tail = document.createElement(tag);
          tail.textContent = afterText;
          parent.insertBefore(plain, startAnc.nextSibling);
          parent.insertBefore(tail, plain.nextSibling);
          placeCaret(plain, 1);
        }
        updateEmptyAttr();
        opts.onChange?.();
        return;
      }

      // Not inside this style: start a new styled span so typing continues in that style.
      const styled = document.createElement(tag);
      const inner = document.createTextNode("\u200b");
      styled.append(inner);
      const after = document.createTextNode("\u200b");
      range.insertNode(after);
      range.insertNode(styled);
      placeCaret(inner, 1);
      updateEmptyAttr();
      opts.onChange?.();
      return;
    }

    const selected = cleanText(range.toString());
    if (!selected) return;

    // If selection is already inside the same styled ancestor, toggle it OFF (unwrap).
    if (startAnc && startAnc === endAnc) {
      const parent = startAnc.parentNode;
      if (!parent) return;
      const beforeRange = document.createRange();
      beforeRange.setStart(startAnc, 0);
      beforeRange.setEnd(range.startContainer, range.startOffset);
      const beforeText = cleanText(beforeRange.toString());

      const afterRange = document.createRange();
      afterRange.setStart(range.endContainer, range.endOffset);
      afterRange.setEnd(startAnc, startAnc.childNodes.length);
      const afterText = cleanText(afterRange.toString());

      const plain = document.createTextNode(selected);
      const frag = document.createDocumentFragment();
      if (beforeText) {
        const head = document.createElement(tag);
        head.textContent = beforeText;
        frag.append(head);
      }
      frag.append(plain);
      if (afterText) {
        const tail = document.createElement(tag);
        tail.textContent = afterText;
        frag.append(tail);
      }
      parent.replaceChild(frag, startAnc);
      placeCaret(plain, selected.length);
      updateEmptyAttr();
      opts.onChange?.();
      return;
    }

    range.deleteContents();
    const styled = document.createElement(tag);
    styled.textContent = selected;
    const after = document.createTextNode("\u200b");
    range.insertNode(after);
    range.insertNode(styled);
    placeCaret(after, 1);
    updateEmptyAttr();
    opts.onChange?.();
  }

  function getActiveFormats(): ActiveFormats {
    const sel = window.getSelection();
    const node = sel && sel.rangeCount && el.contains(sel.anchorNode) ? sel.anchorNode : null;
    const line = currentLine(node);
    const kind = line ? lineKindOf(line) : "p";
    return {
      strong: !!(line && findInlineAncestor(node, "strong", line)),
      em: !!(line && findInlineAncestor(node, "em", line)),
      code: !!(line && findInlineAncestor(node, "code", line)),
      heading: kind === "h1" || kind === "h2" || kind === "h3",
      bullet: kind === "bullet",
      check: kind === "check",
    };
  }

  function notifyFormats() {
    opts.onFormatsChange?.(getActiveFormats());
  }

  function toggleBlock(kind: "heading" | "bullet" | "check") {
    el.focus();
    ensureAtLeastOneLine();
    const sel = window.getSelection();
    const line = currentLine(sel?.anchorNode ?? null) ?? (el.lastChild as HTMLElement | null);
    if (!line) return;
    const cur = lineKindOf(line);
    let next: LineKind;
    if (kind === "heading") {
      next = cur === "p" ? "h1" : cur === "h1" ? "h2" : cur === "h2" ? "h3" : "p";
    } else if (kind === "bullet") {
      next = cur === "bullet" ? "p" : "bullet";
    } else {
      next = cur === "check" ? "p" : "check";
    }
    applyLineKind(line, next, { checked: false });
    ensureLineBreak(line);
    placeCaretAtEnd(line);
    updateEmptyAttr();
    notifyFormats();
    opts.onChange?.();
  }

  // Toggle checklist items when clicking the checkbox gutter on the left of a .md-check line.
  el.addEventListener("mousedown", (e) => {
    const line = currentLine(e.target as Node | null);
    if (!line || lineKindOf(line) !== "check") return;
    const rect = line.getBoundingClientRect();
    const gutter = Math.max(20, parseFloat(getComputedStyle(line).paddingLeft) || 20);
    if (e.clientX - rect.left > gutter) return;
    e.preventDefault();
    const next = line.dataset.mdChecked !== "true";
    line.dataset.mdChecked = String(next);
    opts.onChange?.();
  });

  document.addEventListener?.("selectionchange", () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && el.contains(sel.anchorNode)) {
      notifyFormats();
    }
  });

  el.addEventListener("input", () => {
    ensureAtLeastOneLine();
    const sel = window.getSelection();
    const line = currentLine(sel?.anchorNode ?? null);
    if (line) {
      if (!tryBlockTransform(line)) {
        tryInlineTransform();
      }
      ensureLineBreak(line);
    }
    updateEmptyAttr();
    notifyFormats();
    opts.onChange?.();
  });

  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      opts.onEscape();
      return;
    }
    if (e.key === "Enter" && e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      opts.onSave();
      return;
    }
    if (e.ctrlKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b") { e.preventDefault(); wrapSelection("strong"); notifyFormats(); e.stopPropagation(); return; }
      if (k === "i") { e.preventDefault(); wrapSelection("em"); notifyFormats(); e.stopPropagation(); return; }
      if (k === "e") { e.preventDefault(); wrapSelection("code"); notifyFormats(); e.stopPropagation(); return; }
    }

    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) {
      e.stopPropagation();
      return;
    }
    const range = sel.getRangeAt(0);
    const line = currentLine(range.startContainer);

    if (e.key === "Enter" && !e.shiftKey && line) {
      const kind = lineKindOf(line);
      // Typing "---" then Enter turns the line into a divider and starts a fresh paragraph.
      if (kind === "p" && cleanText(line.textContent ?? "").trim() === "---") {
        e.preventDefault();
        applyLineKind(line, "hr");
        for (const c of Array.from(line.childNodes)) c.remove();
        line.append(document.createElement("br"));
        const next = buildLineElement({ kind: "p", text: "" });
        line.after(next);
        placeCaretAtStart(next);
        updateEmptyAttr();
        opts.onChange?.();
        e.stopPropagation();
        return;
      }
      // Pressing Enter on an empty list/quote item exits the list into a plain paragraph.
      if ((kind === "bullet" || kind === "ordered" || kind === "check" || kind === "quote") && isLineEmpty(line)) {
        e.preventDefault();
        applyLineKind(line, "p");
        ensureLineBreak(line);
        placeCaretAtStart(line);
        updateEmptyAttr();
        notifyFormats();
        opts.onChange?.();
        e.stopPropagation();
        return;
      }
      // Split current line cleanly into the next line.
      e.preventDefault();
      if (!range.collapsed) range.deleteContents();
      const tailRange = document.createRange();
      tailRange.setStart(range.endContainer, range.endOffset);
      tailRange.setEnd(line, line.childNodes.length);
      const frag = tailRange.extractContents();
      pruneEmptyNodes(line);
      ensureLineBreak(line);

      const nextKind: LineKind =
        kind === "bullet" ? "bullet"
        : kind === "check" ? "check"
        : kind === "ordered" ? "ordered"
        : kind === "quote" ? "quote"
        : "p";
      const nextNum = kind === "ordered" ? `${(parseInt(line.dataset.mdNum || "1", 10) || 1) + 1}.` : undefined;
      const nextLine = document.createElement("div");
      applyLineKind(nextLine, nextKind, { checked: false, num: nextNum });
      // Drop stray BRs and empty wrapper nodes from extracted tail so the new line never double-breaks.
      for (const child of Array.from(frag.childNodes)) {
        if (child.nodeType === 1 && (child as HTMLElement).tagName.toUpperCase() === "BR") {
          child.remove();
        } else if (cleanText(child.textContent ?? "") === "") {
          child.remove();
        }
      }
      nextLine.append(frag);
      ensureLineBreak(nextLine);
      line.after(nextLine);
      placeCaretAtStart(nextLine);
      updateEmptyAttr();
      notifyFormats();
      opts.onChange?.();
      e.stopPropagation();
      return;
    }

    if (e.key === "Backspace" && line && isCaretAtLineStart(line, range)) {
      const kind = lineKindOf(line);
      if (kind !== "p") {
        e.preventDefault();
        applyLineKind(line, "p");
        ensureLineBreak(line);
        placeCaretAtStart(line);
        updateEmptyAttr();
        notifyFormats();
        opts.onChange?.();
        e.stopPropagation();
        return;
      }
    }

    e.stopPropagation();
  });

  el.addEventListener("paste", (e) => {
    e.preventDefault();
    const raw = e.clipboardData?.getData("text/plain") ?? "";
    if (!raw) return;
    const currentLen = serializeEditorRoot(el).length;
    const allowed = raw.slice(0, Math.max(0, opts.maxLength - currentLen));
    if (!allowed) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const lines = parseMarkdownLines(allowed);
    if (lines.length === 1 && lines[0].kind === "p") {
      const nodes = buildInlineNodes(lines[0].text);
      let last: Node | null = null;
      for (const n of nodes) {
        range.insertNode(n);
        range.setStartAfter(n);
        range.collapse(true);
        last = n;
      }
      if (last) {
        const after = document.createTextNode("");
        range.insertNode(after);
        placeCaret(after, 0);
      }
    } else {
      const host = currentLine(range.startContainer) ?? ensureAtLeastOneLine();
      let anchor = host;
      for (let i = 0; i < lines.length; i++) {
        const built = buildLineElement(lines[i]);
        if (i === 0 && isLineEmpty(host) && lineKindOf(host) === "p") {
          host.replaceWith(built);
          anchor = built;
        } else {
          anchor.after(built);
          anchor = built;
        }
      }
      placeCaretAtStart(anchor);
    }
    updateEmptyAttr();
    opts.onChange?.();
  });

  function setValue(markdown: string) {
    while (el.firstChild) el.firstChild.remove();
    const lines = parseMarkdownLines(markdown);
    for (const line of lines) el.append(buildLineElement(line));
    updateEmptyAttr();
  }

  function getValue(): string {
    return serializeEditorRoot(el).slice(0, opts.maxLength);
  }

  function focus(atEnd = true) {
    el.focus();
    const last = el.lastChild as HTMLElement | null;
    if (!last) return;
    if (!atEnd) {
      placeCaretAtStart(el.firstChild as HTMLElement);
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  setValue("");
  return {
    el,
    getValue,
    setValue,
    focus,
    applyInline: (tag) => { wrapSelection(tag); notifyFormats(); },
    toggleBlock,
    getActiveFormats,
  };
}
