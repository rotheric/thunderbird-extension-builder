// @vitest-environment jsdom
// Table cells are separated in the text of an HTML-only message, by both implementations alike: the DOMParser path (here jsdom's, a real HTML parser)
// and the tokenizer path. "Name | Value", never "NameValue" (the embedding input would otherwise fuse words of adjacent cells).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CELL_SEPARATOR, htmlToTextTokenized, htmlToTextWithDom } from "../../../src/adapters/thunderbird/html-text";

const dom = (html: string): string => htmlToTextWithDom(html, new DOMParser());
const both = (html: string): [string, string] => [dom(html), htmlToTextTokenized(html)];

describe("table emails", () => {
  const invoice = `<html><body><p>Your invoice</p><table><caption>Items</caption><thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>
    <tbody><tr><td>Widget</td><td>2</td><td>9.99</td></tr><tr><td>Gadget</td><td></td><td>1.50</td></tr></tbody></table><p>Thanks</p></body></html>`;

  it("cells of a row are separated, each row is its own line, an empty cell adds no separator", () => {
    const [d, t] = both(invoice);
    expect(t).toBe(d);
    expect(d.split("\n").filter((l) => l !== "")).toEqual(["Your invoice", "Items", "Item | Qty | Price", "Widget | 2 | 9.99", "Gadget | 1.50", "Thanks"]);
    expect(d).not.toContain("WidgetQty");
  });

  it("a layout table (nested tables, cells holding blocks) gives the same text on both paths, with no word fused across cells", () => {
    const layout = `<table><tr><td><table><tr><td>Hello</td><td>World</td></tr></table></td><td><p>Side</p><ul><li>one</li><li>two</li></ul></td></tr></table>`;
    const [d, t] = both(layout);
    expect(t).toBe(d);
    for (const fused of ["HelloWorld", "WorldSide", "onetwo"]) expect(d).not.toContain(fused);
  });

  it("other block elements break the text the same way on both paths (li, dt/dd, caption, hr, br, section, summary, legend)", () => {
    const html = `<dl><dt>Term</dt><dd>Meaning</dd></dl><section>A</section><hr>B<br>C<details><summary>More</summary>D</details><fieldset><legend>L</legend>E</fieldset><ol><li>x</li><li>y</li></ol>`;
    const [d, t] = both(html);
    expect(t).toBe(d);
    for (const fused of ["TermMeaning", "AB", "BC", "MoreD", "LE", "xy"]) expect(d.replace(/\n+/g, " ")).not.toContain(fused);
  });

  it("property: for any table of words and empty cells, both paths agree and every row is its non-empty cells joined by the separator", () => {
    const word = fc.stringMatching(/^[A-Za-z0-9]{1,6}$/);
    const cell = fc.oneof(word, fc.constant(""));
    const rows = fc.array(fc.array(cell, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(rows, fc.boolean(), (table, header) => {
        const html = `<table>${table.map((row, r) => `<tr>${row.map((c) => (header && r === 0 ? `<th>${c}</th>` : `<td> ${c} </td>`)).join("\n")}</tr>`).join("")}</table>`;
        const [d, t] = both(html);
        expect(t).toBe(d);
        const expected = table.map((row) => row.filter((c) => c !== "").join(CELL_SEPARATOR)).filter((line) => line !== "");
        expect(d.split("\n").filter((l) => l !== "")).toEqual(expected);
      }),
      { numRuns: 200 },
    );
  });
});
