import type { SVGProps } from 'react'

/**
 * Ikon asli Komiku+ v2.3.0 — path data diekstrak langsung dari drawable APK
 * (aapt2 dump xmltree). viewport = lebar/tinggi asli vektor FontAwesome.
 */

type P = SVGProps<SVGSVGElement>

function Fa({ d, vb, ...p }: P & { d: string; vb: string }) {
  const [w, h] = vb.split('x')
  return (
    <svg viewBox={`0 0 ${w} ${h}`} fill="currentColor" aria-hidden="true" {...p}>
      <path d={d} />
    </svg>
  )
}

export function IconAngleLeft(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M15 18l-6-6 6-6" />
    </svg>
  )
}
export function IconArrowLeft(p: P) {
  return <Fa vb="448x512" {...p} d="M9.4 233.4c-12.5 12.5-12.5 32.8 0 45.3l160 160c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L109.3 288H416c17.7 0 32-14.3 32-32s-14.3-32-32-32H109.3l105.4-105.4c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0l-160 160z" />
}
export function IconArrowRight(p: P) {
  return <Fa vb="448x512" {...p} d="M438.6 278.6c12.5-12.5 12.5-32.8 0-45.3l-160-160c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L338.7 224 32 224c-17.7 0-32 14.3-32 32s14.3 32 32 32l306.7 0L233.4 393.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0l160-160z" />
}
export function IconShare(p: P) {
  return <Fa vb="512x512" {...p} d="M307 34.8c-11.5 5.1-19 16.6-19 29.2v64H176C78.8 128 0 206.8 0 304C0 380.2 50.1 445.9 120.3 473.5c9.4 3.7 20.1-.6 24.7-9.8s.4-20.3-9-24.7C75.1 412.7 48 361.9 48 304C48 256.5 88.5 216 136 216h152v64c0 12.6 7.4 24.1 19 29.2s25 3 34.4-5.4l160-144c6.7-6.1 10.4-14.9 10.4-24s-3.7-17.9-10.4-24L341.4 40.1c-9.4-8.5-22.9-10.6-34.4-5.3z" />
}
export function IconEllipsisV(p: P) {
  return <Fa vb="128x512" {...p} d="M64 360a56 56 0 1 1 0 112 56 56 0 1 1 0-112zm0-160a56 56 0 1 1 0 112 56 56 0 1 1 0-112zM120 96A56 56 0 1 1 8 96a56 56 0 1 1 112 0z" />
}
export function IconSliders(p: P) {
  return <Fa vb="24x24" {...p} d="M 3 4.2 H 21 V 6.8 H 3 Z M 8.0 3.1 A 2.4 2.4 0 1 0 8.0 7.9 A 2.4 2.4 0 1 0 8.0 3.1 Z M 3 10.7 H 21 V 13.3 H 3 Z M 15.0 9.6 A 2.4 2.4 0 1 0 15.0 14.4 A 2.4 2.4 0 1 0 15.0 9.6 Z M 3 17.2 H 21 V 19.8 H 3 Z M 10.0 16.1 A 2.4 2.4 0 1 0 10.0 20.9 A 2.4 2.4 0 1 0 10.0 16.1 Z" />
}
/**
 * Pelari gaya stroke 24×24 (bukan solid FA 448×512) — di 16px solid
 * berubah jadi blob, garis lebih ramping terbaca jelas dan konsisten
 * dengan ikon outline lain (IconAngleLeft/IconMoon/IconSun).
 * Kepala diisi solid agar tetap terbaca di ukuran kecil.
 */
