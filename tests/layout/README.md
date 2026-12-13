# Layout test page

`shoot.mjs` bundles `desktop/plugin.js` with esbuild into `page.html`, a stand-in Hermes window
(title bar, sidebar, tab strip, workspace) styled by the app's own `styles.css` compiled with
Tailwind over the app's source, with the default `nous` skin's theme variables. SDK components are
stand-ins in `sdk-standins.mjs` that copy the class strings of `components/ui`. The plugin's
`ctx.rest` calls go to `fake-backend.mjs`, which answers the contract routes with canned records
(a done run, a failed run, a running run, a quota) that use every record field.

It drives headless Chromium (`chromium_headless_shell-1254`, or `--browser chrome` for
`chromium-1254`) over the DevTools pipe with real mouse, keyboard and file input, waits for each
scenario's state, and saves one screenshot per scenario. Chromium and every process it spawned
are killed at the end.

One-time install, from the repository root:

    /root/.hermes/node/bin/npm ci --prefix tests

Run, from the repository root:

    /root/.hermes/node/bin/node tests/layout/shoot.mjs

Options: a plugin path (else `IMAGE_GEN_PLUGIN`, else `desktop/plugin.js`), `--out DIR`
(default `tests/layout/out`, git-ignored), `--theme dark|light`, `--browser shell|chrome`,
`--only name,name`, `--height PX`, `--timeout SECONDS`.

Each run writes `tests/layout/out/<date>-<time>-<folder>-<file>/` with `NN-<scenario>.png`,
`summary.txt`, `report.json` and the built page in `build/` (open `build/page.html` in a browser
to try the page by hand; `?fresh=1` clears storage, `?noWorkspace=1` removes
`host.openWorkspace`, `?theme=light`).

Scenarios, in order:

| file | state it waits for |
| --- | --- |
| 01-default-layout | the tab opened by the title-bar button, then the palette command (one tab), six sections |
| 02-all-collapsed | each section's collapse control clicked; every section no taller than its header |
| 03-reordered | the first section dragged by its handle onto the third with the pointer; order changed |
| 04-reorder-after-reload | the page reloaded with the same storage; the order from 03 kept |
| 05-resized | the first section's corner dragged +160, +150 with the pointer; its size changed |
| 06-five-inputs-wrapping | five PNG files set on the inputs file input; images on two rows |
| 07-run-waiting | a prompt typed, Generate clicked; the run polled twice with Generate disabled |
| 08-run-finished | the fake run released as done; the new image shown, HTTP 200 and headers in the API output |
| 09-run-failed | a second run released as failed; HTTP 400 and the error in the API output |
| 10-quota-ring | the quota ring with a percentage (cropped, 2x) |
| 11-history-detail | a history item clicked; the detail view with the full image, headers and JSON reply |
| 12-fallback-page | without `host.openWorkspace`, the title-bar button opens the `/image-gen` page |

Exit code 0 when every scenario reached its state, 1 when one did not, 2 for a harness failure.
A scenario reaching its state does not mean the layout is right: look at every screenshot.
