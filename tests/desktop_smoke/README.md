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

The pull request workflow `.github/workflows/tests.yml` runs the same command with
`HERMES_DESKTOP_SRC` pointing at a checkout of the newest commit on the Hermes repo's main branch.

What it checks:

- Every import is one the app's loader allows, and every name imported from
  `@hermes/plugin-sdk` is a name the real SDK exports (`sdk/index.ts` and the modules it
  re-exports, comments stripped).
- The default export registers with the mocked `ctx` and `host`, whose member names are read from
  `contrib/plugin.ts` and `sdk/index.ts`; reading a member the real objects lack is reported.
- A title-bar tool `{id, label, icon, onSelect}` in `titleBar.tools.right` (the areas
  `app/contrib/panes.tsx` reads; the `TITLEBAR_AREAS` values are accepted too), and a command in
  `PALETTE_AREA`.
- The tool and the command open the same workspace tab through `host.openWorkspace`, and the
  view renders in jsdom against the fake backend calling only the contract routes.
- With `host.openWorkspace` absent, both open a page registered in `ROUTES_AREA` at `/image-gen`,
  and that page renders.
- The view, mounted in jsdom and driven by its own buttons: the history asks for
  `/history?limit=20`, shows 20 runs and a Show more button that asks for the next 20 with
  `before` and goes away on the last page, and goes back to the newest page after a run; on
  opening, the output section shows the newest saved run, which failed; a failed run names its
  HTTP status once in the API output and shows its failure in the output section with no image and
  no download button, and the next good run shows its image again; a resumed run that the backend
  answers with a saved failed record (the dashboard restarted) and a run it does not know (404)
  both end as failed runs.
