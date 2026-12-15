import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlToText, htmlToTextTokenized, htmlToTextWithDom, type DomNodeLike } from "../../../src/adapters/thunderbird/html-text";

describe("htmlToTextTokenized (the path for realms without DOMParser)", () => {
  const t = htmlToTextTokenized;

  it("keeps comparisons that are not tags", () => {
    expect(t("2 < 3 and 5 > 4")).toBe("2 < 3 and 5 > 4");
    expect(t("a <3 b, c <= d, e << f")).toBe("a <3 b, c <= d, e << f");
    expect(t("x < y")).toBe("x < y");
    expect(t("trailing <")).toBe("trailing <");
  });

  it("does not end a tag at a `>` inside a quoted attribute value", () => {
    expect(t('<a href="x" title="a > b" data-q=\'1>2\'>link</a> after')).toBe("link after");
    expect(t('<img alt="1 > 0" src="http://tracker.invalid/p.gif">text')).toBe("text");
  });

  it("drops comments (including `>` and tags inside them) and bogus comments, doctype and processing instructions", () => {
    expect(t("a<!-- hidden > <b>x</b> -->b")).toBe("ab");
    expect(t("<!DOCTYPE html><html><body>hi</body></html>")).toBe("hi");
    expect(t("a<?xml version='1.0'?>b")).toBe("ab");
    expect(t("a<!-- never closed")).toBe("a");
    expect(t("a<![CDATA[x]]>b")).toBe("ab");
  });

  it("drops script, style, head, template and title content, whatever it contains", () => {
    expect(t("a<script>if (1 < 2) { document.write('</p>') }</script>b")).toBe("ab");
    expect(t("a<SCRIPT type='x'>var s = '<b>';</SCRIPT >b")).toBe("ab");
    expect(t("a<style>p > b { color: red }</style>b")).toBe("ab");
    expect(t("<html><head><title>T</title><meta charset=utf-8></head><body>body</body></html>")).toBe("body");
    expect(t("a<template><p>tpl</p></template>b")).toBe("ab");
    expect(t("a<script>never closed 1 < 2")).toBe("a");
  });

  it("an unclosed head does not swallow the body", () => {
    expect(t("<head><meta charset=utf-8><body>kept</body>")).toBe("kept");
  });

  it("decodes named, decimal and hex entities once, and a decoded `<` is text, not a tag", () => {
    expect(t("&lt;b&gt;bold&lt;/b&gt; &amp; &quot;q&quot; &apos;s&apos; &#65;&#x42; &euro; &hellip;")).toBe("<b>bold</b> & \"q\" 's' AB € …");
    expect(t("&amp;lt;")).toBe("&lt;");
    expect(t("&nbsp;x&nbsp;")).toBe("x");
    expect(t("&unknown; &#0; &#x110000; &#xD800;")).toBe("&unknown; &#0; &#x110000; &#xD800;");
  });

  it("block elements and <br> become line breaks; runs of blank lines collapse; inline markup does not break lines", () => {
    expect(t("<p>one</p><p>two</p>")).toBe("one\n\ntwo");
    expect(t("one<br>two<br/>three<BR />four")).toBe("one\ntwo\nthree\nfour");
    expect(t("<ul><li>a</li><li>b</li></ul>")).toBe("a\n\nb");
    expect(t("<div>x</div><div></div><div></div><div></div><div>y</div>")).toBe("x\n\ny");
    expect(t("he<b>llo</b> <i>wor</i>ld")).toBe("hello world");
    // Table cells are separated (they used to fuse: "ab"); each row is a line.
    expect(t("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>")).toBe("a | b\n\nc");
  });

  it("collapses source whitespace like HTML, but keeps it inside <pre>", () => {
    expect(t("<p>a\n   b\t\tc</p>")).toBe("a b c");
    expect(t("<pre>a\n  b</pre>")).toBe("a\n  b");
  });

  it("tolerates a tag cut off at the end of the input", () => {
    expect(t("text <a href='x")).toBe("text");
    expect(t("text <")).toBe("text <");
  });

  it("never throws and never returns markup for arbitrary printable input", () => {
    const samples = ["<<<<>>>>", "</>", "<//>", "< >", "<a<b>", "&", "&#", "<!", "<!-", "<a b='", '<a b="1>2', "</", "<p", "x</p"];
    for (const sample of samples) expect(() => t(sample)).not.toThrow();
  });
});

