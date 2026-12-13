# Layout test page

`shoot.mjs` bundles `desktop/plugin.js` with esbuild into `page.html`, a stand-in Hermes window
(title bar, sidebar, tab strip, workspace) styled by the app's own `styles.css` compiled with
Tailwind over the app's source, with the default `nous` skin's theme variables. SDK components are
stand-ins in `sdk-standins.mjs` that copy the class strings of `components/ui`. The plugin's
`ctx.rest` calls go to `fake-backend.mjs`, which answers the contract routes with canned records
(a done run, a failed run, a running run, a quota, and 20 older done runs so `GET /history`, which
answers 20 runs a page with `limit` and `before`, has a second page) that use every record field.

It drives headless Chromium (`chromium_headless_shell-1254`, or `--browser chrome` for
`chromium-1254`, both in this VPS's Playwright cache) over the DevTools pipe with real mouse,
keyboard and file input, waits for each scenario's state, and saves one screenshot per scenario.
Chromium and every process it spawned are killed at the end.

Two environment variables move it off this VPS, as the pull request workflow
`.github/workflows/tests.yml` does: `HERMES_DESKTOP_SRC` names the Hermes desktop source folder
(default `/usr/local/lib/hermes-agent/apps/desktop/src`; the theme is read from
`../../shared/src/theme-presets.ts` beside it), and `IMAGE_GEN_CHROMIUM` names the Chromium binary,
which then replaces the one `--browser` picks.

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
`host.openWorkspace`, `?newestDone=1` leaves out the newest canned run, a failed one, `?theme=light`).

Scenarios, in order:

| file | state it waits for |
| --- | --- |
| 01-default-layout | the page opened from its sidebar entry, then the palette command (one page, no title-bar button, no workspace tab), six sections |
| 02-all-collapsed | each section's collapse control clicked; every section no taller than its header |
| 03-reordered | the first section dragged by its handle onto the third with the pointer; order changed |
| 04-reorder-after-reload | the page reloaded with the same storage; the order from 03 kept |
| 05-resized | the first section's corner dragged +160, +150 with the pointer; its size changed |
| 06-five-inputs-wrapping | five PNG files set on the inputs file input; images on two rows |
| 07-run-waiting | a prompt typed, Generate clicked; the run polled twice with Generate disabled |
| 08-run-finished | the fake run released as done; the new image shown, HTTP 200 and headers in the API output |
| 09-run-failed | a second run released as failed; the failed line names HTTP 400 once, and the output section shows HTTP 400 and the error with no image and no download button |
| 10-run-good-after-failure | a third run released as done; its image and download button back in the output section |
| 11-newest-failed-on-open | a fresh tab whose newest saved run failed; the output section shows that failure |
| 12-quota-ring | the quota ring with a percentage (cropped, 2x) |
| 13-history-detail | a history item clicked; the detail view with the full image, headers and JSON reply |
| 14-history-first-page | the history asked for `/history?limit=20`; the newest 20 runs and a Show more button (cropped) |
| 15-history-more-loaded | Show more clicked; `before` set to the 20th id, every run listed, the button gone (cropped) |
| 16-history-refresh-newest | the history's refresh button clicked; the newest 20 runs and Show more again |
| 17-fallback-page | without `host.openWorkspace`, the sidebar entry still opens the `/image-gen` page |
| 18-bars-with-names | the default layout: every section bar shows its icon and name; the tab toggle offers "Hide section bars" |
| 19-bars-hidden | the tab toggle clicked; no bar takes space and each section's content starts at its top |
| 20-hover-cluster | `newestDone=1`, bars hidden, pointer over Latest output; its corner cluster visible (icon, download, collapse arrow, drag handle), cropped at 2x |
| 21-collapsed-bars-hidden | bars hidden; Prompt, Image quota and History collapsed from their clusters, History reopened from its strip's icon |
| 22-dragged-bars-hidden | bars hidden; the first section dragged by its cluster's handle onto the third with the pointer |
| 23-tab-toggle | the toggle clicked three times (hidden, shown, hidden); scrolled to the end it stays in the tab's corner and covers no section |
| 24-settings-page | Settings → Plugins → Image Gen beside the open tab; the switch and the tab toggle change each other and the tab at once |
| 25-persist-session | one session reorders, collapses Image quota, resizes API output and hides the bars, and types a prompt, picks 16:9, Low and Transparent and adds two input images, kept in the browser's database |
| 26-persist-after-reload | the page reloaded with the same storage; all four and the form came back |
| 27-persist-after-restart | Chromium quit with Browser.close and started again on the same profile folder; all four and the form came back |
| 28-shape-picker-open | the shape picker clicked; its list open with the fifteen ratios under Square, Landscape and Portrait (cropped) |

Exit code 0 when every scenario reached its state, 1 when one did not, 2 for a harness failure.
A scenario reaching its state does not mean the layout is right: look at every screenshot.
