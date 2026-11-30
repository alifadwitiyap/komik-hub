import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ChunkRecovery from './chunkRecovery'

function sessionStorageFake(): Storage {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size
    },
  }
}

let cr: typeof ChunkRecovery

beforeEach(async () => {
  vi.resetModules()
  vi.stubGlobal('sessionStorage', sessionStorageFake())
  cr = await import('./chunkRecovery')
})

afterEach(() => vi.unstubAllGlobals())

describe('cobaReloadChunkSekali', () => {
  it('mencoba reload sekali lalu menandai guard', () => {
    const reload = vi.fn()
    expect(cr.cobaReloadChunkSekali(reload)).toBe(true)
    expect(cr.cobaReloadChunkSekali(reload)).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('tidak reload bila guard sebelumnya sudah terpasang', async () => {
    vi.resetModules()
    const guard = await import('./preloadGuard')
    guard.tandaiPreloadReload()
    vi.resetModules()
    cr = await import('./chunkRecovery')
    const reload = vi.fn()
    expect(cr.cobaReloadChunkSekali(reload)).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('menganggap sesi sudah dicoba bila sessionStorage gagal diakses', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    })
    const reload = vi.fn()
    expect(cr.cobaReloadChunkSekali(reload)).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })
})

describe('adalahKegagalanChunk', () => {
  const kasus = [
    { name: 'ChunkLoadError', message: 'gagal' },
    { name: 'Error', message: 'Failed to fetch dynamically imported module: /assets/A.js' },
    { name: 'TypeError', message: 'Importing a module script failed.' },
  ]
  for (const k of kasus) {
    it(`mengenali ${k.name}: ${k.message}`, () => {
      const err = Object.assign(new Error(k.message), { name: k.name })
      expect(cr.adalahKegagalanChunk(err)).toBe(true)
    })
  }

  it('mengenali pesan lewat cause bersarang', () => {
    const inner = new Error('Failed to fetch dynamically imported module')
    expect(cr.adalahKegagalanChunk(new Error('wrapper', { cause: inner }))).toBe(true)
  })

  it('mengenali error sekunder akibat preventDefault vite:preloadError', () => {
    expect(cr.adalahKegagalanChunk(new Error("Cannot read properties of undefined (reading 'default')"))).toBe(true)
  })

  it('mengenali event vite:preloadError', () => {
    expect(cr.adalahKegagalanChunk(new Event('vite:preloadError'))).toBe(true)
  })

  it('menolak error aplikasi biasa', () => {
    expect(cr.adalahKegagalanChunk(new Error('Gagal menyimpan chapter'))).toBe(false)
    expect(cr.adalahKegagalanChunk(null)).toBe(false)
    expect(cr.adalahKegagalanChunk(undefined)).toBe(false)
  })
})

describe('pulihkanDariChunkGagal', () => {
  it('unregister SW, hapus cache non-gambar, pertahankan cache gambar offline, lalu reload', async () => {
    const unregister = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistrations: vi.fn().mockResolvedValue([{ unregister }, { unregister }]) },
    })
    const del = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['komiku-shell-v1', 'komiku-api-v4', 'komiku-img-v4']),
      delete: del,
    })
    const reload = vi.fn()
    await cr.pulihkanDariChunkGagal(reload)
    expect(unregister).toHaveBeenCalledTimes(2)
    expect(del).toHaveBeenCalledWith('komiku-shell-v1')
    expect(del).toHaveBeenCalledWith('komiku-api-v4')
    expect(del).not.toHaveBeenCalledWith('komiku-img-v4')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('tetap reload walau API SW/cache melempar error', async () => {
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistrations: vi.fn().mockRejectedValue(new Error('x')) },
    })
    const reload = vi.fn()
    await cr.pulihkanDariChunkGagal(reload)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
