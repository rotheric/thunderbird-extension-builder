/**
 * Plain text from an HTML body, for HTML-only mail (the Thunderbird API has no `getPlainText`).
 *
 * Two implementations behind one function, both feeding the same line builder so they agree on layout:
 * - `DOMParser` (`parseFromString(html, "text/html")`) when the realm has it. The MV3 background is an auto-generated
 *   HTML background page (`background.scripts`), so it does. A document parsed this way is inert: scripts do not run
 *   and no subresource (`<img>`, `<link>`, ...) is fetched.
 * - A small tokenizer otherwise (tests, workers). It honours quoted attributes, comments, bogus comments, raw-text
 *   `script`/`style` and a lone `<` that is not a tag.
 * Script, style, head, template and title content is never part of the text; block boundaries become line breaks, and the
 * cells of a table row are separated (`CELL_SEPARATOR`), so "Name | Value" never runs together as "NameValue".
 *
 * The text is the embedding input of an HTML-only message, so changing this layout changes its content hash: such messages are
 * embedded once more by the next indexing run when table cell separators change. See docs/architecture.md#indexing-components.
 */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", euro: "€", middot: "·", bull: "•",
};

/** Elements whose content is not text of the message. */
const SKIPPED = new Set(["script", "style", "head", "template", "title", "noscript"]);
const BLOCKS = new Set(["address", "article", "aside", "blockquote", "caption", "center", "dd", "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "legend", "li", "main", "menu", "nav", "ol", "p", "pre", "search", "section", "summary", "table", "tr", "ul"]);
/** Table cells: each one after the first non-empty cell of its row is preceded by `CELL_SEPARATOR`; a row (`tr`) is a line. */
const CELLS = new Set(["td", "th"]);
export const CELL_SEPARATOR = " | ";

/**
 * Collects text and line breaks, then tidies whitespace: outside `<pre>` runs of whitespace collapse to one space and a
 * line loses its edge spaces; preformatted text is kept as is. Three or more line breaks in a row become two.
 */
class TextBuilder {
  #lines: Array<Array<{ s: string; pre: boolean }>> = [[]];
  /** A cell began after text on this line: the separator goes before the next visible text of the line (an empty cell adds none). */
  #separate = false;
  text(s: string, pre: boolean): void {
    if (this.#separate && s.trim() !== "") {
      this.#separate = false;
      this.text(CELL_SEPARATOR, false);
    }
    const line = this.#lines[this.#lines.length - 1]!;
    if (!pre) {
      s = s.replace(/[ \t\r\n\f\u00a0]+/g, " ");
      const last = line[line.length - 1];
      if (last !== undefined && !last.pre && last.s.endsWith(" ") && s.startsWith(" ")) s = s.slice(1);
    }
    if (s !== "") line.push({ s, pre });
  }
  newline(): void {
    this.#separate = false;
    this.#lines.push([]);
  }
  /** A table cell starts: when the line already has visible text, the next visible text is separated from it. */
  cell(): void {
    if (this.#lines[this.#lines.length - 1]!.some((part) => part.s.trim() !== "")) this.#separate = true;
  }
  finish(): string {
    const lines = this.#lines.map((items) => {
      const parts = items.map((part) => ({ ...part }));
      while (parts.length > 0 && !parts[0]!.pre && /^ *$/.test(parts[0]!.s)) parts.shift();
      while (parts.length > 0 && !parts[parts.length - 1]!.pre && /^ *$/.test(parts[parts.length - 1]!.s)) parts.pop();
      if (parts.length > 0 && !parts[0]!.pre) parts[0]!.s = parts[0]!.s.replace(/^ +/, "");
      if (parts.length > 0 && !parts[parts.length - 1]!.pre) parts[parts.length - 1]!.s = parts[parts.length - 1]!.s.replace(/ +$/, "");
      return parts.map((part) => part.s).join("");
    });
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
}

const decodeEntities = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1]!.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });

