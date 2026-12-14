# Desktop load test

Loads `desktop/plugin.js` in Node the way the Hermes desktop app's runtime loader does, against
mocks whose names come from the real SDK source in
`/usr/local/lib/hermes-agent/apps/desktop/src` (override with `HERMES_DESKTOP_SRC`).

One-time install, from the repository root (pinned versions from `tests/package-lock.json`,
installed into the git-ignored `tests/node_modules/`):

    /root/.hermes/node/bin/npm ci --prefix tests

Run, from the repository root:

    /root/.hermes/node/bin/node tests/desktop_smoke/smoke.mjs

The plugin file is the first argument, else `IMAGE_GEN_PLUGIN`, else `desktop/plugin.js` in this
repository. Exit code 0 when every check passes, 1 otherwise.

A crash fails the run and the run always ends with its summary line. A throw or rejection in a
handler, a timer or a promise nobody awaits is a failed check, and the run goes on; a throw in the
test's own steps is a failed check and ends the run with exit code 1; so does a run whose steps
stop before the last one. A watchdog thread stops a run that has not ended within
`IMAGE_GEN_SMOKE_WATCHDOG_S` seconds (default 180), also one stuck in a loop: it prints a failed
check and the summary of the checks so far and kills the process, which exits with code 137.

The fake backend (`tests/layout/fake-backend.mjs`) answers each error case with the status and
the error text of `dashboard/plugin_api.py`.

The pull request workflow `.github/workflows/tests.yml` runs the same command with
`HERMES_DESKTOP_SRC` pointing at a checkout of the newest commit on the Hermes repo's main branch.

What it checks:

- Every import is one the app's loader allows, and every name imported from
  `@hermes/plugin-sdk` is a name the real SDK exports (`sdk/index.ts` and the modules it
  re-exports, comments stripped).
- The default export registers with the mocked `ctx` and `host`, whose member names are read from
  `contrib/plugin.ts` and `sdk/index.ts`; reading a member the real objects lack is reported.
- No title-bar tool. A row in `SIDEBAR_NAV_AREA` (`sidebar.nav`, data `{codicon, label, path}`), a
  page in `ROUTES_AREA` at `/image-gen`, and a command in `PALETTE_AREA` that opens that page with
  `host.navigate`; no workspace tab is opened. Dispose removes the row, the page and the command.
- The page renders in jsdom against the fake backend calling only the contract routes.
- The form: a stored `form` (prompt, shape, quality, background) comes back on register, an old
  shape name as its ratio and unknown values as the defaults; typing and each picker are saved at
  once; the shape picker holds the fifteen ratios in the groups Square, Landscape and Portrait, its
  sentence changes with it and never enters the prompt, and Generate posts the ratio. jsdom has no
  IndexedDB, so an added input image shows, nothing fails and the image is not kept.
- The view, mounted in jsdom and driven by its own buttons: the history asks for
  `/history?limit=20`, shows 20 runs and a Show more button that asks for the next 20 with
  `before` and goes away on the last page, and goes back to the newest page after a run; on
  opening, the output section shows the newest saved run, which failed; a failed run names its
  HTTP status once in the API output and shows its failure in the output section with no image and
  no download button, and the next good run shows its image again; a resumed run that the backend
  answers with a saved failed record (the dashboard restarted) and a run it does not know (404)
  both end as failed runs.
- The run timer: a run shows an elapsed timer over the output section from the moment Generate is
  pressed, `pendingRun` saves that start on the page's clock, a resumed run counts from it (and
  the API output's waiting count with it), an older `pendingRun` without it counts from its
  `startedAt`, and the timer goes away when the run ends.
- The sidebars: an older saved `layout` (no version, no dock) loads every section in the middle
  with its order, collapse and size, and the next change saves version 2 with `dock` and
  `sidebars`; a docked layout draws a left rail and a right sidebar, the quota in the rail and in a
  docked title shows the small ring and its percentage, a rail icon opens its sidebar and the
  caret collapses it again, and unknown ids and sides in `dock` are dropped.
- The expand arrow: with the bars hidden, a collapsed section's strip shows a closed caret before
  its icon, and the collapsed quota strip shows the small ring and percentage.
