# RBAC: how the permissions system works in this project

This document is for a human developer who's just joined the project and
needs to understand how role-based access control is set up here, how to
change it, and what to do when things go sideways.

If you only read one thing, read the next two paragraphs.

---

## The mental model in 60 seconds

There is exactly one source of truth for "who can do what":
**`apps/api/src/rbac/permissions.ts`**. It's a regular TypeScript file in
your repo, committed to git. It declares, role by role and module by
module, what each role is allowed to do.

When the **worker** process boots (not the API — only the worker), it
reads that file, looks at what's currently in Neo4j, computes the
difference, and applies it to the database in a single transaction. So
the file always wins. If you edit the file and restart the worker, the DB
follows. If somebody pokes Neo4j directly, the next worker boot will
quietly undo their changes — unless you first run `pnpm rbac:dump`, which
copies the current DB state back into the file.

That's the whole loop. Edit the file → restart the worker → DB matches.

---

## Why it's set up this way

A few non-obvious choices, briefly:

- **The file is the truth, not the database.** This means RBAC changes
  go through code review, ship with feature branches, and roll back via
  `git revert` like any other change.
- **Only the worker reconciles.** If both the API and the worker tried to
  reconcile, two processes would race on the same writes when you scale.
  The worker is the single quiet writer.
- **No HTTP endpoint dumps the DB to a file.** That would mean a
  production server could, in principle, write a source file. We don't
  want that. The dump is a developer-only command.
- **Administrator is hardwired.** The reconciler never writes
  `HAS_PERMISSIONS` edges for the Administrator role. Admin can do
  everything; that's enforced in code, not in the database. The file
  shows `RoleId.Administrator: perm.full` everywhere just so it reads
  cleanly.

---

## What a scoped path does

A grant can carry a path instead of `true`:
`perm.update("assignedTo")` means "update the records whose `assignedTo` is
this user". The path is a front-end rule. It decides what the web shows and
which actions it offers on a record.

The API does not filter records by it. A user with
`perm.update("assignedTo")` who calls the API directly can update any record of
the module. The request-level gate (`permissions: { enforce: true }`) lets a
path through at section level. Protecting records on the server is each app's
own code. Linear ERP-6 tracks API enforcement.

A path is a dotted list of JSON:API relationship names, one per hop, ending at
a `User`. A segment is the name the API sends the relationship under: its
`dtoKey` when the descriptor declares one, otherwise its key. A `user`
relationship with `dtoKey: "users"` is written `users`. The path `id` means
the record itself is the user.

The web check (`checkPermissions` in nextjs-jsonapi) tests a path on a record
in two walks:

1. It walks the record's JSON:API data. It follows each relationship by name
   through the response's `included` resources and checks the last linkage id
   against the user id.
2. When that finds nothing, it walks the model's getters, as older versions
   did.

The record passes when either walk reaches the user. Without a record (a list
page, a "new" button) any path counts as allowed.

A grant can list alternatives separated by `|`, as in
`"assignedTo|createdBy"`. The record passes when any alternative reaches the
user. A user with several roles gets the union of their paths for each action.
If any of the roles holds `true`, the user gets `true`.

---

## Setting it up the first time (new project, fresh checkout)

You only do this once per environment. After that, the file lives in the
repo and you just edit it.

### 1. Make sure the worker can talk to Neo4j

Your `.env` (at the monorepo root) needs `NEO4J_URI`, `NEO4J_USER`,
`NEO4J_PASSWORD`, and `NEO4J_DATABASE`. If `pnpm --filter neural-erp-api
dev` already starts cleanly, you're set.

### 2. If the file doesn't exist yet, generate it from the database

```bash
pnpm --filter neural-erp-api rbac:dump
```

You'll see something like:

```
Wrote 12345 bytes to /…/apps/api/src/rbac/permissions.ts
```

What this does: connects to Neo4j with the credentials in your `.env`,
reads every `Module` and every `HAS_PERMISSIONS` edge, and writes them
out as a `defineRbac({...})` block in TypeScript. The roles and modules
are referenced by name (`RoleId.WarehouseManager`,
`ModuleId.Part`) instead of raw UUIDs, so the file is readable.

### 3. Commit the file

```bash
git add apps/api/src/rbac/permissions.ts
git commit -m "feat(rbac): add initial permissions matrix"
```

From now on, this file is your source of truth.

### 4. Start the worker and watch it boot

```bash
pnpm --filter neural-erp-api start:worker:dev
```

Expected log line:

```
RBAC reconcile: no changes
```

