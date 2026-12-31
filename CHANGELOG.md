## [8.67.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.66.0...v8.67.0) (2026-12-31)

### 🚀 Features

* a list answer can carry the app's own values in its meta, given as options.meta to JsonApiService.buildList, and they never replace the library's own; AuditService.deleteByEntityIds deletes the current company's history of the given records, inside the caller's transaction when one is passed; buildDescriptorMatch takes companyAlias for a query that binds the company under another name ([cb41e24](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cb41e24f7be3aa9d94edd3fc23eaca4640f85dbc))

## [8.66.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.65.0...v8.66.0) (2026-12-31)

### 🚀 Features

* **company:** only a platform administrator can change a company's credits, modules and features through the company form; values a company administrator sends for them are ignored and the rest of the form is saved; with PRIVATE_INSTALLATION or NEXT_PUBLIC_PRIVATE_INSTALLATION set to true a company administrator can still change the features ([7bd3fd8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7bd3fd8765072322b9260f32e52f274486e9ecd6))

## [8.65.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.64.0...v8.65.0) (2026-12-30)

### 🚀 Features

* **lists:** a list can sort by the first linked record that has a value (firstRelated), by a value of the link itself such as a supplier's price (edge) and by several values of linked records in turn (relatedKeys); a yes or no filter can say what a missing value counts as (empty); sorting by a restricted field answers 400 to a user who may not read it, with sort and with the older orderBy; a list keeps the order of its query when a record is the parent of an earlier one; a full update keeps the stored value of a field whose key the code leaves out, while a field missing from a request is still emptied ([175f0c5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/175f0c5f7497a9e199f9f260cfe69c4a8f4b812b))

## [8.64.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.63.3...v8.64.0) (2026-12-30)

### 🚀 Features

