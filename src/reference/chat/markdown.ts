import { Lexer, type MarkedToken, type Token, type Tokens } from "marked";
import { h } from "../../presentation/dom";

function webLink(href: string): string | undefined {
  try {
    const url = new URL(href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // Relative or malformed targets stay visible as text.
  }
  return undefined;
}

/** Only use the built-in lexer. Every element and attribute is chosen here, never by raw HTML. */
export function renderReply(body: HTMLElement, source: string): void {
  const doc = body.ownerDocument;
  function children(tokens: Token[]): DocumentFragment {
    const fragment = doc.createDocumentFragment();
    for (const token of tokens) fragment.append(render(token as MarkedToken));
    return fragment;
  }

  function row(cells: Tokens.TableCell[]): HTMLTableRowElement {
    const tr = h(doc, "tr");
    for (const cell of cells) {
      const td = h(doc, cell.header ? "th" : "td", {}, children(cell.tokens));
      if (cell.align) td.style.textAlign = cell.align;
      tr.append(td);
    }
    return tr;
  }

  function render(token: MarkedToken): Node | string {
    switch (token.type) {
      case "space": case "def": return "";
      case "text": return token.tokens ? children(token.tokens) : token.text;
      case "escape": return token.text;
      case "paragraph": return h(doc, "p", {}, children(token.tokens));
      case "heading": {
        const tag = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[token.depth - 1] ?? "h6";
        return h(doc, tag, {}, children(token.tokens));
      }
      case "blockquote": case "strong": case "em": case "del":
        return h(doc, token.type, {}, children(token.tokens));
      case "br": case "hr": return h(doc, token.type);
      case "codespan": return h(doc, "code", { text: token.text });
      case "code": return h(doc, "pre", {}, h(doc, "code", { text: token.text }));
      case "list": {
        const list = h(doc, token.ordered ? "ol" : "ul");
        if (token.ordered) list.setAttribute("start", String(token.start));
        for (const item of token.items) list.append(h(doc, "li", {}, children(item.tokens)));
        return list;
      }
      case "checkbox": return token.checked ? "☑ " : "☐ ";
      case "table": {
        const rows = h(doc, "tbody");
        for (const cells of token.rows) rows.append(row(cells));
        return h(doc, "div", { class: "chat-table" }, h(doc, "table", {}, h(doc, "thead", {}, row(token.header)), rows));
      }
      case "link": {
        const href = webLink(token.href);
        if (!href) return token.raw;
        return h(doc, "a", { attrs: { href, title: href, target: "_blank", rel: "noopener noreferrer" } }, children(token.tokens));
      }
      case "image": return token.text || "Image";
      default: return token.raw;
    }
  }

  try {
    body.replaceChildren(children(Lexer.lex(source)));
    body.classList.add("chat-markdown");
  } catch {
    // A malformed or excessively nested reply must not interrupt the turn.
    body.textContent = source;
    body.classList.remove("chat-markdown");
  }
}