That means the file and the DB agree (which they should — you just
generated the file from the DB). If you ever see this on a fresh boot
without having edited the file, your DB is consistent with the matrix.

---

## Editing permissions day-to-day

You have two options. Use whichever feels right for the change you're
making.

### Option A: edit the UI, save, restart the worker

1. Run the dev servers (`pnpm dev` in `apps/api`, the web app, and
   `dev:worker` for the worker).
2. Open `http://neural-erp.test:3301/administration/rbac` (or the URL
   for your env).
3. Pick a module from the left sidebar. Click any cell to open the
   picker. Set `true`, `false`, "inherit from defaults", or one or more
   relationship paths.
4. Hit **Save to permissions.ts** in the page header.
5. `git diff apps/api/src/rbac/permissions.ts` — verify your change.
6. Restart the worker. It logs how many edges it changed:

   ```
   RBAC reconcile: 0 defaults changed, 1 edges upserted, 0 edges removed
   ```

7. Commit the diff with a meaningful message.

### Option B: edit the file directly in your editor

For small changes you can just open `apps/api/src/rbac/permissions.ts`
and edit. The shape is:

```ts
export const rbac = defineRbac<typeof MODULE_USER_PATHS>({
  [ModuleId.Part]: {
    default: [perm.read],                              // every role can read
    [RoleId.WarehouseManager]: [
      perm.create,                                     // unconditional
      perm.update("warehouse.managedBy"),              // scoped to a path
    ],
  },
  // ...
});
```

The vocabulary:

- `perm.read`, `perm.create`, `perm.update`, `perm.delete` — unconditional
  permission for that action.
