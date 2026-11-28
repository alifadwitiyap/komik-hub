---
name: Komik Hub
description: Union lintas-sumber pembaca komik — fungsional, tenang, biru Komiku+.
colors:
  primary: "#006ca6"
  primary-soft: "#4d9fd6"
  primary-dim: "#b3d9ef"
  primary-active: "#005f92"
  accent: "#935bab"
  accent-dark: "#784290"
  accent-soft: "#eedcff"
  surface-page: "#f1f4f7"
  surface-card: "#ffffff"
  surface-elevated: "#eef1f5"
  border: "#e3e7ec"
  ink-hint: "#c6ccd4"
  ink-muted: "#9aa2ac"
  ink-secondary: "#5f6670"
  ink-body: "#2b3340"
  ink-strong: "#161c26"
  healthy: "#116a30"
  warn: "#b45309"
  danger: "#b91c1c"
  night: "#282828"
  night-dark: "#131313"
typography:
  display:
    fontFamily: "'Plus Jakarta Sans', 'BR Hendrix', 'Nunito Sans', ui-sans-serif, system-ui, sans-serif"
    fontWeight: 600
    letterSpacing: "-0.02em"
  body:
    fontFamily: "'Nunito Sans', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
    fontWeight: 400
  label:
    fontFamily: "'Nunito Sans', ui-sans-serif, system-ui, sans-serif"
    fontWeight: 700
rounded:
  md: "6px"
  lg: "8px"
  xl: "12px"
  xl2: "16px"
  pill: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  base: "10px"
  md: "12px"
  lg: "16px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "#ffffff"
    typography: "{typography.label}"
    rounded: "{rounded.xl}"
    padding: "12px 16px"
  button-primary-active:
    backgroundColor: "{colors.primary-active}"
  button-primary-hover:
    backgroundColor: "{colors.primary-soft}"
  button-outline:
    backgroundColor: "transparent"
    textColor: "{colors.primary}"
    rounded: "{rounded.xl}"
    padding: "10px 14px"
  card-manga:
    backgroundColor: "{colors.surface-card}"
    rounded: "{rounded.md}"
    padding: "10px"
  card-row:
    backgroundColor: "{colors.surface-card}"
    rounded: "{rounded.xl}"
    padding: "10px"
  nav-item:
    backgroundColor: "transparent"
    textColor: "{colors.ink-secondary}"
  select:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-strong}"
    rounded: "{rounded.pill}"
    padding: "8px 32px 8px 14px"
---

# Design System: Komik Hub

## Overview

**Creative North Star: "The Blue Archive"**

Komik Hub adalah rak komik pribadi yang menyatukan empat sumber. Sistem visualnya berangkat dari biru Komiku+ (`#006ca6`) sebagai jangkar, dengan ungu Komiku+ (`#935bab`) sebagai aksen — dua warna brand yang sudah mengakar di ekosistem sumbernya. Suasananya fungsional dan tenang: antarmuka mundur ke belakang, dan yang menonjol adalah konten komik itu sendiri, bukan dekorasi. Kartu berisi, typografi rapat, aksen digunakan hemat untuk memandu aksi dan status.

Sistem ini bergantung pada tonal layering (kartu lebih terang dari background, dikelilingi border halus) sebagai bahasa kedalaman dasarnya, dengan shadow halus di kartu utama dan elemen terapung untuk memberi rasa "terangkat" (lifted).

**Key Characteristics:**
- Biru jangkar untuk aksi utama dan elemen aktif; ungu untuk aksen/status premium.
- Kartu putih di atas latar abu-abu-biru sangat terang, dipisahkan border halus.
- Typografi dua keluarga: Plus Jakarta Sans (display) + BR Hendrix, Nunito Sans untuk body.
- Radius konsisten: kartu halus (md), tombol & bar (xl), pill untuk chip/status.
- Fungsional, tenang, konten-first.

## Colors

