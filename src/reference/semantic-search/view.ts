// The semantic search view: a vanilla-DOM render function (no framework). Every piece of mail text is shown with `textContent`.
// It holds no store and no provider: `deps.search` is `ModuleContext.search`, which the background answers (invariant S1). The
// interactive `actions` of the mount are used for one thing only, opening a result (`GuardedMail.open`: reconciled again, then
// `messageDisplay.open`). Invariant S3: each query takes a new generation and aborts the one before; an answer, or an open outcome, of
// an older generation is dropped, so a slow answer never replaces a newer one. A query carries the key of the space whose destination and
// coverage the view shows (`space`); an answer of `changed` (another space now, nothing sent) makes the view show the current ones.
import { mailRow, actionBar, disclosure, h, settingsLink } from "../../presentation/dom";
import type { CoverageOutcome, GuardedActions, IndexCoverage, SearchAccess, SearchResultItem, SearchViewOutcome } from "../../application";
import type { Logger } from "../../domain";

export interface SearchViewDeps {
  search: SearchAccess;
  logger?: Logger;
}

/**
 * The coverage notice (AC-SRCH-2) for an index that is partial, running, cancelled or holds new mail only; `undefined` when none is due
 * (complete, or no index at all, where the view offers setup instead). "x of y eligible" uses the deciding job's own counts (`indexCoverage`),
 * one population, so x never exceeds y; when the active space holds more vectors than that job indexed (new mail, an earlier job), the total
 * is named as well, so the notice never understates the index. With no job of existing mail: "x messages indexed (new mail only)", x being the
 * active space's vectors (spec Amendments 2026-12-15).
 */
export function coverageNotice(coverage: IndexCoverage): string | undefined {
  const more = coverage.inIndex > coverage.indexed ? ` (${coverage.inIndex} messages in the index in all)` : "";
  const count = coverage.eligible === undefined ? `${coverage.indexed} messages indexed${more}` : `${coverage.indexed} of ${coverage.eligible} eligible messages indexed${more}`;
  const tail = "Results cover the indexed messages only.";
  switch (coverage.state) {
    case "new_mail_only":
      return `${coverage.inIndex} messages indexed (new mail only). ${tail} Index your existing mail to search it too.`;
    case "account_scope":
      return `${coverage.inIndex} messages indexed in enabled accounts. ${tail}`;
    case "running":
      return `Indexing is in progress: ${count}. ${tail}`;
    case "cancelled":
      return `Indexing was cancelled: ${count}. ${tail}`;
    case "partial":
      return `${count[0]!.toUpperCase()}${count.slice(1)}. ${tail}`;
    default:
      return undefined;
  }
}

/**
 * Whether the view offers indexing setup (AC-SRCH-2): nothing is indexed in the active space and no index job is working on it, or only new
 * mail is (the offer is then to index existing mail, next to the results).
 */
export const offersSetup = (coverage: IndexCoverage): boolean => coverage.state === "empty" || coverage.state === "reindex_required" || coverage.state === "new_mail_only" || coverage.state === "account_scope";
/** Whether nothing can be searched in the active space: no results, and the setup offer is the answer. */
const nothingSearchable = (coverage: IndexCoverage): boolean => coverage.state === "empty" || coverage.state === "reindex_required";
/** The label of the setup offer. */
export const setupLabel = (coverage: IndexCoverage | undefined): string => (coverage?.state === "new_mail_only" ? "Index existing mail" : "Set up indexing");

/** Why nothing can be searched, for the two states that offer setup. */
export function noIndexText(coverage: IndexCoverage): string {
  if (coverage.state === "reindex_required") return "No results. The index was built with another embedding model or endpoint, so it cannot be searched with the current one. Set up indexing to build it again.";
  if (coverage.state === "running") return "No results yet: nothing has been indexed so far.";
  return "No results. Nothing has been indexed yet. Set up indexing to search your mail.";
}

/** The coverage could not be read (a `failed` answer, or the background did not answer): nothing is shown as searchable until a Retry succeeds. */
const COVERAGE_FAILED_TEXT = "The index can't be read right now.";

