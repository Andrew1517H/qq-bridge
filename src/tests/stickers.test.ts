import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StickerLibrary } from '../core/stickers.js'
import { pathToFileURL } from 'node:url'

test('sticker library scans directory and index', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-sticker-'))
  mkdirSync(path.join(dir, 'img'))
  writeFileSync(path.join(dir, 'img', 'happy.png'), 'x')
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ stickers: [
    { id: 'happy', tags: ['开心', '笑'], file: 'img/happy.png', summary: '开心' },
    { id: 'doge', type: 'mface', emojiPackageId: '12', emojiId: '34', key: 'abc', summary: '[狗头]' },
  ] }))
  const lib = new StickerLibrary(dir)
  assert.equal(lib.list().length, 2)
  assert.equal(lib.resolve('开心')?.id, 'happy')
  assert.equal(lib.resolve('doge')?.type, 'mface')
  const img = lib.toOneBotSegment(lib.resolve('happy')!) as any
  assert.equal(img.type, 'image')
  assert.equal(img.data.subType, 1)
  assert.equal(img.data.file, pathToFileURL(path.join(dir, 'img', 'happy.png')).href)
  const face = lib.toOneBotSegment(lib.resolve('doge')!) as any
  assert.equal(face.type, 'mface')
  assert.equal(face.data.emoji_package_id, 12)
  assert.equal(face.data.emoji_id, 34)
  rmSync(dir, { recursive: true, force: true })
})
