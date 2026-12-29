import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readdirSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { MediaStore, sanitizeFileName } from '../core/media.js'
import { FILE_TYPE_FILE, FILE_TYPE_IMAGE, FILE_TYPE_VIDEO, FILE_TYPE_VOICE, mediaTypeFor } from '../plugin/qq-protocol.js'
import { extractMediaMarkers, QqBridge } from '../plugin/bridge.js'

test('media store rejects unsafe URLs, enforces streaming size limit and sanitizes names', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-media-'))
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const fetchBig = (async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(png); controller.enqueue(png); controller.enqueue(png); controller.close() } }), { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch
  const store = new MediaStore(path.join(dir, 'media'), { fetchImpl: fetchBig, maxBytes: 10 })
  const fileUrl = await store.download('file:///etc/passwd', { kind: 'image' })
  assert.equal(fileUrl.status, 'failed')
  const localPath = await store.download('/etc/passwd', { kind: 'image' })
  assert.equal(localPath.status, 'failed')
  const tooBig = await store.download('https://example.test/big.png', { kind: 'image' })
  assert.equal(tooBig.status, 'failed')
  const store2 = new MediaStore(path.join(dir, 'media'), { fetchImpl: fetchBig, maxBytes: 100 })
  const stored = await store2.storeBytes(png, { kind: 'image', mime: 'image/png', fileName: '../../evil.png' })
  assert.equal(stored.status, 'stored')
  assert.ok(stored.path.startsWith(path.join(dir, 'media')))
  assert.equal(existsSync(stored.path), true)
  assert.equal(sanitizeFileName('../../evil.png'), 'evil.png')
  assert.equal(sanitizeFileName('a/b\\c.txt'), 'c.txt')
  const dots = sanitizeFileName('..')
  assert.ok(dots === undefined || dots === '_')
  assert.equal(String(dots).includes('..'), false)
  for (const entry of readdirSync(path.join(dir, 'media'))) assert.equal(entry.includes('..'), false)
  rmSync(dir, { recursive: true, force: true })
})

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const read = (rel: string) => readFileSync(path.join(repo, rel), 'utf8')

test('built client is a classic script that registers the settings section and has 1:1 zh/en strings without legacy vendor branding', () => {
  const code = read('dist/plugin/client.js')
  assert.equal(/^\s*(?:export|import)\b/m.test(code), false)
  assert.notEqual(code.trim(), 'export {}')
  let definition: any = null
  const sandbox = { window: { __ModuleLoader__: { load: (def: any) => { definition = def } } } }
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  assert.ok(definition !== null)
  assert.equal(definition.id, 'qq-bridge')
  const plugin = definition.factory((name: string) => {
    assert.equal(name, 'react')
    return {}
  })
  let strings: any = null
  const registered: any[] = []
  const ctx = {
    effect: (fn: any) => fn(),
    locale: {
      register: (_ns: string, value: any) => { strings = value },
      bind: () => (key: string) => key,
    },
    slots: {
      inject: (_name: string, fn: any) => fn(),
      register: (spec: any) => { registered.push(spec); return () => {} },
    },
  }
  plugin.apply(ctx)
  assert.ok(strings !== null && strings.zh && strings.en)
  assert.deepEqual(Object.keys(strings.zh).sort(), Object.keys(strings.en).sort())
  const legacyBrand = 'LL' + 'Bot'
  assert.equal(legacyBrand in strings.zh, false)
  assert.equal(JSON.stringify(strings).includes(legacyBrand), false)
  assert.ok(JSON.stringify(strings.zh).includes('OneBot 群归档'))
  const settings = registered.find((spec) => spec.name === 'settings.section')
  assert.equal(settings?.id, 'qq-bridge')
  const historyAction = registered.find((spec) => spec.name === 'conversation.session.header.actions')
  assert.equal(historyAction?.id, 'qq-history')

  for (const locale of ['locale/en.json', 'locale/zh.json']) {
    const parsed = JSON.parse(read(locale))
    assert.equal(JSON.stringify(parsed).includes(legacyBrand), false)
  }
  const en = JSON.parse(read('locale/en.json'))
  const zh = JSON.parse(read('locale/zh.json'))
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

test('outbound media detection covers images, files, mp4 video, silk voice and file marker aliases', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const mp4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0])
  const silk = Buffer.from('#!SILK_V3tencent-audio')
  const silkWithPrefix = Buffer.concat([Buffer.from([0x02]), silk])
  assert.deepEqual(mediaTypeFor(png), { fileType: FILE_TYPE_IMAGE, kind: 'png' })
  assert.deepEqual(mediaTypeFor(Buffer.from('%PDF-1.7 fake')), { fileType: FILE_TYPE_FILE, kind: 'file' })
  assert.deepEqual(mediaTypeFor(mp4), { fileType: FILE_TYPE_VIDEO, kind: 'mp4' })
  assert.deepEqual(mediaTypeFor(silk), { fileType: FILE_TYPE_VOICE, kind: 'silk' })
  assert.deepEqual(mediaTypeFor(silkWithPrefix), { fileType: FILE_TYPE_VOICE, kind: 'silk' })
  const marked = extractMediaMarkers('正文\n[[file: a.pdf]]\n[[img: b.png]]\n[[附件：c.txt]]\n[[image: b.png]]')
  assert.equal(marked.text, '正文')
  assert.deepEqual(marked.paths, ['a.pdf', 'b.png', 'c.txt'])
})

test('official-bot incoming images and files are downloaded into the private workspace with manifest entries', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-incoming-'))
  const saved: any[] = []
  const ctx = { get: (name: string) => name === 'attachments' ? { imageLimits: { mediaTypes: ['image/png'], maxImagesPerMessage: 4 }, saveImages: async (inputs: any[]) => inputs.map((input) => { saved.push(input); return { id: 'ref-' + saved.length, mediaType: input.mediaType } }) } : undefined }
  const bridge = new QqBridge(ctx, { dshHome: dir, attachments: true, maxImageBytes: 1024, onebot: { enabled: false, groups: [] } }, () => {})
  ;(bridge as any).client = { download: async (url: string) => url.includes('doc')
    ? { bytes: Buffer.from('pdf-bytes'), contentType: 'application/pdf' }
    : { bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), contentType: 'image/png' } }
  const message = { kind: 'group', chatId: 'g1', messageId: 'q1', timestamp: 1700000000000, attachments: [
    { filename: 'notes.pdf', content_type: 'application/pdf', url: 'https://example.test/doc' },
    { filename: 'photo.png', content_type: 'image/png', url: 'https://example.test/img' },
  ] }
  const chatDir = path.join(dir, 'chat')
  const { blocks, stats } = await bridge.buildContent(message, 'request', { workspaceDir: chatDir })
  assert.equal(stats.files, 1)
  assert.equal(stats.images, 1)
  assert.ok(blocks.some((block: any) => block.type === 'image'))
  const text = blocks.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n')
  assert.ok(text.includes('attachments/incoming/'))
  const manifest = readFileSync(path.join(chatDir, 'attachments', 'manifest.jsonl'), 'utf8')
  assert.ok(manifest.includes('notes.pdf') && manifest.includes('photo.png'))
  assert.ok(manifest.includes('application/pdf'))
  const lines = manifest.trim().split('\n').map((line) => JSON.parse(line))
  for (const entry of lines) assert.ok(existsSync(path.join(chatDir, ...entry.relPath.split('/'))))
  rmSync(dir, { recursive: true, force: true })
})