export function IconPersonRunning(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <circle cx="14.5" cy="4" r="2.2" fill="currentColor" stroke="none" />
      <path d="M13.5 6.5 11 11" />
      <path d="M12 8.5 15 10l2-1.5" />
      <path d="M12 8.5 9.5 10.5 7 9" />
      <path d="M11 11l2.5 3.2L17 13" />
      <path d="M11 11 8.5 14.5 5 16.5" />
    </svg>
  )
}
export function IconPlaySolid(p: P) {
  return <Fa vb="384x512" {...p} d="M73 39c-14.8-9.1-33.4-9.4-48.5-.9S0 62.6 0 80V432c0 17.4 9.4 33.4 24.5 41.9s33.7 8.1 48.5-.9L361 297c14.3-8.7 23-24.2 23-41s-8.7-32.4-23-41L73 39z" />
}
export function IconBrightness(p: P) {
  return <Fa vb="24x24" {...p} d="M 12.00 8.60 A 3.4 3.4 0 1 0 12.00 15.40 A 3.4 3.4 0 1 0 12.00 8.60 Z M 17.60 10.50 20.60 10.50 20.60 13.50 17.60 13.50 Z M 17.02 14.90 19.14 17.02 17.02 19.14 14.90 17.02 Z M 13.50 17.60 13.50 20.60 10.50 20.60 10.50 17.60 Z M 9.10 17.02 6.98 19.14 4.86 17.02 6.98 14.90 Z M 6.40 13.50 3.40 13.50 3.40 10.50 6.40 10.50 Z M 6.98 9.10 4.86 6.98 6.98 4.86 9.10 6.98 Z M 10.50 6.40 10.50 3.40 13.50 3.40 13.50 6.40 Z M 14.90 6.98 17.02 4.86 19.14 6.98 17.02 9.10 Z" />
}
export function IconMoonOverSun(p: P) {
  return <Fa vb="24x24" {...p} d="M 13.93 6.21 A 7.6 7.6 0 1 0 13.93 17.79 A 6.1 6.1 0 1 1 13.93 6.21 Z M 15.40 5.00 A 4.4 4.4 0 1 0 15.40 13.80 A 4.4 4.4 0 1 0 15.40 5.00 Z M 20.80 8.10 23.80 8.10 23.80 10.70 20.80 10.70 Z M 18.30 4.66 20.42 2.54 22.26 4.38 20.14 6.50 Z M 14.10 4.00 14.10 1.00 16.70 1.00 16.70 4.00 Z" />
}
export function IconExpand(p: P) {
  return <Fa vb="448x512" {...p} d="M32 32C14.3 32 0 46.3 0 64v96c0 17.7 14.3 32 32 32s32-14.3 32-32V96h64c17.7 0 32-14.3 32-32s-14.3-32-32-32H32zM64 352c0-17.7-14.3-32-32-32s-32 14.3-32 32v96c0 17.7 14.3 32 32 32h96c17.7 0 32-14.3 32-32s-14.3-32-32-32H64V352zM320 32c-17.7 0-32 14.3-32 32s14.3 32 32 32h64v64c0 17.7 14.3 32 32 32s32-14.3 32-32V64c0-17.7-14.3-32-32-32H320zM448 352c0-17.7-14.3-32-32-32s-32 14.3-32 32v64H320c-17.7 0-32 14.3-32 32s14.3 32 32 32h96c17.7 0 32-14.3 32-32V352z" />
}
export function IconXmark(p: P) {
  return <Fa vb="320x512" {...p} d="M310.6 150.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L160 210.7 54.6 105.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L114.7 256 9.4 361.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L160 301.3 265.4 406.6c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L205.3 256 310.6 150.6z" />
}
export function IconLightbulb(p: P) {
  return <Fa vb="24x24" {...p} d="M 12 2.2 a 6.2 6.2 0 0 1 3.2 11.4 c -1.1 0.8 -2.2 1.9 -2.9 3.1 H 10.7 c -0.7 -1.2 -1.8 -2.3 -2.9 -3.1 A 6.2 6.2 0 0 1 12 2.2 Z M 9 18.6 h 6 v 1.7 a 1.7 1.7 0 0 1 -1.7 1.7 h -2.6 a 1.7 1.7 0 0 1 -1.7 -1.7 Z" />
}
export function IconBolt(p: P) {
  return <Fa vb="384x512" {...p} d="M296.5 0c-15.4 0-29.6 8.9-36.3 22.9L139.1 259.5c-5.8 12.1-4.7 26.4 2.9 37.5s22.5 16.8 35.8 13.8L192 296.7 121.4 474.9c-5.6 14.2-1.5 30.1 9.9 39.3 11.3 9.2 27.2 9.2 38.5 0L374.9 259.5c12.4-12.4 12.4-32.8 0-45.3s-32.8-12.4-45.3 0L192 352 256 208l112 0c17.7 0 32-14.3 32-32s-14.3-32-32-32H280.5c-13.3 0-24-10.7-24-24s10.7-24 24-24H416c17.7 0 32-14.3 32-32s-14.3-32-32-32H296.5z" />
}
export function IconBars(p: P) {
  return <Fa vb="448x512" {...p} d="M0 96C0 78.3 14.3 64 32 64H416c17.7 0 32 14.3 32 32s-14.3 32-32 32H32C14.3 128 0 113.7 0 96zM0 256c0-17.7 14.3-32 32-32H416c17.7 0 32 14.3 32 32s-14.3 32-32 32H32c-17.7 0-32-14.3-32-32zM448 416c0 17.7-14.3 32-32 32H32c-17.7 0-32-14.3-32-32s14.3-32 32-32H416c17.7 0 32 14.3 32 32z" />
}

