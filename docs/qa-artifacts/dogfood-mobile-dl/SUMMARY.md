# Mobile Download Scroll Bug — Consolidated 5-Worker Hermes Dogfood Summary

- **Orca Run:** `run_412daa719dcb`
- **Date:** 2026-12-12
- **Target:** `http://localhost:5173` (backend `http://127.0.0.1:8788`), mobile viewports `390×844`, `360×800`, and `390×480` (keyboard shrink)
- **Workers:** 5/5 Hermes agents succeeded (read-only QA — zero app source files modified), **98 evidence screenshots** total

| Worker | Dispatch ID | Scope | Screenshots | Issues (C / H / M / L) | Report |
|---|---|---|---:|---|---|
| `w1-touch-scroll` | `ctx_899c7fbd41bf` | `SeriesUnified` touch-scroll + `pointerdown` dismiss | 14 | 0 / 1 / 1 / 1 (3) | [w1/report.md](./w1/report.md) |
| `w2-cta-viewport` | `ctx_0147b931d640` | Mobile CTA sticky, `360×800`, `390×480` keyboard shrink | 10 | 0 / 2 / 3 / 2 (7) | [w2/report.md](./w2/report.md) |
| `w3-progress-dock` | `ctx_a6698f7214ea` | Active `DownloadDock` scroll, cancel, `/rak?tab=unduhan` | 23 | 0 / 2 / 3 / 3 (8) | [w3/report.md](./w3/report.md) |
| `w4-legacy-parity` | `ctx_edac683c6893` | Legacy `Series` vs Unified parity & >40ch long lists | 17 | 0 / 1 / 2 / 3 (6) | [w4/report.md](./w4/report.md) |
| `w5-reader-download` | `ctx_af143f738ead` | Reader `/baca` & Marathon `/maraton` chrome + downloads | 34 | 1 / 3 / 4 / 2 (10) | [w5/report.md](./w5/report.md) |
| **Total** | | | **98** | **1 / 9 / 13 / 11 (34 raw)** | |

---

## Executive Verdict — Kenapa Download Hilang Saat Scroll di HP

Semua 4 mekanisme penyebab bug yang dilaporkan user **terkonfirmasi live di browser mobile**, ditambah **1 bug Critical baru** di Reader/Marathon:

1. **Bug Utama (`w1`, High) — Touch-scroll di luar daftar chapter langsung membatalkan `pickMode` + menarik layar balik ke atas:**
   - Di `komiku-web/src/pages/SeriesUnified.tsx:637-649`, listener `document.addEventListener('pointerdown', onDown)` langsung memanggil `setPickMode(false); resetRange()` pada frame pertama sentuhan di Hero, Sinopsis, area CTA, atau `BottomNav`.
   - Saat user tap **Unduh** lalu mulai menggeser layar ke bawah dari area atas/bawah luar `section[data-series-list]`, `RangeSelectBar` langsung hilang dan pilihan chapter terhapus.
   - Efek sampingnya: `SeriesUnified.tsx:188-191` memanggil `downloadTriggerRef.current?.focus()` tanpa `{ preventScroll: true }`, yang menarik `scrollY` melonjak balik dari `1550 → 337` (~1.213 px ke atas) saat swipe dari `BottomNav`.
2. **Bug Kritis Reader (`w5`, Critical) — Tap tengah untuk memunculkan menu/download mati total pada sentuhan nyata:**
   - Di Reader (`/baca/...`) & Marathon (`/maraton/...`), `.reader-tap-layer` (`fixed inset-0 z-10`) berada di z-index yang sama dengan `<img>` halaman komik (`ComicImage.tsx`, `relative z-10`, `pointer-events: auto`) yang muncul belakangan di DOM.
   - `document.elementFromPoint(195, 422)` mengenai `<img>`, bukan tap layer — begitu chrome sembunyi setelah scroll turun `24px`, tap tengah di HP tidak memunculkan toolbar/menu (tempat `ReaderDownloadActions` berada).
   - Diperparah oleh `w5` High #2: di `useChromeOnScroll.ts:118-128`, guard `if (y <= 0)` ditaruh *sesudah* gate `Math.abs(d) < 56`, sehingga scroll turun 40px lalu balik ke `y=0` membiarkan toolbar/footer tetap tersembunyi di puncak halaman.
