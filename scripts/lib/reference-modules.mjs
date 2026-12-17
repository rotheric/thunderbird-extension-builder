// The removable reference modules (spec Decision 10): one directory `src/reference/<id>/` and one `// <module:<id>>` block in
// `src/composition.ts` each. The single named list shared by the documentation test's removal tolerance (tests/build/check-docs.test.ts)
// and the AC-REL-1 removal matrix (`npm run check:removal`, S16): only these ids may be absent with their citations tolerated.
// A fork that adds or renames a module updates this list; a test fails while a module directory or block is missing from it.
export const REFERENCE_MODULES = Object.freeze(["chat", "filter", "classification", "semantic-search", "briefing"]);