/** Mode Baca (gulir halaman / webtoon) — gulungan dokumen. */
export function IconScrollMode(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M19 17V5a2 2 0 0 0-2-2H4" />
      <path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />
    </svg>
  )
}

/** Lebar Halaman — melebar ke dua arah. */
export function IconPageWidth(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  )
}

/** Tema Kanvas — palet warna. */
export function IconPalette(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
      <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
      <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
      <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
      <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
    </svg>
  )
}

/** Tap tepi — ketuk kiri/kanan tepi halaman. */
export function IconTapEdges(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M9 4 4 9l5 5" />
      <path d="M15 4l5 5-5 5" />
    </svg>
  )
}


export function IconHouse(p: P) {
  return <Fa vb="576x512" {...p} d="M567.5,229.7C577.6,238.3 578.9,253.4 570.3,263.5C561.7,273.6 546.6,274.9 536.5,266.3L512,245.5V432C512,476.2 476.2,512 432,512H144C99.82,512 64,476.2 64,432V245.5L39.53,266.3C29.42,274.9 14.28,273.6 5.7,263.5C-2.88,253.4 -1.63,238.3 8.47,229.7L272.5,5.7C281.4,-1.9 294.6,-1.9 303.5,5.7L567.5,229.7zM144,464H192V312C192,289.9 209.9,272 232,272H344C366.1,272 384,289.9 384,312V464H432C449.7,464 464,449.7 464,432V204.8L288,55.47L112,204.8V432C112,449.7 126.3,464 144,464V464zM240,464H336V320H240V464z" />
}
export function IconRectangleHistory(p: P) {
  return <Fa vb="512x512" {...p} d="M448,160C483.3,160 512,188.7 512,224V448C512,483.3 483.3,512 448,512H64C28.65,512 0,483.3 0,448V224C0,188.7 28.65,160 64,160H448zM448,208H64C55.16,208 48,215.2 48,224V448C48,456.8 55.16,464 64,464H448C456.8,464 464,456.8 464,448V224C464,215.2 456.8,208 448,208zM440,80C453.3,80 464,90.75 464,104C464,117.3 453.3,128 440,128H72C58.75,128 48,117.3 48,104C48,90.75 58.75,80 72,80H440zM392,0C405.3,0 416,10.75 416,24C416,37.25 405.3,48 392,48H120C106.7,48 96,37.25 96,24C96,10.75 106.7,0 120,0H392z" />
}
export function IconUser(p: P) {
  return <Fa vb="448x512" {...p} d="M272,304h-96C78.8,304 0,382.8 0,480c0,17.67 14.33,32 32,32h384c17.67,0 32,-14.33 32,-32C448,382.8 369.2,304 272,304zM48.99,464C56.89,400.9 110.8,352 176,352h96c65.16,0 119.1,48.95 127,112H48.99zM224,256c70.69,0 128,-57.31 128,-128c0,-70.69 -57.31,-128 -128,-128S96,57.31 96,128C96,198.7 153.3,256 224,256zM224,48c44.11,0 80,35.89 80,80c0,44.11 -35.89,80 -80,80S144,172.1 144,128C144,83.89 179.9,48 224,48z" />
}
export function IconMoon(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  )
}