* **lists:** a service can declare the filters its list accepts in listFilters (a linked record, a set of values, a period, a condition) and extra sort rules in listSorts (a linked record's field, the order of a status, yes or no); both are checked against the declaration and applied in the query before paging, so they cover the whole list; a list that declares sort rules keeps records without a value last in both directions; a controller turns the filters on with listFilters: true, and nothing changes for a service that declares none ([8f760ad](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8f760ad8541536673c60c964050eed4b10417e75))

## [8.63.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.63.2...v8.63.3) (2026-12-29)

### 🐛 Bug Fixes

* **stripe-invoice:** an invoice Stripe no longer has is marked as checked with a warning, so the service lines backfill stops asking for it at every start; the test suite runs on at most 3 processes ([b3b5471](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b3b547143dbbf31691a4aeafa92d1860b1e81810))

## [8.63.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.63.1...v8.63.2) (2026-12-29)

### 🚨 Tests

* **entities:** the define-entity include spec removes the entities it registers, so the offline change-set spec no longer fails when both run in the same worker in that order ([f43286e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f43286e91e2b2b8fffb762d789eb989b8aa1e34f))

## [8.63.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.63.0...v8.63.1) (2026-12-29)

### 🐛 Bug Fixes

* **generator:** a module from generate-module builds, starts and passes its own tests: the controller declares its permission section, so an app that enforces permissions no longer stops at startup; relationships with a two-word name are read under the name the web app sends, and to-many relationships with edge fields accept the JSON:API data wrapper instead of answering 400 ([ff4d2af](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ff4d2af94836a3d9bad35404246f3a645c51a287))

## [8.63.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.62.1...v8.63.0) (2026-12-28)

### 🚀 Features

* **access:** an app or package can register who may read a type's content (contentReadRuleRegistry), and the assistant's search for chunks, facts and key concepts applies the rule, with an option that keeps that content out of communities; a package can act before a user or company is deleted, or refuse the deletion (deletionNoticeRegistry); a record's history opens only for a user who can read the record and answers 404 otherwise, also for a deleted record or a type with no repository, a user's history shows only the current company, and both are read a page at a time; JsonApiPaginator.takePage keeps paging right when a list drops rows after reading them; a new EncryptionService encrypts stored secrets with ENCRYPTION_KEY; logs and traces no longer contain storage keys, signed links or the text values of a failed query; a filtered list read by an automated job no longer fails with two WHERE clauses ([125b1b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/125b1b15b962ed9413fb6368f1fd3ff9a2aa6251))

## [8.62.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.62.0...v8.62.1) (2026-12-23)

### 🐛 Bug Fixes

* **email:** emails sent through Brevo now carry their attachments, for rendered and template emails alike; before, they were left out without an error ([952a8d5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/952a8d5fef1fa2a99167890e8ce87d1757818a41))

## [8.62.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.61.0...v8.62.0) (2026-12-22)

### 🚀 Features

* **s3:** each app can set its own S3 encryption labels (metadata flag, encryption context, keyring namespace, link signing infos) through createBaseConfig({ s3EncryptionLabels }), with the library labels as the default; a record of another company now answers 404 like a missing one, because the existence check of reads and writes looks only in the caller's company; deleting an assistant goes through the generic delete, so the company and the access rule apply, and its messages are removed in the same transaction; an app that boots without the AI agents now starts when it loads a module that imports GraphModule ([77d410b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/77d410bf44407104baaddcf311cca68aef682d6f))

## [8.61.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.60.0...v8.61.0) (2026-12-22)

### 🚀 Features

* **access:** the assistant and notifications show only records the reader may read: a stored conversation drops cited and bound records the reader lost access to, also in the reply and live update after an approved action, a thread cannot be bound to a record its user cannot read, and the traverse tool answers "not found" for a source record the user cannot read instead of listing what is linked to it; a notification can be opened and archived only by the user it was sent to; repositories and services gain findReadableIds, repositories gain readableRelatedIds, and JsonApiService gains buildEmpty for a write whose result the caller may no longer see; a service whose records live outside the app database answers every id as readable unless it overrides findReadableIds ([c571f6e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c571f6e2f872ed4ebadec45fbefa73a67256bb8a))

## [8.60.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.59.0...v8.60.0) (2026-12-21)

### 🚀 Features

* **agents:** the assistant answers business questions from figures: an app declares figures (rows, measures, splits, filters, an optional built-in split and figure-level values), and a new get_figure tool computes one for the reader, inside the record a thread is bound to, with the modules the reader holds, and returns totals, groups and a reading of what was asked; a new count_records tool counts, sums or averages records through AbstractRepository.aggregate, which runs in the database over what the reader can read; each figure result is stored on the assistant message with the record count it read ("14 orders"), and the MCP server offers the same two tools; the tool tells the model today's date, so "this year" means this year ([06541e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/06541e2eeb51e83f5ffc24d5c8c15123a8e55134))

## [8.59.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.58.0...v8.59.0) (2026-12-21)

### 🚀 Features

* **entity:** a projection (isProjection: true) derives no index or constraint, so two projections of one label no longer clash at boot, and every generic write on it (create, put, patch, delete, relationship writes, withRecordAccess) throws naming its label and owner; projections are left out of the graph catalog and never answer modelRegistry.getByLabelName for their label; restrictedTo fails closed: the application refuses to start when a field or edge field is restricted and no FIELD_ACCESS_RESOLVER is registered, jsonApiService.fieldAccessResolver is never undefined, and stripRestrictedWrites takes a required resolver; a repository supplies the values its return statement uses through returnStatementParams(), bound on every generic read, and custom reads call appendReturnStatement(query, tail?, { returnStatement? }), which appends the statement and binds its parameters together and throws on a colliding parameter name; the library's own custom reads use it; a migration step { kind: "schema", query } runs alone in its own transaction before the other steps, so a migration can drop or create an index or constraint, and the Migration record is written last ([2629c5d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2629c5d2f02911390c12f8118e56d1c5bea126ec))

## [8.58.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.57.0...v8.58.0) (2026-12-20)

### 🚀 Features

* **repository:** buildDefaultMatch takes an optional skipRule with a reason, for a read that must see every record of the company whatever the caller may read, such as document numbering; the record rule is replaced by an rbac:exempt marker carrying the reason and the company match stays ([6579be4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6579be41ebfcfae88c2ad4d33d58b503fc50bc90))

## [8.57.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.56.0...v8.57.0) (2026-12-20)

### 🚀 Features

* **llm:** extractViaTool takes an optional inputSchema and inputParams, rendered as call() renders them; a service can add statements to its delete through buildDeleteCompanionStatements, and they run in the same transaction; the RBAC dump and the dev RBAC editor take the app's own importLines, now required, in place of a built-in header; DebugModule and DebugLoggerService are removed, with DEBUG_LOGGING_ENABLED and DEBUG_LOG_PATH; defaults no longer name an app: the OpenAI-compatible provider falls back to "openai-compatible", the MCP server name to "nestjs-neo4jsonapi", the S3 encryption labels and the draft watermark markers carry the library's name, OAuth reads api.url with no hard-coded fallback, and the referral email templates read generically ([a611c7d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a611c7d1a5199b53ec9ceeaaad6b6447df390d4d))

## [8.56.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.55.0...v8.56.0) (2026-12-19)

### 🚀 Features

* **entity:** an entity field or relationship edge field can declare restrictedTo with a module id; a user without Read on that module gets no value for it in any JSON:API response, included resource, edge meta, audit history entry or assistant and MCP view, and a user without Update has it dropped from create, put, patch and relationship writes, where a put or edge write that leaves it out keeps the stored value and an explicit null clears it; audit history no longer records restricted values; a role change clears that user's response cache, and an RBAC reconcile that changes a grant clears every cached response; services expose restrictWrites, so a hand-written service mock used with the CRUD or relationship handlers needs it ([b4643cc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b4643ccb29f3af1744c511afbc076fdae821f084))

## [8.55.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.54.1...v8.55.0) (2026-12-19)

### 🚀 Features

* **llm:** a chat tier can leave temperature out of its requests, set with AI_OMIT_TEMPERATURE (AI_OMIT_TEMPERATURE_LITE, AI_OMIT_TEMPERATURE_LARGE) or an AI connection's omitTemperature, so an OpenRouter pin to an endpoint that does not take temperature no longer answers 404; a request sending reasoning_effort none to an endpoint where reasoning is mandatory is sent again with minimal, and later requests to that model send minimal from the start ([1d69351](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1d693513aa5abbffd22832fadfb19151cf4722f1))

## [8.54.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.54.0...v8.54.1) (2026-12-18)

### 🐛 Bug Fixes

* **user:** the full user record reads a user's modules the way the request permission check does: with a company, through the roles on the user's membership in that company and on their platform memberships; without one, through the platform memberships only. An Administrator whose role sits on a company membership now gets that role's grants instead of no modules, and a database error on the platform read is raised instead of returning no modules ([34bdd14](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/34bdd14d61f6372b36cdb580c7325cc601fb903b))

## [8.54.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.53.1...v8.54.0) (2026-12-17)

### 🚀 Features

* **entity:** a field declared with kind { type: "integer" } is stored as a Neo4j integer by create, put and patch, and the graph catalog describes it as an integer; an OAuth client keeps its owner, so the owner can open, edit and delete it and get a new secret instead of a 403; the client secret comes back in the document meta on create and regenerate, never in its attributes ([bd2d270](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bd2d27095ff447b64904e0cd215cc4cd1dc252ec))

## [8.53.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.53.0...v8.53.1) (2026-12-16)

### 🐛 Bug Fixes

* **chunk:** chunk queries keep to the caller's company through buildDescriptorMatch, and reads of related content apply the read rule; chunks are created only for a content type whose descriptor declares aiStatus, and an app that lists a content type without it stops at boot; the stuck-run sweep closes a run as Failed or failed, matching the spelling it found, and skips global types; content waiting for credits is saved as pending_credits when its owner uses lowercase statuses, else PendingCredits; a failed chunk job marks its content failed instead of throwing, and a stalled job does not run twice ([60ea57b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/60ea57b6afc13ec36b7af2316d00829eae42959f))

## [8.53.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.52.0...v8.53.0) (2026-12-15)

### 🚀 Features

* **auth:** each token has one expiry, its JWT exp: the sign-in token lasts JWT_EXPIRES_IN (default 15m), and the refresh token slides by JWT_REFRESH_IDLE (default 30d) up to JWT_REFRESH_MAX (default 365d) from login, checked at boot; the token carries its session id (sid), so logout and the current session find the session by id; a company switch keeps the session start and ends the old session 60 seconds later; refresh refuses an inactive or deleted user, and a password reset ends every session of the user; an administrator without a company no longer crashes the session lookup; the SecurityService expiry getters are removed ([358b36a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/358b36afeb79b3cfd44d44c2d1408c00b7b7f96f))

## [8.52.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.51.2...v8.52.0) (2026-12-15)

### 🚀 Features

* **rbac:** the API enforces each role's scoped permission paths; reads built with buildDefaultMatch and the library writes keep only the records the caller's path reaches, a write outside it answers 403, or 404 when the record does not exist, a link to a record the caller cannot read is refused, and a create the caller could not read back is rolled back; roles load once per request, runAsSystem marks system work and /*rbac:exempt <reason>*/ marks system reads; a repository that overrides a guarded method without @RbacSafeOverride stops the boot, and in development and test a read of a path label without the rule throws; a write clears the cached lists of the labels whose paths it changes, empty lists included; the role user lists and the user responses apply the caller's user read rule; generate-rbac-paths reports a polymorphic relationship with several targets as a clash ([1824c8d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1824c8d5dceb6401650a6aca878a24d57b7f7764))

## [8.51.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.51.1...v8.51.2) (2026-12-12)

### 🐛 Bug Fixes

* **rbac:** generate-rbac-paths runs from the published package, because commander, which it needs at run time, is now a dependency instead of a dev dependency ([2db8445](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2db8445991a1832d9f46dc0ddc23d3e9c5118e48))

## [8.51.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.51.0...v8.51.1) (2026-12-11)

### 🐛 Bug Fixes

* **rbac:** the generate-rbac-paths help says each route segment is named as JSON:API sends it (the dtoKey, else the key), not the relationship key ([160e143](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/160e143afd4333aa8672bfcbdcd413fc88c291ed))

## [8.51.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.50.0...v8.51.0) (2026-12-11)

### 🚀 Features

* **rbac:** when a user has several roles, a module's permission merges them instead of keeping one: true wins, otherwise the scoped paths of every role are joined ("owner|users"), at login, /users/me, the module gate and RbacPermissionService.can, which also takes a companyId; the operator agent refuses a create, update, delete or link the user has no permission for, and fixes a mention link only on a record the user may update; generate-rbac-paths names each segment after the DTO key, skips test files, and with --check fails on a descriptor that does not load, a name clash or an unknown permission path; the worker logs at boot every scoped path missing from the map; mergePermissionValues and effectivePermissionCypher are exported ([586fdd5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/586fdd5b98165f1f84055942be3dcc85d220cae6))

## [8.50.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.49.0...v8.50.0) (2026-12-10)

### 🚀 Features

* **rbac:** generate-rbac-paths lists every route from a module to a user, up to 4 hops, and refuses to write when a path in the current map would disappear (--allow-dropped-paths forces it, --check only verifies); the module paths endpoint finds paths by module id and falls back to the lower-cased module name; the assistant name search finds codes with hyphens such as "OPP-2026-0006", matching each word of the text ([5f64ea7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5f64ea7652fbdaf75494e9809ca5b1f4ff33ddd2))

## [8.49.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.48.0...v8.49.0) (2026-12-09)

### 🚀 Features

* **chunk:** chunkQueues.queueByContentType maps a content type label to the id of the queue its finalisation job goes to (e.g. { Email: "email-content" }); a label with no entry keeps the lower-cased label as its queue id, and the finalisation sweep looks a mapped type up in its mapped queue ([b1f51e6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b1f51e60c9cc5848529690aada3dd65eead45bad))

## [8.48.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.47.2...v8.48.0) (2026-12-07)

### 🚀 Features

* **entities:** a field can be of type time, a time of day stored as a Neo4j LocalTime and exchanged as "HH:mm", filters, OpenAPI and MCP tools included; filters on date, datetime and time fields cast the value and refuse a malformed one; a many relationship declaring readAs: "list" is read as list columns and never multiplies rows; chat.scope takes several paths and inline hops, and search_entities applies the scope inside the query so its limit counts only in-scope rows; an extraWhere param that collides with a framework key is logged and dropped instead of replacing it; ChunkService exposes findChunkByContentIdAndType, claimContentFinalisation and clearFinalisationClaim, which the how-to and handbook processors now use ([2622ccb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2622ccb95e1d4dfcc1465cf59c62a1e37b197297))

## [8.47.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.47.1...v8.47.2) (2026-12-07)

### 🐛 Bug Fixes

* **neo4j:** when two CREATE ... IF NOT EXISTS of the same index or constraint run at once on an empty database, the one that loses the race runs again and does nothing instead of failing app startup ([a5dede3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a5dede3672a83f655bbd7a04e0bd97f52fa90ee9))

## [8.47.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.47.0...v8.47.1) (2026-12-07)

### 🐛 Bug Fixes

* **neo4j:** a failed write is retried only when the driver marks the error retryable (transient errors, service unavailable, session expired, expired authorization); a constraint violation, syntax error or missing parameter is thrown at once instead of after three attempts and 3 seconds of backoff ([ac8c91a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ac8c91a27d7816de3a1d449fb2714817599ef253))

## [8.47.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.46.0...v8.47.0) (2026-12-06)

### 🚀 Features

* **discord-user:** DiscordUserService.findByDiscordId returns the Discord account linked to a Discord id, or null when none is; the repository method now declares the null it can return ([21d5c55](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/21d5c554fd0d4ba92b4a3574d20c5c416e0cf1ce))

## [8.46.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.45.0...v8.46.0) (2026-12-04)

### 🚀 Features

* **assistant:** assistant messages accept sort on position, so a thread can be read newest first with sort=-position ([5651fbc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5651fbc90f78c2da60b343b6dfc8707d3408ff89))

## [8.45.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.44.0...v8.45.0) (2026-12-04)

### 🚀 Features

* **assistant:** link_entities and unlink_entities add or remove records on one relationship of an existing record, after approval: a host opens relationships with chat.writable (linksOnly for a type with no writable fields, single for a relationship that holds one record, edgeFields for text stored on the link), describe_entity lists them, and the approval proposal names the records, the record a single link replaces and the editable link text; a page link (related) goes through the new OPERATOR_RELATED_LINK_WRITER; MCP writes the same typed links and refuses a missing target or one outside the source record's campaign (new ScopeGuard.findRootId); the link tools tell the model a record named in a text is not a link, and a single link's result names the record it replaced; listing a read-only relationship as writable stops startup ([88b2d46](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/88b2d46b1e1a8b03926fc297d9157c271b0b8f6e))

## [8.44.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.43.0...v8.44.0) (2026-12-03)

### 🚀 Features

* **assistant:** a link the operator writes in a rich-text field is saved as a real mention: [Name](mention://type/id) for a record the user can reach, [Name](mention://type/new:ref) for a record created in the same run with the new create_entity ref (resolved when that record is created or when the run ends, plain text if it never is); an exact, whole-word name of a record from the run or of one reachable existing record is linked as well; write-capable reads show mentions as links; the assistant-action expiry cron goes company by company through AssistantService and settles a run's links before it expires the action (findOverduePendingActions replaces findAllOverduePendingActions); new MentionLinkResolver and GraphSearchService.findNamedInText ([c16ebcb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c16ebcb5a39d68882fce9ed76bef295b0b5600f9))

## [8.43.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.42.0...v8.43.0) (2026-12-03)

### 🚀 Features

* **company:** Company no longer has fiscal_data (the field, its DTO attributes and repository writes are gone); BlockNoteToDocxService prints P.IVA and C.F. from a fiscalHeader object the caller passes instead of parsing a fiscal_data JSON string; Neo4jService.runInWriteTransaction runs work in one write transaction, commits on success, rolls back and rethrows the original error on failure, and returns rows converted like readScalars ([a056756](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a0567561bed920b05fb46738d628491ec0c856c7))

## [8.42.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.41.0...v8.42.0) (2026-12-03)

### 🚀 Features

* **graph:** graphRegistry.register takes the entity's own service (service), and the AI tools use exactly that service for the type instead of the first AbstractService found at startup; startup stops with a message naming the type and classes when the service is missing, belongs to another type, clashes with an earlier registration or arrives after startup; the "Duplicate AbstractService" warnings are gone, one startup line lists each type and its service, and the module generator injects the service and passes it ([ab99af4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ab99af4096de99ec68c0bf71dd35c104bb2e57a9))

## [8.41.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.40.3...v8.41.0) (2026-12-02)

### 🚀 Features

* **billing:** the billing email sender sends each email once: a job that already sent does nothing when redelivered, and a stalled job is not run again (lockDuration 10 minutes, maxStalledCount 0); it throws for a job name outside BILLING_EMAIL_JOB_NAMES (billing-notification, referral-invite, referral-reward), and an app adds its own names with billing.emailSender.jobNames; the Stripe webhook and referral producers use those constants ([9fb26a2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9fb26a22ec7cb9d7ec2b149dbca0586f3ccd202f))

## [8.40.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.40.2...v8.40.3) (2026-12-02)

### ♻️ Chores

* **deps:** @types/node is now ^24.19.4, so the types match the Node 24 runtime instead of offering Node 26 APIs ([603df0b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/603df0bc87b259c07c6c9c597dd84c01e833fdf5))

## [8.40.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.40.1...v8.40.2) (2026-12-02)

### 🐛 Bug Fixes

* **blocknote:** BlockNoteService no longer drops tables and toggle list items when it converts a document to markdown or plain text; a table becomes a markdown table (first row as header, pipes in a cell escaped, line breaks turned into spaces) or one line per row in plain text, a toggle list item becomes a bullet, and a block whose content is a bare string keeps its text in plain text ([d766833](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d76683335d6159a05f9ef60628d1370bc86abcf2))

## [8.40.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.40.0...v8.40.1) (2026-12-02)

### 🐛 Bug Fixes

* **llm:** a decision question type that a switch does not handle now fails to compile (unhandledQuestionType); DecisionLLMService checks the provider with isDecisionProvider instead of casting it, and an attempt on an unsupported provider ends the call; the admin connection form takes its default decision URLs from DECISION_DEFAULT_URLS ([a4e615d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a4e615d8a08b34ca2bc7c4ecedead50595c54136))

## [8.40.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.39.0...v8.40.0) (2026-12-02)

### 🚀 Features

* **llm): adds DecisionLLMService, which asks yes/no, pick-one and score questions through an OpenAI or OpenRouter decision connection set in .env (AI_DECISION_*) or the admin AI connections, with its own decision connection and usage types; image, vision, audio, Document AI and decision calls now share one failure rule (runAiChain, classifyStatus, classifyError:** any failure moves to the next connection, only 408, 429, 5xx and network errors are retried on the last one, each attempt has its own timeout (new AUDIO_REQUEST_TIMEOUT_MS, 10 minutes by default), failed connections are cooled down, and a failed call throws the service's usual error with an AiCallError as its cause; usage records name the model and provider that served the call (servedBy on image, vision and Document AI results), the embedder prices each batch by the connection that served it, Document AI records usage when given a relationship (new document_ai usage type), MOCK_AI covers streaming, vision, image, audio and Document AI, and VectorIndexSizeCheckService logs an error when a vector index size differs from an embedder connection size ([a5ba895](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a5ba895923424aa36d1eaad09ad6c0926d5448b8))

## [8.39.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.38.0...v8.39.0) (2026-11-30)

### 🚀 Features

* **agents:** the step-by-step Assistant (OperatorService) now gets the compact description of every record type the user can read in its system prompt and skips describe_entity for those types; UPFRONT_CATALOG_MAX_TOKENS rises from 12,000 to 45,000 for the Assistant and the responder lookup, measured with no loss of answer quality up to 41,000; above the limit the Assistant gets a map of every type and relationship (DescribeEntityTool.renderMap), and a read, search or traverse on a type not described yet returns that type's description with its first result, where it used to be refused; describe_entity accepts several types in one call; filters on search_entities and traverse also accept a field mapped to an object of operator and value, and the filters and sort arguments now describe their format to the model ([af4139e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/af4139e17eaf265927bf4d7271e0087b3f99c4aa))

## [8.38.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.37.0...v8.38.0) (2026-11-30)

### 🚀 Features

* **push:** PushService.sendNotificationToUser sends a web push to every subscription of one user, does nothing when the user has none, and works in worker jobs because it reads the subscriptions by user id, not from the current user ([c2422af](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c2422afd768ae6d3af3e58ad91ec5be7046b6f34))

## [8.37.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.36.0...v8.37.0) (2026-11-29)

### 🚀 Features

* **llm:** image generation now works with image-only models on OpenRouter; when a model refuses modalities ["image","text"], ImageLLMService retries with ["image"], and when it refuses chat/completions it calls POST /images (Flux 3, Qwen Image, Krea, Muse), remembering per model which format worked so later calls skip the refused ones; the expected first refusal is logged as a step, not as an upstream error ([0a6753a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0a6753a5401c84420921711a3cfc592431a9548f))

## [8.36.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.35.0...v8.36.0) (2026-11-28)

### 🚀 Features

* **chunk:** a content node's process_<type> job is now queued once, when its last chunk is done, after the library claims the run with a token carried in the job payload with the content's language; a second queue request with no chunk change adds nothing; adds ChunkService.findChunks and FinalisationRunCypher (guard, markStarted) so a content repository writes a run's results only while the run's token still holds; a worker cron closes, every 10 minutes, runs whose job died and content left in progress for over 2 hours with every chunk done, marking it failed; the chunk processor sets the job's language in CLS; generate-rbac-paths takes --dir more than once and reads every folder given ([ae80390](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ae80390007552ff85d686258bc2d5cdc243c975d))

## [8.35.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.34.3...v8.35.0) (2026-11-28)

### 🚀 Features

* **packages:** a package module can register its own email-template folder (registerEmailTemplateDirectory) and API translations folder (registerI18nDirectory) from its forRoot; EmailService looks in the app's folder, then the package folders, then the library's, and the app's translation keys win over a package's; I18nModule is built with forRootAsync so the registered folders load; adds UserService.findRecordByUserId, NotificationServices.createIdempotentOrThrow (NotificationModule now exports NotificationServices) and PushService.findByUserId, so worker code calls services instead of repositories; @CacheInvalidate takes an optional elements resolver, and the records it returns before and after the write are invalidated too ([ec2da3d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ec2da3d0a76a94b7881898ed077d19415f8cdd83))

## [8.34.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.34.2...v8.34.3) (2026-11-28)

### 🐛 Bug Fixes

* **neo4j:** Neo4jScalarRow now types a column holding a list of maps, as readScalars returns for a collected list, including null entries ([fe44afb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fe44afb96ea41a6dd83714b1a0a995b326ac63a3))

## [8.34.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.34.1...v8.34.2) (2026-11-26)

### 🐛 Bug Fixes

* **notification:** marking notifications as read now sends a notifications:read event with the marked ids to every open connection of that user, so their other tabs, browsers and devices can clear the unread badge without reloading; a failed send leaves the read saved; NotificationServices takes WebSocketService as its fourth constructor argument, and NOTIFICATIONS_READ_EVENT is exported ([c6e1534](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c6e1534b19e4341f3e70b88a83ac30904ba5d2d5))

## [8.34.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.34.0...v8.34.1) (2026-11-25)

### 🐛 Bug Fixes

* **build:** the build empties dist before compiling, so files whose source was deleted no longer stay in dist or reach a cached build ([5cfffc9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5cfffc955d94fd91622561c093847c7d905fac9d))

## [8.34.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.33.0...v8.34.0) (2026-11-25)

### 🚀 Features

* **worker:** a worker started with --mode=worker --label=<name> runs only the providers registered for that label, runs no cron jobs or start-up jobs, and logs into Discord only when BootstrapOptions.discord.label matches it; every @Cron now runs once per tick across all workers through a Redis lock tied to that tick; migrations wait for a start-up lock, and the RBAC sync and both Stripe backfills run on one worker only; RedisLockService locks are owned by their taker, renewed while their work runs and retried while Redis is unreachable at boot; adds JobRunService (finished markers, one-shot claims, stable usage ids), Neo4jService.writeScalars, an optional stable id on token usage, and a company-scoped DiscordUserService.findByUserIdForWorker ([849d7ce](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/849d7ce74b57fec38903e99f862f6ab234514a50))

## [8.33.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.32.0...v8.33.0) (2026-11-21)

### 🚀 Features

* **assistant:** the approve endpoint of an Assistant action takes optional edits, the values the user typed on a create_entity approval card; it refuses edits to fields the model did not propose as text and the emptying of a filled field, and stores the edited call before the run resumes, so the record is written with the user's values; an operator tool can throw OperatorTurnAbort to end the turn with that error instead of handing the model a tool error; an LLM request that hits its per-request timeout is sent once more, so OpenRouter moves off the provider that went quiet ([f487010](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f4870103954626e814c005a82b495ce6dba8307f))

## [8.32.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.31.0...v8.32.0) (2026-11-18)

### 🚀 Features

* **skill:** the step-by-step Assistant now uses skills the way Claude Code does: it sees only each skill's name and description, a skill's text reaches it only as the result of a load_skill call at any step, and /name adds that same call and result after the user's message; the Assistant's own last message is the answer for every run, and the final call only writes up to three follow-up questions, or the answer when the Assistant gave none; a skill loaded in a conversation stays for its later messages, read again by name from the company's active skills; reply style in the default operator prompt is a default a loaded skill can change, while facts, record ids, claimed actions and approvals stay fixed; OPERATOR_SKILLS_LOADED_FRAMING and renderLoadedSkills stay exported but are deprecated, and renderLoadedSkillResult is new ([3b2b197](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3b2b197fd4f0d8f9a8f22bdab6b5c4bf298d00fe))

## [8.31.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.30.3...v8.31.0) (2026-11-18)

### 🚀 Features

* **skill:** apps that pass skill: {} get Assistant skills, named instructions a company writes for how the Assistant does one kind of work, and the platform Administrator writes global ones every company gets; companies list, create, edit, delete and switch skills off, and editing a global skill makes a company copy; the Administrator manages global skills on skills/global and any one company's skills on skills/companies/:companyId with the same rules as that company's administrators; the step-by-step Assistant sees the active skills, loads one with a load_skill tool when the request fits or when the user writes /name, follows it in its reply, and each answer stores the names it used in skillsUsed; an app that omits skill mounts nothing and its Assistant answers as before ([8098114](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8098114cfe88f75532927f7bd67ca5e004cb21f8))

## [8.30.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.30.2...v8.30.3) (2026-11-17)

### 🐛 Bug Fixes

* **deps:** the library runs on stripe 23.1.0, so Stripe calls use API version 2026-10-28.endive unless STRIPE_API_VERSION is set; Redoc is gone, since nestjs-redoc never ran on Fastify, so OpenApiOptions no longer takes enableRedoc or redocPath and only Swagger UI is served ([b33966e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b33966ef431d7026594bbe0180e3177ae583be27))

## [8.30.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.30.1...v8.30.2) (2026-11-16)

### 🐛 Bug Fixes

* **deps:** the library now builds on @nestjs/terminus 12, nestjs-cls 7, officeparser 8, @simplewebauthn/server 14, necord 7 and bullmq 6.7.6, and an app using it needs @nestjs/terminus 12 and nestjs-cls 7; a failing health check returns a down status instead of throwing, and the /health response body is unchanged; PPTX text extraction reads officeparser 8's text output ([8b062a0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8b062a067661f50ccfd39f6bf88573aa43f0c26b))

## [8.30.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.30.0...v8.30.1) (2026-11-15)

### 🐛 Bug Fixes

* **billing:** recording an invoice's plan and period works on the database again, so the invoice backfill and the Stripe invoice webhook no longer fail; the admin companies list returns the plan's price name (nickname, else product name) in subscriptionPlanName for every plan, not only uncommon ones ([b059d97](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b059d97a9d0fc12c7ea2412dd04edcc2fa0625b3))

## [8.30.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.29.0...v8.30.0) (2026-11-15)

### 🚀 Features

* **billing:** administrators get two routes for one company's billing, its subscriptions (current one first, or with oneTime=true its old extra-page purchases) and its invoices with the price each one was for; the admin companies list returns each company's plan, subscription status and next date and is no longer cached; each invoice now records the plan and period it covered, from the Stripe webhook and from a one-off worker backfill of older invoices; StripeInvoice now uses the descriptor and AbstractRepository, keeping every exported name and method signature ([773d4d6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/773d4d6c2cf1e9c692de2d2b8f7836c3d6c132d8))

## [8.29.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.28.1...v8.29.0) (2026-11-15)

### 🚀 Features

* **analytics:** admin analytics reports take an audience, visitors or users, instead of a section; a session counts as users when its account existed before the visit started, so a signup visit stays with visitors; the breakdown adds an exit dimension, ranks pages by page views and entry and exit pages by sessions; the daily roll-up is stored per audience, so one visitor is no longer counted twice on a summarised day; the retention cron flags the returning-user sessions of deleted users so they stay with users; the daily-uniques endpoint, entities and repository are removed ([6dd9cd8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6dd9cd8a00fff0dca72304bebf84ad94f4bead09))

## [8.28.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.28.0...v8.28.1) (2026-11-15)

### 🐛 Bug Fixes

* **chunk:** a chunk job queued with no company, such as a how-to reindexed by a platform administrator, no longer runs the company AI and credit checks and is indexed; before, every such job failed on a Company lookup with no id ([1326d63](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1326d6304ba78a9aecad267c372c3263ff15cdcf))

## [8.28.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.27.0...v8.28.0) (2026-11-14)

### 🚀 Features

* **lists:** find and findByRelated take sortExpressions, code-written ORDER BY expressions for sort fields that are not a plain property (a rank), used in both the plain and the search order; without it the query is the same as before ([3c809e3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3c809e3efd45d9880dad9149e34c49439228a3f2))

## [8.27.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.26.0...v8.27.0) (2026-11-13)

### 🚀 Features

* **assistant:** a user message can carry a clientContext of string values, stored on the message and passed with the thread and message ids to the seed providers and operator tools of its turn; an app can narrow the tools of an operator turn by binding OPERATOR_TOOL_FILTER; a follow-up turn of a thread bound to a resource now stays scoped to it, because the binding is read as the JSON:API type and not the lowercased label; the final reply of an operator turn can state facts from the seed context ([c3d313d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c3d313d12f7c7ed0a9899053e584fde2cb2e984f))

## [8.26.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.25.0...v8.26.0) (2026-11-12)

### 🚀 Features

* **graph,jsonapi:** a reverse relationship with no declared cardinality is now "many" instead of a copy of the forward one; JSON:API meta leaves out an edge property the edge does not store on to-one relationships too, and sends no empty meta; services gain findRecordsByIds, and read_entity includes and traverse read related records once per type; a Chunk reads its score only from a chunk_score column; readScalars throws on an integer too large to read exactly; projectNodeOmitting rejects a bad alias and a property the node does not store is absent, not null; ExternalSourceUnavailableError takes retryable (default true); docs/UPGRADING.md lists what changed ([ad692ef](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ad692ef3f3cdb385459e14d7b28420f03153a2dd))

## [8.25.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.24.0...v8.25.0) (2026-11-12)

### 🚀 Features

* **lists:** list endpoints accept a JSON:API sort (?sort=-name,createdAt) on the fields a descriptor marks sortable: true, plus createdAt and updatedAt, and answer 400 for any other field; text sorts ignore case; every list order ends with the row id, so pages never repeat or skip rows; the content list orderBy accepts only one field and an optional ASC or DESC (400 otherwise) instead of passing the value into the query; the admin companies list is ordered by name; the users, roles, companies, content, notifications, waitlist, Stripe products, prices and coupons, blog, email automations and blasts, how-tos and referrals lists declare their sortable fields; adds AbstractService.parseSort, parseJsonApiSort, buildListOrderByClause and codeOrderBy ([6211668](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6211668afacb036888ba1be31aacaa97e3040cd6))

## [8.24.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.23.0...v8.24.0) (2026-11-11)

### 🚀 Features

* **graph,llm:** traverse and read_entity now pass findRelatedIds the relationship they ask for, with its name and direction (out, in, or both for a polymorphic one), so a source can tell a relationship from its reverse when both use one Cypher label; apps that implement findRelatedIds must read relationship.direction instead of both sides of the label; LLMService throws LLMContentFilterError, with the refused stage (prompt or output), when the provider content filter refuses a call, instead of a wrapped "LLM service error: ..."; a tool can throw ToolLoopAbortError to end the tool loop, and the caller gets that error unwrapped with the usage of the rounds already made recorded ([df520a8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/df520a81bb43c889f6d5944bd9bedabbfd6dc70f))

## [8.23.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.22.0...v8.23.0) (2026-11-11)

### 🚀 Features

* **graph:** the reverse side of a relationship can declare its own cardinality (one law, many articles) instead of copying the forward one; read_entity includes and traverse use an external source's own related ids when it supplies them; search_entities returns the warnings a service gives with its records; a filter error lists only the fields that accept a filter, with their operators, and the sortable fields; describe_entity over MCP returns the structured fields next to the text schema; adds Neo4jService.readScalars for rows of scalar columns and AbstractRepository.projectNodeOmitting to read whole nodes without shipping a large property; JSON:API meta leaves out null edge properties ([a1fced9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a1fced928d8c1dc057a10b2e3f58fc0afc280e73))

## [8.22.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.21.1...v8.22.0) (2026-11-09)

### 🚀 Features

* **auth:** in waitlist mode, a sign-up from an invite takes the Terms date and marketing choice from the waitlist entry and ignores what the client sends; an email sign-up from an invite now creates the account active, sends no activation email, clears the activation code and runs the activation steps (trial, admin notice, USER_ACTIVATED_EVENT); an invite whose entry has no Terms on record gets 403, and a sign-up without an invite and without termsAcceptedAt gets 400; POST auth/register reads x-language; a pending OAuth sign-up reports hasInvite; POST auth/oauth/complete now takes a JSON:API body (type auth, id = the pending id, optional consent attributes) checked by the new AuthPostOAuthCompleteDTO, so apps must take the matching nextjs-jsonapi release with this one; termsAcceptedAt and marketingConsentAt must be ISO dates; adds WaitlistService.findUsableInvite ([0e3f68c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0e3f68c37a84cf301f587cb89193ebdbab8729b8))

## [8.21.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.21.0...v8.21.1) (2026-11-07)

### 🐛 Bug Fixes

* **images:** an external image link is now any value starting with http:// or https://, stored as is; Google and Discord sign-in no longer add a "~" in front of the picture link, and the user avatar, blog cover and blog category image fields, the client key check and account deletion recognise the plain link, so saving a profile whose avatar came from Google or Discord no longer fails with 403 "You cannot reference this file."; apps must strip the leading "~" from stored User.avatar, BlogPost.coverImage and BlogCategory.image values before taking this version ([9741495](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9741495dc5958be9adc3cf5dc64666ef8a42e8c4))

## [8.21.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.20.0...v8.21.0) (2026-11-07)

### 🚀 Features

* **stripe-trial:** an app can set auth.trialOnActivation to false so sign-up and OAuth activation start no trial (the default still starts one); TrialService.startTrialInRequest starts the trial inside a request and reports trialing, already-subscribed, no-trial-price or not-trialing, cancels and deletes a subscription Stripe did not create as trialing, and adds the trial price's features to the company before answering; a company whose earlier trial attempt left a Stripe customer but no subscription now gets its trial on retry instead of being skipped for good; createSubscription takes an optional Stripe idempotency key and returns the local subscription it created ([0a4c5b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0a4c5b18fe1df863f6f11ab97a7a5f186e220f52))

## [8.20.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.19.3...v8.20.0) (2026-11-07)

### 🚀 Features

* **auth:** a signed-in user can now connect a Discord account to the user they already have; POST discord-connect-intents sets an HttpOnly discord_connect cookie and answers with the launch route, the Discord callback attaches the account to that intent only when the browser carries the cookie and returns a one-time confirmation token, and POST discord-connect-confirmations links it in the user's own company only when the same user confirms; GET discord-connections/:id tells the caller whether they are connected and as whom; an app can refuse users through the optional DISCORD_CONNECT_POLICY hook; Discord login no longer replaces a picture the user uploaded or took from another provider ([09e33c1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/09e33c123ead56a09e6c7526fde60c4b0b2b0af6))

## [8.19.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.19.2...v8.19.3) (2026-11-05)

### 🐛 Bug Fixes

* **analytics:** the page-view beacon now listens on POST /wayfinding instead of /analytics/events, because the EasyPrivacy rule /analytics/event (on by default in uBlock Origin) blocked every page view from visitors with a blocker; update nextjs-jsonapi to the matching release ([b5768e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b5768e291d388ad4891ef96d617fd48a7dc35e4b))

## [8.19.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.19.1...v8.19.2) (2026-11-05)

### 🐛 Bug Fixes

* **offline-change-set:** a DELETE queued after an edit of the same record in one change set is checked against the record as that edit left it, so the device's own edit no longer refuses the delete as changed on the server; a change by someone else still does ([d02aad4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d02aad492d6566eab766dd3c4cc4e8de5a993adc))

## [8.19.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.19.0...v8.19.1) (2026-11-04)

### ♻️ Chores

* re-release the 8.19.0 changes, which never reached npm because GitHub returned an error while the release was being pushed ([f95f462](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f95f4625470b4cdbac265a93c101d2acf9d81b2d))

## [8.19.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.18.0...v8.19.0) (2026-11-04)

### 🚀 Features

* **neo4j:** findByRelated takes an optional extraWhere, a parameterised WHERE condition on the entity node written by the calling service and AND-ed with the request filters in both the normal and the full-text query, so a list can be narrowed by a rule the generic filters cannot express; its values always go in params, and leaving it out builds the same query as before (WYR-52) ([980b1f9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/980b1f9e8a97322d943beb305d987e4ab1791e28))

### 🐛 Bug Fixes

* **bootstrap:** behind a reverse proxy request.ip is now the client's address from X-Forwarded-For instead of the proxy's, so the rate limiter gives every user their own budget instead of one shared by everyone; only a proxy on a private network (loopback, link-local, private ranges) is trusted, so a client connecting directly from the internet cannot fake its address, and TRUST_PROXY sets another list or false to trust nothing ([2c810d1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2c810d169417680a189856516e931fb9741a2f06))

## [8.18.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.17.0...v8.18.0) (2026-11-04)

### 🚀 Features

* **analytics:** the nightly retention job now stores each day's unique visitors and unique users, counted once across website and app, before it deletes that day's raw sessions, and a new administrator endpoint, analytics/administration/daily-uniques, returns one row per day of a date range with those two counts, taken from the stored day, else from the raw sessions, else empty for a day summarised before this change, else 0 (WYR-53) ([9aef3e9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9aef3e90f27bdd16e080388cf11dea8bb0b45680))

## [8.17.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.16.1...v8.17.0) (2026-11-02)

### 🚀 Features

* **email:** automations and blasts declare a purpose, Service or Marketing; Marketing reaches only people with marketing consent who have not opted out, checked on entry and before every send, Service reaches everyone and its footer says why with a stop link for that automation only, unsubscribing from everything now stops Marketing only, and administrators can search and add users or waitlist entries to an automation (WYR-45) ([f9dd8db](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f9dd8db5453ed7b33ef25645cc7987a2cfd40ea2))

## [8.16.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.16.0...v8.16.1) (2026-11-02)

### 🐛 Bug Fixes

* **chunker:** import only natural's tokenizers, so loading the package no longer replaces the global Math.sign with one that returns 1 for 0 ([a44de5b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a44de5b57ebac617fa217c3779d3b755e2800080))
* **drift:** DriftModule no longer provides its own CompanyRepository, so an app with an extended company descriptor stops rebuilding company_search_index on every boot ([f621a7b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f621a7b42d3a23223d1b5e38a91668dccf02156b))

## [8.16.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.15.1...v8.16.0) (2026-11-02)

### 🚀 Features

* **offline:** opt-in offline support: bootstrap({ offline }) receives change sets made offline, replays them through the app's own routes, merges them with what changed meanwhile, and lists read updatedSince for incremental downloads ([c7d3cd5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c7d3cd511e57d94f2f19910bcc2f6525eac4401a))

## [8.15.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.15.0...v8.15.1) (2026-11-02)

### 🐛 Bug Fixes

* **chunker:** the PDF garbage check measures letters against non-space, non-digit characters, so legal text full of dates and amounts is no longer sent to OCR ([7c9302c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7c9302cde09f1deda8c1439c987384b9d85dff1d))

## [8.15.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.14.0...v8.15.0) (2026-10-31)

### 🚀 Features

* **cache:** key cached responses by the request language, so a reply in one language is never served to a request in another ([615b08b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/615b08be944fee65bfad377954d6cc70c93a8f6b))

### 🐛 Bug Fixes

* **neo4j:** rebuild a full-text index at boot when its labels or fields have changed ([b95fd61](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b95fd61cfc0e1ce73a52135d0baa998fb94ab38e))

## [8.14.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.13.0...v8.14.0) (2026-10-30)

### 🚀 Features

* **referral:** record how each referral happened, every invite email and link visit, and serve an administrator referral report ([624889f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/624889f5cb8d8134f7ff6170dd16e99ef5b235ae))

## [8.13.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.12.1...v8.13.0) (2026-10-29)

### 🚀 Features

* the chunker reads a whole notes document or archive as notes, and nested zips share one zip-bomb budget ([863f8d9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/863f8d9e65d820339cac6366edf97b82855c900b))

## [8.12.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.12.0...v8.12.1) (2026-10-28)

### 🐛 Bug Fixes

* **s3:** wait 30 s for a slow S3 answer and guard the body read ([d6b0eab](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d6b0eab4c9eddfccde51a488b8daec0c2edf18be))

## [8.12.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.11.1...v8.12.0) (2026-10-28)

### 🚀 Features

* an app chooses the layer topic groups are built in with community.scope (per company when omitted), and summaries queued while the worker starts no longer fail ([4be615d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4be615d4ce1bed93dabe6e62132b8380391f8cc8))

### 🐛 Bug Fixes

* an administrator who logs in no longer leaves the anonymous visit from before the login in Analytics ([eada6a3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/eada6a3a909e4473cd2eb5be2650d0d1868adba4))
* the Assistant looks up campaign records without paying for a second lookup pass or an extra formatting round ([71f4114](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/71f41148c136f175a904fd9ddb400fcb338f7c67))
* the Assistant's answer prompt names the refined question in plain quotes instead of backticks ([6fae6fa](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6fae6fa075504cfcfd866ec717c2eee0b2ea9249))
* the Assistant's answer reads the earlier turns of the conversation, so what the user ruled out or corrected a few messages ago still holds ([8811fcf](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8811fcfc326c9081c797b430bc9b2d38aab95c81))
* the Assistant's record lookup gets every type description up front in a compact form, so it no longer spends rounds describing types before reading them ([a5d3b78](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a5d3b780e251278a2fb90dd65a726541cfc25554))
* the Assistant's record lookup reports field values exactly as the records hold them, and AI calls on Gemini through Requesty keep working with the new answer tool ([e024706](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e02470640efe99b7e5ceedece0498eb564ccc470))

## [8.11.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.11.0...v8.11.1) (2026-10-28)

### 🐛 Bug Fixes

* a plan change clears a pending cancellation and charges the difference at once ([58befd6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/58befd656e8734ae29ebf7bdce99415b39969979))
* a plan change gives the company the new price's features and credits ([c45afa5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c45afa56b2aa165362b62523c276071aa9464cce))
* a price with 0 credits turns AI off instead of keeping the old credits ([0e7b6b7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0e7b6b70864b6c6ac46b88530cb8be09c65755bf))
* archived prices no longer appear in the plan picker ([5e51948](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5e5194849d287d2bacfb1fa7762d793fbe82a12c))
* invoice webhooks arriving together no longer fail to save the invoice ([d54bcf4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d54bcf42724ed87356880383499d268a7df5bb6d))

## [8.11.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.10.2...v8.11.0) (2026-10-27)

### 🚀 Features

* **assistant:** export the assistant controller and read which content a thread is bound to ([00f42d9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/00f42d970b450082e166f9f92cfe4ec1ff4c75de))
* **chunk:** keep chunks out of the graph, queue them later, and graph them without finalising again ([9f283b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9f283b13f782a6acb984b7f57a36ffc5823119d9))
* **community:** an optional app filter decides which scopes get topic groups, and one scope can be regrouped alone ([44629df](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/44629df81bdb0cdc3696aed0701fb876ddf396b7))
* **stripe-subscription:** a plan change removes the features the new price does not grant ([4b2e8a8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4b2e8a8988cc0d608fca8eb03b0daca629155ee8))

## [8.10.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.10.1...v8.10.2) (2026-10-27)

### 🐛 Bug Fixes

* **s3:** the health check and sweep S3 clients time out too ([b54b9f2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b54b9f21d8fe2ff0d6e88960d1ae98c8ed47a47c))

## [8.10.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.10.0...v8.10.1) (2026-10-27)

### 🐛 Bug Fixes

* **s3:** S3 clients time out instead of waiting forever on a dead connection ([9354a6e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9354a6e5649c097379bb174212ddf2a33478f7c6))

## [8.10.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.9.0...v8.10.0) (2026-10-27)

### 🚀 Features

* **email-blast:** administrators send one email now to everyone with marketing email on ([fd77667](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fd77667f9ba0a4b8163eceac7bc95ad32505ce7c))

## [8.9.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.8.0...v8.9.0) (2026-10-26)

### 🚀 Features

* **mcp:** hide write tools on read-only servers and report an unreachable source as unavailable ([fca8e77](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fca8e774d920b80ed1dd6b01649834f4369335e1))

## [8.8.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.7.0...v8.8.0) (2026-10-26)

### 🚀 Features

* **company:** store the trial end and record referrals while the program is off ([659f5df](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/659f5dfecca2dcb2bb82f4bb358a9eade1480bbc))

## [8.7.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.6.0...v8.7.0) (2026-10-26)

### 🚀 Features

* **stripe-subscription:** find open trials ending in a window ([4f713e6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4f713e680d746e003da3c6301dc5aae9cfb56440))

## [8.6.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.5.0...v8.6.0) (2026-10-26)

### 🚀 Features

* **account-deletion:** let users delete their account after a grace period ([5fb8d77](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5fb8d779e07e5c9d3ff85e08b2a3e0ac417a7ca9))

## [8.5.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.4.0...v8.5.0) (2026-10-26)

### 🚀 Features

* **auth:** let an app approve Discord sign-ups with a registration pass ([af07c52](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/af07c52c388800cfbbd87ca60c7accb344e21d14))

## [8.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.3.0...v8.4.0) (2026-10-25)

### 🚀 Features

* **assistant:** notify an optional app listener once per user message ([1068a2a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1068a2a3601a637748d2d20ba1b9259b1b78ed4d))

## [8.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.2.0...v8.3.0) (2026-10-25)

### 🚀 Features

* **billing:** warn company admins once per period when AI credits run low ([68c2071](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/68c20718d75b7ae30015550532c6668eeefb69ee))

## [8.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.1.0...v8.2.0) (2026-10-25)

### 🚀 Features

* **analytics:** keep the visit in one session when the visitor accepts cookies ([a767cf7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a767cf7d346ca4a71478f99f406f8891548aa4c1))

### 🐛 Bug Fixes

* **analytics:** count excluded users' public page views as anonymous ([62e0004](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/62e0004f10c1fe88db4cd99c0f46d29a82447246))

## [8.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v8.0.0...v8.1.0) (2026-10-25)

### 🚀 Features

* **analytics:** exclude page views by role or user id ([e0281ee](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e0281eeedec1d0cef96b0e8e09898dc6cff5eb78))

## [8.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v7.1.0...v8.0.0) (2026-10-24)

### ⚠ BREAKING CHANGES

* **stripe:** StripeSubscription's entity/model/map/serialiser exports are
replaced by StripeSubscriptionDescriptor (entities/stripe-subscription); the
subscription's price relationship is named stripePrice (was price); the admin
service's create is createSubscription; the pause and resume routes, DTOs and
service methods are removed.

Claude-Session: https://claude.ai/code/session_01BCLBwynYqcW9RZoRp5Ycbd

### 🚀 Features

* **stripe:** failed-card grace, billing emails and the subscription framework shape ([ecc2d3b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ecc2d3b6500720e6ddf82004ed6a43b74435dc9b))

## [7.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v7.0.0...v7.1.0) (2026-10-24)

### 🚀 Features

* **stripe:** @Audit checks the request too, route metadata kept on wrapped handlers, coupon clean-ups ([2ff9841](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2ff984151be85cc1c0878e8bd5a5019167fe404c))

## [7.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.9.0...v7.0.0) (2026-10-24)

### ⚠ BREAKING CHANGES

* **stripe:** @ValidateId and @CacheInvalidate(meta, "<id>") now throw when
the class loads if the handler does not receive the request (@Req() or
@Request()). Before, both silently did nothing on such handlers: the cache was
never invalidated and a URL/body id mismatch was never refused. Add a request
parameter to every handler that uses them.

Claude-Session: https://claude.ai/code/session_014Ghc7phECDEwwKqYiTKmcA

### 🚀 Features

* **stripe:** discount codes, the founding-GM price and safer subscription payments ([5854301](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/58543011636163c9900d9d200af33f98e4c100c8))

## [6.9.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.8.0...v6.9.0) (2026-10-24)

### 🚀 Features

* **stripe:** charge one-time purchases through an invoice ([d648ac4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d648ac4431e2451e1b44ac65d5b4aba0cfc56395))

## [6.8.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.7.0...v6.8.0) (2026-10-23)

### 🚀 Features

* **blog:** platform blog foundation ([335d499](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/335d499770a600e562357c5bed21f4beb6656919))

## [6.7.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.6.2...v6.7.0) (2026-10-23)

### 🚀 Features

* **rbac:** opt-in module permission gate ([fd43d4c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fd43d4cbec37ec028cf430c92004c271ebef8a61))

## [6.6.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.6.1...v6.6.2) (2026-10-22)

### 🐛 Bug Fixes

* **security:** token classes, OAuth re-checks, admin-only chunk rebuild, safe object serving, parser limits ([31503c6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/31503c6d27e85254f8a59933ff3f0f6be1d7c90b))

## [6.6.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.6.0...v6.6.1) (2026-10-22)

### 🐛 Bug Fixes

* **security:** a second descriptor can no longer loosen a label's relationship rule ([d236e6d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d236e6d29bd15f2a94afe142008729fbd0eb5f98))

## [6.6.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.5.2...v6.6.0) (2026-10-22)

### 🚀 Features

* **security:** company check on every relationship write ([d947afe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d947afe774507b049d777df150dc9f66b44b4f13))

## [6.5.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.5.1...v6.5.2) (2026-10-22)

### 🐛 Bug Fixes

* **security:** block orderBy injection, guard the rbac dev editor, protect immutable fields on PATCH ([f6c7862](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f6c786248e8d2263e452237afc73ae5a09d83055))

## [6.5.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.5.0...v6.5.1) (2026-10-21)

### 🐛 Bug Fixes

* **security:** close authorization holes in users, roles, sessions, sockets and storage ([d159d3b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d159d3b261370ae31c2e00755b2796d0bb696b06))

## [6.5.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.4.0...v6.5.0) (2026-10-21)

### 🚀 Features

* **auth:** carry the request language on the user-activated event ([4a80681](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4a80681c6fc66078755503ee2b80fca713e42bee))

### 🐛 Bug Fixes

* **search:** rank vector candidates over the company's own nodes ([cbd92d3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cbd92d3000f6a6d261a8fc9939945c75dd93775f))

## [6.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.3.0...v6.4.0) (2026-10-21)

### 🚀 Features

* **email-automation:** trigger-driven email automations with hourly worker sender, one-click unsubscribe and opt-out ([8a27752](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8a27752cd50874204bf5d9b11baf338130b4da2a))

## [6.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.2.0...v6.3.0) (2026-10-20)

### 🚀 Features

* **waitlist:** store sign-up source on waitlist entries and users, bind invites to the invited email ([5525de8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5525de830a942b692b08e299c28044e6e5dbcb52))

## [6.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.1.3...v6.2.0) (2026-10-20)

### 🚀 Features

* **mcp:** external-source filter capabilities, resolve_entity types, ping tool, generated fields, tool errors as MCP errors ([a68b5f3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a68b5f3cfe4fab61edaf976a846684e126919ce8))

## [6.1.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.1.2...v6.1.3) (2026-10-20)

### 🐛 Bug Fixes

* **stripe-price:** import stripeProductMeta directly, not via the stripe-product barrel ([43049a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/43049a92387776cb404b798c3153962d9115bee2))

## [6.1.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.1.1...v6.1.2) (2026-10-18)

### 🐛 Bug Fixes

* **isolation:** enhance LOCATION_STUB_PATTERN to handle additional location replacement cases ([e70c2d8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e70c2d8a026ac61cc2fbbc2c65c4dccdab6fe5a3))

## [6.1.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.1.0...v6.1.1) (2026-10-18)

### ⚡ Performance Improvements

* **tests:** reuse workers across spec files ([09418a8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/09418a8d02161fcf8a99790cb65a5a1d99347fdd))

## [6.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v6.0.0...v6.1.0) (2026-10-18)

### 🚀 Features

* **cors:** optional trusted-origins resolver for CORS and S3 frame-ancestors ([5ad0ea2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5ad0ea2843618dfc7ae02322459527568cddfd15))

## [6.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.4.2...v6.0.0) (2026-10-18)

### ⚠ BREAKING CHANGES

* **jsonapi:** every document-returning service method listed above changed
its declared return type to `Promise<JsonApiSingleDocument>`,
`Promise<JsonApiListDocument>` or `Promise<JsonApiDocument>` (`| null` and
`| void` unions kept). Subclasses that override these methods with
`Promise<JsonApiDataInterface>` no longer compile (TS2416), and resource-shaped
mocks (`{ type, id, attributes }`) passed to `mockResolvedValue` must become
documents (`{ data: { type, id, attributes } }`). Apps that exclude `UserModule`
must also exclude `ResponseLanguageModule` and provide `ResponseLanguageService`
themselves.

### 🚀 Features

* **jsonapi:** typed JSON:API document returns ([825c726](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/825c726b38574ce4692bf00bec83eb125110ad24))

## [5.4.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.4.1...v5.4.2) (2026-10-18)

### 🐛 Bug Fixes

* **user:** reject user creation without a company, skip empty updates ([fc057dd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fc057dd9ab75d9f87c5981a101575c2ec942dee2))

## [5.4.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.4.0...v5.4.1) (2026-10-17)

### 🐛 Bug Fixes

* **tests:** format render function for better readability in email service tests ([cff17a0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cff17a007d7b49dcaac20f7e2cbfdf3db22e78a9))

## [5.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.3.0...v5.4.0) (2026-10-17)

### 🚀 Features

* **i18n:** opt-in response language for users, AI and emails ([da2297e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/da2297ec63021f23f9b0e6f90dc6c3f950a956b2))

## [5.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.2.0...v5.3.0) (2026-10-17)

### 🚀 Features

* **neo4j,s3:** unbound request context and servable-key policy ([275aa0c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/275aa0c3b23bd44af77cea01ec52f23f98a078e8))

## [5.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.1.0...v5.2.0) (2026-10-15)

### 🚀 Features

* **s3:** inline-under-name object links and per-token upload limit ([0dc3cfe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0dc3cfefdd41d66c6141ea72013f69d3220df5e8))

## [5.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.0.2...v5.1.0) (2026-10-15)

### 🚀 Features

* **s3:** let the app decide which keys may get permanent links ([a15b18e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a15b18e960a1a5c926e96d62e9da68f2472f58b3))

## [5.0.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.0.1...v5.0.2) (2026-10-15)

### 🐛 Bug Fixes

* **s3:** format contentDispositionInline for better readability ([d3c7449](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d3c7449c3146477da143dad2ab2f340d629567dd))

## [5.0.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v5.0.0...v5.0.1) (2026-10-15)

### 🐛 Bug Fixes

* **s3:** name object downloads after their key ([9a069ba](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9a069ba5c39c0a737be1c2b6278ed80ebb14b61d))

## [5.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.18.0...v5.0.0) (2026-10-15)

### ⚠ BREAKING CHANGES

* **mcp:** every unscoped described entity descriptor must declare `tenancy`;
`UserModulesRepository.findModuleIdsForUser` takes `(userId, companyId)`;
`coerceSort` returns `{ sort } | { error }`; `MatchMode` gains "substring".

### 🚀 Features

* **mcp:** tenancy rule for unscoped entities, strict graph-tool filters, fair cross-source ranking ([64773a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/64773a9471f5fa67e581407b3b641547e88829d2))

## [4.18.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.17.3...v4.18.0) (2026-10-14)

### 🚀 Features

* **s3:** optional at-rest encryption with api-served signed object links ([c6bb642](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c6bb6423bd533b869a0256e8984a1eccfe3d0f6f))

### 🐛 Bug Fixes

* **bootstrap:** drain job intake before closing connections on shutdown ([d371bed](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d371bed62ebf3b1a501c05784a6eb6277dbb9590))
* **s3:** cache object links, reject bad token keys, name missing keys ([1adc8dc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1adc8dcd45c36ba63136b660ed3ef5f7515472c1))

## [4.17.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.17.2...v4.17.3) (2026-10-13)

### 🐛 Bug Fixes

* **llm:** keep openrouter on chat completions ([a636fdd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a636fdd8a3d7df1949d56ce84fc265d7be60939f))

## [4.17.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.17.1...v4.17.2) (2026-10-09)

### 🚨 Tests

* **assistant:** assert mock calls in the test that makes them ([6eedae2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6eedae2a5a6c0b63129a7389aab215e298049242))

### ♻️ Chores

* **deps:** fleet dependency sweep 2026-10-09 ([237ebd8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/237ebd827f80dd55896ccfff82cd3692041e6f72))

## [4.17.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.17.0...v4.17.1) (2026-10-08)

### 🐛 Bug Fixes

* **entities:** convert datetimes stored with a named zone ([d8e5572](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d8e55726fb5516c51ba1b1a481130d132d463d47))

## [4.17.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.16.1...v4.17.0) (2026-10-07)

### 🚀 Features

* **agents:** add detail-only fields an entity's service fills on read_entity ([803e9d7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/803e9d701cb49eeb73eead596cd97beb0fd18573))

## [4.16.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.16.0...v4.16.1) (2026-10-04)

### 🐛 Bug Fixes

* **audit:** never audit administrators and never let an audit write crash the process ([0425f40](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0425f408af3cea55f6246a8a0a9abdb0c933f1d7))

## [4.16.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.15.0...v4.16.0) (2026-10-04)

### 🚀 Features

* **s3:** make the signed URL signing window configurable ([5add74a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5add74a175b49d7efdcba2bce5c3c1dc836d7f47))

## [4.15.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.14.0...v4.15.0) (2026-10-03)

### 🚀 Features

* **analytics:** add the opt-in first-party analytics foundation ([dee4d7c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/dee4d7cab1857d59289c392621c0febaba60ca69))
* **config:** read the analytics switch and limits from ANALYTICS_* environment variables ([2bcc9f3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2bcc9f3133673ff1f5140c9d5840d476c82bee7a))

## [4.14.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.13.0...v4.14.0) (2026-10-03)

### 🚀 Features

* **s3:** enhance signed URL generation with stable signing window and custom TTL ([2d8e67a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2d8e67a5e2a8e97da4a5adff9451af5b7e2a57dc))

## [4.13.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.12.0...v4.13.0) (2026-10-02)

### 🚀 Features

* **graph:** add GraphCatalogService to manage descriptor cataloging ([53014c5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/53014c5fdef4a0e4c5229eeeb81602e01b06aeff))

## [4.12.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.11.0...v4.12.0) (2026-10-02)

### 🚀 Features

* assistant scopes, OAuth app scopes, external entity sources ([447c517](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/447c5171b0d307af9b85a4f2f0dfa5df66dcad07))

## [4.11.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.10.0...v4.11.0) (2026-09-27)

### 🚀 Features

* **llm:** add venice.ai as a provider for chat, embeddings and images ([e2cd398](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e2cd39887108757c0931d7bf9bf6b0548478af72))

### 🐛 Bug Fixes

* **config:** update AI_REGION and AI_ALLOW_FALLBACKS inheritance logic for tiers ([8eb0930](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8eb0930e2f123d24b59399ae93648548c0210937))

## [4.10.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.9.1...v4.10.0) (2026-09-22)

### 🚀 Features

* **company:** let hasAvailableCredits take an amount already in credits ([d7aee3a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d7aee3ab31f81973b8e8fd47347283bbffd42bd7))

## [4.9.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.9.0...v4.9.1) (2026-09-21)

### 🐛 Bug Fixes

* **chunker:** stop writing presigned URLs into markdown chunks ([ba3d4ec](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ba3d4ecbc659a7e2619697d9d3b66da5ded4276d))
* **company:** skip credit billing when no company is in context ([4c0feb5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4c0feb5f73da78a5d453282e16805ecb11fa5b05))
* **llm:** make the salvage ladder survive array content and truncation ([9a589c2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9a589c2f1c484c9d35d900827d64216fa32cec63))

## [4.9.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.8.0...v4.9.0) (2026-09-17)

### 🚀 Features

* add audio diarization service and tests ([095b423](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/095b4235354f44e97c9c94d75d8381bec079a1a4))

## [4.8.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.7.0...v4.8.0) (2026-09-16)

### 🚀 Features

* **blocknote:** add isDocumentEmpty and emptyRichTextToNull helpers ([263b5a8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/263b5a82de42f3589b54a9bb670629a041a36a9b))

## [4.7.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.6.0...v4.7.0) (2026-09-15)

### 🚀 Features

* **how-to:** convert guide markdown fully and pass the request to decorated handlers ([a0d7e3d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a0d7e3d03c7c0bc3de23c081d659f4ad9d2a424f))

## [4.6.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.5.0...v4.6.0) (2026-09-14)

### 🚀 Features

* **handbook:** let an index name its own sections ([f3fa7f8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f3fa7f845577bcc96bf686e70e2af3f13887e379))

## [4.5.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.4.0...v4.5.0) (2026-09-14)

### 🚀 Features

* **handbook:** handbook foundation with RAG-backed ask, plus how-to reindexing ([bac8ac4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bac8ac423152b82ae9e5e973ed41d0b5ae004c41))

## [4.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.3.2...v4.4.0) (2026-09-14)

### 🚀 Features

* **core:** forward structured filters through findByRelated ([6df52fb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6df52fb3c5cd6e3888f266a6238aac9913418960))

## [4.3.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.3.1...v4.3.2) (2026-09-13)

### 🐛 Bug Fixes

* **model-manager:** persist the configured model version in download metadata ([f6553da](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f6553daef6d12395309aba2b74b8b6bfc26fbbee))

## [4.3.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.3.0...v4.3.1) (2026-09-12)

### 🐛 Bug Fixes

* **tests:** format BlockNote document structure in entity write tests ([1fcef1b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1fcef1be336a5995a257ebd0ad97e02522c28e3a))

## [4.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.2.0...v4.3.0) (2026-09-12)

### 🚀 Features

* **operator:** name-resolved approvals, writable allow-lists, DTO write path ([cc1a0f4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cc1a0f4b6b7734893a12e1a61626918e053de819))

## [4.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.1.4...v4.2.0) (2026-09-08)

### 🚀 Features

* **email:** add sendRendered to send pre-rendered html through the configured provider ([0d87c85](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0d87c85786426a7f549100ef8ef85336f8841520))

## [4.1.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.1.3...v4.1.4) (2026-09-01)

### 🐛 Bug Fixes

* **summariser:** coerce array content parts to text instead of String() ([e95571d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e95571d0502c412318fde85736716fbc2370b2dd))

## [4.1.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.1.2...v4.1.3) (2026-08-31)

### 🚨 Tests

* add fulltext search term scoping for platform administrators in UserRepository ([5bc3b41](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5bc3b4155b5a7fc81f67490a1a897a8299133a19))

## [4.1.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.1.1...v4.1.2) (2026-08-31)

### ♻️ Chores

* drop unused bindings flagged by no-unused-vars ([4d80f38](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4d80f38378c6cfdcc9cd959eadbdcf2b7825bc84))

## [4.1.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.1.0...v4.1.1) (2026-08-31)

### ♻️ Chores

* **deps:** remove the TypeScript 6 deprecation hatch ([f4c4c65](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f4c4c6590b1c0466f226e70342957d6bd720704b))

## [4.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v4.0.0...v4.1.0) (2026-08-31)

### 🚀 Features

* **reasoning-content-fetch:** enhance error handling for response body reads ([456e5c2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/456e5c2d8538016ecc0972693547b28ff8459780))

## [4.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.3.1...v4.0.0) (2026-08-31)

### ⚠ BREAKING CHANGES

* **deps:** peerDependencies now require @nestjs/* ^12. Consumers
still on NestJS 11 must remain on 3.x. Requires Node >= 20.19 (or >=
22.12 on the 22.x line) and TypeScript 6.

Claude-Session: https://claude.ai/code/session_01Wba98Y5hPFXesiFnvTUjya

### 🚀 Features

* **deps:** require NestJS 12 and TypeScript 6 ([d11e0a0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d11e0a01d15b2f3f6bf9cb778ca4d9ff51ab1790))

## [3.3.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.3.0...v3.3.1) (2026-08-27)

### ♻️ Chores

* **deps:** dependency sweep 2026-08-27 ([79276ef](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/79276ef78c78217e91ffea6bb18cb7040eacfbd1))

## [3.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.2.4...v3.3.0) (2026-08-26)

### 🚀 Features

* **discord-user:** findByUserId — resolve the linked Discord account from a platform user ([5054ad9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5054ad980b72d9f241420d49277d17e2121286e1))

## [3.2.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.2.3...v3.2.4) (2026-08-25)

### 🐛 Bug Fixes

* **jsonapi:** resolve injectServices lazily, not in the serialiser constructor ([aaaa956](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aaaa95607d92d8f5205d424457cae210e895d60d))

## [3.2.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.2.2...v3.2.3) (2026-08-25)

### 🐛 Bug Fixes

* **release:** restore the pinned conventional-changelog preset ([bac339c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bac339c0980ee403842e02e43d0ac35fc2f7ce40))

### ♻️ Chores

* **deps:** dependency sweep 2026-08-25 ([d139499](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d13949964fe3cdac0c701c1f9ea8349045b218be))

## [3.2.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.2.1...v3.2.2) (2026-08-24)

### 🚨 Tests

* pin SWC as the only TypeScript transform, and use vitest eslint globals ([3f8c7fe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3f8c7fef1246bba5c843f490872b92acb6d7a46f))

## [3.2.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.2.0...v3.2.1) (2026-08-24)

### 🚨 Tests

* **field-formatting:** add regression tests for 12-session traverse payload and optimize payload size ([79a6e5d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/79a6e5d2a67a9fe663df692faf139aa30d19c3ca))

## [3.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.1.1...v3.2.0) (2026-08-24)

### 🚀 Features

* **graph:** staged tool payloads, read dedup, and polymorphic related traversal ([e9e8762](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e9e8762615e140703c6a4b0809e4814f938aa515))

## [3.1.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.1.0...v3.1.1) (2026-08-23)

### 🐛 Bug Fixes

* **auth:** handle email delivery failure during user activation registration ([2226184](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/222618494e6e650e4e7142d47b19cfaed2e3011b))

## [3.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.0.1...v3.1.0) (2026-08-23)

### 🚀 Features

* **graph:** responder.graph tuning knobs, opt-in traversal guard, retry budget enforcement ([4c1ff34](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4c1ff344d5afbce089a1d1b81c73319602b20c29))

## [3.0.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v3.0.0...v3.0.1) (2026-08-23)

### 🐛 Bug Fixes

* **cache:** namespace the cache keys with the queue prefix ([995edad](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/995edad7a88376a7f2da0e5fc50ac7efff2525cc))

## [3.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.15.3...v3.0.0) (2026-08-22)

### ⚠ BREAKING CHANGES

* **graph:** the graph node system prompt no longer carries ERP doctrine
(role line, cents claim, call-economy hint, Account/Person worked example).
An ERP consumer must supply prompts.graphNodeDomain to reproduce previous
behaviour; without a domain layer the prompt is generic but complete.

Claude-Session: https://claude.ai/code/session_01HuKUg5od6NViS83dYFt76F

### 🚀 Features

* **graph:** split graph node system prompt into domain-free kernel plus app domain slots ([4f2ec63](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4f2ec631c2c8dc8da8ee15ca3c756510ed4df6bd))

## [2.15.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.15.2...v2.15.3) (2026-08-22)

### 🐛 Bug Fixes

* **release:** update action versions for improved stability ([091edc2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/091edc2b8f3536a5bedf011846f0e2c30dba8691))

## [2.15.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.15.1...v2.15.2) (2026-08-22)

### 📦 Code Refactoring

* **tokenusage:** simplify _adminQuery method signature ([d8e217a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d8e217aaf60fb2a84aca68bbfa0ecb1b9ae0d991))

## [2.15.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.15.0...v2.15.1) (2026-08-22)

### 🐛 Bug Fixes

* **tokenusage:** stop the admin dashboard inheriting the caller's CLS company ([d2ad73b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d2ad73b9ab380ce760991c371885821a68009733))

## [2.15.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.11...v2.15.0) (2026-08-22)

### 🚀 Features

* **contextualiser:** scope-first retrieval rework — source-text notebook, call budget, shed-widening trim ([0614bab](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0614babf9512c1bd86ab58bf6322b396f19b9fdc))

## [2.15.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.11...v2.15.0) (2026-08-22)

### 🚀 Features

* **contextualiser:** `notebook[].content` now carries source text rather than an AI-written paraphrase — same type, deliberately different content
* **contextualiser:** retrieval selection reworked — results are ordered by relevance, key concepts are reranked by index, and `NOTEBOOK_BUDGET_CHARS` is the single bound on what reaches the answer
* **agents:** token-ledger accounting corrected — a node now returns a delta rather than accumulated state

There are no public signature changes.

## [2.14.11](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.10...v2.14.11) (2026-08-22)

### 🐛 Bug Fixes

* **llm:** promote a JSON payload the provider delivered as `reasoning` ([3383489](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/338348913a91494bc623bdb2acb7d8e5932060b3))

## [2.14.10](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.9...v2.14.10) (2026-08-21)

### 🐛 Bug Fixes

* **auth:** await the three 204 handlers that reported success on failure ([e34cbd0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e34cbd0f418394cf6790c3ed241e9abbfb27446f))

## [2.14.9](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.8...v2.14.9) (2026-08-21)

### 🐛 Bug Fixes

* **neo4j:** stop raw search terms reaching Lucene's query parser ([7fb603b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7fb603b534af7f87ceb114e1d226f879651bf925))

## [2.14.8](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.7...v2.14.8) (2026-08-20)

### 🐛 Bug Fixes

* **llm:** simplify expectation for createOpenAICompatible call ([afb16d8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/afb16d8cd1a87f54ac81db7aeba0071a123cd1d6))

## [2.14.7](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.6...v2.14.7) (2026-08-20)

### 🐛 Bug Fixes

* **llm:** send the output schema on streamCall instead of bare json_object ([8f6d3cd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8f6d3cd2b1d041711ca5db16b31358dd7550b282))

## [2.14.6](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.5...v2.14.6) (2026-08-20)

### 🐛 Bug Fixes

* **community-detector:** skip scope roots with no key concepts ([3a23f80](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3a23f80f7fa811527d58f6520d29c3c2b711488b))

## [2.14.5](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.4...v2.14.5) (2026-08-20)

### 🐛 Bug Fixes

* **agents:** confine AI retrieval to the run's scope root ([7100c62](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7100c628810fada99e98007ff5828d308acd9b35))

## [2.14.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.3...v2.14.4) (2026-08-19)

### 📦 Code Refactoring

* **tests:** remove unnecessary blank lines in spec files ([bbfcd02](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bbfcd026c5cf847bd3f1057c5acbef77911463d6))

## [2.14.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.2...v2.14.3) (2026-08-19)

### 📦 Code Refactoring

* **config:** route every env read through base.config ([63b322b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/63b322be1f7b06a8ae96bf289d66de693010f1f1))

## [2.14.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.1...v2.14.2) (2026-08-18)

### 🐛 Bug Fixes

* **audio:** bill transcription from the usage the STT engine reports ([a82cbef](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a82cbefea707ebf4d60d9730fe00624c6d55c897))

### 🛠 Build System

* **release:** pin the changelog preset to the writer-8 line ([409c800](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/409c8000fc20f1c6dff7f72b9d8d075c0d05d949))

## [2.14.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.14.0...v2.14.1) (2026-08-18)

## [2.14.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.13.0...v2.14.0) (2026-08-18)

## [2.13.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.12.0...v2.13.0) (2026-08-18)

## [2.12.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.11.0...v2.12.0) (2026-08-18)

## [2.11.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.10.0...v2.11.0) (2026-08-17)

## [2.10.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.9.0...v2.10.0) (2026-08-17)

## [2.9.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.8.0...v2.9.0) (2026-08-17)

## [2.8.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.7.2...v2.8.0) (2026-08-16)

## [2.7.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.7.1...v2.7.2) (2026-08-15)

## [2.7.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.7.0...v2.7.1) (2026-08-15)

## [2.7.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.6.0...v2.7.0) (2026-08-15)

## [2.6.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.5.2...v2.6.0) (2026-08-15)

## [2.5.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.5.1...v2.5.2) (2026-08-14)

## [2.5.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.5.0...v2.5.1) (2026-08-14)

## [2.5.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.4.2...v2.5.0) (2026-08-14)

## [2.4.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.4.1...v2.4.2) (2026-08-14)

## [2.4.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.4.0...v2.4.1) (2026-08-13)

## [2.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.3.1...v2.4.0) (2026-08-12)

## [2.3.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.3.0...v2.3.1) (2026-08-11)

## [2.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.2.0...v2.3.0) (2026-08-10)

## [2.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.1.0...v2.2.0) (2026-08-10)

## [2.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v2.0.0...v2.1.0) (2026-08-09)

## [2.0.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.120.0...v2.0.0) (2026-08-09)

## [1.120.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.119.0...v1.120.0) (2026-08-09)

## [1.119.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.118.0...v1.119.0) (2026-08-07)

## [1.118.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.117.0...v1.118.0) (2026-08-07)

## [1.117.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.116.0...v1.117.0) (2026-08-07)

## [1.116.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.115.1...v1.116.0) (2026-08-04)

## [1.115.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.115.0...v1.115.1) (2026-08-04)

## [1.115.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.114.0...v1.115.0) (2026-08-03)

## [1.114.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.113.0...v1.114.0) (2026-08-03)

## [1.113.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.112.3...v1.113.0) (2026-08-03)

## [1.112.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.112.2...v1.112.3) (2026-07-28)

### 🐛 Bug Fixes

* **llm,jsonapi:** provider-correct per-call max tokens, visible failure modes ([0f90d8c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0f90d8c86dcb0a25c129d256094f156802be8c24))

## [1.112.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.112.1...v1.112.2) (2026-07-27)

### 🚨 Tests

* **logging:** add unit tests for LoggingInterceptor error handling ([f6bd942](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f6bd94254e882b8ab5011cfbcd4745583d39c79d))

## [1.112.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.112.0...v1.112.1) (2026-07-27)

### 🚨 Tests

* **pdf:** widen docx-to-pdf timeout for parallel suite runs ([8dc5acf](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8dc5acf1c8703c3ece7b9eb0e6a703bd3bf1a6ff))

## [1.112.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.111.0...v1.112.0) (2026-07-27)

### 🚀 Features

* **mcp:** built-in MCP server — OAuth-secured, RBAC-gated agent access ([8c4be53](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8c4be5359b5fbd7cd3dca8d3733ebba87fb11353))

## [1.111.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.110.3...v1.111.0) (2026-07-26)

### 🚀 Features

* **llm:** implement request timeout and watchdog for provider calls ([a1e5511](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a1e55113bea52caf377a5b26584db1f042556c9f))

## [1.110.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.110.2...v1.110.3) (2026-07-24)

### 📦 Code Refactoring

* **llm:** remove unhelpful high token usage warning ([1207d4b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1207d4bf37db722ed3029a1391f2601abebfcd2e))

## [1.110.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.110.1...v1.110.2) (2026-07-23)

### 🐛 Bug Fixes

* **push:** upsert subscriptions and prune expired ones ([bfdf20c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bfdf20cc2bfc20c67be241715a6ee89febe0319d))

## [1.110.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.110.0...v1.110.1) (2026-07-23)

### 🐛 Bug Fixes

* **jsonapi:** resolve related models by JSON:API type, not nodeName ([dc2f465](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/dc2f465ea6c51e88ae779968a59a33ede2aa987b))
* **migrator:** load migrations via createRequire instead of native import() ([9e38fdd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9e38fdd3e12018baf98ff40c6aca994977515d1d))

## [1.110.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.109.0...v1.110.0) (2026-07-21)

### 🚀 Features

* **pagination:** honor x-forwarded-base-url for pagination link base ([0aa8571](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0aa85714515eacab0026ce170c6eb6c3e10b65af))

## [1.109.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.108.0...v1.109.0) (2026-07-20)

### 🚀 Features

* **s3:** allow signing URLs with Content-Disposition: attachment ([71f7789](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/71f7789c9a8cf6a59eaf0b80f7211526024fe745))

## [1.108.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.107.0...v1.108.0) (2026-07-16)

### 🚀 Features

* **tokens:** enhance useTokens method to return updated balances and update service logic ([9b42613](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9b4261308c942995924c4e0e589fbe4064a70eb1))

## [1.107.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.106.0...v1.107.0) (2026-07-02)

### 🚀 Features

* **throttler:** add shouldSkip method to handle non-HTTP contexts ([13798ed](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/13798ed5e4405f5558534144d88e2add7d3f5730))

## [1.106.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.105.0...v1.106.0) (2026-06-30)

### 🚀 Features

* **ai-foundations:** aiSourceQuery seam + chunk/keyconcept/atomicfact enrichment for app fork adoption ([3f6cc9d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3f6cc9daca5bc52127a38be68a1c69bcd5b4abe0))

## [1.105.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.104.0...v1.105.0) (2026-06-30)

### 🚀 Features

* **chunker,s3:** config-seam chunker port + s3 deltas ([b1db9f4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b1db9f4442374500d1a56a22d5f05952a7294905))

### 🐛 Bug Fixes

* **llm:** keep GOOGLE_APPLICATION_CREDENTIALS set for Vertex ([2933d8e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2933d8e4902f1c81329eb56660683957d818fd58))

## [1.104.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.103.0...v1.104.0) (2026-06-29)

### 🚀 Features

* **foundations:** export role public API; drop dead UserModule import from AuditModule ([e75327a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e75327a99c21316d376dd1b2d1c15b6b2740cfe8))

## [1.103.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.102.0...v1.103.0) (2026-06-29)

### 🚀 Features

* **foundations:** export module + push public API from barrels ([d712745](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d71274533c86e77cb3884689b23a35b3bdad42b4))

## [1.102.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.101.0...v1.102.0) (2026-06-29)

### 🚀 Features

* add CustomThrottlerGuard + normalizeNeo4jTemporal helper ([ddf0647](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ddf064747557c5015a8d5d18a5e4b15446073aea))

## [1.101.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.100.0...v1.101.0) (2026-06-29)

### 🚀 Features

* **blocknote:** add convertToPlainText + plaintext helpers ([fccd264](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fccd264ca8e0206662a5bd2bce59f39ebe873e01))
* **migrator:** support s3-upload migration steps ([45a0185](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/45a0185ad2c64cd0f5c801ac1e40dc2aa8a80efc))
* **security:** upstream SecurityService deltas ([df54e87](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/df54e870404c85b1655a723545553a7d1aa7342b))
* **websocket:** forward app socket events + bundle presence cron ([4ffd4c2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4ffd4c2a2dab210ee5a204be8f6fbeeb7bd5cc69))

### 🐛 Bug Fixes

* **migrator:** provide S3Service directly instead of importing S3Module ([a5c02ea](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a5c02ea2125401de8e4f94c112e7c54e299eeb2e))

### 📦 Code Refactoring

* **tests:** simplify expect statements in EventsGateway tests ([7487d32](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7487d323bc5f07309cb5d2881f9901c5ea1a1489))

## [1.100.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.99.0...v1.100.0) (2026-06-26)

### 🚀 Features

* adapt engine for an api migration ([0656d1b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0656d1bdeda97a84cda1ae1d6f13a6711cce4d6b))

## [1.99.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.98.0...v1.99.0) (2026-06-25)

### 🚀 Features

* **corpus-pilot:** adapt engine for corpus + read neo4j db from app config ([897e6ff](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/897e6ff975cecbd811a7cdf0aa8008e7c4fd317c))

## [1.98.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.97.0...v1.98.0) (2026-06-24)

### 🚀 Features

* **operator:** durable operator agent with checkpointing and approval gates ([0356538](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/035653861ac37bb055c1e66fe0df591bf38ea125))

## [1.97.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.96.0...v1.97.0) (2026-06-23)

### 🚀 Features

* **tokenusage:** add support for cached input tokens and their billing logic ([369c98f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/369c98f2bf1a120a7d4bef167b94c0c0c2c023cf))

## [1.96.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.95.0...v1.96.0) (2026-06-21)

### 🚀 Features

* **tokenusage:** implement event-driven token usage recording and handling ([28991ac](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/28991ac73138f26b7f1497e5a694dcc778b45e4f))

## [1.95.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.94.0...v1.95.0) (2026-06-20)

### 🚀 Features

* **llm:** add disableThinking parameter to LLMCallParams for fast structured calls ([28e6969](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/28e696971b39193732bdfa9282f1ac934dee8336))

## [1.94.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.93.0...v1.94.0) (2026-06-20)

### 🚀 Features

* **llm:** per-call cost in telemetry (computeCost) + LangSmith EU endpoint doc ([c5d927c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c5d927ccf92a54708d3395b344012573baf92177))

### 🐛 Bug Fixes

* **llm:** mark LLMCacheService Redis override @Optional so DI bootstrap resolves ([a36de39](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a36de39058b5bcfea96e902e63342b388c083e5e))

## [1.93.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.92.1...v1.93.0) (2026-06-20)

### 🚀 Features

* add support for immutable fields in entity schema and repository updates ([1422dc4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1422dc40d64e697ee17bc154810f837ed43b3a28))

## [1.92.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.92.0...v1.92.1) (2026-06-20)

### 🚨 Tests

* add tests for handling immutable fields in repository and service updates ([96e5164](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/96e51648ddf1af5df1e3e0e0c39971becedc74d4))

## [1.92.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.91.0...v1.92.0) (2026-06-20)

### 🚀 Features

* add llm call dumper ([a325279](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a32527922fd765f2cb330b29f87ff08c2663ed70))

## [1.91.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.90.0...v1.91.0) (2026-06-18)

### 🚀 Features

* **llm:** add temperature parameter for sampling control in LLM service ([997a9e7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/997a9e7f658a1d62ddf8eee5938c81e3c1a98d98))

## [1.90.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.89.0...v1.90.0) (2026-06-18)

### 🚀 Features

* **llm:** implement openRouterEscalatingFetch for enhanced routing with fallbacks ([455058a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/455058afe4682dafd5406e4f553027e235d2775f))

## [1.89.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.88.0...v1.89.0) (2026-06-13)

### 🚀 Features

* **llm:** pin OpenRouter routing on the streaming path ([c028d93](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c028d93545135b278c8105394fb2008ee2bf6f57))

## [1.88.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.87.0...v1.88.0) (2026-06-13)

### 🚀 Features

* **llm:** per-tier allow_fallbacks + require_parameters for OpenRouter pinning ([5e9ab4a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5e9ab4a41bcaa33eeca9c494e7eb84d52e4bd317))

## [1.87.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.86.0...v1.87.0) (2026-06-11)

### 🚀 Features

* **llm:** add maxOutputTokens and frequencyPenalty parameters to LLM service calls ([c748a88](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c748a88e217f17dbea45a5c5cade5853721602aa))

## [1.86.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.85.0...v1.86.0) (2026-06-10)

### 🚀 Features

* **config:** full per-tier AI configuration with provider switching ([b95eb9b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b95eb9b430f36268ba61576f1870da2d24b1ad77))

## [1.85.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.84.0...v1.85.0) (2026-06-10)

### 🚀 Features

* enhance LLMService.extractViaTool to salvage tool-call args from message content and improve JSON extraction ([745318b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/745318b4a35acd87ea4fbb0bdfc4e7aca2338f9b))

## [1.84.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.83.0...v1.84.0) (2026-06-08)

### 🚀 Features

* add disableThinking parameter to LLMService and ModelService for improved control over model behavior ([af70c52](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/af70c52d42ca81436424e0b6dc0a6c5151c6d5c9))
* add streamText method for plain-text streaming and enhance model service for Ollama compatibility ([b687a49](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b687a494b63e9a0c734ac880f08eff67627e26a7))
* implement nested include functionality in defineEntity and add tests ([f2fb91a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f2fb91a2b540f1b0a74fe6b14e12fd862f844e5c))

## [1.83.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.82.0...v1.83.0) (2026-06-06)

### 🚀 Features

* update generator ([1afeb8c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1afeb8cf44358c7a5c325f839bbd9eefc2e013b2))

## [1.82.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.81.0...v1.82.0) (2026-06-05)

### 🚀 Features

* **generator:** align module generator templates with live codebase ([b5b4d6e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b5b4d6e09988dc1e47e697ed291bf4c729698e0c))

## [1.81.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.80.0...v1.81.0) (2026-06-04)

### 🚀 Features

* **audio:** ONNX runtime + model-manager services; JSON STT direct format ([10298a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/10298a938c30807c5cbd0cf9cc89d509716ad697))

## [1.80.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.79.0...v1.80.0) (2026-06-04)

### 🚀 Features

* **transcoding:** add optional audio cleanup options for transcode ([59a16e7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/59a16e76dcb5ca6948612a1cd72a096c349c9812))

## [1.79.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.78.0...v1.79.0) (2026-06-04)

### 🚀 Features

* **how-to:** make HowTo the source of truth for help content ([20700b9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/20700b9c30e0e4c9386b406490a9548bc34b56ea))

## [1.78.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.77.1...v1.78.0) (2026-06-03)

### 🚀 Features

* **llm:** add lite/normal/large AI model tiers ([862a9f8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/862a9f87e9afd1b45d24ab94c49f1d3f7148f9bd))

## [1.77.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.77.0...v1.77.1) (2026-06-02)

### 🐛 Bug Fixes

* **help-content-sync:** assert patch (not put) in stale update test ([1c7cb74](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1c7cb74c97fd3a4b084747bf727d8c577ebfd3d8))

## [1.77.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.76.0...v1.77.0) (2026-05-25)

### 🚀 Features

* **assistant:** support help-mode flow + extend AI pipeline for global content ([36147e6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/36147e6940bb6c6dfb451cf527e2ee2761129b97))
* **help-content-sync:** add MDX→markdown sync foundation + Redis lock ([1f43b0a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1f43b0afb86044a4edbae17c0fe482ae9c6e7c23))

### 🐛 Bug Fixes

* **help-content-sync:** change put to patch for updating existing articles ([5e0eec1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5e0eec13c31942448eb800e9e3b7b29fa1b2b79f))
* **package:** update docx dependency version to 9.6.1 ([110ca88](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/110ca882ad1972fdacdaa69d090413adfcf08ae1))

### 💎 Styles

* apply eslint --fix formatting ([17ee7fc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/17ee7fc07f6b0116fee3247b1b5f9af3076c9d05))

## [1.76.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.75.0...v1.76.0) (2026-05-23)

### 🚀 Features

* **llm:** add streamCall with partialObjectStream for structured streaming ([7d4534b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7d4534b09d5d9b18b2cd96c0523793b61c3e299e))

## [1.75.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.74.1...v1.75.0) (2026-05-23)

### 🚀 Features

* **llm:** add streamText with tool-use loop + TextGeneration usage type ([f9054da](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f9054da2b21f595dc6b694e37923a85d32ae40c5))

## [1.74.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.74.0...v1.74.1) (2026-05-22)

### ♻️ Chores

* update dependencies to latest versions ([edba2e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/edba2e235d2f8c76885e2517a2d2a5602c2044f5))

## [1.74.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.73.0...v1.74.0) (2026-05-20)

### 🚀 Features

* implement abstract document generation service and related utilities ([01addf4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/01addf4cfe856e89210405c75e6432700e2d10e3))

## [1.73.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.72.0...v1.73.0) (2026-05-18)

### 🚀 Features

* **blocknote:** add support for mention links in markdown conversion ([ae43bb6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ae43bb683cded6d73689c91055d09ce82439ed2e))

## [1.72.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.71.0...v1.72.0) (2026-05-18)

### 🚀 Features

* support sidepost included, money int cast, structured error payload ([5449f1d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5449f1dbe569ba86ccbcea01d88df4b30bc97b0c))

## [1.71.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.70.0...v1.71.0) (2026-05-17)

### 🚀 Features

* serialise:false flag + centsToFloat helper for cents-storage entities ([e284154](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e2841543b5655d89562782b5e6be0053c8773ccd))

### 🐛 Bug Fixes

* **neo4j:** unwrap driver Integer in relationship edge meta ([a83f986](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a83f9869171af2e905df78f62138218331ff2c35))

### ♻️ Chores

* drop centsToFloat helper ([f448ffd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f448ffd042c77b6f98a223e98192dcd5cddae9b9))

## [1.70.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.69.3...v1.70.0) (2026-05-14)

### ⚠ BREAKING CHANGES

* **audio:** for direct lib consumers: AudioCallParams loses mimeType
and outputSchema; the call() return type is concrete TranscriptionResult.
narr8 is the only consumer.

### 🚀 Features

* **audio:** provider-agnostic transcription via AUDIO_DIRECT_URL + universal ffmpeg ([fde0d4e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fde0d4e640ebaf8d4a22ee5f10b2c0fcf3df5d53))

## [1.69.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.69.2...v1.69.3) (2026-05-13)

### ♻️ Chores

* **deps:** update @opentelemetry/instrumentation-nestjs-core to version ^0.64.0 ([cb91ed7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cb91ed7284cf1de8f7296db5ae54adf721b07026))

## [1.69.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.69.1...v1.69.2) (2026-05-13)

### ♻️ Chores

* **deps:** May 2026 sweep ([2354d8c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2354d8cffd192e09c258dfad31dca8aea73ba794))

## [1.69.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.69.0...v1.69.1) (2026-05-12)

### ♻️ Chores

* **deps:** bump @fastify/multipart peer to ^10.0.0 ([02d86e9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/02d86e9d616ff49b1f9087d81b446ec51dfb56c7))

## [1.69.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.6...v1.69.0) (2026-05-10)

### 🚀 Features

* **blocknote:** add support for rendering mentions in BlockNote content ([8e0965e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8e0965e8222650b69e74e2cc87aab5ca211cc2ff))

## [1.68.6](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.5...v1.68.6) (2026-05-10)

### 🐛 Bug Fixes

* **chunk:** throw error if no job name is registered for content type ([dbbe123](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/dbbe1235a20d25fdbe15173025db00a764e04b99))

## [1.68.5](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.4...v1.68.5) (2026-05-10)

### 🚨 Tests

* **chunk:** increase timeout for graph generation retry test ([9c7ce44](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9c7ce44f09c600e9169e945da3691dbbefb3694c))

## [1.68.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.3...v1.68.4) (2026-05-09)

### 🐛 Bug Fixes

* **jsonapi:** apply polymorphic discriminator to single-cardinality relationships ([e59277a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e59277ac37bb2e56363faa074a2ef294824f3106))

## [1.68.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.2...v1.68.3) (2026-05-08)

### 🐛 Bug Fixes

* **repository:** enhance search term handling and improve relationship filtering in queries ([ba78056](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ba780566174a7eb31a09d99f6a1df3bf3198c21c))

## [1.68.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.1...v1.68.2) (2026-05-08)

### 📦 Code Refactoring

* improve documentation for convertNeo4jDateTime function ([c41fe88](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c41fe8829e4a1712a4b46d52985615105418a3cc))

## [1.68.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.68.0...v1.68.1) (2026-05-04)

### 🐛 Bug Fixes

* **rbac:** lazy-import prettier in matrix-to-ts to avoid prod install dependency ([1ee26d3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1ee26d32e9eab8a9fd17a3271b0b0cadd08edebb))

## [1.68.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.67.0...v1.68.0) (2026-05-04)

### 🚀 Features

* add audio llm ([916cb23](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/916cb23605dcb0a86e520ee02132bfab9c7e25e4))

## [1.67.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.66.0...v1.67.0) (2026-05-04)

### 🚀 Features

* add audio llm ([df9a2a4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/df9a2a4ce20a078fcb38d8337ba54dce16c64e3d))

## [1.66.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.65.2...v1.66.0) (2026-05-04)

### 🚀 Features

* **discord:** voice intents + silence i18n necord-context warning ([a1a8d3f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a1a8d3f683a08e9ea6b723ab9cd2a9a1cc4d8f46))

## [1.65.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.65.1...v1.65.2) (2026-05-02)

### 🐛 Bug Fixes

* update Discord client ID environment variable for consistency ([5b2787e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5b2787e1bb5769c290249105bc64d98dd19065f3))

## [1.65.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.65.0...v1.65.1) (2026-04-26)

### 🐛 Bug Fixes

* update prompts and service tests for clarity and functionality ([2f8b23a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2f8b23ad56884c7ff7601d17f0aeabd8a394c03e))

## [1.65.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.64.0...v1.65.0) (2026-04-26)

### 🚀 Features

* group assistant and responder agents in a single call ([ef8b166](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ef8b166a56a0ce5ad8998d9b4f0343f7df1ea047))
* implement bridge materialisation for junction entities ([1a82c19](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1a82c1985131eb3db549b8cbb0b0909d42fb4ec1))

### 🐛 Bug Fixes

* **assistant:** loosen data-loading retry guard in graph node ([6e30075](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6e30075d156c562e774bd63625630aff82bf9bb2))

### 📦 Code Refactoring

* streamline logging in ToolFactory for unknown types ([9f58ddb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9f58ddb0e51b3d5b122901de2417ed71340d8304))

### ⚡ Performance Improvements

* **assistant:** slim planner catalog to a type index ([2091926](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2091926d611f04294486faaf9a88afbbc5841ac7))
* **assistant:** use type index in graph node system prompt ([c539083](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c539083328604b784ab8d73b5229c1ee68a7629e))

## [1.64.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.63.0...v1.64.0) (2026-04-25)

### 🚀 Features

* **rbac:** declarative RBAC DSL, reconciler, and dev endpoints ([b28a9ad](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b28a9ad0cb327414dfa87613aa0fcbea3326afc6))
* **rbac:** expose dumpRbacMatrix() + bootstrap docs ([fd1d356](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fd1d356676c79018776491175a7a28092dd1c562))

### 💎 Styles

* **rbac:** prettier reformat ([aff9dce](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aff9dcebd9664e7d7375d1895b7d129a5e7f3ec2))
* **rbac:** prettier reformat dumpRbacMatrix ([8e7a134](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8e7a134eddb2975b4dc566e5ad8798928b25cbc8))

## [1.63.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.7...v1.63.0) (2026-04-23)

### 🚀 Features

* **assistant-message:** add AssistantMessageService (vanilla AbstractService) ([84cdb0c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/84cdb0cf8f51eca9ffa9d3ba684f0a5915eb2378))
* **assistant-message:** add DataMeta ([78636b9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/78636b9f2edba59f1e31084218d598af9aad6e89))
* **assistant-message:** add entity type + descriptor ([b392c17](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b392c1782d3fe826f7c35337138379c7a5fed136))
* **assistant-message:** add reference DTOs ([d8da068](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d8da06889219f2af0ba92e370b3167d92295e405))
* **assistant-message:** controller with nested list + single GET/DELETE ([ceeca7d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ceeca7d995ab74fd8583bc0832503a4e80185789))
* **assistant-message:** findReferencedTypeIdPairs reads edges directly ([62ee685](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/62ee68579826217e4429bfecdddf7bea8d1365cb))
* **assistant-message:** linkReferences materialises polymorphic REFERENCES edges ([79db9ac](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/79db9ac77b86f23877fafe4f8380f58c7d194cc2))
* **assistant-message:** module + barrel ([b8e57a7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b8e57a7459ebb940dfb318e1cb33ea7d22f0bf13))
* **assistant-message:** populate references polymorphic candidates from modelRegistry ([42f4013](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/42f401320000c57215331000dd5f4b350bf4ad4c))
* **assistant-message:** repository with owner RBAC and getNextPosition ([767d7b6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/767d7b673e24d123e79e8c6571592b3a95c339fb))
* **assistant:** pass assistantId to chatbot run for status scoping ([a2d4204](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a2d4204bd508c7772fc4af725b0af72f34de22a5))
* **assistant:** polymorphic rel support + assistant controller + module tests ([180a838](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/180a838ce3cb42d4e600d31a31202908ea389949))
* **assistant:** surface toolCalls in meta on create response ([bde47fb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bde47fb6fe1c02d561a64120ebf595bfb8043a47))
* **assistant:** two-tier hydration — focus full-load from previous assistant message ([99d8b44](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/99d8b44562c2218f261bcf0b0b96101e830bb1ad))
* **chatbot/prompt:** add hydration directive preferring known entities over re-search ([f43808d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f43808d1babcb6b04c728b16b91aa252cc67618c))
* **chatbot/prompt:** tighten references output contract ([b60e445](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b60e445e9a9ee8550cad80e13aa0a87283690038))
* **chatbot:** add resolve_entity tool for cross-type name resolution ([5f00599](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5f00599ccd9ed5fb98176d896b16dc46ad4fcd02))
* **chatbot:** assistant HTTP controller in library with module resolution ([365543e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/365543e5aeb3ee8a00e32a139f4a1817647e27a0))
* **chatbot:** catalog interfaces ([0d49e9c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0d49e9c01ff2b372c04f0be560de5335fefa6414))
* **chatbot:** ChatbotModule + public exports ([8fade80](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8fade809f9229c82971e914971e815276141de1d))
* **chatbot:** ChatbotRunParams.assistantId (optional) for status scoping ([abea37b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/abea37b983605945069e2ee5db62d01a29a780de))
* **chatbot:** ChatbotSearchService tier 1 — substring fulltext ([943de35](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/943de3584a2a7fd39734b6afa4b0854977f14d72))
* **chatbot:** ChatbotSearchService tier 2 — Lucene fuzzy ([b13ed3e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b13ed3e9f612150055a549f7419c403925f1c444))
* **chatbot:** ChatbotSearchService tier 2 — Lucene fuzzy ([2549223](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/25492234c254fc846f22a6026e76cd9cef993938))
* **chatbot:** ChatbotSearchService tier 3 — semantic vector ([11c123f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/11c123f3b99a7e3709d21e0c399ea99038e5a741))
* **chatbot:** ChatbotService entry point ([5bbe6a5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5bbe6a508d7d67241329661a9f1cf6ed304ce5ef))
* **chatbot:** cross-type resolveEntity coordinator with tier-dominant fan-out ([8c6bf3e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8c6bf3ec168c0a1d22fc0361d574a287d3a9dac4))
* **chatbot:** describe_entity required before search/read/traverse; cents note in prompt ([89ad386](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/89ad386d1b77c5b9965ad3aa67aa10d584dda123))
* **chatbot:** describe_entity tool ([45bc779](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/45bc7796017697bf504c1eec9c62f6e010ac9ec8))
* **chatbot:** drop text from search_entities; resolve_entity owns name search ([b4ee546](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b4ee5461a64dba2d523ea2b4df9ec01924603391))
* **chatbot:** enforce tool-call discipline via one-shot retry when LLM returns no tools+no refs ([72afd29](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/72afd2967dd8dd15415b3555e63330eb9d0c4d6b))
* **chatbot:** GraphCatalogService — boot-time build, reverse materialisation, per-session map ([2cf0909](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2cf09092aabb8a5a9e09f4c22da192b63b8ecf27))
* **chatbot:** GraphDescriptorRegistry adapter for DescriptorSource ([0937343](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/09373432bdba0938619905e42ae400b91a60315f))
* **chatbot:** humanizeTool — human-readable labels for tool calls ([ca29e9d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ca29e9dde3623bb4325fa25f5116a5651eb11a0a))
* **chatbot:** include entity fields in the rendered graph map ([654ce3b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/654ce3b2dab6efacfd62ff7320abaf9952ae469f))
* **chatbot:** inject optional WebSocketService ([9180a7f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9180a7f50d08d3a6ed09c664dff0d983144b9d22))
* **chatbot:** NameEmbeddingService — synchronous name embedding helper ([7172a84](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7172a84591fc7945a485f2b274e340c919051400))
* **chatbot:** per-label fulltext + vector index manager ([4364c3c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4364c3cb514fda95d87ac6b92f0e66ec1ba57469))
* **chatbot:** persistent Conversation entity + 6-endpoint controller (CRUD + continue + rename) ([16b86c1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/16b86c1c7417be6d2de15345a716294959b243a9))
* **chatbot:** raise tool-iteration ceiling to 15 for analytical turns ([3193ef0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3193ef02a6dfbddad60e99fc8ccd9bd41149c4d4))
* **chatbot:** read_entity tool with include-depth-1 validation + AbstractService.findRecordById ([67db0da](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/67db0da1e165f2f681252b26d67dd4d2e1ca2295))
* **chatbot:** register and export NameEmbeddingService from ChatbotModule ([43445a3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/43445a3db931e04990c16bba79ac5f20ce2729c3))
* **chatbot:** response interface and system prompt template ([3b778e3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3b778e3c5fcceed10037dfc09126bd3329820bed))
* **chatbot:** rewrite system prompt around four inquisitive stages ([1644841](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/16448412490e540a1a56c433ac974eaa9d9359e3))
* **chatbot:** rewrite system prompt as minimal Markdown (Role/Data/Tools/Output) ([6a3a073](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6a3a073a951b43233d3a8adf9a6e2c83bfe4c4ea))
* **chatbot:** search_entities cascades via ChatbotSearchService, returns matchMode + score ([048b3a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/048b3a9483c617bbbc205741ec84110bb36243a3))
* **chatbot:** search_entities tool with filter/sort validation and text search ([1b98706](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1b987064785af00cac1ed1ea4a45336c2bd1a5e3))
* **chatbot:** surface monetary fields as cents to the LLM ([7dbeabc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7dbeabc3216ca7155c7310703de0f80196f20cf0))
* **chatbot:** system prompt mandates resolve_entity-first for user-named entities ([b7ed015](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b7ed01553a817094424f0f947da793f5e24031f7))
* **chatbot:** teach the LLM to interpret matchMode (exact/fuzzy/semantic/none) ([12e5d45](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/12e5d457f7b9aca6a1b50f34b87dc6ac9bf5fa69))
* **chatbot:** ToolFactory with user-context resolution and tool-call telemetry ([efead2c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/efead2c16b0fab0eedb4eb0ad22ce7bf6f70c34c))
* **chatbot:** traverse tool with target-field filter/sort validation ([1eba2f1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1eba2f1ab6a01ba14d839b1654157dc04b35c6ee))
* **chatbot:** wire resolve_entity tool as first-bound tool in the agent ([0c4d5fc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0c4d5fc94bdfa6819d744d55f597c8ee690d4eac))
* **chatbot:** wrap tools at ChatbotService.run for assistant:status emission ([c8e064c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c8e064cdf2e0a9296868c3ab185ece39f91cd383))
* **foundations:** re-export assistant-message from foundations barrel ([98c4f9e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/98c4f9e9049c7f1631fb4067425a4bb8d4a17f7b))
* **nestjs-neo4jsonapi:** add FilterCriterion and SortCriterion types ([f2998b6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f2998b6cc77aad091fad76d41d8aafc5167b9f18))
* **nestjs-neo4jsonapi:** Descriptor extensions (description, chat, relationship.reverse) ([6a38813](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6a3881398c8ca0351e353dcda942f4b798a9c6f6))
* **nestjs-neo4jsonapi:** EntityServiceRegistry discovers AbstractService providers by type ([12b940d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/12b940dce25b251e53dbbeb43a0cc00616f9013f))
* **nestjs-neo4jsonapi:** filter DSL and multi-key sort on AbstractRepository.findByRelated ([0080365](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0080365ce710d8ec6f6acec86060ca73eb863ec6))
* **nestjs-neo4jsonapi:** multi-key order-by clause builder ([baebfdb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/baebfdb570081510132fd6047e191efa2d95db14))
* **nestjs-neo4jsonapi:** parameterised filter clause builder ([8e82f17](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8e82f17138daa03b650ec2f90d2c81644f712506))
* **nestjs-neo4jsonapi:** structured filter DSL and multi-key sort on AbstractRepository.find ([7cd9d3c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7cd9d3cba1534c298300f49db8b7a2b41907d106))
* **nestjs-neo4jsonapi:** typed-records variants findRecords / findRelatedRecords ([fdc9c5c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fdc9c5cd28375c3a6fe0f5270d09d9b1b78b294e))

### 🐛 Bug Fixes

* **assistant/e2e:** supply graphCatalog + entityServices mocks to integration fixture ([b7ba200](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b7ba20008b0245bfae040cc8ef5d4c5ce08afe68))
* **assistant/hydration:** point hydration directive at resolve_entity, not search_entities ([8df4fcd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8df4fcd00d0be453a9397ba5429f8b74abead5f8))
* **assistant:** make ref.type authoritative in focus records and surface hydration errors ([72d8398](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/72d8398de7d709ace6fa6f408959aee4747a52aa))
* **assistant:** use Cypher DESC syntax in loadRecentMessages orderBy ([063bb13](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/063bb13872050cada36c51b7a656c08405425620))
* **chatbot:** assistant controller + service respect architecture guardrails (CrudHandlers, meta constants, AbstractService, model-driven responses) ([7a2d2b6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7a2d2b68a23c5b0bd4c7550bd909956bb9100cab))
* **chatbot:** assistant endpoint uses JSON:API envelope for request and buildSingle for response ([1d178ce](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1d178ceba16923b043e7fe24497af0d9fba1dcdb))
* **chatbot:** build graph catalog in onApplicationBootstrap so feature-module registrations land first ([12972e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/12972e23f6332924b7c248481b4186f8c7454b31))
* **chatbot:** coerce ANY sort/filters shape — stop fighting LLM JSON whims ([cec7580](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cec75802d7b8040d567323c47e697986a6daa014))
* **chatbot:** cover 'from' in T3 and block premature T6 classification ([8aa957a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8aa957accc733bbf7e4afcd5966dc57c1c8e6542))
* **chatbot:** force mandatory T1 traverse and ban type-as-answer opener ([59778ad](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/59778ad3e025147b51d21ceeeed8cefb3c7671b6))
* **chatbot:** forgive object-vs-array schema slip on filters/sort; nudge into answer mode ([4050f0a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4050f0aa15808b4a3e06e54e5e991721fac6dc8c))
* **chatbot:** gate module access via featureModuleQuery, not role→module edges ([ce4e754](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ce4e754539f4d6fa4cbe483c1b65534de7bae4d0))
* **chatbot:** graph-thinking for T3 drill-down + edge-based traversal ([92597b8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/92597b85847e2e2866364789584d2c41a7de2d0e))
* **chatbot:** harden system prompt — literal-first search, dedup by id, answer 'tell me about' queries ([e09e1f1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e09e1f11c41de0fb6cad8609638862638a91af67))
* **chatbot:** index manager fires on application bootstrap, not module init ([8a7e022](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8a7e0224febd53fe935e0a69fdefd474ae997f79))
* **chatbot:** R0 completion-discipline rule — finish the request before responding ([4f34f0c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4f34f0cfe211fd44078f94809d397751f52aae2b))
* **chatbot:** reverse-relationship traversal uses inverseKey from target descriptor, not cypher label ([7b3c5c5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7b3c5c51e3d34b256f6e66adee7d2c0d6f6cc44e))
* **chatbot:** revert prompt patches + code-side enforcement ([7ac53b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7ac53b1a5b10d2a45fa76142f8cc191b06cf6064))
* **chatbot:** stop field invention and tool-error bouncing ([2688241](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2688241fcf9c36dbd5a4e8664ae50efba912a750))
* **chatbot:** strengthen R0 to forbid 'would you like me to' deferrals ([f3fc374](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f3fc3747bbe194ad8ee110ab4c3e843ad2657355))
* **chatbot:** T3 step 2 MANDATORY — block fabricated 'no records' answers ([0243b9f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0243b9ffa18db41472e3c60a8fe96559e57999db))
* **chatbot:** tighten NormalisedFilter.value type to match FilterCriterion ([ef08d13](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ef08d13c11945c19f567540bdb4be4a9a50c36f4))
* **chatbot:** wrap LIMIT and vector-queryNodes top-K with toInteger() — Neo4j rejects float literals ([0aacf27](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0aacf27b5f9e4d9f295a1a7341c2055043b9745b))
* **nestjs-neo4jsonapi:** export filter types publicly and push limit to repository cursor ([8af51b6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8af51b6e161730c01aeb0c898d1e8e686447634d))
* **nestjs-neo4jsonapi:** filter clauses must emit WHERE after WITH, not AND ([a6dda7d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a6dda7d56d361755c3d37dbc540cb939937111d0))

### 💎 Styles

* **assistant:** format via lint --fix ([8f07527](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8f07527d372c1940bc1badf66d4f02e0fb2933a3))
* **assistant:** prettier carry-over from lint --fix ([4f2fe19](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4f2fe19b44948544644bc5340cdac8db8cd5a381))
* **chatbot:** apply eslint --fix to Phase 4 files ([9f2cbf6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9f2cbf6dafff7af8f29d08f2c910bfafcb79d585))
* **chatbot:** apply eslint --fix to Phase 6 files ([17e7cd3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/17e7cd32f2d1f169954cbf1fd3234c6840ad0976))
* **chatbot:** apply linter formatting to e2e regression test ([1a0ae10](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1a0ae1029518190cf9991ff036ccd30644a1f1c1))
* **chatbot:** apply linter formatting to search service spec, tool, and agents barrel ([a92b8bc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a92b8bcf0b55c5120ccf27fa234bebac7da8056e))
* **chatbot:** prettier carry-over from lint --fix ([601db11](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/601db11d99239d14a0ab763c70e836427682a0f8))
* prettier auto-format (carry-over from earlier lint hook) ([2aa256f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2aa256fa37ebbcc69ea43287090b1779293eae58))
* prettier auto-format carry-over from pre-commit lint --fix ([56b3b86](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/56b3b866273fd0797175fde276b721e4bdf9b99c))

### 📦 Code Refactoring

* **assistant-message:** references becomes a polymorphic relationship; drop json attribute ([8497ef3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8497ef396a59dec3021e7bb849d4843f51dca4b8))
* **assistant:** buildHydrationMessage traverses edges instead of parsing JSON ([23d0bd6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/23d0bd61d751613ee50c66d5a24a4c9df73f4494))
* **assistant:** extract AssistantMessage into first-class child node ([0e3f910](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0e3f9109b5deee2c8aa622b7a5dd8778336d1f01))
* **assistant:** inject GraphCatalogService and EntityServiceRegistry ([8d2a0ac](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8d2a0ac000fd0b9b7562be1645dba83337e6ba29))
* **assistant:** relocate to foundations/assistant, rename Conversation→Assistant, fix CREATED_BY edge ([cf1e7ea](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cf1e7eaa810c4f5291b81c4fc8a285c92ad4f0e1))
* **assistant:** stop writing references as a stringified attribute ([b061f7a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b061f7a54e9ebd24c8d140297f4fb603ee33486b))
* **chatbot:** assistant endpoint and type pluralised to 'assistants' per JSON:API convention ([314480b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/314480b4368d193490f31e8a99f0c1931fe9f4b8))
* **chatbot:** remove dead runCascadingSearch path ([9cf79e5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9cf79e59bdb26b02d3c59d1f373c2d54b92bf170))
* **chatbot:** simplify assistant DTOs — drop redundant role, flatten messages on create ([7ae75a0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7ae75a033c166a2affe28723a3ba0e773c4bbd38))
* **chatbot:** tier primitives project node properties for summary use ([1641c1d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1641c1d1590dbdc7018211077b3402b1b3442aaf))
* **chatbot:** use stable module UUID instead of normalised name string ([49d9130](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/49d9130dacf39f3ef4cdfb8f2fe51ea174b8de72))

### 🚨 Tests

* **assistant-message:** integration spec for child-node lifecycle ([a2f09d0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a2f09d0ab3b21679e99929280a261f71567e170c))
* **assistant:** failing specs — references polymorphic relationship + no stringified attribute ([1bd0d85](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1bd0d85a11fca80cdcd7e8636c68f9bb1505fa87))
* **assistant:** hydration — background, mixed, caps, error paths ([c430404](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c43040474ca09bcb6fd9283e8f162fe6622d3ee8))
* **assistant:** rewrite hydration-format tests for two-tier output ([7094192](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/709419232c7b9450907861b67a8f2a5c46f036a4))
* **assistant:** tighten hydration test assertions and clarify background fixture ([acdc8ba](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/acdc8ba399637d522bcb93714cd404359885f57a))
* **assistant:** update service + integration specs for edge-based references ([108c702](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/108c702ff135504e3790269a300b7d89b040ef37))
* **chatbot/e2e:** regression — follow-up reuses resolved Account id via hydration ([b5aa913](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b5aa913720316ecd79052dc27b9eca8c77ea8176))
* **chatbot/e2e:** rewrite to drive resolve_entity → describe → traverse chain ([7169da7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7169da7f412ba54869b13a919abddb8ed25f34a1))
* **chatbot/e2e:** simplify expectation arrays in tests for clarity ([082f237](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/082f237dc8ec771f9659330e94853dee4205e38d))
* **chatbot/prompt:** reinstate /does not search by name/i guard for search_entities ([4f3a643](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4f3a643c7f1c242f953eae0795f0597b7def39c8))
* **chatbot:** add prompt-assembly tests for new inquisitive structure ([721efb0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/721efb005fb7451931787e24cd6a9edb587ff3c8))
* **chatbot:** add T1-T6 taxonomy plumbing-regression tests ([644f2cc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/644f2ccb5b498234de40b4345e8f4f62ac960f82))
* **chatbot:** assert on new minimal prompt structure ([4d6c5ba](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4d6c5ba1f77bb9942a79f37bf8a269dd673eb05a))
* **chatbot:** drop T1-T6 taxonomy tests — prompt no longer has a taxonomy ([993fc3a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/993fc3a02b69a42252194e3d8bf006c7f4e23633))
* **chatbot:** end-to-end integration with scripted LLM (search → traverse) ([c09ff27](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c09ff27872ea168f99db4ad0cdae9e6e31f2feeb))
* **chatbot:** failing spec — emits assistant:status around tool calls ([cce8a0d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cce8a0d5b65c25903ed88bc3ef2ba3f99b460cc2))
* **chatbot:** regression e2e — 'Faby and Carlo' literal-phrase search cascades to exact match ([4a46787](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4a4678778be36bf677fbf91a7f67410b8b537b56))

### ♻️ Chores

* **chatbot:** add diagnostic logging across assistant pipeline ([e96b52e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e96b52ec36b99b2b9986ff0b02271155a71bb6ec))
* **chatbot:** remove NameEmbeddingService — embedding owned by per-entity repositories ([16c45e0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/16c45e0261384c5c9d155366f77cac1404c56bed))
* **chatbot:** use FUZZY_MAX for fuzzy tier; name resolve cap constant ([2860d88](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2860d88d09c69b35db5f6b702124880858534b7e))
* **nestjs-neo4jsonapi:** v2.0.0 — assistant-message extraction breaking change ([5a7a8f5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5a7a8f53e9a8fe371dfccded03dd663754f3d1a6))

## [1.62.7](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.6...v1.62.7) (2026-04-14)

### 🐛 Bug Fixes

* **release:** remove debug flag from semantic-release command ([20522c6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/20522c6c3e2f4d03e83c322d41298b4e3f6bf63e))

## [1.62.6](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.5...v1.62.6) (2026-04-14)

### 🐛 Bug Fixes

* **release:** upgrade Node.js version to 24 for improved compatibility ([b836f9e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b836f9e4098b7588a6d580ada44ff98f09b8efb1))

## [1.62.5](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.4...v1.62.5) (2026-04-14)

### 🐛 Bug Fixes

* **release:** remove unnecessary registry-url from setup-node step ([fe7baa4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fe7baa497d3b8f7abfb8a3b1db5b96399ffdc8c5))

## [1.62.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.3...v1.62.4) (2026-04-14)

### 🐛 Bug Fixes

* **release:** enable debug logging for semantic-release ([941f6a1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/941f6a1cc1dd6c44afb457f1878537ced673627c))

## [1.62.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.2...v1.62.3) (2026-04-14)

### 🐛 Bug Fixes

* **audit:** rename createAuditEntry to logRead in controller tests ([c754312](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c75431283df5617703c7563b143feb95c977d316))
* **release:** update npm installation method for OIDC support ([75b9f25](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/75b9f25eb7be50c4a00701f0c3638c361583d847))
* **release:** upgrade npm to version 11 for OIDC support ([c54668b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c54668bfe020672c304db93ae33fbc459ce07d7f))

## [1.62.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.1...v1.62.2) (2026-03-28)

### 🐛 Bug Fixes

* **date:** return YYYY-MM-DD strings for date type fields to prevent timezone shift ([a7faa3a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a7faa3a0ea70257d7ef87e9786e2b845151be481))

## [1.62.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.62.0...v1.62.1) (2026-03-18)

### 🐛 Bug Fixes

* remove authorId from TEST_IDS and related tests in HowToRepository ([7142edc](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7142edcb84e69682f6f01206ed99ea6c038bc037))

## [1.62.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.61.0...v1.62.0) (2026-03-18)

### 🚀 Features

* **how-to:** adapt controller with AI processing triggers ([4352a79](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4352a79e11a04f9a810f185fa27355a1d672b1b0))
* **how-to:** adapt DTOs to library-relative imports ([b80a59c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b80a59c7cccee46937ca5632c96871bc52d9bbe5))
* **how-to:** adapt entity and meta to library-relative imports ([67856ab](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/67856ab1ad83a2242e41d73d0f4b9258a06b5757))
* **how-to:** adapt repository with fulltext search and updateStatus ([d695485](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d69548559b9fd65cd1098857b573e24e6a5a1f18))
* **how-to:** adapt service with AI processing pipeline ([d1512a2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d1512a2c8d1ed3e65d2280e4a491586819585ea8))
* **how-to:** add HOWTO queue ID to library enum ([b8fd12d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b8fd12dd80a23eb4504a565b585212b9254b0303))
* **how-to:** create BullMQ processor for HowTo queue ([d1adb77](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d1adb775e01dce8e69397785b30af7564fef0bd8))
* **how-to:** create module, barrel exports, and register in foundations ([5cd2a5f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5cd2a5fb2e795c59ed4a7052397eb475a4be3691))
* **how-to:** relocate generated backend module to library ([6ed3fd2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6ed3fd2adf98e3bddc9819802075f32835d50596))

### 🐛 Bug Fixes

* remove author from howto ([17e80ca](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/17e80ca7f91c5bd807fa81129d30ccb7635634d6))

### ♻️ Chores

* **how-to:** remove unused imports from service ([d5af811](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d5af8117da3783df1fa08a0af7a7cbaecc389128))

## [1.61.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.60.0...v1.61.0) (2026-03-18)

### 🚀 Features

* add PATCH /users/:userId/avatar endpoint for avatar-only updates ([4a21992](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4a2199259d528efe3567faa320d390be1d8cce09))

## [1.60.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.59.0...v1.60.0) (2026-03-15)

### 🚀 Features

* **company:** add address and fiscal_data fields to entity ([30dd111](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/30dd111d54460c60165f5877573fbb86fa29b98e))
* **company:** add address and fiscal_data fields to POST DTO ([029d496](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/029d4966a14dc464131dba399fa5ce23c04e77dd))
* **company:** add address and fiscal_data fields to PUT DTO ([7973100](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/79731006d79119d6e881f4db3c1ac7c21dbd96d1))
* **company:** add legal address and fiscal data fields to company DTOs ([8ff5fa4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8ff5fa47d6e8f4cda422da1f7aaf6dbcdb691d82))

## [1.59.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.58.0...v1.59.0) (2026-03-13)

### 🚀 Features

* **audit:** add unified activity feed endpoint with UNION query ([ac2ef27](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ac2ef278b869e33acf1d9ecf10406f6d412c608a))
* **audit:** enhance activity logging with additional fields and update query handling ([d1e5cc8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d1e5cc883f4cf3afec877a85c5af1086df788693))

### 📦 Code Refactoring

* **audit:** remove findActivityByEntity method and related tests ([ec66597](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ec66597dee1937c77d0cb307ec37388425b33826))

## [1.58.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.57.0...v1.58.0) (2026-03-13)

### 🚀 Features

* **audit:** implement AuditRepository with createEntry, findByEntity, findByUser ([f4a38b2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f4a38b26f56326641fd086241cb7ba89f3ad1237))
* **audit:** implement AuditService with logCreate, logUpdate, logDelete, logRead ([ff9f64c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ff9f64c175eafabdd1de5cc238615e5daf64a5d0))
* **audit:** integrate automatic audit logging into AbstractService ([b7fdcff](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b7fdcff966f98f9519638e39209cc4ebab4c9f32))
* **audit:** update controller, decorator, and JWT guard for AuditLog ([4e77307](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4e7730779cc2c4444389afc893e216732111ed9c))

### 🐛 Bug Fixes

* **audit:** resolve lint warnings for unused imports and variables ([4d3f567](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4d3f5674c2d0fda341238ed748900c0971027443))
* **audit:** store string values without double-quoting ([77539da](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/77539da59e6ff5339d77b12aa96b3aacfd02cdb5))

### 💎 Styles

* **audit:** apply eslint formatting fixes ([3cb04a1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3cb04a1a3953b1134eaccdcb9aa1d4683bb7a0b2))

### 📦 Code Refactoring

* **audit:** rewrite entity layer and update module for AuditLog ([1d22f70](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1d22f703f8d00c1fc691a27b57f8938c0258fc74))

### ♻️ Chores

* **audit:** add data migration script for Audit -> AuditLog ([5829bd1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5829bd18efd48f4e28a2aa76c14ac0ffb10f61ee))

## [1.57.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.56.3...v1.57.0) (2026-03-13)

### 🚀 Features

* add isCompanyScoped option to JSON module definition ([9bbfd29](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9bbfd294684a83801cca37c852697106bc354eac))

## [1.56.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.56.2...v1.56.3) (2026-03-12)

### 🐛 Bug Fixes

* refactor relationship properties handling in updateRelationshipQuery ([0f4b265](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0f4b265a3be826e941d43996c96c7a93e1d08f30))

## [1.56.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.56.1...v1.56.2) (2026-03-12)

### 🐛 Bug Fixes

* **neo4j:** use alias names in RETURN after WITH clause ([0da838e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0da838e8912cb855034a067b3df9f5b2a2ba01b0))

## [1.56.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.56.0...v1.56.1) (2026-03-08)

### 🐛 Bug Fixes

* initialize singleChildrenRelationships for company-scoped entities ([b2b8577](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b2b85772ca35705ce3bc1d1e66cf90884d6cb7a0))

## [1.56.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.55.1...v1.56.0) (2026-03-03)

### 🚀 Features

* add fulltext search index for user fields and update search query logic ([b8c9828](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b8c9828970bc741e08f4d780da038717da6c4606))

### 🐛 Bug Fixes

* remove sensitive fields from jsonapi ([037959b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/037959b27550435036185051a470da2db1e20cab))

## [1.55.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.55.0...v1.55.1) (2026-03-03)

### 📦 Code Refactoring

* reorganize imports and update password field metadata ([1835ab2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1835ab20b97a5a592ad39a9cf202ff088109e4df))

## [1.55.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.54.2...v1.55.0) (2026-03-02)

### 🚀 Features

* add rbac generator ([14a99a6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/14a99a6d34a441e5e6e87a2002d8a25d2867a43b))

## [1.54.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.54.1...v1.54.2) (2026-02-24)

### 🐛 Bug Fixes

* correct module generator for alias ([14dbbba](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/14dbbba18a4107906d2fd9989379c56039343eeb))

## [1.54.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.54.0...v1.54.1) (2026-02-23)

### 🐛 Bug Fixes

* correct linting ([6e7ae8b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6e7ae8bedf3f5063b494ee2b8e1212dbda4ed67c))

## [1.54.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.53.0...v1.54.0) (2026-02-20)

### 🚀 Features

* enhance LLM service and semantic splitter for improved embedding handling and batch processing ([659c577](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/659c577d45f66b80e5885f820081f22c3d8b0d71))

## [1.53.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.52.3...v1.53.0) (2026-02-17)

### 🚀 Features

* implement graceful Redis connection closure in CacheService and add expiration handling in RedisClientStorageService ([702440a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/702440aefbdc23fa0319047b1739e7c9db69eabb))

## [1.52.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.52.2...v1.52.3) (2026-02-17)

### 🐛 Bug Fixes

* enhance toPascalCase function to handle kebab-case input ([751f07c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/751f07ca073170614b79a4fba60262edecd954ca))

## [1.52.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.52.1...v1.52.2) (2026-02-16)

### 📦 Code Refactoring

* remove auto-generation of alias metas in entity meta files ([33a1344](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/33a134470a2b2faecbfc8e4e8400d3849e5964ca))

## [1.52.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.52.0...v1.52.1) (2026-02-16)

### 🐛 Bug Fixes

* add foundation import handling for alias meta generation ([61e908d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/61e908d19f8a5c13e52b5ea249feda9b32fbb6d1))
* update relationship key reference in DTO validation tests ([72cde4e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/72cde4e904e2108b5c98416dcc5c1d77486db353))

## [1.52.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.51.0...v1.52.0) (2026-02-16)

### 🚀 Features

* add audit write ([6195618](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6195618c8ecfd19696f11d63f058b7c9f6586e81))
* enhance relationship handling with alias support and validation ([737ae75](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/737ae7583e48cdf88ebae8640f0f33f19e5b8e90))

### 🐛 Bug Fixes

* correct import of multi-entity schema ([4197e03](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4197e039e818f6584d7994e15e5a301f60e9ee05))

## [1.51.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.50.0...v1.51.0) (2026-02-15)

### 🚀 Features

* add support for immutable relationships in DTO and entity generation ([c27eb0f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c27eb0f7fcf1cd35bd7e581ecaf555175d1acf0e))

### 🐛 Bug Fixes

* ensure fallback to Content label when contentTypes are not configured ([d8450e8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d8450e823fd120463f6e518f0ded55192fae2c86))

### 📦 Code Refactoring

* simplify query conditions by removing unnecessary tldr checks ([674087f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/674087f1d13484b232a5c54d716b96fab013da60))

## [1.50.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.49.0...v1.50.0) (2026-02-14)

### 🚀 Features

* add drift community auto creation ([2e3c88a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2e3c88a3373f9310dc17499a951a9cf7b8e13e2b))

## [1.49.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.48.2...v1.49.0) (2026-02-14)

### 🚀 Features

* add immutable relationship support to skip updates during PUT operations ([edac252](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/edac252ac63f2121f43ec495363e5cae7088f592))

### 🐛 Bug Fixes

* handle case sensitivity in job type processing ([ad1c77b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ad1c77ba365a16e3d588d2aae52ab450455614c8))

## [1.48.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.48.1...v1.48.2) (2026-02-12)

### 🐛 Bug Fixes

* skip company relationship for company-scoped entities in relationship matches ([2d72942](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2d729428a1dcfa8d27d46115fede4a8204dd7903))

## [1.48.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.48.0...v1.48.1) (2026-02-11)

### 🐛 Bug Fixes

* remove console logs ([0d3a011](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0d3a0112185356b48ca096706da8012868d8171c))

## [1.48.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.47.0...v1.48.0) (2026-02-11)

### 🚀 Features

* implement polymorphic relationship handling with discriminator support ([27fb3fa](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/27fb3faea209fcd49cb953733249dedde2006785))
* implement polymorphic relationship handling with discriminator support ([7aed035](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7aed0350a472397b63617bff6cfa08884e9bdba7))

## [1.47.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.46.0...v1.47.0) (2026-02-10)

### 🚀 Features

* enhance relationship handling with detailed relationship info for self-referential support ([8976a38](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8976a383c468c9928a9a178b14b36737fb6db2c3))

## [1.46.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.45.1...v1.46.0) (2026-02-10)

### 🚀 Features

* update updateRelationshipQuery to handle parameter collisions ([850f6a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/850f6a915590e9adab6579085acb4d9c41fc877a))

## [1.45.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.45.0...v1.45.1) (2026-02-05)

### 🐛 Bug Fixes

* update dependencies to latest versions ([846a282](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/846a282673b5251ea62e04c9c25bb8af29f8c85c))

## [1.45.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.44.0...v1.45.0) (2026-02-05)

### 🚀 Features

* add oauth referral tracking ([7581b7e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7581b7e13faa74ed54c53e0f101d6a66e13b47dc))
* add referral feature ([d38085c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d38085cbb4ebaa7e1be2c26124896353ff3de4f9))
* add referral support ([516cf82](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/516cf82e1cebec9bb19e47c0d8cbb87f62fbac26))

### 💎 Styles

* redesign email ([94a47cd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/94a47cd4507ee93fc5978b12eac92a42a134ab24))
* redesign email ([f263bbb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f263bbbaf04bd4067002e1d5cddc9fd9aaf55177))

## [1.44.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.43.2...v1.44.0) (2026-01-30)

### 🚀 Features

* add content from url ([c89f77e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c89f77ec6ef1a7e2eab8f28d5ead144958fb9f50))
* add get object content ([ba6c2a5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ba6c2a5125ce95dc61c50d9dd3cdc5c5d2e72a5f))

## [1.43.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.43.1...v1.43.2) (2026-01-30)

### 🐛 Bug Fixes

* correct module generator ([1a14b99](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1a14b99d085e2c5876bceb0c7cea02088e5dc821))

## [1.43.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.43.0...v1.43.1) (2026-01-30)

### 📚 Documentation

* add claude.md files ([85f2c5f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/85f2c5f2a7852bde6eaf6c40ff73c36f2829de1e))

## [1.43.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.42.0...v1.43.0) (2026-01-28)

### 🚀 Features

* add unit tests for CRUD and relationship handlers ([09c7653](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/09c7653a79d6717be0502c2ad92399570af682e1))

## [1.42.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.41.0...v1.42.0) (2026-01-28)

### 🚀 Features

* add crud handlers for controllers ([5d86226](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5d862269d3a0878d619cb3265af81cc8d33c3ff0))
* update generator controller template ([2426db4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2426db49222d1cb047d74573bc96c0455f92d852))

### 🐛 Bug Fixes

* correct controller tests ([c4063e3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c4063e34db52e745d9122bc5de4c41acdd9c6473))

## [1.41.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.40.0...v1.41.0) (2026-01-28)

### 🚀 Features

* add audit and cache invalidator decorators ([6c682fd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6c682fdf3312a5c15da47c15838f2823875626e9))

### 📚 Documentation

* remove architecture guide and delegate it to main app ([017c92b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/017c92bc02244c8d7188edabe74c5c81571669ec))

## [1.40.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.39.0...v1.40.0) (2026-01-27)

### 🚀 Features

* add 2fa ([cf118c5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cf118c553fd2c172fa09b468ddace5966e4e767f))
* add 2fa ([0673fd8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0673fd8b2b02b176c3a6605c108f8a68451dfe39))

### 🐛 Bug Fixes

* correct 2fa ([ceec62c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ceec62c63f140b51a6326e6be406572446077c23))
* remove console logs ([9dfa453](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9dfa453a07868783bd893f9d7a0d07f95fe77894))

## [1.39.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.38.0...v1.39.0) (2026-01-27)

### 🚀 Features

* add comprehensive test templates for DTOs, repositories, and services during module generation ([87ed218](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/87ed2186a06bf52f13b1a3ff121f6d9755465e37))
* enhance test templates by adding Mocked type and handling empty attributes cases ([4843e68](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4843e68cd318331c6ea195c6b3ebc9dbb0574d82))

### 📚 Documentation

* add architecture guide ([77bf27a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/77bf27ac7b1a1373ba3b43ffa14c7b6d0ac5872c))

## [1.38.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.37.1...v1.38.0) (2026-01-26)

### 🚀 Features

* add waiting list ([ca5b1e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ca5b1e2a0be7521b624e7eb2761528940556cee4))
* add waiting list ([0323e28](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0323e28ca28feffef8bf48c8be49815361d78a25))
* add waiting list ([73b4f07](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/73b4f07619b54ddccf2287af9c85e07bac050c08))

## [1.37.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.37.0...v1.37.1) (2026-01-26)

### ♻️ Chores

* update dependencies to latest versions ([fb20145](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fb20145b0e346ef12c9bc135f21343473d506d28))

## [1.37.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.5...v1.37.0) (2026-01-24)

### 🚀 Features

* add excludeFromJson to entity ([f9af31f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f9af31f43b57bdf9496a2d701c9731b698c145c9))

## [1.36.5](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.4...v1.36.5) (2026-01-23)

### 📦 Code Refactoring

* rename error variable in JwtOrOAuthGuard for clarity ([49ca07f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/49ca07fd8f124cc6adab5fcd83bed81a80b2947f))

## [1.36.4](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.3...v1.36.4) (2026-01-23)

### 📦 Code Refactoring

* improve injection token resolution in conditional providers ([4b4602a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4b4602af81039697e367163b53145db0d7ce9a99))

## [1.36.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.2...v1.36.3) (2026-01-20)

### 🚨 Tests

* correct tests ([d49ebfe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d49ebfe1507382bc59821d6f1bae4299d191ccf5))

## [1.36.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.1...v1.36.2) (2026-01-20)

### 🐛 Bug Fixes

* rename url ([b7f4ed9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b7f4ed9e61f74cc16188ed74ccefc8735c6d418a))

## [1.36.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.36.0...v1.36.1) (2026-01-20)

### 🚨 Tests

* correct tests ([aa8aa1a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aa8aa1ac8ab14333a0ab2db19ed4450c9276756b))

## [1.36.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.35.0...v1.36.0) (2026-01-20)

### 🚀 Features

* accept application/nvd.api+json ([478bb02](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/478bb027533cfbc8a00f7c2c58a4a0f8fd33e286))
* implement uploadToS3 method for handling file uploads to S3 and Azure ([c0439ce](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c0439ced7d61a96bf37b492d1b915454bb21baf2))

### 🐛 Bug Fixes

* correct guard ([52e49b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/52e49b15e733d4aa3555f9fe176d5f5319c8cdba))
* correct OAuth ([ce23e39](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ce23e39128e9560abcb55369c72e484068234573))

## [1.35.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.34.3...v1.35.0) (2026-01-19)

### 🚀 Features

* add stripe discount code ([a14474c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a14474c74f921fe77001b0108f3cb9131c495638))

## [1.34.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.34.2...v1.34.3) (2026-01-19)

### 🚨 Tests

* add tests and fix linting ([6d11731](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6d117319684e5e41b173d5e7dbe5a625687f53ed))

## [1.34.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.34.1...v1.34.2) (2026-01-19)

### 🐛 Bug Fixes

* update ESLint config to ignore caught errors with underscore pattern ([de291c7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/de291c736743acc3130d96c5fbd634b41187c9e8))

### 📚 Documentation

* Enhance README with new features and modules ([280ecc1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/280ecc123b2fda2659275c250d2bda847af80803))

### 🚨 Tests

* add tests and fix linting ([d5c2237](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d5c22378aa722fa04181fd1dec29029cd2c0764a))
* add tests and fix linting ([64d72f3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/64d72f3414f93489cde6c8ef40220af1a301b1fb))

## [1.34.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.34.0...v1.34.1) (2026-01-19)

### 🐛 Bug Fixes

* remove console logs ([679f6a9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/679f6a92839494d8e14bf0b16d5f8b2a9443658a))

## [1.34.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.33.0...v1.34.0) (2026-01-19)

### 🚀 Features

* add company deletion ([077277f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/077277f61975b8370826c06f1b9b4ce710d39653))

### 📦 Code Refactoring

* add fallback for gemini and moderation ([571de88](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/571de88a6d4694ee730a3c6d714c356cafe6bf0f))
* simplify error throwing in VisionLLMService ([64851ac](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/64851ac551d2ebb8e99b3cebfc2ef85e24068425))

## [1.33.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.32.1...v1.33.0) (2026-01-18)

### 🚀 Features

* add email on trial end ([5b5a376](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5b5a376a4a135dba50c74c0e7a2c7fe8fd6a0069))
* add stripe trial subscription ([b52200b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b52200b238c12b912dff251a268ebe375a460d17))
* add stripe trial subscription ([b84ae35](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b84ae359653cf834b42f6960789c2b9a7604bbd1))
* add vision llm configuration ([7dc9b66](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7dc9b66956e0c00e7098d31d41eca377285ca736))

### 🐛 Bug Fixes

* correct vitest output ([4077b3b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4077b3bd2fef6b839e080de2497512b1afe2f93a))

## [1.32.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.32.0...v1.32.1) (2026-01-17)

### 🐛 Bug Fixes

* add proration details and immediate charge to subscription line items ([c6b3a29](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c6b3a29748ce32309f4a6040c2753e6d93b8cf24))

## [1.32.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.31.2...v1.32.0) (2026-01-17)

### 🚀 Features

* add payment success email notifications ([4aa1cb6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4aa1cb6b484bdd103542f145ad606f6d3d2fd353))
* add payment success email notifications ([06ac5d2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/06ac5d2ff3040613df9a56a0254d46e872b963f7))
* add price feature selection ([8ba80e7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8ba80e7ca5699259d9422493fd45ea1224b7e6dd))
* add total to jsonapi list ([15947cb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/15947cb63fdb6a7d9f4442cecaed8df83f6b133b))
* add-feature-sync-subscription-lifecycle ([cc3e77a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cc3e77a15575c786a7f38393eaa6e3f5c117203d))

### 🐛 Bug Fixes

* correct admin validation ([028c1eb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/028c1ebcc3ef121f72a528e8c5391213b300c7f8))
* correct query to return user company features ([0d51777](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0d51777a2f6b4ab60275770e910623dd94b8dc7c))
* correct query to return user company features on login ([b7954a1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b7954a19e996fd43dc56b74177554850554b9f12))
* remove console logs ([8f3a862](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8f3a8628a89a9b62dcc4c18eb304041b3d61161f))
* return features when fetching companies by stripe customer id ([bf44517](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bf44517e9ee8a1ba5f42dca9569ef38904ad9ee5))
* skip export lines in usage detection ([7ca60c0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7ca60c07c1368286cab055d920b4764411b8085d))
* update schema ([9e42e4e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9e42e4e032893153f6522843c29a2bfbac1ec541))

### 🚨 Tests

* add company tests ([ef025f6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ef025f6441edc761791e11a0382bb5a3fa0191f7))

## [1.31.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.31.1...v1.31.2) (2026-01-15)

### 🐛 Bug Fixes

* update third party login configuration ([f91ac64](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f91ac644b350af5c85ec67cd9d4aa988eff12a52))

## [1.31.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.31.0...v1.31.1) (2026-01-15)

### 🐛 Bug Fixes

* correct requesty for gemini calls ([446d7d3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/446d7d3fc5f5772e3a91a1ca3b91e2c79ff9aa7f))

## [1.31.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.30.0...v1.31.0) (2026-01-15)

### 🚀 Features

* implement exponential backoff retry for rate limit errors ([df00d91](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/df00d9190b07453b056e7a6996715a50595971a2))

## [1.30.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.29.0...v1.30.0) (2026-01-14)

### 🚀 Features

* add google oauth ([b66284b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b66284b6a05d1e76189c776d51382395ca88a674))
* add vertex llm support ([26d653e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/26d653e04bc66fd8d29ec1ae22a3349ae320b216))

## [1.29.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.28.1...v1.29.0) (2026-01-14)

### 🚀 Features

* **auth:** add GDPR consent collection for user registration ([7dc33af](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7dc33afcdb8004befa30d51a15308a451d3372d5))

## [1.28.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.28.0...v1.28.1) (2026-01-09)

### 🚨 Tests

* add mock for StripeInvoiceAdminService in StripeWebhookProcessor tests ([b6b6843](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b6b6843c1e66f08f52595d24f68e70da322b74bb))

## [1.28.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.27.0...v1.28.0) (2026-01-09)

### 🚀 Features

* add extra token allocation for one-time purchases on payment success ([6204888](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/62048880e94ab6332956efff4448f80ed4f564de))
* implement one-time purchase flow and update payment intent handling ([66832e2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/66832e28d895c1ab5f82bd83cf8dbd73e56e7dfa))

### 🐛 Bug Fixes

* handle all invoice webhook events for dashboard visibility ([099835e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/099835e04f508fd9680ab0f06188dc9d5b966004))

## [1.27.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.26.0...v1.27.0) (2026-01-09)

### 🚀 Features

* add subscription status management for companies in StripeWebhookProcessor ([a6fdf8e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a6fdf8eaa361b9edb3ea51645c2b779adf763206))
* prevent duplicate recurring subscriptions during creation ([cbb5282](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cbb5282d093dacb1240ac86d6cd3ecbc8ba6cd07))

### 🐛 Bug Fixes

* correct company name on registration ([f681f9c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f681f9c9cd1cae04c85b310ed3110b5b6d0df10f))
* correct isActiveSubscription ([a3efa15](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a3efa15264dbb0365b9fc2c362bcbce820afa6ee))
* enforce required description field in StripeProductPostAttributesDTO ([cb5b5bf](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cb5b5bf130c3e20971e2aaa4c0fe755375cf85c3))
* remove console logs ([56ae64f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/56ae64f4d84ed6a1e3bf6a5fac417dd7ef150cd8))

## [1.26.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.25.0...v1.26.0) (2026-01-08)

### 🚀 Features

* add stripe token allocation ([3971dea](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3971dea2a105e6b366e3403ddd0eadef10b027b3))
* add tokens to price ([f67dd6a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f67dd6a19df4d377c14e198889f9160e68d1a6d7))

## [1.25.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.24.0...v1.25.0) (2026-01-08)

### 🚀 Features

* add token information to company ([26fb90c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/26fb90cb2cc4793738e631e9244e32ede3445e23))
* broadcast WebSocket token update on token consumption ([5402558](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5402558d08047d5f2321c637b9a5fbd6253c256f))

### 🐛 Bug Fixes

* remove company license ([89525c1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/89525c180a0b27958d507b54ba309b756bdbf7d4))

## [1.24.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.23.3...v1.24.0) (2026-01-07)

### 🚀 Features

* add OAuth support ([7b840b0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7b840b00f999c20047f1d223b03420e73610fa74))

## [1.23.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.23.2...v1.23.3) (2026-01-07)

### 🐛 Bug Fixes

* correct tests ([1d37453](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1d374530b0a571bc5c94f3e87f784bc4ae3e5fb7))

## [1.23.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.23.1...v1.23.2) (2026-01-07)

### ♻️ Chores

* update packages ([0a1ebff](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0a1ebff28373ee44e0f83dd708ba090f36572e6e))
* update peer dependencies for NestJS packages to latest versions ([c5bee4c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c5bee4c172648b5ae7763be2089bbb887a7cb2e7))

## [1.23.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.23.0...v1.23.1) (2026-01-07)

### 🐛 Bug Fixes

* ensure record key existence before accessing field value ([56a31b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/56a31b1b8a0af197754ecf7f12599440367604a0))

### 📦 Code Refactoring

* remove unused import of CypherType in example generator utility ([81bbba9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/81bbba98afe1a72d88a223e58b56c9a2271a884f))

## [1.23.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.22.0...v1.23.0) (2026-01-06)

### 🚀 Features

* add api documentation ([fdb9be5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fdb9be50e443c9a28a6dab14d901d9c812cb0b8b))

## [1.22.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.21.0...v1.22.0) (2026-01-06)

### 🚀 Features

* add error logging improvements ([83cf67e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/83cf67e1522afdd6674625c5d666bef385e9f17b))

## [1.21.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.20.0...v1.21.0) (2026-01-06)

### 🚀 Features

* add health check ([c3417a0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c3417a0c1bb40dbedfa467344ca76658b0b0140d))

## [1.20.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.19.0...v1.20.0) (2026-01-04)

### 🚀 Features

* allow submodules generation ([596307f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/596307f5d6c8c7b1e6c714769699fc808ca3e8d8))

### ♻️ Chores

* remove unused import from stripe fixtures ([8fcb4cb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8fcb4cb12358a3f489a3a4056e8a5439c190de67))

## [1.19.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.18.0...v1.19.0) (2026-01-02)

### 🚀 Features

* centralised tests with vite ([68b6001](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/68b60017429d3a921ab31437e526924627be4376))
* centralised tests with vite ([1ab5faa](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1ab5faafec6e7bfe98a7da1cc1cf2915c4e738e4))

## [1.18.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.17.0...v1.18.0) (2026-01-02)

### 🚀 Features

* add allowRegistration ([df71b74](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/df71b74e736429dcb601e3be0b70d0085a963f22))

## [1.17.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.16.0...v1.17.0) (2026-01-02)

### 🚀 Features

* add description and features fields to stripe prices ([4ffd666](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4ffd666cdb0013ea24289c17d7ad9b255f15c52b))
* add stripe backend implementation ([684b332](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/684b332760f2dc054ce87e0419bb5c38ddac4be1))
* add stripe price archival and restore ([8605990](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/860599057964a6fda0b82842209905bbfba0d872))
* add stripe-prices to stripe-product ([1c80b9a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1c80b9ac0f0ba71f823b76295532547a16b56d6b))
* enhance DiscordUserRepository to include role and user metadata in return statement ([3326188](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/33261887ccb4ddb8307fb5a3fda46da41b754e3b))
* implement SCA-compliant payment confirmation flow for subscriptions ([690a9be](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/690a9bed794a418865d2bdde7ed96585c6deb519))
* implement Stripe payment methods handling and serialization ([659a1d1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/659a1d1dfc0d8a8e411c63b321dd5e7435ca6f48))

### 🐛 Bug Fixes

* add payment method validation for subscription creation ([9eb1ec3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9eb1ec3e66ba121fc5aa51553051c9bc4baeba55))
* correct billing endpoint ([ef42a7f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/ef42a7f8aeb64c59208419cbb6cf8051f72014f7))
* correct import paths ([9c3f1fb](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9c3f1fb4557e1630b58375232dc15bec4d92862b))
* correct linting ([0e458ba](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0e458baff16ea6ab1737f78499fb5d29a9240bb0))
* ensure user is active upon creation in DiscordUserService ([740b8df](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/740b8df5d61e78dcead17fa31e177d77d1f1206f))
* update module migration tool ([74db063](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/74db063e35a9b79c00feb2c055e74c2216d0c5ac))
* update stripe dependency to version 20.1.0 and adjust test imports ([3a9d45a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3a9d45a6ee6014015f938d74d7a8085514c6f271))
* update test files to latest implementation ([e6bac20](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e6bac2077a81e0212d6f9738dfc90e5e61bda611))

### 📦 Code Refactoring

* consolidate stripe and billing into unified stripe foundation module ([10d5a07](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/10d5a076b57b88a3b90a1d10eb14539c528b75b4))
* move stripe customer ([88c907b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/88c907bd107926d562c0413560e3f5e93cf8e168))
* move stripe invoice ([fd9bfa0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fd9bfa002381d263acc5ec51e4cbb7c1b019c941))
* move stripe invoice ([044414d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/044414d98d79da5ad320d24352fe3ad59b586d97))
* move stripe price ([80263d7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/80263d772534539e7d57a041a883477559ff1407))
* move stripe product ([8c27335](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8c2733594e17f0a292adda5a8ae827811fb2802c))
* move stripe subscriptions ([371af3b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/371af3b9497f3505dbee2d1f83522b1124a671e8))
* move stripe webhooks and usage ([15149e4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/15149e44414b8aef61f897d4bb9bd7344b962745))
* rename product references to stripeProduct in StripePrice and StripeSubscription entities ([808a1bd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/808a1bd7b8136c719bbcfaf8a597d225437e203f))
* skip company relationship handling in scoped contexts ([c9110c8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c9110c850992f57b9a743876cdf5f681a86cb67c))
* update import paths for DataModelInterface in Stripe models and adjust query in StripeSubscriptionRepository ([0ea82d2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0ea82d202cad09822068785866b8ab21eafb186d))
* update module imports to include Neo4JModule and StripeCustomerModule ([575e4ef](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/575e4efabd080707e4c9d37ac63b71e7164f75db))

## [1.16.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.15.0...v1.16.0) (2025-12-28)

### 🚀 Features

* enhance buildReturnStatement to aggregate edge properties for MANY relationships ([428eb74](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/428eb747c9f34e9a03f77665f2547d0b0bf5a76f))

### 📚 Documentation

* remove duplicate organization from valid key concepts in documentation ([2fa4401](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2fa4401abaccedfc6f16bacf7b1c2d0d40f34363))

## [1.15.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.14.1...v1.15.0) (2025-12-27)

### 🚀 Features

* add message and actionUrl fields to Notification entity and update related mappings ([41737f6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/41737f66fd8c820b3582cbf461c4cf734b8c6a30))

## [1.14.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.14.0...v1.14.1) (2025-12-27)

### 🐛 Bug Fixes

* update Brevo SDK usage for email sending with new authentication method ([d00b986](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d00b986822f118f9379420c564e1af202e506e03))

## [1.14.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.13.1...v1.14.0) (2025-12-27)

### 🚀 Features

* enhance error response structure for improved frontend consumption ([d63aaab](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d63aaab4998d813fbf5f020310a2cf4cc03ee535))
* integrate ClsService into repositories for enhanced security context handling ([79aba8c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/79aba8cf9de7f7cefcbc552a17a654df8fb61b95))

### 🐛 Bug Fixes

* correct error detail extraction for consistent frontend response ([dee2ca8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/dee2ca8f489589cc5fd2b84ed247700c6a449949))

## [1.13.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.13.0...v1.13.1) (2025-12-26)

### 📦 Code Refactoring

* streamline code for clarity and performance in various services ([55d9118](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/55d91183e05caf5610216d92f65b4cceb2985142))

## [1.13.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.12.0...v1.13.0) (2025-12-25)

### 🚀 Features

* enhance relationship handling to support edge properties for both SINGLE and MANY cardinalities ([d22cab3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d22cab33383cb8c307d1d7a40704c3a361a2b8a3))
* implement add/remove methods for MANY relationships with edge properties in repository and service ([877d8cd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/877d8cd9e7e62b8600b8c99942dc427ca4fb66af))

## [1.12.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.11.0...v1.12.0) (2025-12-24)

### 🚀 Features

* extend expiration time for signed URLs to 12 hours ([acb0a12](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/acb0a12822364e9d4ad77ceadc4c4ef1519996a7))

## [1.11.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.10.0...v1.11.0) (2025-12-24)

### 🚀 Features

* update relationship handling to use 'required' instead of 'nullable' in DTOs and entities ([d2900e0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d2900e0ce24baf456b1a42c98862be0a65b629f7))

## [1.10.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.9.1...v1.10.0) (2025-12-21)

### 🚀 Features

* enhance relationship properties support in DTOs and services ([915cd5b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/915cd5b6be59338d40468ac4770ea44a51d32a22))
* implement relationship properties support for DTOs and entities ([a9dbb31](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a9dbb31c1daa67c5261df6d0ac2976b3c26e3862))

## [1.9.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.9.0...v1.9.1) (2025-12-21)

### 📦 Code Refactoring

* update entity references from Descriptor to Meta in controller and DTO templates ([f512fce](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f512fceb0e454bab6bd27b0a8591dbf96581d6fe))

## [1.9.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.8.1...v1.9.0) (2025-12-20)

### 🚀 Features

* add conversion functions for Neo4j types and integrate into entity mapping ([32e4aa6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/32e4aa6fa91d04afa7bf007df7b2197142cd75ba))

## [1.8.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.8.0...v1.8.1) (2025-12-18)

### 🐛 Bug Fixes

* remove debug logging from buildReturnStatement method in AbstractRepository ([0b66be1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0b66be1214b1990475021c8390e2d2a974a45483))

## [1.8.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.7.0...v1.8.0) (2025-12-18)

### 🚀 Features

* add buildReturnStatement method for enhanced query construction in DiscordUserRepository ([dfe2e4b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/dfe2e4bc57be6d1b40afab74a5d00690f9a53798))

### 🐛 Bug Fixes

* adjust date formatting in query builders to ensure correct date handling ([d0251cd](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d0251cdbdb9b52f4f13a91840325402895bd872e))

## [1.7.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.6.0...v1.7.0) (2025-12-18)

### 🚀 Features

* enhance company creation and update methods with relationship validation and dynamic query generation ([b09e070](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b09e070f00d679864bbf81bb747904e189525731))
* enhance module generation with type normalization and validation decorators ([fcbdec2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/fcbdec2e39db4124cfe1b6aa7495fce6df168de0))
* integrate ClsService for context management in DiscordUserService ([8b8e892](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8b8e892d6e4f6d81cda278ffb893cec76cf52f8d))

### 🐛 Bug Fixes

* update AuthDiscordService to use config for app URL in token exchange response ([bafc1b1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/bafc1b12851b8968c0e2b8f1b56a6a107bdb27c4))

## [1.6.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.5.1...v1.6.0) (2025-12-17)

### 🚀 Features

* add Discord module with service and error serializer ([741c003](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/741c0033dfef13b82a693dc1730c16281b0d4d0b))
* add meta file generation and update entity import paths to avoid circular dependencies ([de31185](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/de311850a3cb51cb5c12aa4da245e9383ade2f7c))
* add token and devGuildId to Discord configuration ([c838ebe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c838ebe68eb04f4fe31460e0f451e8f8a64c7484))
* enhance support for new entity structure and improve import resolution ([cd8a0c5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cd8a0c5b5f9513eb83acf52ffc9ed1a16c171f3e))
* implement DiscordUser module with service and types for user management ([36d986d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/36d986d93a6d9efbe31ee0b6fae8c0b445f928ed))
* integrate Discord support with Necord and update configuration interfaces ([c0d44b3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c0d44b3b29c4e03d00fe8a807f23463e64bc12c6))

### 🐛 Bug Fixes

* correct import path for DiscordUserModule and refactor AuthDiscordService to utilize DiscordUserService ([56236d1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/56236d1842483e2f9cbdeae53546bacbb1850490))
* optimize query parameter building to include only defined fields ([b5e95f2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b5e95f2da62a918bfe32ee1bec5b464ce53e3aa8))

### 📦 Code Refactoring

* remove unused CommunityDetectionResult interface from CommunityDetectorService ([b064762](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b0647621f6e290824473fa79910b6f7d981cd60a))

## [1.5.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.5.0...v1.5.1) (2025-12-16)

### 💎 Styles

* correct file structure ([7d1da72](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7d1da72e89b03c458807ad4d112b99dfdb3ca339))

## [1.5.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.4.1...v1.5.0) (2025-12-16)

### 🚀 Features

* add drift methodology ([13281f0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/13281f0495b99849480908b37a199d0e12e59254))
* add drift to responder ([1ff378b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1ff378b4f2e3d57025d17d4d2bafc21f4794be93))
* add key concept count check before community detection and implement counting method ([377cf38](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/377cf3804296cad7ff57ff5b1b94762078d037ca))
* enhance KeyConceptRepository by adding ModelService and dynamic vector dimensions ([aec6bb9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aec6bb93f565e42c204db09ffacd8b4286b067cf))
* implement incremental assignment of KeyConcepts to existing communities ([4a14986](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4a149865fe3fcc3e0de3716fd9d6307cf43bb454))
* integrate CommunitySummariserService for community summary generation ([96c3ae3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/96c3ae39434c9ca83afaa9e0a1fa24b5197dad73))

### 🐛 Bug Fixes

* add DriftModule to ResponderModule imports ([0976a78](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0976a78af1615214ac737dc0c57929d33f5698b1))
* add parameters to GDS cypher projection in projectGraph method ([438322f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/438322f42fe8a7f33c08e1972304f6ed60681866))
* add validateRelationships parameter to Neo4j query for community detection ([a41b453](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a41b453206b465f06e32bdcde4de0f9569c28d91))
* change community retrieval from read to write operation ([a115a9a](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a115a9ad767b3e638a0b203a5c89cd7d83559db1))
* correct community exports ([9982b51](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9982b513f8bf68e07ee2e970f6c9d284c2f48873))
* ensure integer limits in community repository queries ([6a7d923](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6a7d923492081db96c6f593f5f37386796145ba1))
* handle potential null values in community detection and migration services ([1490f94](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1490f94ec7cd0748d91b80ef307e0cac3c2321b0))
* optimize community level count retrieval to avoid entity serialization ([789596c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/789596c0b311321139465407fab6f59045b04d9f))
* optimize community member retrieval to avoid entity serialization ([5a853d7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5a853d797186c8743c9f057e904c97e62eb54dc1))
* optimize Neo4j read operations to avoid entity serialization in community detection methods ([aef55a2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aef55a2dc29542ebb0ff78f2811a64731be03e1d))
* remove unsupported resolution parameter from Louvain algorithm query ([9bed811](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9bed8110acc59df1a9c62e9a1a51d3c772b041ca))
* update Louvain resolutions to only support single level detection ([68456d2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/68456d2ff116727cd8a449a63b85045abb7251bf))

## [1.4.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.4.0...v1.4.1) (2025-12-15)

### 🐛 Bug Fixes

* correct foundation generator ([7980244](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7980244b437462657bea5bb952ab390dcd3f3e00))

## [1.4.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.3.1...v1.4.0) (2025-12-15)

### 🚀 Features

* add generator ([46fccbe](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/46fccbe431d6fbdfcc88b509bce7026821ea6728))

## [1.3.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.3.0...v1.3.1) (2025-12-15)

### 📦 Code Refactoring

* split discord auth from discord user ([578e996](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/578e996a1e84cc8863cee076ae91b0397f06679e))

## [1.3.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.2.1...v1.3.0) (2025-12-15)

### 🚀 Features

* add discord login ([2587717](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2587717526ec17ec6ae1f0f015a5540e4ec72505))

## [1.2.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.2.0...v1.2.1) (2025-12-15)

### 🐛 Bug Fixes

* correct auth export ([00784a5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/00784a5006d812115d8e00ef69f99f66fc50de6d))
* correct auth query ([508be9d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/508be9dfcf67dff7b54d740e98bb617e2264294f))

## [1.2.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.1.0...v1.2.0) (2025-12-11)

### 🚀 Features

* create extendability in content module ([142db56](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/142db5615be23df478df8ece30475d902577de44))

## [1.1.0](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.0.3...v1.1.0) (2025-12-11)

### 🚀 Features

* add version controller ([614c809](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/614c8096abc73e38d1715ef95d77566016c42bde))

## [1.0.3](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.0.2...v1.0.3) (2025-12-10)

### 🐛 Bug Fixes

* upgrade npm to 11.5+ for OIDC trusted publishing ([5855f1f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5855f1f86bcae1a3b373ee4b5b09a14d5a2d27a5))

## [1.0.2](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.0.1...v1.0.2) (2025-12-10)

### 🐛 Bug Fixes

* add NPM_CONFIG_PROVENANCE env var for OIDC ([8b0787e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8b0787ef010694498354270375b6f3b0b0455fc0))

## [1.0.1](https://github.com/carlonicora/nestjs-neo4jsonapi/compare/v1.0.0...v1.0.1) (2025-12-10)

### 🐛 Bug Fixes

* enable provenance for npm OIDC publishing ([d0c98c7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/d0c98c7e61d7898e9c26ccdf354495a0fd9b3cb3))

## 1.0.0 (2025-12-09)

### 🚀 Features

* add brevo to email sending ([c9cc485](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c9cc485d33fa38e118e631d67159a56a6bb082c3))
* add centralised bootstrap ([afd8122](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/afd8122ba513b4938adcfb20d1ab1802f95b1c2f))
* add CI/CD for npm publishing ([462552d](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/462552d4a288a70bfa079b8af73e4baeba877fdd))
* add CI/CD for npm publishing ([b15ed23](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b15ed2303216eaf578003c3f1f002806ecab3e6b))
* add company configurations ([7472267](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/7472267d4d8ce32942b404aeee5c052ec7cc1472))
* add configuration interfaces (Phase 2) ([9940093](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/9940093b9492d5733ddbe778751e8c0678a7d956))
* add content by author ([f9a4792](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f9a479265cbb3fd8d5ce86f69cf26a2e6241933b))
* add GNU General Public License v3.0 to the project ([38f28e9](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/38f28e95ec235d9432dcd854323d3ae96852761f))
* add LICENSE file and update package license to GPL-3.0-or-later ([e7dbae2](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e7dbae28d2d6c0f42c1fafa5acb257bce8e6459b))
* add llm tools support ([4ae8b32](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4ae8b322c1774c63b9b866907bc35b0ee6501d69))
* add migration tool ([5b9b332](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/5b9b332f8f5808a93f7836c8e84f8bd20b12ae25))
* add new module architecture ([cccbd9f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/cccbd9fb70107785187e5c543d7609be971adb74))
* add user dto to exported modules ([a303a59](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/a303a59bd8eae0d7c80c52f4a9ce6ef6c8c503c8))
* **common:** extract common module components ([b626917](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b626917d5a59c1bf10dc70335fe3677e4ad335bd))
* enhance LLM caching with region-based provider routing ([997e9f4](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/997e9f43c56a119e339ba6cb723b574e393d4a8f))
* initial commit ([b68ba87](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b68ba8796fa082168f633d14d71cfbea5353879a))
* update package dependencies and enhance security module with JWT and Passport integration ([b31c81c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b31c81cb3d0db69118a3e141a7a391901ffa3e0d))

### 🐛 Bug Fixes

* add @fastify/multipart as peer dependency ([0e0daf8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0e0daf88c8b61ab6b7b987995abc3df584e10135))
* add semantic-release deps and fix CI ([6f2a601](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/6f2a601a1bf2ad5df6b1458b16d776742bcbdfe1))
* correct base app url ([2c7636b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2c7636b5eea65ce9803baa62106b23225987a1b8))
* correct company configuration requirements ([aef616f](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/aef616fa63f82ee7740f5b366b391db366edf209))
* correct default language ([0f5260b](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0f5260bfe52ef087aeb01a736765572012bfeab8))
* correct exported components and classes ([82dbed8](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/82dbed891bd8f93459f267803865baf2c313e7d8))
* correct injections and company configurations ([c00dde5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c00dde5f68530d1eb9595970d7af787fe6b37aa2))
* correct job processing configuration and update prompts for summarization ([57f1f23](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/57f1f23069bdbe53061b5f3285e46aceadfec275))
* correct migration tool with CLI updates and configuration adjustments ([c8c96ca](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/c8c96ca924d3a2e63ee60796ab0d7c9a1dabfc7c))
* correct openrouter embedders ([4051599](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/4051599ffc35ad124676d822d66f01a13f04dd05))
* correct queue names ([b4fcc7c](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/b4fcc7c290258469257ac734f4de1e89633cb216))
* correct queue names ([1cbab76](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/1cbab7646608d385fe6cfcfe497d27518e7142da))
* remove AppModeModule from core modules to avoid errors in worker ([878677e](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/878677e79b27d98b8011397056e8c3bf532d46e0))
* remove company configurations ([83011d5](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/83011d5656c836d2f21600d5a3704af7493933bf))
* remove console logs ([481f935](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/481f9351d99de196e3de8f6c4a0309baf9008b90))
* remove unused code ([e53d925](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/e53d9253a57b9544f12f9d56b4017aabaece80dd))
* remove unused file ([42de897](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/42de897814dad9677474c028f4061b0165455aa8))
* update dependencies to latest stable versions ([3a784ae](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/3a784aeb780f0ed938bd81085ff635b3b434bda5))
* update migrator service to stable version ([0da5ed3](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/0da5ed31389bf534cde460271b10d32d91af88b9))
* update queue injection to use QueueId enum ([46e3c85](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/46e3c854b3149b6b16c6229f431f549f861a1c17))

### 📚 Documentation

* add git submodule setup instructions to README ([8773809](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/8773809ca7202ebb3ee35a62c8288af7d960639f))
* update README ([56801f0](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/56801f052c0530e5c0453a918f69a19f41c5a71c))
* update readme to new CompanyConfiguration requirements ([26c2911](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/26c29118a678a97e8b255f5bef380710efea4524))

### 📦 Code Refactoring

* reorder exports in foundations index for improved readability ([2f470c6](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/2f470c6d2003f0df642bd233c54e7d37d8abd2b2))
* update configuration handling across services and modules ([f5743e7](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/f5743e7186669360c6fe0e8c538cec27d8f6eb4a))
* update default prompts for ai agents ([eb5f6e1](https://github.com/carlonicora/nestjs-neo4jsonapi/commit/eb5f6e185ba99772107d2d108ea2fd5c5b43b12f))

# Changelog
