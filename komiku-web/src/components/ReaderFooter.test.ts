import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import ReaderFooter from './ReaderFooter'

function footer(props: Partial<React.ComponentProps<typeof ReaderFooter>>) {
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ReaderFooter, { onPickChapter: () => {}, ...props })))
}

describe('reader chapter navigation', () => {
  it('enables in-stream navigation without route URLs', () => {
    const html = footer({ onPrev: vi.fn(), onNext: vi.fn() })
    expect(html).toMatch(/<button[^>]*aria-label="Chapter Sebelumnya"(?![^>]*disabled)/)
    expect(html).toMatch(/<button[^>]*aria-label="Baca Chapter Berikutnya"(?![^>]*disabled)/)
    expect(html).not.toContain('disabled=""')
  })

  it('disables first and last chapter when neither route nor callback exists', () => {
    const html = footer({})
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Chapter Sebelumnya"/)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Chapter terbaru"/)
  })

  it('removes hidden reader controls from focus and accessibility tree', () => {
    const html = footer({ visible: false, onNext: vi.fn() })
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('inert=""')
  })
})
