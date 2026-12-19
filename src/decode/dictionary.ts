// The brotli static dictionary, as bytes

import { dictionaryText, dictionaryPatches, dictionarySize } from './dictionary-bin'

let dictionary: Uint8Array | null = null

// Only reached where TextEncoder is missing
function encodeUtf8(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 3)
  let at = 0
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i)
    if (c >= 0xD800 && c < 0xDC00 && i + 1 < text.length) {
      c = 0x10000 + ((c - 0xD800) << 10) + (text.charCodeAt(++i) - 0xDC00)
    }
    if (c < 0x80) {
      out[at++] = c
    } else if (c < 0x800) {
      out[at++] = 0xC0 | (c >> 6)
      out[at++] = 0x80 | (c & 63)
    } else if (c < 0x10000) {
      out[at++] = 0xE0 | (c >> 12)
      out[at++] = 0x80 | ((c >> 6) & 63)
      out[at++] = 0x80 | (c & 63)
    } else {
      out[at++] = 0xF0 | (c >> 18)
      out[at++] = 0x80 | ((c >> 12) & 63)
      out[at++] = 0x80 | ((c >> 6) & 63)
      out[at++] = 0x80 | (c & 63)
    }
  }
  return out.slice(0, at)
}

// Built on first use
export function getDictionary(): Uint8Array {
  if (dictionary === null) {
    const bytes = typeof TextEncoder === 'function'
      ? new TextEncoder().encode(dictionaryText)
      : encodeUtf8(dictionaryText)
    // Wrong length means the script was not read as UTF-8
    if (bytes.length !== dictionarySize) {
      throw new Error('Brotli dictionary is damaged: this script was not loaded as UTF-8')
    }
    for (let i = 0; i < dictionaryPatches.length; i += 2) {
      bytes[dictionaryPatches[i]] = dictionaryPatches[i + 1]
    }
    dictionary = bytes
  }
  return dictionary
}
