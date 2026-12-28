import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export interface StickerEntry {
  id: string
  name?: string
  tags?: string[]
  type: 'image' | 'mface'
  file?: string
  mime?: string
  sha256?: string
  emojiPackageId?: string
  emojiId?: string
  key?: string
  summary?: string
}

export interface StickerLibraryOptions {
  indexFile?: string
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

/** Local sticker library backed by a directory and optional index.json. */
export class StickerLibrary {
  readonly rootDir: string
  private readonly indexFile: string
  private entries: StickerEntry[] = []

  constructor(rootDir: string, options: StickerLibraryOptions = {}) {
    this.rootDir = path.resolve(rootDir)
    this.indexFile = path.resolve(this.rootDir, options.indexFile || 'index.json')
    this.load()
  }

  load(): StickerEntry[] {
    this.entries = []
    if (existsSync(this.indexFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.indexFile, 'utf-8'))
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.stickers) ? raw.stickers : []
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const entry: StickerEntry = {
            id: String(item.id ?? item.name ?? ''),
            name: item.name ? String(item.name) : undefined,
            tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
            type: item.type === 'mface' ? 'mface' : 'image',
            file: item.file ? String(item.file) : undefined,
            mime: item.mime ? String(item.mime) : undefined,
            sha256: item.sha256 ? String(item.sha256) : undefined,
            emojiPackageId: item.emojiPackageId != null ? String(item.emojiPackageId) : item.emoji_package_id != null ? String(item.emoji_package_id) : undefined,
            emojiId: item.emojiId != null ? String(item.emojiId) : item.emoji_id != null ? String(item.emoji_id) : undefined,
            key: item.key ? String(item.key) : undefined,
            summary: item.summary ? String(item.summary) : undefined,
          }
          if (!entry.id) entry.id = entry.name || `sticker-${this.entries.length + 1}`
          if (entry.type === 'image' && entry.file) entry.file = path.resolve(this.rootDir, entry.file)
          this.entries.push(entry)
        }
      } catch { /* invalid index => fall back to directory scan */ }
    }
    if (this.entries.length === 0 && existsSync(this.rootDir)) {
      for (const name of readdirSync(this.rootDir).sort()) {
        const ext = path.extname(name).toLowerCase()
        if (!IMAGE_EXT.has(ext)) continue
        this.entries.push({
          id: path.basename(name, ext),
          name: path.basename(name, ext),
          type: 'image',
          file: path.join(this.rootDir, name),
          summary: path.basename(name, ext),
        })
      }
    }
    return this.entries
  }

  list(): StickerEntry[] {
    return [...this.entries]
  }

  resolve(query: string): StickerEntry | undefined {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return undefined
    return this.entries.find((e) => e.id.toLowerCase() === q)
      ?? this.entries.find((e) => (e.name || '').toLowerCase() === q)
      ?? this.entries.find((e) => (e.sha256 || '').toLowerCase().startsWith(q))
      ?? this.entries.find((e) => (e.tags || []).some((t) => t.toLowerCase() === q))
      ?? this.entries.find((e) => e.id.toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q))
  }

  toOneBotSegment(entry: StickerEntry): Record<string, unknown> {
    if (entry.type === 'mface') {
      return {
        type: 'mface',
        data: {
          emoji_package_id: Number(entry.emojiPackageId ?? 0),
          emoji_id: Number(entry.emojiId ?? 0),
          key: entry.key ?? '',
          summary: entry.summary || entry.name || entry.id,
        },
      }
    }
    if (!entry.file) throw new Error(`sticker ${entry.id} has no image file`)
    return {
      type: 'image',
      data: {
        file: pathToFileURL(entry.file).href,
        subType: 1,
        summary: entry.summary || entry.name || entry.id,
      },
    }
  }
}