/** Matahari (pasangan IconMoon) — dipakai tombol tema. */
export function IconSun(p: P) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" {...p}>
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.93 4.93l1.77 1.77M17.3 17.3l1.77 1.77M19.07 4.93l-1.77 1.77M6.7 17.3l-1.77 1.77" />
    </svg>
  )
}
export function IconMagnifyingGlass(p: P) {
  return <Fa vb="512x512" {...p} d="M504.1,471l-134,-134C399.1,301.5 415.1,256.8 415.1,208c0,-114.9 -93.13,-208 -208,-208S-0,93.13 -0,208S93.12,416 207.1,416c48.79,0 93.55,-16.91 129,-45.04l134,134C475.7,509.7 481.9,512 488,512s12.28,-2.34 16.97,-7.03C514.3,495.6 514.3,480.4 504.1,471zM48,208c0,-88.22 71.78,-160 160,-160s160,71.78 160,160s-71.78,160 -160,160S48,296.2 48,208z" />
}
export function IconBookHeart(p: P) {
  return <Fa vb="448x512" {...p} d="M448,352V48C448,21.53 426.5,0 400,0h-320C35.89,0 0,35.88 0,80v352C0,476.1 35.89,512 80,512h344c13.25,0 24,-10.75 24,-24s-10.75,-24 -24,-24H416v-66.95C434.6,390.4 448,372.8 448,352zM368,464h-288c-17.64,0 -32,-14.34 -32,-32s14.36,-32 32,-32h288V464zM400,352h-320c-11.38,0 -22.2,2.38 -32,6.69V80c0,-17.66 14.36,-32 32,-32h320V352zM230.1,299.9c5.5,5.5 14.24,5.5 19.74,0l84.72,-85.56c24.62,-25.02 23.12,-66.17 -4.5,-89.19C306.2,105.1 270.5,108.7 248.5,130.9l-8.62,8.76l-8.62,-8.76C209.4,108.7 173.8,105.1 149.8,125.1C122.3,148.1 120.8,189.3 145.4,214.3L230.1,299.9z" />
}
export function IconBell(p: P) {
  return <Fa vb="448x512" {...p} d="M256,32V49.88C328.5,61.39 384,124.2 384,200V233.4C384,278.8 399.5,322.9 427.8,358.4L442.7,377C448.5,384.2 449.6,394.1 445.6,402.4C441.6,410.7 433.2,416 424,416H24C14.77,416 6.36,410.7 2.37,402.4C-1.63,394.1 -0.5,384.2 5.26,377L20.17,358.4C48.54,322.9 64,278.8 64,233.4V200C64,124.2 119.5,61.39 192,49.88V32C192,14.33 206.3,0 224,0C241.7,0 256,14.33 256,32V32zM216,96C158.6,96 112,142.6 112,200V233.4C112,281.3 98.12,328 72.31,368H375.7C349.9,328 336,281.3 336,233.4V200C336,142.6 289.4,96 232,96H216zM288,448C288,464.1 281.3,481.3 269.3,493.3C257.3,505.3 240.1,512 224,512C207,512 190.7,505.3 178.7,493.3C166.7,481.3 160,464.1 160,448H288z" />
}