/** A query asked for while the view shows no destination (not known yet, or not configured): nothing is sent. */
const NO_DESTINATION_TEXT = "Where a query would be sent is not shown yet, so nothing was sent. Search again once it is shown.";

/** Why a result cannot be opened (AC-SRCH-3). */
export const UNRESOLVED_RESULT_TEXT = {
  missing: "This message could not be found any more (it was deleted, or moved where it cannot be followed). It cannot be opened.",
  // Neutral on purpose: the resolver also answers `ambiguous` for a message without a Message-ID that left its folder, or whose copy count changed, so the text
  // must not claim that there are several copies.
  ambiguous: "This message can't be identified uniquely any more. It cannot be opened.",
} as const;

/** What the view says for an answer that carries no results. */
export function outcomeText(outcome: Exclude<SearchViewOutcome, { status: "ok" } | { status: "no_index" }>): string {
  switch (outcome.status) {
    case "not_configured":
      return "No embedding connection is configured. Set up indexing to choose one.";
    case "permission_denied":
      return outcome.what === "mail" ? "Reading mail is not allowed (permission denied). Allow it in the settings and search again." : "The embedding endpoint may not be contacted (permission denied). Grant it in the settings and search again.";
    case "clearing":
      return "Local data is being cleared. Search again when it is done.";
    case "changed":
      return "The embedding settings changed, so this search was stopped and shows nothing. The view now shows where a query goes. Search again.";
    case "cancelled":
      return "Search cancelled.";
    case "timeout":
      return "The search took too long and was stopped.";
    case "invalid":
      return outcome.message;
    case "denied":
      return "Searching is not allowed by the execution policy.";
    case "failed":
      return outcome.message;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderSearchView(target: Element, deps: SearchViewDeps, actions: GuardedActions): () => void {
  const doc = target.ownerDocument;
  const root = h(doc, "div", { class: "search-task" });
  const destination = el(doc, "p", { id: "search-destination" });
  const query = el(doc, "input", { id: "search-query", "data-draft": "", placeholder: "e.g. bills I still need to pay", type: "search", autocomplete: "off" });
  const run = el(doc, "button", { id: "search-run", type: "button" }, "Search");
  const cancel = el(doc, "button", { id: "search-cancel", type: "button" }, "Cancel");
  cancel.setAttribute("disabled", "");
  const status = el(doc, "p", { id: "search-status", role: "status", "aria-live": "polite" });
  const coverageLine = el(doc, "p", { id: "search-coverage", role: "status" });
  const setup = el(doc, "button", { id: "search-setup", type: "button" }, "Set up indexing");
  setup.setAttribute("hidden", "");
  const retry = el(doc, "button", { id: "search-retry", type: "button" }, "Retry");
  retry.setAttribute("hidden", "");
  const resultsTitle = el(doc, "h3", { id: "search-results-title" }, "Results");
  const results = el(doc, "ol", { id: "search-results", "aria-labelledby": "search-results-title" });
  const label = el(doc, "label", { for: "search-query" }, "Search your mail by meaning");
  const indexCount = h(doc, "span", { class: "hint", id: "index-count" });
  run.className = "primary";
  root.append(label, actionBar(doc, query, run, cancel), destination, status, retry,
    coverageLine, actionBar(doc, setup, indexCount, settingsLink(doc, "search", "Index settings")),
    h(doc, "div", { class: "mail-results" }, resultsTitle, results));
  target.replaceChildren(root);

  let alive = true;
  /** The newest query (S3): every answer and every open outcome is drawn only while its generation is still this one. */
  let generation = 0;
  let controller: AbortController | undefined;
  /** The key of the space whose destination and coverage are shown: sent with every query, which the background refuses for any other space. */
  let shownSpace: string | undefined;
  /** The last coverage read failed: the destination is unknown and Search stays disabled until a Retry reads it (no optimistic state). */
  let coverageFailed = false;

  const say = (node: HTMLElement, text: string): void => {
    if (alive) node.textContent = text;
  };
  const showDestination = (text: string | undefined): void => {
    // where the query goes, in the words the consent surfaces use: provider, model, origin and path.
    say(destination, text === undefined ? "" : `Your query is sent to ${text}. No mail text is sent with it.`);
  };
  const showCoverage = (coverage: IndexCoverage | undefined): void => {
    say(indexCount, coverage?.state === "complete" ? `${coverage.inIndex} messages indexed` : "");
    say(coverageLine, coverage === undefined ? "" : (coverageNotice(coverage) ?? ""));
    say(setup, setupLabel(coverage));
    if (coverage !== undefined && offersSetup(coverage)) setup.removeAttribute("hidden");
    else setup.setAttribute("hidden", "");
  };
  /** Shows one space's destination and coverage, and binds the next query to it. `undefined`: nothing is known (not configured, changed). */
  const showSpace = (shown: { space: string; destination: string; coverage: IndexCoverage } | undefined): void => {
    if (!alive) return;
    shownSpace = shown?.space;
    showDestination(shown?.destination);
    showCoverage(shown?.coverage);
  };
  const idle = (): void => {
    controller = undefined;
    root.setAttribute("data-running", "false");
    cancel.setAttribute("disabled", "");
    if (coverageFailed) run.setAttribute("disabled", "");
    else run.removeAttribute("disabled");
  };
  /** The coverage could not be read: no destination, no space, no setup offer, Search disabled, and a Retry that reads it again. */
  const showCoverageFailed = (): void => {
    if (!alive) return;
    coverageFailed = true;
    showSpace(undefined);
    run.setAttribute("disabled", "");
    retry.removeAttribute("hidden");
    say(status, COVERAGE_FAILED_TEXT);
  };
  const coverageRead = (): void => {
    coverageFailed = false;
    retry.setAttribute("hidden", "");
    if (controller === undefined) run.removeAttribute("disabled");
  };

  const resultItem = (item: SearchResultItem, at: number): HTMLLIElement => {

    const score = `similarity ${item.score.toFixed(3)}`;
    const relevance = disclosure(doc, "Relevance", h(doc, "span", { text: score }));
    if (item.status !== "resolved") {
      // AC-SRCH-3: the reason, and nothing to open (the item carries no ref).
      const li = el(doc, "li");
      li.append(el(doc, "span", { class: "search-unresolved" }, UNRESOLVED_RESULT_TEXT[item.status]), doc.createTextNode(` ${item.date ?? ""}`), relevance);
      return li;
    }
    const outcome = el(doc, "span", { role: "status" });
    const open = el(doc, "button", { type: "button", class: "search-open" }, item.subject === "" ? "(no subject)" : item.subject);
    open.addEventListener("click", () => {
      void (async () => {
        open.setAttribute("disabled", "");
        try {
          // Reconciled again inside the guard, right before `messageDisplay.open` (S3): a message that went missing since the search opens nothing.
          const result = await actions.mail.open(item.ref);
          if (!alive || at !== generation) return;
          if (result.status === "ok") say(outcome, " Opened.");
          else say(outcome, ` ${result.reason === "missing" || result.reason === "ambiguous" ? UNRESOLVED_RESULT_TEXT[result.reason] : (result.message ?? `Not opened (${result.reason}).`)}`);
        } catch (error) {
          deps.logger?.warn("opening a search result failed", { errorName: error instanceof Error ? error.name : "error" });
          if (alive && at === generation) say(outcome, " The message could not be opened.");
        } finally {
          if (alive && at === generation) open.removeAttribute("disabled");
        }
      })();
    });
    return mailRow(doc, open, `${item.from} · ${item.date} · ${item.ref.folderPath}`, outcome, relevance);
  };

  const draw = (outcome: SearchViewOutcome, at: number): void => {
    if (outcome.status === "ok") {
      showSpace(outcome);
      results.replaceChildren(...outcome.results.map((item) => resultItem(item, at)));
      say(status, outcome.results.length === 0 ? "No matching messages." : `${outcome.results.length} ${outcome.results.length === 1 ? "result" : "results"}.`);
      return;
    }
    results.replaceChildren();
    if (outcome.status === "no_index") {
      if (outcome.destination !== undefined && outcome.space !== undefined) showSpace({ space: outcome.space, destination: outcome.destination, coverage: outcome.coverage });
      else showCoverage(outcome.coverage);
      say(status, noIndexText(outcome.coverage));
      return;
    }
    if (outcome.status === "not_configured") {
      showSpace(undefined);
      setup.removeAttribute("hidden");
    }
    say(status, outcomeText(outcome));
    // The destination and coverage shown are not the active space's any more: show nothing of them, then the current ones.
    if (outcome.status === "changed") {
      showSpace(undefined);
      refresh(at, false);
    }
  };

  const onRun = async (): Promise<void> => {
    // Search is disabled while the index state could not be read (the Enter key included): the Retry reads it again.
    if (coverageFailed) return;
    const text = (query as HTMLInputElement).value;
    const at = ++generation;
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    root.setAttribute("data-running", "true");
    cancel.removeAttribute("disabled");
    results.replaceChildren();
    const space = shownSpace;
    if (space === undefined) {
      // no destination is shown, so none is bound: nothing is sent; the current one is fetched and shown instead.
      idle();
      say(status, NO_DESTINATION_TEXT);
      refresh(at, false);
      return;
    }
    say(status, "Searching...");
    let outcome: SearchViewOutcome;
    try {
      // Bound to the space shown: the background answers `changed`, and sends nothing, when the active space is another one by now.
      outcome = await deps.search.search({ query: text, space }, { signal: mine.signal });
    } catch (error) {
      deps.logger?.warn("search failed", { errorName: error instanceof Error ? error.name : "error" });
      outcome = { status: "failed", message: "The search failed." };
    }
    // a newer query, a cancel or the unmount took over: this answer is not drawn.
    if (!alive || at !== generation) return;
    idle();
    draw(outcome, at);
  };

  const onCancel = (): void => {
    if (controller === undefined) return;
    generation++;
    controller.abort();
    idle();
    say(status, "Search cancelled.");
  };

  run.addEventListener("click", () => void onRun());
  query.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Enter") void onRun();
  });
  cancel.addEventListener("click", onCancel);
  retry.addEventListener("click", () => {
    retry.setAttribute("hidden", "");
    say(status, "Reading the index...");
    refresh(generation, true);
  });
  setup.addEventListener("click", () => {
    void deps.search.openSetup().catch((error: unknown) => {
      deps.logger?.warn("opening the setup failed", { errorName: error instanceof Error ? error.name : "error" });
      say(status, "The setup could not be opened.");
    });
  });

  // What can be searched: the state, the destination and the space key, with no request to any endpoint. At the mount, and again after a
  // `changed` answer. Drawn only while no newer query has been started (a query's own answer carries all three and is newer).
  function refresh(at: number, initialDraw: boolean): void {
    void deps.search
      .coverage()
      .then((answer: CoverageOutcome) => {
        if (!alive || generation !== at) return;
        if (answer.status === "ok") {
          coverageRead();
          showSpace(answer);
          if (initialDraw) say(status, nothingSearchable(answer.coverage) ? noIndexText(answer.coverage) : "");
        } else if (answer.status === "not_configured") {
          coverageRead();
          showSpace(undefined);
          setup.removeAttribute("hidden");
          say(status, outcomeText(answer));
        } else if (answer.status === "clearing") {
          say(status, outcomeText(answer));
          // A Retry that met a clear: the index state is still unknown, so the Retry stays on offer.
          if (coverageFailed) retry.removeAttribute("hidden");
        } else {
          // `failed`: the index state is unknown, so the view claims none and offers a Retry instead.
          deps.logger?.warn("search coverage failed", { status: answer.status });
          showCoverageFailed();
        }
      })
      .catch((error: unknown) => {
        if (!alive || generation !== at) return;
        deps.logger?.warn("search coverage failed", { errorName: error instanceof Error ? error.name : "error" });
        showCoverageFailed();
      });
  }
  const onFocus = () => {
    if (!controller && !results.childElementCount && !coverageFailed && !setup.hidden) refresh(++generation, true);
  };
  doc.defaultView?.addEventListener("focus", onFocus);
  refresh(generation, true);

  return () => {
    doc.defaultView?.removeEventListener("focus", onFocus);
    alive = false;
    generation++;
    controller?.abort();
  };
}