/** The parts of `DOMParser` and `Node` this module uses; structural so tests can supply a tree. */
export interface DomNodeLike {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<DomNodeLike>;
}
interface DomParserLike {
  parseFromString(source: string, type: "text/html"): { readonly body: DomNodeLike | null };
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function walk(node: DomNodeLike, out: TextBuilder, pre: boolean): void {
  if (node.nodeType === TEXT_NODE) return out.text(node.textContent ?? "", pre);
  if (node.nodeType !== ELEMENT_NODE) return; // comments, processing instructions
  const name = node.nodeName.toLowerCase();
  if (SKIPPED.has(name)) return;
  if (name === "br") return out.newline();
  if (CELLS.has(name)) out.cell();
  const block = BLOCKS.has(name);
  if (block) out.newline();
  for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]!, out, pre || name === "pre");
  if (block) out.newline();
}

/** The DOM path: parse with `parser` and walk the body. */
export function htmlToTextWithDom(html: string, parser: DomParserLike): string {
  const body = parser.parseFromString(html, "text/html").body;
  const out = new TextBuilder();
  if (body !== null) walk(body, out, false);
  return out.finish();
}

const isAlpha = (c: string | undefined): boolean => c !== undefined && /[a-z]/i.test(c);

/** The tokenizer path, for realms without `DOMParser`. */
export function htmlToTextTokenized(html: string): string {
  const out = new TextBuilder();
  const n = html.length;
  let position = 0;
  let pre = 0;
  let text = "";
  const noCloseFrom = new Map<string, number>(); // tag name -> earliest position from which no close tag exists
  const flush = (): void => {
    if (text !== "") out.text(decodeEntities(text), pre > 0);
    text = "";
  };
  while (position < n) {
    const lt = html.indexOf("<", position);
    if (lt === -1) {
      text += html.slice(position);
      break;
    }
    text += html.slice(position, lt);
    const next = html[lt + 1];
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      position = end === -1 ? n : end + 3;
      continue;
    }
    if (next === "!" || next === "?" || (next === "/" && !isAlpha(html[lt + 2]) && html[lt + 2] !== undefined && html[lt + 2] !== ">")) {
      const end = html.indexOf(">", lt + 2); // doctype, CDATA-ish and other bogus comments end at the first `>`
      position = end === -1 ? n : end + 1;
      continue;
    }
    if (!isAlpha(next) && !(next === "/" && isAlpha(html[lt + 2]))) {
      text += "<"; // `2 < 3`: not a tag
      position = lt + 1;
      continue;
    }
    // A tag: read the name, then skip attributes honouring quotes until the closing `>`.
    const closing = next === "/";
    let j = lt + (closing ? 2 : 1);
    const nameStart = j;
    while (j < n && !/[\s/>]/.test(html[j]!)) j++;
    const name = html.slice(nameStart, j).toLowerCase();
    let quote: string | undefined;
    for (; j < n; j++) {
      const c = html[j]!;
      if (quote !== undefined) {
        if (c === quote) quote = undefined;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    if (j >= n) {
      position = n; // EOF inside a tag: the tag is dropped
      break;
    }
    position = j + 1;
    flush();
    if (closing) {
      if (name === "pre") pre = Math.max(0, pre - 1);
      if (BLOCKS.has(name)) out.newline();
      continue;
    }
    if (name === "br") {
      out.newline();
      continue;
    }
    if (SKIPPED.has(name)) {
      // Once a name is known to have no close tag from some position on, later tags of that name skip the scan;
      // otherwise N unclosed tags would rescan to the end N times.
      const unclosed = noCloseFrom.get(name);
      let end = -1;
      if (unclosed === undefined || position < unclosed) {
        const closeTag = new RegExp(`</${name}`, "gi");
        closeTag.lastIndex = position;
        end = closeTag.exec(html)?.index ?? -1;
        if (end === -1) noCloseFrom.set(name, position);
      }
      if (end === -1) {
        if (name === "head" || name === "template" || name === "noscript") continue; // unclosed container: keep reading its siblings
        break; // unclosed script/style/title is raw text to the end of input, as in HTML
      }
      const close = html.indexOf(">", end);
      position = close === -1 ? n : close + 1;
      continue;
    }
    if (CELLS.has(name)) out.cell();
    if (BLOCKS.has(name)) out.newline();
    if (name === "pre") pre++;
  }
  flush();
  return out.finish();
}

export function htmlToText(html: string): string {
  return typeof DOMParser === "undefined" ? htmlToTextTokenized(html) : htmlToTextWithDom(html, new DOMParser());
}
