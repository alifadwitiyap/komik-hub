import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { collectPrecacheAssets, type PrecacheBundle } from '../vite.config'
import ReaderFooter from './components/ReaderFooter'

describe('collectPrecacheAssets', () => {
  it('includes transitive static JS and CSS dependencies of entry and both reader routes while excluding unrelated lazy chunks', () => {
    const bundle: PrecacheBundle = {
      'assets/index-entry.js': {
        type: 'chunk',
        fileName: 'assets/index-entry.js',
        isEntry: true,
        imports: ['assets/react-vendor-1.js', 'assets/api-aQfX1laU.js'],
        viteMetadata: { importedCss: new Set(['assets/index-entry.css']) },
      },
      'assets/react-vendor-1.js': {
        type: 'chunk',
        fileName: 'assets/react-vendor-1.js',
        imports: [],
      },
      'assets/api-aQfX1laU.js': {
        type: 'chunk',
        fileName: 'assets/api-aQfX1laU.js',
        imports: ['assets/shared-http-2.js'],
        viteMetadata: { importedCss: new Set(['assets/api-shared.css']) },
      },
      'assets/shared-http-2.js': {
        type: 'chunk',
        fileName: 'assets/shared-http-2.js',
        imports: [],
      },
      'assets/Reader-abc.js': {
        type: 'chunk',
        fileName: 'assets/Reader-abc.js',
        imports: ['assets/readerWindow-xyz.js'],
        viteMetadata: { importedCss: new Set(['assets/readerWindow-xyz.css']) },
      },
      'assets/ReaderMarathon-def.js': {
        type: 'chunk',
        fileName: 'assets/ReaderMarathon-def.js',
        imports: ['assets/readerWindow-xyz.js', 'assets/marathon-helper-3.js'],
      },
      'assets/readerWindow-xyz.js': {
        type: 'chunk',
        fileName: 'assets/readerWindow-xyz.js',
        imports: ['assets/api-aQfX1laU.js'],
      },
      'assets/marathon-helper-3.js': {
        type: 'chunk',
        fileName: 'assets/marathon-helper-3.js',
        imports: [],
      },
      'assets/SwUpdateToast-DZDGx5fx.js': {
        type: 'chunk',
        fileName: 'assets/SwUpdateToast-DZDGx5fx.js',
        imports: ['assets/toast-helper-5.js'],
        viteMetadata: { importedCss: new Set(['assets/SwUpdateToast-DZDGx5fx.css']) },
      },
      'assets/toast-helper-5.js': {
        type: 'chunk',
        fileName: 'assets/toast-helper-5.js',
        imports: [],
      },
      'assets/notifStore-fhpZl5y-.js': {
        type: 'chunk',
        fileName: 'assets/notifStore-fhpZl5y-.js',
        imports: ['assets/api-aQfX1laU.js'],
      },
      'assets/Settings-lazy.js': {
        type: 'chunk',
        fileName: 'assets/Settings-lazy.js',
        imports: ['assets/settings-only-4.js'],
        viteMetadata: { importedCss: new Set(['assets/Settings-lazy.css']) },
      },
      'assets/settings-only-4.js': {
        type: 'chunk',
        fileName: 'assets/settings-only-4.js',
        imports: [],
      },
    }

    const result = collectPrecacheAssets(bundle)

    expect(result[0]).toBe('/assets/react-vendor-1.js')
    expect(result).toEqual(
      expect.arrayContaining([
        '/assets/index-entry.js',
        '/assets/index-entry.css',
        '/assets/react-vendor-1.js',
        '/assets/api-aQfX1laU.js',
        '/assets/api-shared.css',
        '/assets/shared-http-2.js',
        '/assets/Reader-abc.js',
        '/assets/ReaderMarathon-def.js',
        '/assets/readerWindow-xyz.js',
        '/assets/readerWindow-xyz.css',
        '/assets/marathon-helper-3.js',
        '/assets/SwUpdateToast-DZDGx5fx.js',
        '/assets/SwUpdateToast-DZDGx5fx.css',
        '/assets/toast-helper-5.js',
        '/assets/notifStore-fhpZl5y-.js',
      ]),
    )
    expect(result).not.toContain('/assets/Settings-lazy.js')
    expect(result).not.toContain('/assets/settings-only-4.js')
    expect(result).not.toContain('/assets/Settings-lazy.css')
  })
})

describe('ReaderFooter page counter stability', () => {
  const renderFooter = (activePage: number, pageCount: number) =>
    renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(ReaderFooter, {
          onPickChapter: () => {},
          onSeek: () => {},
          activePage,
          pageCount,
          visible: true,
        }),
      ),
    )

  it('keeps identical counter min-width when page changes from 113/120 to 33/120 and preserves touch targets', () => {
    const html113 = renderFooter(113, 120)
    const html33 = renderFooter(33, 120)

    expect(html113).toContain('data-reader-page-counter=""')
    expect(html113).toContain('text-left')
    expect(html113).toContain('tabular-nums')
    expect(html113).toContain('min-width:calc(7ch + 1rem)')
    expect(html33).toContain('min-width:calc(7ch + 1rem)')
    expect(html113).toContain('>113/120<')
    expect(html33).toContain('>33/120<')
    expect(html113).toContain('min-h-11')
  })
})