- `perm.full` — shorthand for all four.
- `perm.update("some.path")` — permission *only* for records reachable
  via that relationship path. The API gate allows a scoped value at the
  section level and never traverses it. The record decision is made on the
  web by nextjs-jsonapi `checkPermissions`: it walks the record's JSON:API
  relationship names first, then its getters, one segment at a time, and
  allows when the last one is the current user (see "What a scoped path
  does").
- `default: [...]` is the floor — every role gets these. Per-role entries
  are *additions on top* of defaults, not replacements.

After saving the file, restart the worker. You'll see the same kind of
"X edges upserted" log.

---

## When the database and the file disagree

This happens. Maybe a teammate poked Neo4j directly via Cypher; maybe a
seed script ran; maybe you imported data from another environment.

You have two choices:

- **Take the file's version (default).** Just restart the worker.
  Whatever the file says wins. Anything in the DB that contradicts the
  file goes away.

- **Take the database's version.** Run the dump:

  ```bash
  pnpm --filter neural-erp-api rbac:dump
  git diff apps/api/src/rbac/permissions.ts
  ```

  Now the file matches the DB. Commit if you want to keep those
  changes; `git checkout` the file if you don't.

The dump is **idempotent and safe** — running it twice in a row produces
identical output.

---

## What if `permissions.ts` doesn't exist at all?

Maybe you've checked out a branch where the file isn't there, or you've
just integrated the library in a brand new project.

If you don't import a matrix into `RbacModule.register({...})`, the
reconciler does nothing. It logs:

```
RBAC reconciler: no matrix configured, skipping
```

…and your DB stays exactly as it was. The dev UI loads but shows an
empty matrix, because there's nothing to show. The library never
auto-creates the file for you — you have to run `pnpm rbac:dump`.

This is the safe default: an integration without a matrix file is a
no-op, not a wipe.

---

## What to commit

- ✅ `apps/api/src/rbac/permissions.ts` — yes, always.
- ✅ `apps/api/src/rbac/module-id.map.json` — yes (it's generated, but
  cheap and stable, and committing it keeps the build deterministic).
- ✅ `apps/api/src/features/rbac/module-relationships.map.ts` — yes
  (regenerated by `pnpm generate:rbac-paths`, but committing it speeds
  up cold builds).
- ❌ Anything in `node_modules` or `dist` — no.

### How `generate:rbac-paths` builds the path map

`generate-rbac-paths` is a `bin` of this library. It reads the compiled entity
descriptors and writes `MODULE_USER_PATHS`: for every module in the module id
map, keyed by module id, every route from the module's entity to a `User`.

```ts
export const MODULE_USER_PATHS = { [moduleId]: ["assignedTo", "project.manager"] } as const;
```

- A segment is the relationship's JSON:API name: its `dtoKey` when the
  descriptor declares one, otherwise its key. This is the name the serialiser
  sends and the name the web check walks (see "What a scoped path does").
- It follows forward relationships only. A `reverse:` name (an
  `Estimate.opportunity` with `reverse: { name: "estimate" }`) exists only in
  the chatbot's graph catalogue. The serialiser never sends it, so
  `Opportunity` gets no `estimate` step.
- A route never visits the same entity twice and ends at the first `User`.
- Routes are at most `--max-depth` hops long (default 4).
- The list is sorted shortest first, then alphabetically, so the same model
  always gives the same file.

Adding an entity or a relationship only adds routes.

**Options.**

| Option | What it does |
|---|---|
| `--dir <path>` | A folder of compiled descriptors. Repeat it for each folder. Default `dist/features`. |
| `--output <path>` | The map file. Default `src/features/rbac/module-relationships.map.ts`. |
| `--skip <names>` | Labels to skip, comma-separated, on top of the default skip list (`Auth`, `Company`, `Feature`, `Role`, `S3`, ...). A skipped label gets `[]`. |
| `--max-depth <n>` | The longest route, in hops. Default 4. |
| `--module-id-map <path>` | The module id map (label → module id). Required. |
| `--permissions <file>` | The app's compiled `permissions.js`. The tool checks every scoped path of its `rbac` export against the map. |
| `--check` | Writes nothing. Exits 1 on any problem listed below. Use it in CI. |
| `--allow-dropped-paths` | Writes even when a path of the current file would disappear. |

**Which folders it scans.** Pass the app's descriptors first, then one `--dir`
for each nja package the app uses, at its installed path
(`node_modules/@carlonicora/<package>/dist/...`). You do not pass the library's
own descriptors. The tool always adds this library's `dist/foundations`,
found next to the tool itself, as the last folder. Labels that live only in the
library (`Assistant`, `Content`, `Chunk`, ...) get their routes from there.

The tool scans every folder first and merges after. It skips test code:
`__tests__` folders and `*.spec.js` / `*.test.js` files. A file that fails to
load is printed with its error.

**A label with several descriptors.** Two relationships are the same edge when
they have the same Cypher relationship type, the same direction and the same
target label.

- An owning descriptor beats a projection (`isProjection: true`, such as a
  portal view of `Opportunity`), whatever folder each is in. The projection is
  left out and the tool prints it.
- When two folders both own a label, the earlier folder's owner replaces the
  later one entirely. The app's folder comes first, so the app's extension of
  a library entity wins: it is what the app serves.
- Owners of one label in one folder (aliases, read models) are merged: the
  union of their relationships. Each alias's serialiser sends its own names,
  so when two of them name the same edge differently, both names stay.
- A label with projections only merges its projections. When two of them name
  the same edge differently, the name from the first source in sorted order
  stays and the tool prints the one it dropped. The merged entity keeps
  `isProjection` only when every source is a projection.
- Two relationships with the same JSON:API name that are not the same edge are
  a clash. This holds for a label with a single descriptor too. The tool prints
  every clash and leaves the clashing name out.

**The module id map.** The tool reads `module-id.map.json` as label → module
id. Each app builds it with its own `build-module-id-map` script from the
`ModuleId` enum. The script assumes the enum key is the entity label, which is
not always true, so it carries two lists:

- enum keys that differ from the entity label (neural-erp `WorkOrders`), each
  with its label;
- modules with no entity at all (neural-erp `ArAging`, `ApAging`,
  `StockBalance`, `LedgerBalance`). They stay out of the map and get no paths.
  A scoped grant on one of them fails `--check`.

A label of the map that no scanned descriptor has (skip list apart) is printed
as a warning, and its module gets `[]`. Usually a folder is missing, or the
label is wrong and belongs in the first list.

**Checking `permissions.ts`.** With `--permissions dist/rbac/permissions.js`
the tool loads the compiled matrix. Every scoped alternative of every grant
must be `id` or in its module's generated list, looked up by module id. The
tool prints the unknown ones per module. The worker logs the same paths at
boot, but never fails on them.

**Dropped-path guard.** Before writing, the tool reads the current output file.
If a path in it would disappear, it prints the paths per module, writes
nothing and exits 1, because `permissions.ts` may scope a grant by that path.
When the drop is intended (a relationship was removed or renamed), rerun with
`--allow-dropped-paths` and update the permissions that used it.

The tool parses the current file with the TypeScript compiler, so type
annotations, `as const`, `satisfies`, comments and any quoting work. Keys may
be identifiers, quoted strings or `[ModuleId.X]`. When the current file is
keyed by module name (`opportunity: [...]`) and the new one by id, the tool
matches each old key to its module by the id map's label, lower-cased without
spaces. An old key that matches no module is listed apart as "old key not
matched to a module". It blocks the write like a dropped path, until
`--allow-dropped-paths`. A file the tool cannot parse is printed with its line,
and the tool exits 1.

**What fails `--check`.** `--check` writes nothing and exits 1 on any of:

- a descriptor file that fails to load;
- a name clash;
- a scoped path in `permissions.js` that the map does not list;
- a label of the id map that no folder has;
- a dropped path, or an old key matched to no module;
- an output file that is out of date.

**App scripts and CI.** Each app with a matrix has two scripts in its API
package. Both call the installed library with `pnpm exec generate-rbac-paths`,
not the submodule's `dist`: CI removes the submodules and installs the
published packages, and `pnpm exec` works in both places.

```json
"generate:rbac-paths": "pnpm build-module-id-map && pnpm exec generate-rbac-paths --dir dist/features --output src/features/rbac/module-relationships.map.ts --module-id-map src/rbac/module-id.map.json --permissions dist/rbac/permissions.js",
"generate:rbac-paths:check": "pnpm exec generate-rbac-paths --check --dir dist/features --output src/features/rbac/module-relationships.map.ts --module-id-map src/rbac/module-id.map.json --permissions dist/rbac/permissions.js"
```

Add a `--dir` for each nja package the app uses. Both scripts read `dist`, so
build the API first. In `.github/workflows/pull-request.yml`, a step after the
API build runs `pnpm --filter <the API package> generate:rbac-paths:check`.
The `--filter` keeps CI from running a script of the same name in another
package.

The matrix file diff is meant to be human-readable. If your diff is
huge (hundreds of lines for one change), something's off — probably you
didn't pull the latest version of the file before editing, and prettier
reformatted everything.

---

## Troubleshooting

**The worker starts up and crashes on `permissions.ts`.**
The file has a TypeScript error. Most likely cause: someone wrote
`perm.update("somePath")` for a module whose `MODULE_USER_PATHS` doesn't
include that path, AND you have strict path narrowing on (we don't —
we widened it to `string` precisely so this works). If you see this,
look for a literal typo or a stale `permissions.ts` from before a
library version bump.

**The reconciler aborts with "RBAC reconcile aborted — referenced
entities not found in DB".**
The matrix references a role or module UUID that doesn't exist in Neo4j.
Usually means the seed migrations haven't run yet. Run them, then
restart the worker. The reconciler refuses to silently create roles or
modules out of thin air.

**The dev UI shows "Error loading RBAC configuration".**
The API process is down, or `NODE_ENV=production` so the dev controller
isn't registered. Check the API logs.

**I clicked "Save to permissions.ts" in the UI and the file wasn't
written.**
Either the API isn't in dev mode (`NODE_ENV !== "production"` is the
gate), or you're hitting a stale build of the library. Restart the API
dev server.

