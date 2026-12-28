# Desktop JavaScript size

The home page and English fallback are part of the entry bundle. Startup waits for the selected language when another locale is saved. Rules, Proxy, Activity and Settings load on first use. Focusing or pointing at a sidebar item starts reading its local chunk.

## Reproduce the report

Run these commands from the Desktop repository with the locked dependencies present.

```sh
npm run build -- --manifest
node scripts/report-bundle.mjs
```

The frontend CI job records the same table in its job summary and checks that the four secondary pages and three optional catalogs still have dynamic entries. The report walks the static imports of each entry and counts each JS file once per scenario. The page rows show additional bytes on the first visit from Home. An already cached shared dependency reduces subsequent navigation costs. The report uses decimal kB and Node gzip per file. Vite's built-in compressed sizes can differ slightly.

## Phase 5 comparison

Two production builds used the same source snapshot during the Phase 5 fixes with Vite 8.4.4 and Node 24.21.0. The comparison build imported all four pages and all language catalogs synchronously. Both builds used the same minification and Vite warning settings.

| Scenario | Eager JS kB | Deferred JS kB | Eager gzip kB | Deferred gzip kB |
| --- | ---: | ---: | ---: | ---: |
| Home, English | 816.40 | 468.36 | 216.99 | 136.27 |
| Home, simplified Chinese | 816.40 | 508.99 | 216.99 | 149.56 |
| All emitted JS including demo | 830.51 | 834.55 | 221.63 | 230.76 |

The English entry required 42.6% fewer uncompressed bytes. Splitting added about 4 kB of JS overall. These figures measure emitted files. Native window startup and page-switch latency require separate measurements in a packaged app.

## Production browser check

The final Vite build after the Phase 5 fixes emitted 476.83 kB (139.31 kB gzip) for the English entry. The simplified Chinese catalog added 42.07 kB (13.87 kB gzip). All JavaScript including the demo totaled 851.73 kB (236.78 kB gzip). The reference entry at `65f490d` was 809.06 kB (213.73 kB gzip). Both gzip measurements use Node `gzipSync` on the entry file. This comparison includes the functional changes since that commit.

Chrome 159 loaded the production files from loopback using the demo client. Each build used seven fresh, alternating English browser contexts. The startup measurement ends when the Home heading enters the document. Navigation runs from the sidebar click to the next heading appearing. Times are medians in milliseconds.

| Build | Initial Home | Rules | Proxy | Activity | Settings | Return Home |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `65f490d` | 233.3 | 34.5 | 45.1 | 45.7 | 52.4 | 10.2 |
| Phase 5 fixes | 198.6 | 92.2 | 79.9 | 91.3 | 82.9 | 26.6 |

The smaller initial download trades some first-visit latency for each deferred page. While a local module loads, a React transition keeps the old page visible and temporarily prevents edits. Returning to the active page cancels a pending navigation. All four locales completed the navigation sequence. These timings depend on machine load and exclude the native Tauri shell, its backend and the time to finish painting.
