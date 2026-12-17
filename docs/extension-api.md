# Extension author entry points

These contracts can be consumed by additional modules and embedding applications.
The repository checks the rest of the source exports with `npm run check:exports`.
The check follows named imports, including type imports, through local barrels. The check
covers static modules and the destructured dynamic imports used in this project.

| Declaration | Intended consumer |
| --- | --- |
| `src/application/agent-access.ts#AgentStart` | Module authors starting an agent run |
| `src/application/guarded-actions.ts#DenialStage` | Tool implementations passing cancellation and handling denials |
| `src/application/guarded-actions.ts#GuardedCallOptions` | Tool implementations passing cancellation and handling denials |
| `src/application/guarded-actions.ts#GuardedMail` | Tool implementations passing cancellation and handling denials |
| `src/application/guarded-actions.ts#GuardedMcp` | Tool implementations passing cancellation and handling denials |
| `src/application/guarded-actions.ts#GuardedOnce` | Tool implementations passing cancellation and handling denials |
| `src/application/index-contracts.ts#ScanCursor` | Indexing clients parsing scopes, scan cursors and coverage |
| `src/application/index-contracts.ts#ScopeParse` | Indexing clients parsing scopes, scan cursors and coverage |
| `src/application/index-coverage.ts#IndexState` | Indexing clients parsing scopes, scan cursors and coverage |
| `src/application/job-messages.ts#JobRequest` | Page clients constructing typed background requests |
| `src/application/module-background.ts#MODULE_REQUEST_MAX_MS` | Module authors declaring a longer request deadline |
| `src/application/module-ui.ts#DisplayedMessage` | Module authors declaring menus and message views |
| `src/application/module-ui.ts#MenuClick` | Module authors declaring menus and message views |
| `src/application/module-ui.ts#MenuContribution` | Module authors declaring menus and message views |
| `src/application/module-ui.ts#MenuSpec` | Module authors declaring menus and message views |
| `src/application/module-registration.ts#EventHandlerSpec` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#RegisteredModule` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#SettingsSectionContribution` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#SettingsSectionSpec` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#ToolContribution` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#ViewContribution` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#ViewSpec` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WizardStepContribution` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WizardStepSpec` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WorkflowDeclarations` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WorkflowInfo` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WorkflowRunner` | Module authors declaring contributions and scheduled workflows |
| `src/application/module-registration.ts#WorkflowSpec` | Module authors declaring contributions and scheduled workflows |
| `src/application/new-mail-indexer.ts#NewMailArrival` | New-mail subscribers capturing approval and processing delivery outcomes |
| `src/application/new-mail-indexer.ts#NewMailOutcome` | New-mail subscribers capturing approval and processing delivery outcomes |
| `src/application/search-access.ts#CoverageOutcome` | Search integrations reading coverage and result items |
| `src/application/search-access.ts#SearchRequest` | Page clients constructing typed background requests |
| `src/application/search-access.ts#SearchResultItem` | Search integrations reading coverage and result items |
| `src/application/setup-messages.ts#EndpointRequest` | Page clients constructing typed background requests |
| `src/application/setup-messages.ts#SetupRequest` | Page clients constructing typed background requests |
| `src/application/workflow-models.ts#WorkflowRequest` | Background workflows requesting approved model access |
| `src/composition.ts#ModelServices` | Composition roots configuring model services |
| `src/domain/search.ts#ResultSet` | Modules presenting result sets |
| `src/domain/search.ts#ResultView` | Modules presenting result sets |
| `src/reference/chat/session.ts#ChatSessionDeps` | Custom chat hosts implementing session and view ports |
| `src/reference/chat/session.ts#ChatStatus` | Custom chat hosts implementing session and view ports |
| `src/reference/chat/view.ts#ChatViewDeps` | Custom chat hosts implementing session and view ports |
| `src/reference/filter/filter.ts#MAX_BODY_CHARS` | Filter integrations reusing the reference input limits, schema and presentation |
| `src/reference/filter/filter.ts#renderItem` | Filter integrations reusing the reference input limits, schema and presentation |
| `src/reference/filter/prompts.ts#FILTER_JSON_SCHEMA` | Filter integrations reusing the reference input limits, schema and presentation |
| `src/reference/filter/view.ts#describeProjection` | Filter integrations reusing the reference input limits, schema and presentation |
| `src/reference/semantic-search/view.ts#SearchViewDeps` | Search integrations reusing the reference view and outcome wording |
| `src/reference/semantic-search/view.ts#noIndexText` | Search integrations reusing the reference view and outcome wording |
| `src/reference/semantic-search/view.ts#outcomeText` | Search integrations reusing the reference view and outcome wording |
| `src/reference/semantic-search/view.ts#setupLabel` | Search integrations reusing the reference view and outcome wording |
| `src/application/indexing-service.ts#activeSpaceKey` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#jobIdentity` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#ScopeParse` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#NEW_MAIL_DONE_MIN_AGE_MS` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#FutureConsent` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#StartMode` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#BatchOutcome` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#ScanReport` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#ScanCursor` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#SCAN_CHUNK` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#SCAN_PAGE` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#SCAN_TIME_BUDGET_MS` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#ScanDeadline` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#IndexingServiceOptions` | Indexing facade for job handlers, progress and scan clients |
| `src/application/indexing-service.ts#resumeIndex` | Indexing facade for job handlers, progress and scan clients |
| `src/reference/chat/index.ts#ErrorView` | Reference module entry point for custom views and feature integrations |
| `src/reference/chat/index.ts#ChatSessionDeps` | Reference module entry point for custom views and feature integrations |
| `src/reference/chat/index.ts#ChatStatus` | Reference module entry point for custom views and feature integrations |
| `src/reference/chat/index.ts#ChatViewDeps` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#MAX_BODY_CHARS` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#renderItem` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#FilterResult` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#ScopeChoice` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#describeProjection` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#FILTER_JSON_SCHEMA` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#filterInstructions` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#filterSchema` | Reference module entry point for custom views and feature integrations |
| `src/reference/filter/index.ts#FilterVerdict` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#coverageNotice` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#noIndexText` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#offersSetup` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#outcomeText` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#renderSearchView` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#setupLabel` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#UNRESOLVED_RESULT_TEXT` | Reference module entry point for custom views and feature integrations |
| `src/reference/semantic-search/index.ts#SearchViewDeps` | Reference module entry point for custom views and feature integrations |