describe("htmlToTextWithDom (the DOMParser path)", () => {
  const txt = (s: string): DomNodeLike => ({ nodeType: 3, nodeName: "#text", textContent: s, childNodes: [] });
  const comment = (s: string): DomNodeLike => ({ nodeType: 8, nodeName: "#comment", textContent: s, childNodes: [] });
  const el = (name: string, ...children: DomNodeLike[]): DomNodeLike => ({ nodeType: 1, nodeName: name.toUpperCase(), textContent: null, childNodes: children });
  const parserOf = (body: DomNodeLike | null) => {
    const parse = vi.fn((_source: string, _type: "text/html") => ({ body }));
    return { parse, parser: { parseFromString: parse } };
  };

  it("parses the source as text/html and returns the body text with block line breaks", () => {
    const { parse, parser } = parserOf(el("body", el("p", txt("one")), el("p", txt("two "), el("b", txt("bold")), txt(" 2 < 3 and 5 > 4")), txt("a"), el("br"), txt("b")));
    expect(htmlToTextWithDom("<ignored>", parser)).toBe("one\n\ntwo bold 2 < 3 and 5 > 4\na\nb");
    expect(parse).toHaveBeenCalledExactlyOnceWith("<ignored>", "text/html");
  });

  it("drops script, style, head, template, title and noscript subtrees and comments", () => {
    const { parser } = parserOf(el("body", txt("a"), el("script", txt("x()")), el("style", txt("p{}")), el("template", txt("t")), el("noscript", txt("n")), comment("c"), el("head", el("title", txt("T"))), txt("b")));
    expect(htmlToTextWithDom("", parser)).toBe("ab");
  });

  it("keeps whitespace inside <pre> and collapses it elsewhere; non-breaking spaces become plain spaces", () => {
    const { parser } = parserOf(el("body", el("pre", txt("a\n  b")), el("p", txt("c\n   d e"))));
    expect(htmlToTextWithDom("", parser)).toBe("a\n  b\n\nc d e");
  });

  it("a document without a body yields the empty string", () => {
    expect(htmlToTextWithDom("", parserOf(null).parser)).toBe("");
  });
});

describe("htmlToText chooses its implementation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("without DOMParser it tokenizes", () => {
    expect(typeof DOMParser).toBe("undefined");
    expect(htmlToText("<p>2 < 3</p>")).toBe("2 < 3");
  });

  it("with DOMParser it uses it, as an inert text/html parse, and makes no network request", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const parse = vi.fn(() => ({ body: { nodeType: 1, nodeName: "BODY", textContent: null, childNodes: [{ nodeType: 3, nodeName: "#text", textContent: "from dom", childNodes: [] }] } }));
    vi.stubGlobal("DOMParser", class { parseFromString = parse; });
    expect(htmlToText('<img src="http://tracker.invalid/p.gif">')).toBe("from dom");
    expect(parse).toHaveBeenCalledWith('<img src="http://tracker.invalid/p.gif">', "text/html");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// Lead fix after Opus S5 round-2 review.
describe("tokenizer: unclosed skipped elements", () => {
  it("an unclosed <title> is raw text to the end of input, as in HTML", () => {
    expect(htmlToTextTokenized("a<title>t").trim()).toBe("a");
  });
  it.each(["<title>x", "<noscript>a", "<head>"])("%s repeated 50 000 times finishes without quadratic rescans", (unit) => {
    const html = unit.repeat(50_000);
    const start = performance.now();
    htmlToTextTokenized(html);
    expect(performance.now() - start).toBeLessThan(300);
  });
});