3. **Tombol Unduh hilang saat scroll sebelum masuk `pickMode` (`w2`, High):**
   - `DetailCtaBar.tsx:54` memakai `sm:sticky` (tidak aktif di `<640px`) dan baris aksi sekunder (`Unduh`, `Favorit`) selalu `position: static`. Di pertengahan daftar chapter, user harus scroll balik ~740–780 px ke atas hanya untuk menyentuh tombol **Unduh**.
4. **Progres & Batal hilang saat unduhan berjalan (`w3`, High):**
   - `DownloadDock.tsx:32` adalah kartu `position: static` di puncak daftar chapter, sementara `RangeSelectBar` langsung hilang begitu tombol unduh diklik. Saat scroll turun di daftar chapter, tidak ada indikator progres maupun tombol **Batalkan sisa unduhan** yang terlihat, dan setelah selesai tidak ada banner ringkasan (`dlSummary`) yang muncul di halaman detail.

---

## Deduplicated Prioritized Issues

### P0 — Critical (1)
| ID | Issue | Source | Target File(s) |
|---|---|---|---|
| **DL-01** | Real center touch taps never reach `.reader-tap-layer` / `marathon-tap-layer` because `<img>` (`z-10`, `pointer-events: auto`) sits above it in paint order — breaks tap-to-reveal chrome & download menu on phones. | `w5 #1` | `komiku-web/src/pages/Reader.tsx`, `ReaderMarathon.tsx`, `components/ComicImage.tsx` |

### P1 — High (9)
| ID | Issue | Source | Target File(s) |
|---|---|---|---|
| **DL-02** | Outside-section `pointerdown` cancels `pickMode` on the first frame of a mobile touch-scroll (Hero/Synopsis/BottomNav), and `downloadTriggerRef.current?.focus()` yanks `scrollY` (`1550 → 337`). | `w1 #1` | `komiku-web/src/pages/SeriesUnified.tsx:188-191, 637-649` |
| **DL-03** | `DetailCtaBar` (`sm:sticky`) & secondary `Unduh` button are `position: static` on mobile `<640px` — requires ~740–780px scroll-back from mid/bottom chapter list. | `w2 #1` | `komiku-web/src/components/detail/DetailCtaBar.tsx:54, 88-104` |
| **DL-04** | `DownloadDock` (active download progress + cancel) is `position: static` and scrolls completely off-screen; `RangeSelectBar` vanishes immediately on download tap (`w3 #3`). | `w3 #1, #3` | `komiku-web/src/components/detail/DownloadDock.tsx`, `SeriesUnified.tsx`, `Series.tsx` |
| **DL-05** | No completion feedback (`dlSummary`) or cancel summary appears on the detail page after a PDF/offline batch finishes or is cancelled (`w3 #2, #4`). | `w3 #2, #4` | `komiku-web/src/pages/SeriesUnified.tsx:1020-1091`, `hooks/useDownloadRun.ts` |
| **DL-06** | `RangeSelectBar` wraps awkwardly at `360px` (`h=222px`, 27.8% of viewport; PDF orphaned on row 2, uneven button heights, low disabled contrast). | `w2 #2` | `komiku-web/src/components/DownloadRangePicker.tsx:160-240` |
| **DL-07** | `useChromeOnScroll` top-of-page guard (`y <= 0`) sits *after* `SHOW_THRESHOLD_PX (56px)` return — small scroll down + return to `y=0` leaves chrome permanently hidden. | `w5 #2` | `komiku-web/src/hooks/useChromeOnScroll.ts:118-128` |
| **DL-08** | Legacy `/manga/:id` (`Series.tsx`) lacks Unified's outside-tap & `Escape` `pickMode` dismiss (and `data-range-toggle`), creating route parity divergence. | `w4 #1, #2` | `komiku-web/src/pages/Series.tsx` |
| **DL-09** | Duplicated `UNDUHAN` section header in Reader `Preferensi` sheet. | `w5 #3` | `komiku-web/src/components/ReaderSettingsSheet.tsx`, `ReaderDownloadActions.tsx` |
| **DL-10** | Legacy Reader chapters (`/baca/:chapterId`) silently omit **Ekspor PDF** without explanation (guest + logged-in). | `w5 #4` | `komiku-web/src/pages/Reader.tsx`, `components/ReaderDownloadActions.tsx` |

