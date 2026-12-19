// Writes the decoder regression fixtures under test/fixtures/decoder
//
//   npm run build && node scripts/gen-test-fixtures.mjs [path to brotli CLI]
//
// Two kinds of stream the reference encoder in node:zlib cannot produce:
//
//   custom-dict-q*.br      made by the reference CLI with -D. Input and
//                          dictionary are slices of alice29.txt, see below
//   mixed-context-modes.br a reference stream edited so that its literal
//                          block types use different context modes
//
// The tests rebuild the expected output from files already in the repo, so
// only the compressed streams are stored

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

const root = new URL('..', import.meta.url).pathname
const outDir = join(root, 'test/fixtures/decoder')
mkdirSync(outDir, { recursive: true })

const alice = readFileSync(join(root, 'test/fixtures/vectors/alice29.txt'))
const font = readFileSync(join(root, 'bench/fixtures/enc-ttf.bin'))

// --- Custom dictionary ---

const cli = process.argv[2] ?? 'brotli'
const dictionary = alice.subarray(0, 20000)
const dictInput = alice.subarray(20000, 50000)
const tmp = mkdtempSync(join(tmpdir(), 'brotli-fixtures-'))
writeFileSync(join(tmp, 'dict'), dictionary)
writeFileSync(join(tmp, 'input'), dictInput)
for (const quality of [5, 11]) {
  const stream = execFileSync(cli, ['-q', String(quality), '-D', join(tmp, 'dict'), '-c', join(tmp, 'input')])
  writeFileSync(join(outDir, `custom-dict-q${quality}.br`), stream)
  console.log(`custom-dict-q${quality}.br: ${stream.length} bytes`)
}

// --- Mixed context modes ---
//
// A literal block type whose 64 contexts select one tree decodes the same
// under any context mode, so its two mode bits can be rewritten freely.
// A patched copy of the built decoder reports where those bits are.

const chunk = readFileSync(join(root, 'dist/chunks/decode.js'), 'utf8')
const readMode = 'contextModes[i] = readFewBits(s, 2);'
const afterMap = 'const numLiteralTrees = decodeContextMap(contextMapLength, s.contextMap, s);'
if (!chunk.includes(readMode) || !chunk.includes(afterMap)) throw new Error('decoder source has changed; update the patch points')
const probe = chunk
  .replace('from "./dictionary.js"', `from ${JSON.stringify(join(root, 'dist/chunks/dictionary.js'))}`)
  .replace(readMode, `(globalThis.__probe.cur = globalThis.__probe.cur || []).push((s.halfOffset << 4) - 32 + s.bitOffset); ${readMode}`)
  .replace(afterMap, `${afterMap}
	{
		const bits = globalThis.__probe.cur; globalThis.__probe.cur = null;
		const free = [];
		for (let b = 0; b < numLiteralBlockTypes; ++b) {
			let same = true;
			for (let c = 1; c < 64; ++c) if (s.contextMap[(b << 6) | c] !== s.contextMap[b << 6]) { same = false; break; }
			if (same) free.push(bits[b]);
		}
		globalThis.__probe.metablocks.push(free);
	}`)
const probePath = join(tmp, 'probe.mjs')
writeFileSync(probePath, probe)
const { t: probeDecode } = await import(probePath)

// Text, font, text: different enough that the encoder splits literal blocks
const mixedInput = Buffer.concat([alice.subarray(0, 24000), font.subarray(4000, 28000), alice.subarray(60000, 84000)])
let best = null
for (const quality of [4, 5, 6, 9]) {
  const stream = new Uint8Array(zlib.brotliCompressSync(mixedInput, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } }))
  globalThis.__probe = { cur: null, metablocks: [] }
  probeDecode(stream)
  const free = globalThis.__probe.metablocks.flat()
  console.log(`quality ${quality}: ${stream.length} bytes, ${free.length} block types whose mode is free`)
  if (free.length >= 3 && best === null) best = { stream, free, quality }
}
if (best === null) throw new Error('no stream with enough free block types')
const edited = best.stream.slice()
best.free.forEach((bit, k) => {
  const mode = k & 3
  for (let j = 0; j < 2; j++) {
    const at = bit + j
    edited[at >> 3] = (edited[at >> 3] & ~(1 << (at & 7))) | (((mode >> j) & 1) << (at & 7))
  }
})
// The reference decoder is the judge of whether the edit kept the stream valid
if (Buffer.compare(zlib.brotliDecompressSync(edited), mixedInput) !== 0) throw new Error('edited stream no longer decodes to the input')
writeFileSync(join(outDir, 'mixed-context-modes.br'), edited)
console.log(`mixed-context-modes.br: ${edited.length} bytes, from quality ${best.quality}, ${best.free.length} block types rewritten`)