**My changes in the UI didn't make it into the database.**
Saving in the UI updates the **file**, not the DB. You then need to
restart the worker so it picks up the new file. The web app is
deliberately decoupled from the worker.

**Two workers are running and I'm worried about races.**
Don't be. The reconciler is registered as a worker-only provider. If
you scale workers horizontally, only one will hold the write
transaction at a time; the others will read the canonical state and
no-op.

---

## Quick reference

| I want to... | Run this |
|---|---|
| Generate `permissions.ts` from current DB state | `pnpm --filter neural-erp-api rbac:dump` |
| Apply file changes to the DB | restart the worker (`pnpm --filter neural-erp-api start:worker:dev`) |
| See what edges/defaults will change before applying | edit file → restart worker → read its log line |
| Roll back an RBAC change | `git revert` the commit that touched `permissions.ts`, restart worker |
| Verify the cell I just edited in the UI is in the file | `git diff apps/api/src/rbac/permissions.ts` |
| Sanity-check the file matches the DB right now | run the dump; `git diff` should be empty |

---

## Where the code lives

- **The matrix file** — `apps/api/src/rbac/permissions.ts`
- **The dump script** — `apps/api/scripts/rbac-dump.ts` (delegates to
  the library function `dumpRbacMatrix`)
- **The reconciler** —
  `packages/nestjs-neo4jsonapi/src/foundations/rbac/services/rbac-reconciler.service.ts`
- **The dev controller** (powers the editor UI) —
  `packages/nestjs-neo4jsonapi/src/foundations/rbac/controllers/rbac-dev.controller.ts`
- **The DSL** (`perm`, `defineRbac`) —
  `packages/nestjs-neo4jsonapi/src/foundations/rbac/dsl/`
- **The editor UI** —
  `packages/nextjs-jsonapi/src/features/rbac/components/RbacContainer.tsx`

If you're poking around, that's the order to read them.
