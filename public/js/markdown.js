/**
 * Hydra Streaming-Safe, XSS-Hardened GFM Markdown Renderer + Incremental 60fps Block Patcher.
 *
 * Features:
 * - Pre-heals unclosed ``` / ```` fenced code blocks during live SSE token streaming
 * - Supports GFM tables, blockquotes, ordered & unordered lists, headings h1-h6, hr, inline code, links
 * - Uses semantic theme-adaptive CSS classes (zero hardcoded dark-mode inline colors)
 * - Incremental top-level block patching freezes completed blocks in DOM during streaming
 *   so text selection, copy buttons, and code horizontal scrollbars never flicker or reset!
 */

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Closes any trailing unclosed ``` or ```` code fence during live streaming
 * so partial code blocks render immediately inside a styled <pre><code> container.
 */
export function healUnclosedCodeFence(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  let activeFenceMarker = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!activeFenceMarker) {
      const openMatch = trimmed.match(/^(`{3,4})([^\s`]*)\s*$/);
      if (openMatch) {
        activeFenceMarker = openMatch[1];
      }
    } else if (
      trimmed.startsWith(activeFenceMarker) &&
      trimmed.slice(activeFenceMarker.length).trim() === ""
    ) {
      activeFenceMarker = null;
    }
  }

  if (activeFenceMarker) {
    return `${rawText}\n${activeFenceMarker}`;
  }
  return String(rawText || "");
}

function beautifyLatexMath(rawMath = "", isDisplay = false) {
  let m = escapeHtml(rawMath.trim());
  m = m
    .replace(/\\begin\{(aligned|align\*?|array|matrix|pmatrix|bmatrix|cases)\}(?:\{[^}]*\})?/g, "")
    .replace(/\\end\{(aligned|align\*?|array|matrix|pmatrix|bmatrix|cases)\}/g, "")
    .replace(/\\(?:text|mathrm|mathbf|mathit)\{([^{}]*)\}/g, "$1")
    .replace(/\\boxed\{([^{}]+)\}/g, '<strong class="md-math-boxed">$1</strong>')
    .replace(/\\sqrt\{([^{}]+)\}/g, "√($1)")
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1) / ($2)")
    .replace(/\{,\}/g, ",")
    .replace(/\\,/g, " ")
    .replace(/\\;/g, " ")
    .replace(/\\quad/g, "  ")
    .replace(/\\times\b/g, "×")
    .replace(/\\cdot\b/g, "·")
    .replace(/\\div\b/g, "÷")
    .replace(/\\pm\b/g, "±")
    .replace(/\\approx\b/g, "≈")
    .replace(/\\neq\b/g, "≠")
    .replace(/\\(?:leq|le)\b/g, "≤")
    .replace(/\\(?:geq|ge)\b/g, "≥")
    .replace(/\\(?:rightarrow|to)\b/g, "→")
    .replace(/\\Rightarrow\b/g, "⇒")
    .replace(/\\infty\b/g, "∞")
    .replace(/\\left([([\]{}|.])/g, "$1")
    .replace(/\\right([([\]{}|.])/g, "$1")
    .replace(/&amp;/g, "")
    .replace(/\^\{([^{}]+)\}/g, "<sup>$1</sup>")
    .replace(/\^([0-9a-zA-Z])/g, "<sup>$1</sup>")
    .replace(/_\{([^{}]+)\}/g, "<sub>$1</sub>")
    .replace(/_([0-9a-zA-Z])/g, "<sub>$1</sub>");

  if (isDisplay) {
    m = m
      .replace(/\\\\\s*/g, "<br/>")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join("<br/>");
    return `<div class="md-math-block">${m}</div>`;
  }
  return `<span class="md-math-inline">${m}</span>`;
}

function renderInlineMarkdown(escapedLine) {
  const inlineTokens = [];
  let s = escapedLine.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineTokens.length;
    inlineTokens.push(`<code class="md-inline-code">${code}</code>`);
    return `\u0000INLTOK_${idx}\u0000`;
  });

  // Inline LaTeX math \( ... \)
  s = s.replace(/\\\((.+?)\\\)/g, (_, expr) => {
    const idx = inlineTokens.length;
    const decoded = expr
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    inlineTokens.push(beautifyLatexMath(decoded, false));
    return `\u0000INLTOK_${idx}\u0000`;
  });

  // Safe HTTP/HTTPS links
  s = s.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)<]+)\)/g,
    '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // Bold, italic, strikethrough
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");

  s = s.replace(/\u0000INLTOK_(\d+)\u0000/g, (_, idx) => inlineTokens[Number(idx)] || "");
  return s;
}

function parseTableBlock(lines) {
  if (lines.length < 2) return null;
  const sepLine = lines[1].trim();
  if (!/^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(sepLine)) {
    return null;
  }

  const splitCells = (row) =>
    row
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  const headers = splitCells(lines[0]);
  const aligns = splitCells(lines[1]).map((col) => {
    if (col.startsWith(":") && col.endsWith(":")) return "center";
    if (col.endsWith(":")) return "right";
    return "left";
  });

  const headHtml = headers
    .map(
      (h, i) =>
        `<th style="text-align:${aligns[i] || "left"}">${renderInlineMarkdown(escapeHtml(h))}</th>`
    )
    .join("");

  const bodyRows = lines
    .slice(2)
    .filter((l) => l.trim().includes("|"))
    .map((rLine) => {
      const cells = splitCells(rLine);
      const tds = headers
        .map(
          (_, i) =>
            `<td style="text-align:${aligns[i] || "left"}">${renderInlineMarkdown(escapeHtml(cells[i] ?? ""))}</td>`
        )
        .join("");
      return `<tr>${tds}</tr>`;
    })
    .join("");

  return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headHtml}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
}

/**
 * Splits healed Markdown source into deterministic top-level logical chunks
 * so completed blocks stay untouched in the DOM while streaming!
 */
export function splitMarkdownBlocks(rawText) {
  const healed = healUnclosedCodeFence(rawText);
  const lines = healed.split(/\r?\n/);
  const blocks = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trimStart();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code block (``` or ````)
    const fenceMatch = trimmed.match(/^(`{3,4})([^\s`]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || "text";
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const lTrim = lines[i].trimStart();
        if (lTrim.startsWith(fence) && lTrim.slice(fence.length).trim() === "") {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: "code", lang, raw: codeLines.join("\n") });
      continue;
    }

    // 2. Display LaTeX Math Block \[ ... \] or $$ ... $$
    if (trimmed.startsWith("\\[") || trimmed.startsWith("$$")) {
      const closeToken = trimmed.startsWith("\\[") ? "\\]" : "$$";
      const openToken = trimmed.startsWith("\\[") ? "\\[" : "$$";
      const mathLines = [];
      let firstRest = trimmed.slice(openToken.length);
      if (firstRest.includes(closeToken)) {
        const endIdx = firstRest.indexOf(closeToken);
        blocks.push({ type: "math", raw: firstRest.slice(0, endIdx) });
        i++;
        continue;
      }
      if (firstRest.trim()) mathLines.push(firstRest);
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        const cIdx = cur.indexOf(closeToken);
        if (cIdx !== -1) {
          if (cur.slice(0, cIdx).trim()) mathLines.push(cur.slice(0, cIdx));
          i++;
          break;
        }
        mathLines.push(cur);
        i++;
      }
      blocks.push({ type: "math", raw: mathLines.join("\n") });
      continue;
    }

    // 3. Heading h1-h6
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ type: "heading", level: hMatch[1].length, raw: hMatch[2] });
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push({ type: "hr", raw: "---" });
      i++;
      continue;
    }

    // 4. GFM Table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(lines[i + 1].trim())
    ) {
      const tableLines = [lines[i], lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        tableLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: "table", lines: tableLines, raw: tableLines.join("\n") });
      continue;
    }

    // 5. Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].trimStart().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines, raw: quoteLines.join("\n") });
      continue;
    }

    // 6. Unordered or Ordered List
    const isUl = /^(?:[-*+])\s+/.test(trimmed);
    const isOl = /^\d+\.\s+/.test(trimmed);
    if (isUl || isOl) {
      const listType = isOl ? "ol" : "ul";
      const itemRegex = isOl ? /^\d+\.\s+(.+)$/ : /^(?:[-*+])\s+(.+)$/;
      const items = [];
      while (i < lines.length) {
        const t = lines[i].trimStart();
        const m = t.match(itemRegex);
        if (m) {
          items.push(m[1]);
          i++;
        } else if (t && items.length > 0 && /^\s{2,}\S/.test(lines[i])) {
          items[items.length - 1] += `\n${t}`;
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: listType, items, raw: items.join("\n") });
      continue;
    }

    // 7. Standard Paragraph
    const paraLines = [];
    while (i < lines.length) {
      const t = lines[i].trimStart();
      if (
        !t ||
        /^(`{3,4})/.test(t) ||
        t.startsWith("\\[") ||
        t.startsWith("$$") ||
        /^#{1,6}\s+/.test(t) ||
        /^(?:---|\*\*\*|___)\s*$/.test(t) ||
        t.startsWith(">") ||
        /^(?:[-*+])\s+/.test(t) ||
        /^\d+\.\s+/.test(t)
      ) {
        break;
      }
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "p", lines: paraLines, raw: paraLines.join("\n") });
    } else {
      i++;
    }
  }

  return blocks;
}

export function renderSingleBlockHtml(block) {
  if (block.type === "code") {
    const cleanLang = escapeHtml(block.lang || "text");
    const escapedCode = escapeHtml(block.raw);
    return `<div class="code-block-wrap"><div class="code-block-bar"><span class="code-lang-tag">${cleanLang}</span><button type="button" class="code-copy-btn" data-copy-code="1">Copy</button></div><pre class="md-code-block"><code>${escapedCode}</code></pre></div>`;
  }
  if (block.type === "math") {
    return beautifyLatexMath(block.raw, true);
  }
  if (block.type === "heading") {
    const lvl = Math.max(1, Math.min(6, block.level));
    return `<h${lvl} class="md-h${lvl}">${renderInlineMarkdown(escapeHtml(block.raw))}</h${lvl}>`;
  }
  if (block.type === "hr") {
    return `<hr class="md-hr" />`;
  }
  if (block.type === "table") {
    return parseTableBlock(block.lines) || `<p>${renderInlineMarkdown(escapeHtml(block.raw))}</p>`;
  }
  if (block.type === "blockquote") {
    const inner = block.lines
      .map((l) => renderInlineMarkdown(escapeHtml(l)))
      .join("<br/>");
    return `<blockquote class="md-quote">${inner}</blockquote>`;
  }
  if (block.type === "ul" || block.type === "ol") {
    const tag = block.type;
    const lis = block.items
      .map((it) => `<li>${renderInlineMarkdown(escapeHtml(it)).replace(/\n/g, "<br/>")}</li>`)
      .join("");
    return `<${tag} class="md-list">${lis}</${tag}>`;
  }
  const pBody = (block.lines || [block.raw])
    .map((l) => renderInlineMarkdown(escapeHtml(l)))
    .join("<br/>");
  return `<p class="md-p">${pBody}</p>`;
}

export function renderMarkdown(rawText) {
  if (!rawText) return "";
  const blocks = splitMarkdownBlocks(rawText);
  return blocks.map((b) => `<div class="md-block">${renderSingleBlockHtml(b)}</div>`).join("");
}

/**
 * Incremental DOM patcher for 60fps streaming:
 * Only touches changed/trailing top-level `.md-block` nodes so completed paragraphs
 * and code blocks remain completely untouched in the DOM!
 */
export function patchStreamingMarkdown(containerEl, rawText) {
  if (!containerEl) return;
  if (!rawText) {
    containerEl.innerHTML = "";
    return;
  }

  const blocks = splitMarkdownBlocks(rawText);
  const existingChildren = Array.from(containerEl.children);

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const sig = `${b.type}:${b.lang || ""}:${b.raw.length}:${b.raw.slice(0, 32)}:${b.raw.slice(-32)}`;
    const html = renderSingleBlockHtml(b);

    if (i < existingChildren.length) {
      const child = existingChildren[i];
      if (child.dataset.mdSig !== sig) {
        child.dataset.mdSig = sig;
        child.innerHTML = html;
      }
    } else {
      const wrapper = document.createElement("div");
      wrapper.className = "md-block";
      wrapper.dataset.mdSig = sig;
      wrapper.innerHTML = html;
      containerEl.appendChild(wrapper);
    }
  }

  while (containerEl.children.length > blocks.length) {
    containerEl.lastElementChild.remove();
  }
}