### P2 — Medium (Key Items)
- **DL-11 (`w2 #3`):** Keyboard shrink (`390×480`) crowds 3 fixed layers; filter row clips and dock occupies 32% height.
- **DL-12 (`w4 #3`):** Toggling order (**Terbaru ↓ / Ch. 1 ↑**) silently drops in-progress chapter selection on both Unified and Legacy routes.
- **DL-13 (`w3 #5`):** `/rak?tab=unduhan` truncates chapter numbers on narrow mobile rows (`≤390px`).
- **DL-14 (`w5 #5, #8`):** Reader/Marathon download feedback is inline-only (no completion toast), and `ReaderDownloadActions` sits at the bottom of a 1633–2151px `Preferensi` sheet.
- **DL-15 (`w2 #4, #5` / `w1 #3` / `w4 #4`):** Translucent header/BottomNav ghosting over scrolled rows, over-reserved `pb-72` void above dock, and mid-list rows occluded behind floating `BottomNav`.
- **DL-16 (`w5 #6, #7`):** `pdfResult` failure fallback path untested without fault injection; desktop keyboard hints shown on touch + `1/41` counter ghosts through sheet.

### P3 — Low / Environment Notes
- `w4 #5, #6`: Source switcher exits `pickMode` and drops selection; "Belum dibaca" hidden when `readTotal === 0`.
- `w3 #6`: Offline batch stays flat `0%` for 20s+ before first chapter completes.
- `w5 #9, #10`: Home hero/card clipping & duplicate `Komiku` source rows in Reader sheet.
- Harness/env-only notes (not app bugs): `w1 #2` (unregistered localStorage user 401s), `w2 #7` (seeded signed-in state hid guestBanner), `w3 #7, #8` (Vite dev timeout & CDP viewport drift).

---

## Recommended Fix Plan (Ordered by Impact)

1. **Fix `pickMode` mobile touch-scroll + focus yank (`DL-02` + `DL-08`):**
   - Replace `pointerdown` dismiss in `SeriesUnified.tsx:637-649` with tap-vs-scroll discrimination (`pointerdown` record `(x, y)` → cancel only on `pointerup`/`click` if `hypot(dx, dy) < 10px` and target still outside `[data-range-toggle], [data-range-dock], section[data-series-list], [data-source-picker]`).
   - Change `downloadTriggerRef.current?.focus()` (`SeriesUnified.tsx:189`) to `focus({ preventScroll: true })`.
   - Port the same tap-only outside-dismiss + `Escape` handler + `data-range-toggle` to `Series.tsx` for full parity.
2. **Fix Reader/Marathon tap-to-reveal + `y=0` top guard (`DL-01` + `DL-07` + `DL-09`):**
   - Fix `.reader-tap-layer` / `<img>` stacking (`pointer-events-none` on comic `<img>` or raise tap layer / attach tap tracker to scroll container without blocking interactive controls).
   - Move `if (y <= 0)` check in `useChromeOnScroll.ts:123-128` *above* the `Math.abs(d) < threshold` gate.
   - Remove the duplicate `UNDUHAN` divider/header in `ReaderSettingsSheet` / `ReaderDownloadActions`.
3. **Make mobile `Unduh` entry & active `DownloadDock` reachable while scrolled (`DL-03` + `DL-04` + `DL-05` + `DL-06`):**
   - Add a compact mobile-accessible **Unduh** affordance (sticky compact CTA/header action below `sm`, or floating pill when scrolled past `DetailCtaBar`).
   - Show a compact sticky/fixed progress + cancel pill above `BottomNav` while `dlBusy` is true, and ensure `dlSummary` fires reliably on completion and cancel.
   - Compact `RangeSelectBar` button layout at `360px` so Batal / Offline / PDF stay balanced without overflowing 28% of the screen.
4. **Update Vitest contracts + live mobile re-verify:**
   - Update `komiku-web/src/detailMobileUx.test.ts` and add regression tests for tap-vs-scroll dismiss, `preventScroll`, `useChromeOnScroll` `y=0` guard, and Reader tap-layer stacking, then re-verify on mobile `360×800` & `390×844`.
