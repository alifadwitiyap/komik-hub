/**
 * SourcePickerSheet — behavioral unit tests (tanpa jsdom/testing-library).
 *
 * Repo ini memakai Vitest environment 'node', jadi file ini memasang DOM stub
 * minimal di dalam file: cukup untuk createRoot + event click/keydown + fokus.
 * Ini menguji perilaku React yang sebenarnya (bukan sekadar source-contract).
 *
 * Run: npm test -- src/sourcePicker.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  SourcePickerSheet,
  default as SourcePickerSheetDefault,
  type SeriesSourceOption,
  type SourcePickerSheetProps,
} from './components/detail/SourcePickerSheet'

// ---------------------------------------------------------------------------
// Minimal DOM stub — cukup untuk React DOM event system (target/ownerDocument,
// addEventListener, focus) dan selector yang dipakai komponen.
// ---------------------------------------------------------------------------
type Listener = (e: any) => void

class StubClassList {
  private set = new Set<string>()
  private el: StubElement
  constructor(el: StubElement, initial: string) {
    this.el = el
    for (const c of initial.split(/\s+/).filter(Boolean)) this.set.add(c)
  }
  add(...cs: string[]) { cs.forEach((c) => this.set.add(c)); this.sync() }
  remove(...cs: string[]) { cs.forEach((c) => this.set.delete(c)); this.sync() }
  contains(c: string) { return this.set.has(c) }
  toString() { return [...this.set].join(' ') }
  private sync() { this.el.setAttribute('class', this.toString()) }
}

let uid = 0
class StubElement {
  tagName: string
  childNodes: StubElement[] = []
  parentNode: StubElement | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, Listener[]>()
  text: string
  style = { removeProperty: (name: string) => Reflect.deleteProperty(this.style, name) }
  classList: StubClassList
  ownerDocument: StubDocument
  nodeType = 1
  data = ''
  dataset: Record<string, string> = {}
  _uid = ++uid
  declare textContent: string
  declare className: string
  declare innerHTML: string

  constructor(tag: string, doc: StubDocument, text = '') {
    this.tagName = tag.startsWith('#') ? tag : tag.toUpperCase()
    this.ownerDocument = doc
    this.text = text
    this.classList = new StubClassList(this, '')
    Object.defineProperty(this, 'className', {
      get: () => this.getAttribute('class') || '',
      set: (v: string) => { this.setAttribute('class', v) },
    })
    Object.defineProperty(this, 'textContent', {
      get: () => this.text + this.childNodes.map((c) => c.textContent).join(''),
      set: (v: string) => { this.text = String(v); this.childNodes = [] },
    })
    Object.defineProperty(this, 'innerHTML', {
      get: () => '',
      set: () => { this.childNodes = []; this.text = '' },
    })
  }
  appendChild(el: StubElement) { el.parentNode = this; this.childNodes.push(el); return el }
  removeChild(el: StubElement) { this.childNodes = this.childNodes.filter((c) => c !== el); el.parentNode = null; return el }
  insertBefore(el: StubElement, ref: StubElement | null) {
    const i = ref ? this.childNodes.indexOf(ref) : -1
    if (i < 0) return this.appendChild(el)
    el.parentNode = this; this.childNodes.splice(i, 0, el); return el
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k.toLowerCase(), String(v))
    if (k.toLowerCase() === 'class') this.classList = new StubClassList(this, String(v))
    const m = /^data-(.+)$/.exec(k.toLowerCase())
    if (m) this.dataset[m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { const lk = k.toLowerCase(); return this.attributes.has(lk) ? this.attributes.get(lk)! : null }
  removeAttribute(k: string) { this.attributes.delete(k.toLowerCase()) }
  hasAttribute(k: string) { return this.attributes.has(k.toLowerCase()) }
  getAttributeNames(): string[] { return [...this.attributes.keys()] }
  addEventListener(type: string, fn: Listener) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)!).push(fn) }
  removeEventListener(type: string, fn: Listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)) }
  dispatchEvent(type: string, e: any = {}) {
    const event = { type, target: e.target ?? this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...e }
    const dispatchAt = (node: StubElement) => {
      event.currentTarget = node
      for (const fn of node.listeners.get(type) ?? []) fn(event)
      if (node.parentNode) dispatchAt(node.parentNode)
    }
    dispatchAt(this)
    return event
  }
  dispatch(type: string, e: any = {}) { return this.dispatchEvent(type, e) }
  focus() { this.ownerDocument.activeElement = this }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null }
  querySelectorAll(sel: string): StubElement[] {
    const out: StubElement[] = []
    const walk = (el: StubElement) => {
      for (const c of el.childNodes) { if (c.matches(sel)) out.push(c); walk(c) }
    }
    walk(this)
    return out
  }
  contains(other: StubElement | null): boolean {
    if (!other) return false
    if (other === this) return true
    return this.childNodes.some((c) => c.contains(other))
  }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  matches(sel: string): boolean {
    if (sel.includes(',')) return sel.split(',').some((s) => this.matches(s.trim()))
    const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel)
    if (attr) return attr[2] === undefined ? this.hasAttribute(attr[1]) : this.getAttribute(attr[1]) === attr[2]
    const cls = /^\.([\w-]+)$/.exec(sel)
    if (cls) return this.classList.contains(cls[1])
    return this.tagName === sel.toUpperCase()
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false }
}

class StubDocument extends StubElement {
  activeElement: StubElement | null = null
  documentElement: StubElement
  body: StubElement
  constructor() {
    super('#document', null as any)
    this.nodeType = 9
    this.documentElement = new StubElement('html', this)
    this.body = new StubElement('body', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }
  defaultView: StubWindow | null = null
  createElement(tag: string) { return new StubElement(tag, this) }
  createElementNS(_ns: string, tag: string) { return this.createElement(tag) }
  createTextNode(text: string) { const el = new StubElement('#text', this, text); el.nodeType = 3; return el }
  getElementById(id: string) { return this.querySelectorAll('*').find((e) => e.getAttribute('id') === id) ?? null }
  addEventListener(type: string, fn: Listener) { super.addEventListener(type, fn) }
}

class StubWindow extends StubElement {
  innerWidth = 1024
  constructor(doc: StubDocument) {
    super('#window', doc)
    Object.defineProperty(this, 'document', { value: doc })
    const mq = {
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    Object.defineProperty(this, 'matchMedia', { value: () => mq })
    Object.defineProperty(this, 'setTimeout', { value: setTimeout.bind(globalThis) })
    Object.defineProperty(this, 'clearTimeout', { value: clearTimeout.bind(globalThis) })
    Object.defineProperty(this, 'requestAnimationFrame', { value: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) })
    Object.defineProperty(this, 'performance', { value: { now: () => Date.now() } })
  }
  dispatchEvent(type: string, e: any = {}) {
    const event = { type, target: e.target ?? this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...e }
    for (const fn of this.listeners.get(type) ?? []) fn(event)
    for (const fn of this.ownerDocument.listeners.get(type) ?? []) fn(event)
    return event
  }
  getComputedStyle() { return { transform: 'none' } }
}

function installDom() {
  const document = new StubDocument()
  const window = new StubWindow(document)
  document.defaultView = window
  const g = globalThis as any
  for (const k of [
    'window', 'document', 'Node', 'Element', 'HTMLElement', 'Event', 'KeyboardEvent',
    'MouseEvent', 'PointerEvent', 'HTMLIFrameElement', 'navigator', 'getComputedStyle', 'requestAnimationFrame',
  ]) {
    Object.defineProperty(g, k, { value: undefined, writable: true, configurable: true })
  }
  g.window = window
  g.document = document
  g.Node = StubElement
  g.Element = StubElement
  g.HTMLElement = StubElement
  g.Event = class Event {
    type: string
    constructor(type: string) { this.type = type }
  }
  g.KeyboardEvent = class KeyboardEvent {
    type: string
    readonly key: string
    constructor(type: string, key: string) { this.type = type; this.key = key }
  }
  g.MouseEvent = class MouseEvent {}
  g.PointerEvent = class PointerEvent {}
  g.navigator = { userAgent: 'node' }
  g.getComputedStyle = () => ({ transform: 'none' })
  g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)
  ;(g as any).IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLIFrameElement = class HTMLIFrameElement {}
  Object.defineProperty(window, 'HTMLIFrameElement', { value: g.HTMLIFrameElement })
  return { document, window }
}

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------
const sources: SeriesSourceOption[] = [
  { source: 'komiku', label: 'Komiku', handle: 'a', chapters_count: 120, last_chapter: '120', updated_at: 1 },
  { source: 'kiryuu', label: 'Kiryuu', handle: 'b', chapters_count: 118, last_chapter: '118', updated_at: 2 },
]

function baseProps(overrides: Partial<SourcePickerSheetProps> = {}): SourcePickerSheetProps {
  return {
    selectedSource: null,
    representativeSource: 'komiku',
    availableSources: sources,
    pendingSources: [],
    failedSources: [],
    onSelect: () => {},
    ...overrides,
  }
}

let host: StubElement
let root: Root
let doc: StubDocument

async function mount(props: SourcePickerSheetProps) {
  host = doc.createElement('div')
  doc.body.appendChild(host)
  root = createRoot(host as any)
  await act(async () => root.render(createElement(SourcePickerSheet, props)))
}

function unmount() { act(() => root.unmount()) }

function all(sel: string): StubElement[] { return host.querySelectorAll(sel) }
function one(sel: string): StubElement { const el = host.querySelector(sel); if (!el) throw new Error(`not found: ${sel}`); return el }
function trigger(): StubElement { return one('[aria-haspopup="listbox"]') }
function options(): StubElement[] { return all('[role="option"]') }
function click(el: StubElement) { act(() => { el.dispatchEvent('click', { button: 0, isPrimary: true, pointerId: 1 }) }) }
function key(k: string) {
  act(() => {
    const e: any = new (globalThis as any).KeyboardEvent('keydown', k)
    e.preventDefault = () => {}; e.stopPropagation = () => {}
    ;(globalThis as any).window.dispatchEvent('keydown', e)
    doc.dispatchEvent('keydown', e)
  })
}
function textOf(el: StubElement) { return el.textContent }

describe('SourcePickerSheet — behavioral tests', () => {
  beforeEach(() => { const dom = installDom(); doc = dom.document })
  afterEach(() => {
    try { unmount() } catch { /* root sudah dilepas */ }
    vi.restoreAllMocks()
  })

  it('export default = named export; trigger otomatis menampilkan label + jumlah sumber', async () => {
    expect(SourcePickerSheetDefault).toBe(SourcePickerSheet)
    await mount(baseProps())
    expect(textOf(trigger())).toContain('Terbaru · Komiku')
    expect(textOf(trigger())).toContain('· 2 sumber')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(trigger().classList.contains('min-h-11')).toBe(true)
    expect(trigger().classList.contains('active:scale-[0.97]')).toBe(true)
  })

  it('mode manual pakai aksen override + pulse saat pending', async () => {
    await mount(baseProps({ selectedSource: 'kiryuu', pendingSources: ['shngm'] }))
    expect(textOf(trigger())).toContain('Sumber · Kiryuu')
    expect(trigger().getAttribute('class')).toContain('border-brand-amber/50 bg-brand-amber/10 text-ink-100')
    expect(all('.sp-pulse-dot').length).toBeGreaterThan(0)
  })

  it('klik trigger membuka listbox dengan Otomatis + daftar sumber (role/aria benar)', async () => {
    await mount(baseProps())
    expect(all('[role="listbox"]').length).toBe(0)
    click(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    const panel = one('[data-source-picker-panel]')
    expect(panel.getAttribute('role')).toBe('listbox')
    expect(panel.classList.contains('sheet-panel')).toBe(true)
    expect(panel.hasAttribute('inert')).toBe(false)
    expect(options()).toHaveLength(3)
    expect(textOf(options()[0])).toContain('Otomatis (Paling Update)')
    expect(textOf(options()[0])).toContain('Ch. 120')
    expect(options()[0].getAttribute('aria-selected')).toBe('true')
    expect(textOf(options()[1])).toContain('Ch. 120 · 120 ch')
    expect(textOf(options()[1])).toContain('Terbaru')
    expect(textOf(options()[2])).toContain('Kiryuu')
    expect(textOf(options()[2])).toContain('Ch. 118 · 118 ch')
  })

  it('progressive append: sumber baru + pending berubah tanpa menutup panel', async () => {
    const props = baseProps({ availableSources: [sources[0]], pendingSources: ['kiryuu'] })
    await mount(props)
    click(trigger())
    expect(options()).toHaveLength(2)
    expect(textOf(one('[role="status"]'))).toContain('Memeriksa 1 sumber lainnya…')

    act(() => root.render(createElement(SourcePickerSheet, { ...props, availableSources: sources, pendingSources: [] })))
    expect(options()).toHaveLength(3)
    expect(textOf(options()[2])).toContain('Kiryuu')
    expect(all('[role="status"]').length).toBe(0)
    // baris baru diberi kelas animasi masuk progresif
    expect(all('.sp-row-enter').length).toBeGreaterThan(0)
  })

  it('klik opsi memanggil onSelect(source) lalu menutup panel', async () => {
    const onSelect = vi.fn()
    await mount(baseProps({ onSelect }))
    click(trigger())
    click(options()[2])
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('kiryuu')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
  })

  it('klik Otomatis memanggil onSelect(null) lalu menutup panel', async () => {
    const onSelect = vi.fn()
    await mount(baseProps({ selectedSource: 'komiku', onSelect }))
    click(trigger())
    click(options()[0])
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('Escape menutup panel dan mengembalikan fokus ke trigger', async () => {
    await mount(baseProps())
    trigger().focus()
    click(trigger())
    key('ArrowDown')
    expect(doc.activeElement === options()[1]).toBe(true)
    key('Escape')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    const panel = one('[data-source-picker-panel]')
    expect(panel.classList.contains('sheet-closing')).toBe(true)
    expect(panel.hasAttribute('inert')).toBe(true)
    expect(doc.activeElement === trigger()).toBe(true)
  })

  it('ArrowDown/ArrowUp memindahkan fokus antar opsi; Enter memilih', async () => {
    const onSelect = vi.fn()
    await mount(baseProps({ onSelect }))
    click(trigger())
    key('ArrowDown')
    expect(doc.activeElement).toBe(options()[1])
    key('ArrowDown')
    expect(doc.activeElement).toBe(options()[2])
    key('ArrowUp')
    expect(doc.activeElement).toBe(options()[1])
    key('Enter')
    expect(onSelect).toHaveBeenCalledWith('komiku')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
  })

  it('Arrow wrap-around: dari Otomatis ke ArrowUp → opsi terakhir', async () => {
    await mount(baseProps())
    click(trigger())
    key('ArrowUp')
    expect(doc.activeElement).toBe(options()[2])
  })
})

describe('sourcePicker.css — motion contract', () => {
  const css = readFileSync(fileURLToPath(new URL('./styles/sourcePicker.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '')

  it('tidak memakai transition: all / scale(0)', async () => {
    expect(css).not.toMatch(/transition\s*:\s*all\b/)
    expect(css).not.toMatch(/scale\s*\(\s*0\s*\)/)
  })

  it('transitions the desktop popover in place and keeps source row motion separate', async () => {
    expect(css).toContain('transform-origin: top left')
    expect(css).toMatch(/\.sp-popover\s*\{[^}]*transition: transform var\(--dur-floating\) var\(--ease-out\)/)
    expect(css).toMatch(/\.sp-popover-exit\s*\{[^}]*transition-duration: 120ms/)
    expect(css).toMatch(/sp-row-in 160ms var\(--ease-out-quint\)/)
    expect(css).toContain('transform: translate3d(0, -4px, 0) scale(0.96)')
    expect(css).toContain('transform: translate3d(0, 0, 0) scale(1)')
  })

  it('menghormati prefers-reduced-motion', async () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toMatch(/animation:\s*none\s*!important/)
    expect(css).toMatch(/transition:\s*none\s*!important/)
  })
})