Palet dua-aksen di atas skala netral sejuk. **Sumber kebenaran: `komiku-web/src/index.css`** — `@theme` (terang) dan `.dark` (gelap). Token kanoniknya `--color-brand` / `--color-accent`; nama lama `brand-amber*` / `brand-red*` adalah alias legacy yang masih hidup untuk kelas Tailwind yang sudah ada (`bg-brand-amber`, `ring-brand-red`, …) — jangan tambah pemakaian alias baru.

### Primary
- **Komiku Blue** (#006ca6, `--color-brand`; alias legacy `brand-amber`): Warna brand utama. Tombol aksi primer, indikator aktif (nav bawah, tab, tombol bergulir), badge jumlah/unread, elemen aktif. Teks di atasnya selalu `text-white` — kontras **5.68:1 (WCAG AA)** di atas #006ca6.
- **Blueprint Soft** (#4d9fd6): Hover tombol primer, variasi aksen terang.
- **Blueprint Dim** (#b3d9ef): Border tombol outline, batas elemen aksen, selected state ring pada tombol favorit/status.
- **Komiku Blue Active** (#005f92, `--color-brand-active`): State pressed tombol primer (mis. `active:bg-brand-active` di footer reader).

### Secondary (accent)
- **Painted Violet** (#935bab, `--color-accent`; alias legacy `brand-red`): Aksen ungu — badge "komik" pada kartu, label premium, progress reader, status penekanan. Selalu dengan teks putih.
- **Violet Deep** (#784290): Varian hover accent.
- **Violet Mist** (#eedcff): Latar lembut untuk elemen accent.

### Neutral (skala `ink-*`, terang ↔ gelap)
Mode terang: halaman abu-abu-biru sangat terang, kartu putih, teks gelap. Mode `.dark` membalik: kanvas deep-ink AMOLED-friendly, surface elevated, teks terang.

| Token | Terang | `.dark` | Peran |
| --- | --- | --- | --- |
| `ink-950` | #f1f4f7 | #0a0c0f | Page background |
| `ink-900` | #ffffff | #13161c | Card / sheet / bottom-nav surface |
| `ink-850` | #eef1f5 | #1b2029 | Elevated / pressed surface |
| `ink-800` | #e3e7ec | #262c37 | Border / divider |
| `ink-700` | #c6ccd4 | #39414f | Hint, scrollbar, elemen nonaktif |
| `ink-600` | #9aa2ac | #8e97a4 | Ikon/tinta redup, metadata |
| `ink-500` | #5f6670 | #9aa3b1 | Teks sekunder (5.25:1 on ink-950 terang) |
| `ink-400` | #6c6e73 | #a7afbc | Teks sekunder alternatif / hints |
| `ink-300` | #4b5563 | #c3cad5 | Accents |
| `ink-200` | #2b3340 | #f4f6f8 | Teks body utama (PRIMARY TEXT di gelap) |
| `ink-100` | #161c26 | #ffffff | Teks emphasis / maksimal |

### Reader tokens (tidak mengikuti tema app)
Permukaan baca reader selalu putih (siang) atau gelap (night shift) — jadi teks di atasnya memakai token khusus, bukan `ink-*`:

- **reader-muted** (#5b6270): teks sekunder di atas permukaan baca terang — 6.0:1 di atas putih.
- **reader-muted-night** (#c3c8d0): teks sekunder di atas #131313 — 10:1.
- **reader-canvas** (#000000): kanvas reader pure-black, dipakai HANYA di tema gelap; mode siang reader tetap putih.
- **danger-ink** (#f87171): status untuk surface gelap (sheet reader, footer komik) — nilainya tetap di terang & gelap karena surface itu selalu gelap.

### Status (kesehatan sumber)
- **Healthy Green** (#116a30 terang / #4ade80 gelap): Sumber sehat.
- **Warn Amber** (#b45309 terang / #fbbf24 gelap): Sebagian sumber mati.
- **Danger Red** (#b91c1c terang / #f87171 gelap): Semua/nol sumber mati, status error.

### Night mode (reader)
- **Reader Night** (#282828): Permukaan baca gelap.
- **Reader Night Deep** (#131313): Background reader night shift.

### Kontras teks brand (aturan dark/light)
Token brand dipakai dua cara: sebagai **fill** (`bg-brand-amber` + `text-white` = 5.68:1, sudah AA) dan sebagai **teks** (`text-brand`, `text-accent`). Warna asli #006ca6 hanya 3.03:1 di `ink-950` gelap, jadi pemakaian sebagai TEKS ditimpa khusus:

- `.dark .text-brand` / `.dark .text-brand-amber` → `--color-brand-amber-text` #7dc1e6 (8.73:1).
- `.dark .text-accent` / `.dark .text-brand-red` → `--color-brand-red-text` #c792e0 (7.07:1).
- `:root:not(.dark) .text-accent` / `.text-brand-red` → #7c3aed (5.16:1 di ink-950).
- Fill dan border TIDAK pernah ditimpa (`bg-brand-amber` tetap #006ca6).

### Hairline & motion
- **hairline** (`--color-hairline`): border 1px permukaan elevated — rgba(15, 23, 42, 0.08) di terang, rgba(255, 255, 255, 0.07) di gelap. Pakai `border-hairline`.
- **Motion tokens** (satu-satunya sumber easing): `--ease-out` cubic-bezier(0.23, 1, 0.32, 1), `--ease-in-out` cubic-bezier(0.77, 0, 0.175, 1), `--ease-drawer` cubic-bezier(0.32, 0.72, 0, 1) di index.css; `--ease-out-emil` cubic-bezier(0.22, 1, 0.36, 1), `--ease-snappy` cubic-bezier(0.16, 1, 0.3, 1), `--dur-press` 100ms, `--dur-hud` 140ms, `--dur-sheet` 240ms di styles/motion.css; `--dur-accordion` 240ms, `--dur-toast` 220ms di index.css. Reduced motion = semua motion INSTAN (0ms).

**Named Rules**
**The Two-Color Rule.** Biru memimpin; ungu hadir hanya sebagai aksen sekunder. Keduanya tidak pernah bersaing pada elemen yang sama — ungu hanya muncul sebagai badge/status kecil, biru untuk aksi dan keterlibatan.

**The Ink VLAN Rule.** Teks sekunder di atas kartu putih (`ink-500` #5f6670) mempertahankan kontras ≥4.5:1. Teks di atas biru primer selalu putih (`text-white`), bukan gelap.

**The Functional Text Floor.** Semua teks fungsional — counter, tombol, pesan status, metadata yang harus dibaca — berukuran **≥11px** (mis. counter scrubber `text-[11px]`). Ukuran lebih kecil hanya untuk badge overlay di atas gambar yang sifatnya dekoratif.

## Typography

**Display Font:** Plus Jakarta Sans (600–700, subset latin lokal) + BR Hendrix (400/600/700) sebagai fallback display — keduanya dipakai lewat `font-display` (Tailwind `--font-display`), dengan letter-spacing rapat `-0.02em` dari aturan `.font-display` di index.css.
**Body Font:** Nunito Sans (regular 400; semibold/bold 600/700).
**Label/Mono:** Nunito Sans bold — tidak ada font mono.

**Character:** Plus Jakarta Sans membawa karakter display mobile-first yang tegas dan geometris untuk judul — cocok untuk judul komik dan headline. BR Hendrix melengkapi sebagai fallback display. Nunito Sans yang bulat dan ramah menangani body serta UI, membuat antarmuka terasa mudah dibaca dan tidak kaku.

### Hierarchy
- **Display** (600–700, ~15px — 1.5rem judul kartu, ~20px judul halaman): Judul kartu komik, judul halaman. Muncul dengan `font-display` (+ tracking -0.02em). Termasuk white-space bila di atas gambar.
- **Headline** (700, ~14px): Judul section, judul series.
- **Title** (600, ~13px): Judul tombol/kontrol, kartu row.
- **Body** (400, ~13–14px): Teks konten, deskripsi, metadata. Panjang baris dibatasi ~65ch.
- **Label** (700, 11–12px): Badge, tombol, pill, metadata kecil. Minimum 11px untuk teks fungsional; 9.5–10.5px hanya untuk badge overlay dekoratif di atas gambar.

**Named Rules**
**The Dense Data Rule.** UI memakai skala type kecil dan rapat (11–15px fungsional). Ini disengaja — layar penuh konten, dan tiap piksel ekstra dihemat.

## Layout

Grid kisi adaptif berbasis kartu. Konten diatur dalam kolom:

- Kisi kartu sampul (grid/flex wrap) dengan rasio sampul aspek `62/82` (mode grid) dan baris horizontal `MangaRow` (thumbnail 12 + judul).
- **Card grid** di Home: 2 kolom mobile, meluas di desktop; sempit snap-scroll untuk katalog menyamping.
- Spacing rhythm memakai skala Tailwind: gap 2.5 (10px) antar kartu, padding kartu p-2.5 (10px), padding halaman mx-2 (8px).
- Bottom navigation fixed dengan safe-area inset; konten memiliki padding bawah untuk menghindari overlap.
- Reader: ritme baca rapat — `row-gap:0`, tanpa jeda antar halaman di semua viewport. Halaman di luar jendela windowing dirender sebagai spacer dengan tinggi terpesan (rasio aspek), jadi tidak ada scroll jump.

## Elevation & Depth

Sistem menggabungkan tonal layering datar dengan lift halus: kedalaman utama disampaikan lewat kartu lebih terang dari background + border halus (`#e3e7ec`), bukan bayangan besar.

- **Flat-by-default** pada kartu umum: card menggunakan border + tonal layering, tanpa bayangan.
- **Lifted** pada kartu utama dan FAB: bayangan halus (`shadow-lg`, e.g. `0 10px 15px -3px rgb(0 0 0 / 0.1)`), terutama untuk elemen terapung (FAB "Lanjut baca", bottom nav).

### Shadow Vocabulary
- **Fab-Lift** (`shadow-lg shadow-black/20`): Tombol aksi terapung (FAB), elemen temporary yang menonjol.
- **Card-Lift** (`shadow` / `shadow-xl`): Kartu utama/hero, modal.

**Named Rules**
**The Flat-By-Default Rule.** Permukaan datar saat istirahat; bayangan muncul hanya sebagai respons terhadap status (hover, elevated, focus) atau pada elemen terapung khusus.

## Shapes

Bahasa bentuk didominasi radius konsisten:

- **Halus (md `6px`)**: kartu sampul manga (`rounded-md`).
- **Kartu/bar (xl `12px`)**: kartu row, tombol primer, tooltip, halaman kartu besar (`rounded-xl`).
- **Pill (`9999px`)**: badge sumber, chip, tombol ikon bulat, select dropdown, status kesehatan, progress bar, halaman aktif / scroll indicator.

Border tipis (0.8–1px) `#e3e7ec` dipakai sebagai pemisah alih-alih shadow pada kartu.

## Components

### Buttons
- **Shape:** radius xl (12px); tombol ikon bulat penuh (pill).
- **Primary:** `bg-brand-amber text-white font-bold` (di atas #006ca6 — kontras **5.68:1 WCAG AA**) — padding vertikal py-2.5 (10px), horizontal px-3–4 (12–16px).
- **Active/pressed:** `active:bg-brand-active` (#005f92).
- **Hover:** `hover:bg-brand-amber-soft` (biru lebih terang).
- **Secondary / Outline:** border brand-amber-dim, teks brand-amber, hover bg brand-amber-dim/20. Dibuat untuk aksi alternatif (mis. "Favorit" saat belum dipilih).
- **Selected/Active:** fill `bg-brand-amber-soft text-ink-950` dengan `ring-2 ring-brand-amber/50` untuk state terpilih.

### Chips / Badge
- **Style:** pill (`rounded-full`), padding px-1.5 (6px) py-0.5 (2px), ukuran teks 11–12px untuk teks fungsional, font-bold.
- **On-image:** background `bg-black/55–70`, teks putih, `backdrop-blur-sm`. Badge sumber non-komiku memakai `ring-1 ring-brand-amber/60`; badge "komik" memakai `bg-brand-red/90` (ungu) dengan teks putih.

### Cards / Containers
- **MangaCard (sampul):** CornerStyle md (6px), background `bg-ink-850` saat kosong / gambar, border `border-ink-800`. Overlay judul pakai `bg-gradient-to-t from-black/80` + display font putih bershadow.
- **MangaRow:** CornerStyle xl (12px), background `bg-ink-900`, border `border-ink-800`, padding p-2.5, hover `hover:border-ink-700`.
- **Shadow Strategy:** flat + border; FAB dan hero pakai lift.

### Inputs / Fields / Select
- **Style:** `rounded-full`, border `border-ink-300`, background `bg-ink-900`, padding py-2 (8px) pl-3.5 (14px) pr-8 (32px untuk chevron), teks 12.5px medium.
- **Focus:** `focus:border-brand-amber focus:outline-none` — border berubah biru, tanpa ring default.
- **Error/Disabled:** opasitas 50% (`disabled:opacity-50`) untuk tombol; status error memakai `danger` merah.

### Navigation (bottom)
- **Style:** fixed bottom, border-top `border-ink-800`, background `bg-ink-950/95` + backdrop-blur. Ikon 16px + caption.
- **Active:** indikator garis atasan `h-0.5 w-8 rounded-b-full bg-brand-amber` + ikon teks `ink-200`. Inactive: `ink-300`.
- **Ikon circle:** `size-[40px] rounded-full bg-ink-850 text-ink-200`, transisi warna.

## Do's and Don'ts

### Do:
- **Do** gunakan biru Komiku (#006ca6) untuk semua aksi utama dan state aktif — itu jangkar brand.
- **Do** pakai teks putih (`text-white`) di atas tombol biru primer — 5.68:1 WCAG AA. State pressed memakai `active:bg-brand-active` (#005f92).
- **Do** gunakan ungu (#935bab) hanya sebagai aksen sekunder kecil (badge, label premium), tidak pernah bersaing dengan biru.
- **Do** hormati kontras teks sekunder (ink-500 ≥4.5:1 di atas putih) dan pemakaian teks brand di dark mode (`text-brand` → #7dc1e6).
- **Do** gunakan radius konsisten: md untuk kartu sampul, xl untuk tombol/bar, pill untuk chip/status.
- **Do** gunakan border halus `#e3e7ec` sebagai pemisah; simpan shadow untuk FAB dan elemen terapung.
- **Do** jaga teks fungsional ≥11px.

### Don't:
- **Don't** pakai shadow pada kartu sehari-hari — sistem flat-by-default; shadow hanya untuk FAB/hero.
- **Don't** gabungkan biru dan ungu pada elemen yang sama.
- **Don't** pakai teks gelap `ink-strong` di atas tombol biru primer — aturan itu sudah tidak ada di kode; primer selalu `text-white`.
- **Don't** tambah font pihak ketiga di luar Plus Jakarta Sans + BR Hendrix + Nunito Sans — ketiganya sudah disubset dan di-host lokal.
- **Don't** buat UI memakai teks berukuran >15px untuk judul kartu — density konten adalah fitur.
- **Don't** pakai alias legacy `brand-amber*`/`brand-red*` di pemakaian baru — pakai token kanonik `brand`/`brand-active`/`accent`.
