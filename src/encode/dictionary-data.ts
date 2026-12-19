// The shared brotli static dictionary, as the encoder sees it.
//
// Same bytes the decoder uses, so a bundle with both carries them once.
// Nothing under decode/ imports this

import { getDictionary } from '../decode/dictionary'

// Number of dictionary words of each length is 1 << SIZE_BITS_BY_LENGTH[len].
// Lengths 0-3 have no words: brotli dictionary words are 4..24 bytes
export const SIZE_BITS_BY_LENGTH = new Uint8Array([
  0, 0, 0, 0, 10, 10, 11, 11, 10, 10,
  10, 10, 10, 9, 9, 8, 7, 7, 8, 7,
  7, 6, 6, 5, 5,
])

export { MIN_DICTIONARY_WORD_LENGTH, MAX_DICTIONARY_WORD_LENGTH } from './static-dict-types'

export const OFFSETS_BY_LENGTH = new Uint32Array(32)
{
  let pos = 0
  for (let i = 0; i < SIZE_BITS_BY_LENGTH.length; ++i) {
    OFFSETS_BY_LENGTH[i] = pos
    const bits = SIZE_BITS_BY_LENGTH[i]
    if (bits !== 0) {
      pos += i << bits
    }
  }
  for (let i = SIZE_BITS_BY_LENGTH.length; i < 32; ++i) {
    OFFSETS_BY_LENGTH[i] = pos
  }
}

// Built on first use. Shared with the decoder: do not write to it
export function getDictionaryData(): Uint8Array {
  return getDictionary()
}

export function numWordsOfLength(length: number): number {
  return SIZE_BITS_BY_LENGTH[length] ? 1 << SIZE_BITS_BY_LENGTH[length] : 0
}
