/* Copyright 2017 Google Inc. All Rights Reserved.
   Copyright 2026 Countertype LLC

   Distributed under MIT license.
   See file LICENSE for detail or copy at https://opensource.org/licenses/MIT
*/

import { getDictionary } from './dictionary';

interface BrotliDecodeOptions {
  customDictionary?: Uint8Array | Int8Array | null;
  outputSize?: number;
  maxOutputSize?: number;
}

// Huffman entry: length << 24 | value. A root entry longer than 8 bits holds
// the offset of its second-level table

const MAX_HUFFMAN_TABLE_SIZE: Int32Array = Int32Array.from([256, 402, 436, 468, 500, 534, 566, 598, 630, 662, 694, 726, 758, 790, 822, 854, 886, 920, 952, 984, 1016, 1048, 1080]);
const CODE_LENGTH_CODE_ORDER: Int32Array = Int32Array.from([1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
const DISTANCE_SHORT_CODE_INDEX_OFFSET: Int32Array = Int32Array.from([0, 3, 2, 1, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3]);
const DISTANCE_SHORT_CODE_VALUE_OFFSET: Int32Array = Int32Array.from([0, 0, 0, 0, -1, 1, -2, 2, -3, 3, -1, 1, -2, 2, -3, 3]);
const FIXED_TABLE: Int32Array = Int32Array.from([0x020000, 0x020004, 0x020003, 0x030002, 0x020000, 0x020004, 0x020003, 0x040001, 0x020000, 0x020004, 0x020003, 0x030002, 0x020000, 0x020004, 0x020003, 0x040005]);
const BLOCK_LENGTH_OFFSET: Int32Array = Int32Array.from([1, 5, 9, 13, 17, 25, 33, 41, 49, 65, 81, 97, 113, 145, 177, 209, 241, 305, 369, 497, 753, 1265, 2289, 4337, 8433, 16625]);
const BLOCK_LENGTH_N_BITS: Int32Array = Int32Array.from([2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24]);
const INSERT_LENGTH_N_BITS: Int16Array = Int16Array.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x02, 0x02, 0x03, 0x03, 0x04, 0x04, 0x05, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0C, 0x0E, 0x18]);
const COPY_LENGTH_N_BITS: Int16Array = Int16Array.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x02, 0x02, 0x03, 0x03, 0x04, 0x04, 0x05, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x18]);
// Per command code:
//   CMD_A = distance context << 16 | copy extra bits << 8 | insert extra bits
//   CMD_B = copy length base << 16 | insert length base
// A negative distance context means the command reuses the last distance
const CMD_A = new Int32Array(704);
const CMD_B = new Int32Array(704);
{
  unpackCommandLookupTable(CMD_A, CMD_B);
}
const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;
// Zero padding after the input, so reads just past the end stay in bounds
const INPUT_PAD_HALVES = 96;
// Furthest a valid stream can leave the reader past the input
const INPUT_OVERRUN_HALVES = 4;
// Scratch buffers, shared by every decode
const _scratchCount = new Int32Array(16);
const _scratchOffset = new Int32Array(16);
const _scratchSorted = new Int32Array(1080); // max from MAX_HUFFMAN_TABLE_SIZE
const _scratchHCLTable = new Int32Array(33); // readHuffmanCodeLengths
const _scratchCLCL = new Int32Array(18); // readComplexHuffmanCode codeLengthCodeLengths
const _scratchCodeLengths = new Int32Array(1080); // readSimpleHuffmanCode / readComplexHuffmanCode
const _scratchSymbols = new Int32Array(4); // readSimpleHuffmanCode
const _scratchMtf = new Int32Array(256); // inverseMoveToFrontTransform
const _scratchCtxMapTable = new Int32Array(1081); // decodeContextMap (max tableSize + 1)
const _scratchWord = new Uint8Array(64); // a transformed dictionary word
// Symbol to table value: itself, except for literals
const IDENTITY = new Int32Array(1080);
for (let i = 0; i < 1080; ++i) {
  IDENTITY[i] = i;
}
const EMPTY_I32 = new Int32Array(0);
const EMPTY_U8 = new Uint8Array(0);
const EMPTY_I8 = new Int8Array(0);
const EMPTY_I16 = new Int16Array(0);
const EMPTY_VIEW = new DataView(EMPTY_U8.buffer);

// Why decodeCommands returned. Negative values are error codes
const X_BUDGET = 0;
const X_DONE = 1;
const X_CMD_SWITCH = 2;
const X_LIT_SWITCH = 3;
const X_DIST_SWITCH = 4;
const X_LONG_EXTRA = 5;
const X_DICT = 6;
const X_COPY = 7;

function log2floor(i: number): number {
  let result: number = -1;
  let step = 16;
  let v: number = i;
  while (step > 0) {
    let next: number = v >> step;
    if (next !== 0) {
      result += step;
      v = next;
    }
    step = step >> 1;
  }
  return result + v;
}
function calculateDistanceAlphabetSize(npostfix: number, ndirect: number, maxndistbits: number): number {
  return 16 + ndirect + 2 * (maxndistbits << npostfix);
}
function calculateDistanceAlphabetLimit(s: State | null, maxDistance: number, npostfix: number, ndirect: number): number {
  if (maxDistance < ndirect + (2 << npostfix)) {
    return makeError(s, -23);
  }
  const offset: number = ((maxDistance - ndirect) >> npostfix) + 4;
  const ndistbits: number = log2floor(offset) - 1;
  const group: number = ((ndistbits - 1) << 1) | ((offset >> ndistbits) & 1);
  return ((group - 1) << npostfix) + (1 << npostfix) + ndirect + 16;
}
const MAX_DISTANCE_ALPHABET_LIMIT: number = calculateDistanceAlphabetLimit(null, 0x7FFFFFFC, 3, 120);
function unpackCommandLookupTable(cmdA: Int32Array, cmdB: Int32Array): void {
  const insertLengthOffsets = new Int32Array(24);
  const copyLengthOffsets = new Int32Array(24);
  copyLengthOffsets[0] = 2;
  for (let i = 0; i < 23; ++i) {
    insertLengthOffsets[i + 1] = insertLengthOffsets[i] + (1 << INSERT_LENGTH_N_BITS[i]);
    copyLengthOffsets[i + 1] = copyLengthOffsets[i] + (1 << COPY_LENGTH_N_BITS[i]);
  }
  for (let cmdCode = 0; cmdCode < 704; ++cmdCode) {
    let rangeIdx: number = cmdCode >> 6;
    let distanceContextOffset: number = -4;
    if (rangeIdx >= 2) {
      rangeIdx -= 2;
      distanceContextOffset = 0;
    }
    const insertCode: number = (((0x29850 >> (rangeIdx * 2)) & 0x3) << 3) | ((cmdCode >> 3) & 7);
    const copyCode: number = (((0x26244 >> (rangeIdx * 2)) & 0x3) << 3) | (cmdCode & 7);
    const copyLengthOffset: number = copyLengthOffsets[copyCode];
    const distanceContext: number = distanceContextOffset + Math.min(copyLengthOffset, 5) - 2;
    cmdA[cmdCode] = (distanceContext << 16) | (COPY_LENGTH_N_BITS[copyCode] << 8) | INSERT_LENGTH_N_BITS[insertCode];
    cmdB[cmdCode] = (copyLengthOffset << 16) | insertLengthOffsets[insertCode];
  }
}
function decodeWindowBits(s: State): number {
  const largeWindowEnabled: number = s.isLargeWindow;
  s.isLargeWindow = 0;
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  if (readFewBits(s, 1) === 0) {
    return 16;
  }
  let n: number = readFewBits(s, 3);
  if (n !== 0) {
    return 17 + n;
  }
  n = readFewBits(s, 3);
  if (n !== 0) {
    if (n === 1) {
      if (largeWindowEnabled === 0) {
        return -1;
      }
      s.isLargeWindow = 1;
      if (readFewBits(s, 1) === 1) {
        return -1;
      }
      n = readFewBits(s, 6);
      if (n < 10 || n > 30) {
        return -1;
      }
      return n;
    }
    return 8 + n;
  }
  return 17;
}
function attachDictionaryChunk(s: State, data: Uint8Array | Int8Array): void {
  if (s.cdNumChunks === 0) {
    s.cdChunks = new Array(16);
    s.cdChunkOffsets = new Int32Array(16);
    s.cdBlockBits = -1;
  }
  if (s.cdNumChunks === 15) {
    makeError(s, -27);
  }
  s.cdChunks[s.cdNumChunks] = data;
  s.cdNumChunks++;
  s.cdTotalSize += data.length;
  s.cdChunkOffsets[s.cdNumChunks] = s.cdTotalSize;
}
// Fails once the reader is too far past the input
function checkInput(s: State): void {
  if (s.halfOffset > s.halfLimit) {
    makeError(s, -16);
  }
}
function decodeVarLenUnsignedByte(s: State): number {
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  if (readFewBits(s, 1) !== 0) {
    const n: number = readFewBits(s, 3);
    if (n === 0) {
      return 1;
    }
    return readFewBits(s, n) + (1 << n);
  }
  return 0;
}
function decodeMetaBlockLength(s: State): void {
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  s.inputEnd = readFewBits(s, 1);
  s.metaBlockLength = 0;
  s.isUncompressed = 0;
  s.isMetadata = 0;
  if ((s.inputEnd !== 0) && readFewBits(s, 1) !== 0) {
    return;
  }
  const sizeNibbles: number = readFewBits(s, 2) + 4;
  if (sizeNibbles === 7) {
    s.isMetadata = 1;
    if (readFewBits(s, 1) !== 0) {
      makeError(s, -6);
    }
    const sizeBytes: number = readFewBits(s, 2);
    if (sizeBytes === 0) {
      return;
    }
    for (let i = 0; i < sizeBytes; ++i) {
      if (s.bitOffset >= 16) {
        s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
        s.bitOffset -= 16;
      }
      const bits: number = readFewBits(s, 8);
      if (bits === 0 && i + 1 === sizeBytes && sizeBytes > 1) {
        makeError(s, -8);
      }
      s.metaBlockLength += bits << (i * 8);
    }
  } else {
    for (let i = 0; i < sizeNibbles; ++i) {
      if (s.bitOffset >= 16) {
        s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
        s.bitOffset -= 16;
      }
      const bits: number = readFewBits(s, 4);
      if (bits === 0 && i + 1 === sizeNibbles && sizeNibbles > 4) {
        makeError(s, -8);
      }
      s.metaBlockLength += bits << (i * 4);
    }
  }
  s.metaBlockLength++;
  if (s.inputEnd === 0) {
    s.isUncompressed = readFewBits(s, 1);
  }
}
function readSymbol(tableGroup: Int32Array, tableIdx: number, s: State): number {
  let offset: number = tableGroup[tableIdx];
  const v: number = s.accumulator32 >>> s.bitOffset;
  offset += v & 0xFF;
  const e0: number = tableGroup[offset];
  const bits: number = e0 >>> 24;
  if (bits <= 8) {
    s.bitOffset += bits;
    return e0 & 0xFFFF;
  }
  offset += e0 & 0xFFFF;
  offset += (v & ((1 << bits) - 1)) >>> 8;
  const e1: number = tableGroup[offset];
  s.bitOffset += (e1 >>> 24) + 8;
  return e1 & 0xFFFF;
}
function readBlockLength(tableGroup: Int32Array, tableIdx: number, s: State): number {
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  const code: number = readSymbol(tableGroup, tableIdx, s);
  const n: number = BLOCK_LENGTH_N_BITS[code];
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  return BLOCK_LENGTH_OFFSET[code] + ((n <= 16) ? readFewBits(s, n) : readManyBits(s, n));
}
function moveToFront(v: Int32Array, index: number): void {
  const value: number = v[index];
  v.copyWithin(1, 0, index);
  v[0] = value;
}
function inverseMoveToFrontTransform(v: Uint8Array, vLen: number): void {
  const mtf: Int32Array = _scratchMtf;
  for (let i = 0; i < 256; ++i) {
    mtf[i] = i;
  }
  for (let i = 0; i < vLen; ++i) {
    const index: number = v[i];
    v[i] = mtf[index];
    if (index !== 0) {
      moveToFront(mtf, index);
    }
  }
}
// Reads one tree's code lengths and tallies them in _scratchCount. Returns
// one past the last symbol read
function readHuffmanCodeLengths(codeLengthCodeLengths: Int32Array, numSymbols: number, codeLengths: Int32Array, s: State): number {
  let symbol = 0;
  let prevCodeLen = 8;
  let repeat = 0;
  let repeatCodeLen = 0;
  let space = 32768;
  const table: Int32Array = _scratchHCLTable;
  const tableIdx = 32;
  countCodeLengths(codeLengthCodeLengths, 18);
  buildHuffmanTable(table, tableIdx, 5, codeLengthCodeLengths, 18, IDENTITY, 0);
  const count: Int32Array = _scratchCount;
  count.fill(0);
  // Hot: bit-reader state held in locals
  let _bo: number = s.bitOffset;
  let _ac: number = s.accumulator32;
  let _ho: number = s.halfOffset;
  const _sb: Int16Array = s.shortBuffer;
  // At most two halfwords per pass, so reads stay inside the padding
  const hoStop: number = s.halfLimit;
  while (symbol < numSymbols && space > 0 && _ho <= hoStop) {
    if (_bo >= 16) {
      _ac = (_sb[_ho++] << 16) | (_ac >>> 16);
      _bo -= 16;
    }
    const p: number = (_ac >>> _bo) & 31;
    const entry: number = table[p];
    _bo += entry >>> 24;
    const codeLen: number = entry & 0xFFFF;
    if (codeLen < 16) {
      repeat = 0;
      codeLengths[symbol++] = codeLen;
      count[codeLen]++;
      if (codeLen !== 0) {
        prevCodeLen = codeLen;
        space -= 32768 >> codeLen;
      }
    } else {
      const extraBits: number = codeLen - 14;
      let newLen = 0;
      if (codeLen === 16) {
        newLen = prevCodeLen;
      }
      if (repeatCodeLen !== newLen) {
        repeat = 0;
        repeatCodeLen = newLen;
      }
      const oldRepeat: number = repeat;
      if (repeat > 0) {
        repeat -= 2;
        repeat = repeat << extraBits;
      }
      if (_bo >= 16) {
        _ac = (_sb[_ho++] << 16) | (_ac >>> 16);
        _bo -= 16;
      }
      repeat += ((_ac >>> _bo) & ((1 << extraBits) - 1)) + 3;
      _bo += extraBits;
      const repeatDelta: number = repeat - oldRepeat;
      if (symbol + repeatDelta > numSymbols) {
        makeError(s, -2);
      }
      const repeatEnd: number = symbol + repeatDelta;
      while (symbol < repeatEnd) {
        codeLengths[symbol++] = repeatCodeLen;
      }
      count[repeatCodeLen] += repeatDelta;
      if (repeatCodeLen !== 0) {
        space -= repeatDelta << (15 - repeatCodeLen);
      }
    }
  }
  s.bitOffset = _bo;
  s.accumulator32 = _ac;
  s.halfOffset = _ho;
  checkInput(s);
  if (space !== 0) {
    makeError(s, -18);
  }
  return symbol;
}
function checkDupes(s: State, symbols: Int32Array, length: number): void {
  for (let i = 0; i < length - 1; ++i) {
    for (let j: number = i + 1; j < length; ++j) {
      if (symbols[i] === symbols[j]) {
        makeError(s, -7);
      }
    }
  }
}
function readSimpleHuffmanCode(alphabetSizeMax: number, alphabetSizeLimit: number, tableGroup: Int32Array, tableIdx: number, s: State, symMap: Int32Array, mapOff: number): number {
  const codeLengths: Int32Array = _scratchCodeLengths;
  codeLengths.fill(0, 0, alphabetSizeLimit);
  const symbols: Int32Array = _scratchSymbols;
  const maxBits: number = 1 + log2floor(alphabetSizeMax - 1);
  const numSymbols: number = readFewBits(s, 2) + 1;
  for (let i = 0; i < numSymbols; ++i) {
    if (s.bitOffset >= 16) {
      s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
      s.bitOffset -= 16;
    }
    const symbol: number = readFewBits(s, maxBits);
    if (symbol >= alphabetSizeLimit) {
      makeError(s, -15);
    }
    symbols[i] = symbol;
  }
  checkDupes(s, symbols, numSymbols);
  let histogramId: number = numSymbols;
  if (numSymbols === 4) {
    histogramId += readFewBits(s, 1);
  }
  switch(histogramId) {
    case 1:
      codeLengths[symbols[0]] = 1;
      break;
    case 2:
      codeLengths[symbols[0]] = 1;
      codeLengths[symbols[1]] = 1;
      break;
    case 3:
      codeLengths[symbols[0]] = 1;
      codeLengths[symbols[1]] = 2;
      codeLengths[symbols[2]] = 2;
      break;
    case 4:
      codeLengths[symbols[0]] = 2;
      codeLengths[symbols[1]] = 2;
      codeLengths[symbols[2]] = 2;
      codeLengths[symbols[3]] = 2;
      break;
    case 5:
      codeLengths[symbols[0]] = 1;
      codeLengths[symbols[1]] = 2;
      codeLengths[symbols[2]] = 3;
      codeLengths[symbols[3]] = 3;
      break;
    default:
      break;
  }
  countCodeLengths(codeLengths, alphabetSizeLimit);
  return buildHuffmanTable(tableGroup, tableIdx, 8, codeLengths, alphabetSizeLimit, symMap, mapOff);
}
function readComplexHuffmanCode(alphabetSizeLimit: number, skip: number, tableGroup: Int32Array, tableIdx: number, s: State, symMap: Int32Array, mapOff: number): number {
  // readHuffmanCodeLengths writes every index in [0, alphabetSizeLimit), so
  // there is nothing to pre-fill
  const codeLengths: Int32Array = _scratchCodeLengths;
  const codeLengthCodeLengths: Int32Array = _scratchCLCL;
  codeLengthCodeLengths.fill(0);
  let space = 32;
  let numCodes = 0;
  for (let i: number = skip; i < 18; ++i) {
    const codeLenIdx: number = CODE_LENGTH_CODE_ORDER[i];
    if (s.bitOffset >= 16) {
      s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
      s.bitOffset -= 16;
    }
    const p: number = (s.accumulator32 >>> s.bitOffset) & 15;
    s.bitOffset += FIXED_TABLE[p] >> 16;
    const v: number = FIXED_TABLE[p] & 0xFFFF;
    codeLengthCodeLengths[codeLenIdx] = v;
    if (v !== 0) {
      space -= 32 >> v;
      numCodes++;
      if (space <= 0) {
        break;
      }
    }
  }
  if (space !== 0 && numCodes !== 1) {
    makeError(s, -4);
  }
  const used: number = readHuffmanCodeLengths(codeLengthCodeLengths, alphabetSizeLimit, codeLengths, s);
  return buildHuffmanTable(tableGroup, tableIdx, 8, codeLengths, used, symMap, mapOff);
}
function readHuffmanCode(alphabetSizeMax: number, alphabetSizeLimit: number, tableGroup: Int32Array, tableIdx: number, s: State, symMap: Int32Array, mapOff: number): number {
  checkInput(s);
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  const simpleCodeOrSkip: number = readFewBits(s, 2);
  if (simpleCodeOrSkip === 1) {
    return readSimpleHuffmanCode(alphabetSizeMax, alphabetSizeLimit, tableGroup, tableIdx, s, symMap, mapOff);
  }
  return readComplexHuffmanCode(alphabetSizeLimit, simpleCodeOrSkip, tableGroup, tableIdx, s, symMap, mapOff);
}
function decodeContextMap(contextMapSize: number, contextMap: Uint8Array, s: State): number {
  checkInput(s);
  const numTrees: number = decodeVarLenUnsignedByte(s) + 1;
  if (numTrees === 1) {
    contextMap.fill(0, 0, contextMapSize);
    return numTrees;
  }
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  const useRleForZeros: number = readFewBits(s, 1);
  let maxRunLengthPrefix = 0;
  if (useRleForZeros !== 0) {
    maxRunLengthPrefix = readFewBits(s, 4) + 1;
  }
  const alphabetSize: number = numTrees + maxRunLengthPrefix;
  const tableSize: number = MAX_HUFFMAN_TABLE_SIZE[(alphabetSize + 31) >> 5];
  const table: Int32Array = _scratchCtxMapTable;
  const tableIdx: number = tableSize;
  // This slot holds the table's offset. The scratch array is shared, and a
  // larger table from an earlier map leaves an entry here
  table[tableIdx] = 0;
  readHuffmanCode(alphabetSize, alphabetSize, table, tableIdx, s, IDENTITY, 0);
  let i = 0;
  while (i < contextMapSize) {
    checkInput(s);
    if (s.bitOffset >= 16) {
      s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
      s.bitOffset -= 16;
    }
    const code: number = readSymbol(table, tableIdx, s);
    if (code === 0) {
      contextMap[i] = 0;
      i++;
    } else if (code <= maxRunLengthPrefix) {
      if (s.bitOffset >= 16) {
        s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
        s.bitOffset -= 16;
      }
      let reps: number = (1 << code) + readFewBits(s, code);
      if (i + reps > contextMapSize) {
        makeError(s, -3);
      }
      contextMap.fill(0, i, i + reps);
      i += reps;
    } else {
      contextMap[i] = code - maxRunLengthPrefix;
      i++;
    }
  }
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  if (readFewBits(s, 1) === 1) {
    inverseMoveToFrontTransform(contextMap, contextMapSize);
  }
  return numTrees;
}
function decodeBlockTypeAndLength(s: State, treeType: number, numBlockTypes: number): number {
  const ringBuffers: Int32Array = s.rings;
  const offset: number = 4 + treeType * 2;
  checkInput(s);
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  let blockType: number = readSymbol(s.blockTrees, 2 * treeType, s);
  const result: number = readBlockLength(s.blockTrees, 2 * treeType + 1, s);
  if (blockType === 1) {
    blockType = ringBuffers[offset + 1] + 1;
  } else if (blockType === 0) {
    blockType = ringBuffers[offset];
  } else {
    blockType -= 2;
  }
  if (blockType >= numBlockTypes) {
    blockType -= numBlockTypes;
  }
  ringBuffers[offset] = ringBuffers[offset + 1];
  ringBuffers[offset + 1] = blockType;
  return result;
}
function decodeLiteralBlockSwitch(s: State): void {
  s.literalBlockLength = decodeBlockTypeAndLength(s, 0, s.numLiteralBlockTypes);
  const literalBlockType: number = s.rings[5];
  s.ctbOff = literalBlockType << 6;
  s.pkOff = s.contextModes[literalBlockType] << 8;
  s.literalPlain = s.plainTypes[literalBlockType];
}
function decodeCommandBlockSwitch(s: State): void {
  s.commandBlockLength = decodeBlockTypeAndLength(s, 1, s.numCommandBlockTypes);
  s.commandTreeIdx = s.rings[7];
}
function decodeDistanceBlockSwitch(s: State): void {
  s.distanceBlockLength = decodeBlockTypeAndLength(s, 2, s.numDistanceBlockTypes);
  s.distContextMapSlice = s.rings[9] << 2;
}
// Grows the output to hold `need` bytes: exactly that for the last metablock
function ensureCapacity(s: State, need: number): void {
  const out: Uint8Array = s.out;
  if (need <= out.length) {
    return;
  }
  if (s.maxOutputSize >= 0 && need > s.maxOutputSize) {
    throw new Error(`Decompressed size ${need} exceeds limit ${s.maxOutputSize}`);
  }
  let newSize: number = need;
  if (s.inputEnd === 0) {
    newSize = Math.max(need, out.length * 2, 1024);
  }
  const grown = new Uint8Array(newSize);
  if (s.pos !== 0) {
    grown.set(out.subarray(0, s.pos), 0);
  }
  s.out = grown;
  s.outView = new DataView(grown.buffer);
}
function readNextMetablockHeader(s: State): void {
  if (s.inputEnd !== 0) {
    s.runningState = 10;
    return;
  }
  s.literalTreeGroup = EMPTY_I32;
  s.commandTreeGroup = EMPTY_I32;
  s.distanceTreeGroup = EMPTY_I32;
  checkInput(s);
  decodeMetaBlockLength(s);
  if ((s.metaBlockLength === 0) && (s.isMetadata === 0)) {
    return;
  }
  if ((s.isUncompressed !== 0) || (s.isMetadata !== 0)) {
    jumpToByteBoundary(s);
    if (s.isMetadata === 0) {
      s.runningState = 6;
    } else {
      s.runningState = 5;
    }
  } else {
    s.runningState = 3;
  }
  if (s.isMetadata !== 0) {
    return;
  }
  ensureCapacity(s, s.pos + s.metaBlockLength);
}
function readMetablockPartition(s: State, treeType: number, numBlockTypes: number): number {
  let offset: number = s.blockTrees[2 * treeType];
  if (numBlockTypes <= 1) {
    s.blockTrees[2 * treeType + 1] = offset;
    s.blockTrees[2 * treeType + 2] = offset;
    return 1 << 28;
  }
  const blockTypeAlphabetSize: number = numBlockTypes + 2;
  offset += readHuffmanCode(blockTypeAlphabetSize, blockTypeAlphabetSize, s.blockTrees, 2 * treeType, s, IDENTITY, 0);
  s.blockTrees[2 * treeType + 1] = offset;
  const blockLengthAlphabetSize = 26;
  offset += readHuffmanCode(blockLengthAlphabetSize, blockLengthAlphabetSize, s.blockTrees, 2 * treeType + 1, s, IDENTITY, 0);
  s.blockTrees[2 * treeType + 2] = offset;
  return readBlockLength(s.blockTrees, 2 * treeType + 1, s);
}
function calculateDistanceLut(s: State, alphabetSizeLimit: number): void {
  const distExtraBits: Int8Array = s.distExtraBits;
  const distOffset: Int32Array = s.distOffset;
  const npostfix: number = s.distancePostfixBits;
  const ndirect: number = s.numDirectDistanceCodes;
  const postfix: number = 1 << npostfix;
  let bits = 1;
  let half = 0;
  let i = 16;
  for (let j = 0; j < ndirect; ++j) {
    distExtraBits[i] = 0;
    distOffset[i] = j + 1;
    ++i;
  }
  while (i < alphabetSizeLimit) {
    const base: number = ndirect + ((((2 + half) << bits) - 4) << npostfix) + 1;
    for (let j = 0; j < postfix; ++j) {
      distExtraBits[i] = bits;
      distOffset[i] = base + j;
      ++i;
    }
    bits = bits + half;
    half = half ^ 1;
  }
}
// Fills s.ctb: (literal block type, context) to tree root. If block types
// differ in context mode, the trees are copied once per mode
function buildLiteralContexts(s: State, numLiteralTrees: number, groupUsed: number, uniformMode: boolean): void {
  const numTypes: number = s.numLiteralBlockTypes;
  const cm: Uint8Array = s.contextMap;
  const modes: Int8Array = s.contextModes;
  const ctb = new Int32Array(numTypes << 6);
  let group: Int32Array = s.literalTreeGroup;
  if (uniformMode) {
    for (let i = 0; i < ctb.length; ++i) {
      ctb[i] = group[cm[i]];
    }
  } else {
    const slotOfMode: number[] = [-1, -1, -1, -1];
    let numSlots = 0;
    for (let b = 0; b < numTypes; ++b) {
      if (slotOfMode[modes[b]] < 0) {
        slotOfMode[modes[b]] = numSlots++;
      }
    }
    const plain: Int32Array = group;
    group = new Int32Array(groupUsed * numSlots);
    for (let mode = 0; mode < 4; ++mode) {
      const slot: number = slotOfMode[mode];
      if (slot < 0) {
        continue;
      }
      const at: number = slot * groupUsed;
      group.set(plain.subarray(0, groupUsed), at);
      for (let t = 0; t < numLiteralTrees; ++t) {
        const start: number = plain[t];
        const end: number = t + 1 < numLiteralTrees ? plain[t + 1] : groupUsed;
        for (let i: number = start; i < end; ++i) {
          const e: number = plain[i];
          // Root entries with a length over 8 are pointers, not symbols
          if (i - start < 256 && (e >>> 24) > 8) {
            continue;
          }
          group[at + i] = (e & 0x7F000000) | PK[(mode << 8) | (e & 0xFF)];
        }
      }
    }
    for (let b = 0; b < numTypes; ++b) {
      const at: number = slotOfMode[modes[b]] * groupUsed;
      for (let ctx = 0; ctx < 64; ++ctx) {
        ctb[(b << 6) | ctx] = at + plain[cm[(b << 6) | ctx]];
      }
    }
    s.literalTreeGroup = group;
  }
  s.ctb = ctb;
  // A block type whose contexts all select one tree needs no context at all
  const plainTypes = new Uint8Array(numTypes);
  for (let b = 0; b < numTypes; ++b) {
    const first: number = ctb[b << 6];
    let plain = 1;
    for (let ctx = 1; ctx < 64; ++ctx) {
      if (ctb[(b << 6) | ctx] !== first) {
        plain = 0;
        break;
      }
    }
    plainTypes[b] = plain;
  }
  s.plainTypes = plainTypes;
}
function readMetablockHuffmanCodesAndContextMaps(s: State): void {
  s.numLiteralBlockTypes = decodeVarLenUnsignedByte(s) + 1;
  s.literalBlockLength = readMetablockPartition(s, 0, s.numLiteralBlockTypes);
  s.numCommandBlockTypes = decodeVarLenUnsignedByte(s) + 1;
  s.commandBlockLength = readMetablockPartition(s, 1, s.numCommandBlockTypes);
  s.numDistanceBlockTypes = decodeVarLenUnsignedByte(s) + 1;
  s.distanceBlockLength = readMetablockPartition(s, 2, s.numDistanceBlockTypes);
  checkInput(s);
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  s.distancePostfixBits = readFewBits(s, 2);
  s.numDirectDistanceCodes = readFewBits(s, 4) << s.distancePostfixBits;
  const numLiteralBlockTypes: number = s.numLiteralBlockTypes;
  const contextModes = new Int8Array(numLiteralBlockTypes);
  s.contextModes = contextModes;
  let uniformMode = true;
  for (let i = 0; i < numLiteralBlockTypes; ++i) {
    if ((i & 15) === 0) {
      checkInput(s);
    }
    if (s.bitOffset >= 16) {
      s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
      s.bitOffset -= 16;
    }
    contextModes[i] = readFewBits(s, 2);
    if (contextModes[i] !== contextModes[0]) {
      uniformMode = false;
    }
  }
  const contextMapLength: number = numLiteralBlockTypes << 6;
  s.contextMap = new Uint8Array(contextMapLength);
  const numLiteralTrees: number = decodeContextMap(contextMapLength, s.contextMap, s);
  const distContextMap = new Uint8Array(s.numDistanceBlockTypes << 2);
  const numDistTrees: number = decodeContextMap(s.numDistanceBlockTypes << 2, distContextMap, s);
  s.literalTreeGroup = new Int32Array(huffmanTreeGroupAllocSize(256, numLiteralTrees));
  // One context mode: trees are built with context bits in place. Otherwise
  // built plain and expanded per mode
  const literalUsed: number = decodeHuffmanTreeGroup(256, 256, numLiteralTrees, s, s.literalTreeGroup,
      uniformMode ? PK : IDENTITY, uniformMode ? contextModes[0] << 8 : 0);
  s.commandTreeGroup = new Int32Array(huffmanTreeGroupAllocSize(704, s.numCommandBlockTypes));
  decodeHuffmanTreeGroup(704, 704, s.numCommandBlockTypes, s, s.commandTreeGroup, IDENTITY, 0);
  let distanceAlphabetSizeMax: number = calculateDistanceAlphabetSize(s.distancePostfixBits, s.numDirectDistanceCodes, 24);
  let distanceAlphabetSizeLimit: number = distanceAlphabetSizeMax;
  if (s.isLargeWindow === 1) {
    distanceAlphabetSizeMax = calculateDistanceAlphabetSize(s.distancePostfixBits, s.numDirectDistanceCodes, 62);
    distanceAlphabetSizeLimit = calculateDistanceAlphabetLimit(s, 0x7FFFFFFC, s.distancePostfixBits, s.numDirectDistanceCodes);
  }
  const distanceTreeGroup = new Int32Array(huffmanTreeGroupAllocSize(distanceAlphabetSizeLimit, numDistTrees));
  s.distanceTreeGroup = distanceTreeGroup;
  decodeHuffmanTreeGroup(distanceAlphabetSizeMax, distanceAlphabetSizeLimit, numDistTrees, s, distanceTreeGroup, IDENTITY, 0);
  // Maps (distance block type, distance context) to the root of its table
  const dctb = new Int32Array(distContextMap.length);
  for (let i = 0; i < dctb.length; ++i) {
    dctb[i] = distanceTreeGroup[distContextMap[i]];
  }
  s.dctb = dctb;
  calculateDistanceLut(s, distanceAlphabetSizeLimit);
  buildLiteralContexts(s, numLiteralTrees, literalUsed, uniformMode);
  s.ctbOff = 0;
  s.pkOff = contextModes[0] << 8;
  s.literalPlain = s.plainTypes[0];
  s.distContextMapSlice = 0;
  s.commandTreeIdx = 0;
  s.rings[4] = 1;
  s.rings[5] = 0;
  s.rings[6] = 1;
  s.rings[7] = 0;
  s.rings[8] = 1;
  s.rings[9] = 0;
}
// Input position of the next unread byte, valid on a byte boundary
function inputBytePosition(s: State): number {
  return (s.halfOffset << 1) - ((32 - s.bitOffset) >> 3);
}
// Restarts the bit reader at a byte position
function seekInput(s: State, bytePos: number): void {
  const sb: Int16Array = s.shortBuffer;
  if ((bytePos & 1) !== 0) {
    const ho: number = (bytePos + 1) >> 1;
    s.accumulator32 = (sb[ho] << 16) | (s.bytes[bytePos] << 8);
    s.halfOffset = ho + 1;
    s.bitOffset = 8;
  } else {
    const ho: number = bytePos >> 1;
    s.accumulator32 = (sb[ho + 1] << 16) | (sb[ho] & 0xFFFF);
    s.halfOffset = ho + 2;
    s.bitOffset = 0;
  }
}
function copyUncompressedData(s: State): void {
  if ((s.bitOffset & 7) !== 0) {
    makeError(s, -30);
  }
  const length: number = s.metaBlockLength;
  const from: number = inputBytePosition(s);
  if (from + length > s.tailBytes) {
    makeError(s, -16);
  }
  s.out.set(s.bytes.subarray(from, from + length), s.pos);
  s.pos += length;
  s.metaBlockLength = 0;
  seekInput(s, from + length);
  s.runningState = 2;
}
function skipMetadata(s: State): void {
  const from: number = inputBytePosition(s);
  if (from + s.metaBlockLength > s.tailBytes) {
    makeError(s, -16);
  }
  seekInput(s, from + s.metaBlockLength);
  s.metaBlockLength = 0;
  s.runningState = 2;
}
function huffmanTreeGroupAllocSize(alphabetSizeLimit: number, n: number): number {
  const maxTableSize: number = MAX_HUFFMAN_TABLE_SIZE[(alphabetSizeLimit + 31) >> 5];
  return n + n * maxTableSize;
}
// Returns how much of the group the trees take up
function decodeHuffmanTreeGroup(alphabetSizeMax: number, alphabetSizeLimit: number, n: number, s: State, group: Int32Array, symMap: Int32Array, mapOff: number): number {
  let next: number = n;
  for (let i = 0; i < n; ++i) {
    group[i] = next;
    next += readHuffmanCode(alphabetSizeMax, alphabetSizeLimit, group, i, s, symMap, mapOff);
  }
  return next;
}
// Distance past the start of the output: static or custom dictionary
function doUseDictionary(s: State): void {
  if (s.distance > 0x7FFFFFFC) {
    makeError(s, -9);
  }
  const maxBackward: number = s.maxBackwardDistance;
  const maxDistance: number = s.pos < maxBackward ? s.pos : maxBackward;
  const address: number = s.distance - maxDistance - 1 - s.cdTotalSize;
  if (address < 0) {
    copyFromCompoundDictionary(s, -address - 1, s.copyLength);
    return;
  }
  ensureDictionary();
  const wordLength: number = s.copyLength;
  if (wordLength > 31) {
    makeError(s, -9);
  }
  const shift: number = sizeBits[wordLength];
  if (shift === 0) {
    makeError(s, -9);
  }
  let offset: number = offsets[wordLength];
  const mask: number = (1 << shift) - 1;
  const wordIdx: number = address & mask;
  const transformIdx: number = address >> shift;
  offset += wordIdx * wordLength;
  const transforms: Transforms = RFC_TRANSFORMS;
  if (transformIdx >= transforms.numTransforms) {
    makeError(s, -9);
  }
  const out: Uint8Array = s.out;
  let len: number;
  if (s.pos + _scratchWord.length <= out.length) {
    len = transformDictionaryWord(out, s.pos, data, offset, wordLength, transforms, transformIdx);
    if (len > s.metaBlockLength) {
      makeError(s, -10);
    }
  } else {
    // Too close to the end of the output to transform in place
    len = transformDictionaryWord(_scratchWord, 0, data, offset, wordLength, transforms, transformIdx);
    if (len > s.metaBlockLength) {
      makeError(s, -10);
    }
    out.set(_scratchWord.subarray(0, len), s.pos);
  }
  s.pos += len;
  s.metaBlockLength -= len;
}
function initializeCompoundDictionary(s: State): void {
  s.cdBlockMap = new Int8Array(256);
  let blockBits = 8;
  while (((s.cdTotalSize - 1) >> blockBits) !== 0) {
    blockBits++;
  }
  blockBits -= 8;
  s.cdBlockBits = blockBits;
  let cursor = 0;
  let index = 0;
  while (cursor < s.cdTotalSize) {
    while (s.cdChunkOffsets[index + 1] < cursor) {
      index++;
    }
    s.cdBlockMap[cursor >> blockBits] = index;
    cursor += 1 << blockBits;
  }
}
function copyFromCompoundDictionary(s: State, address: number, length: number): void {
  if (s.cdBlockBits === -1) {
    initializeCompoundDictionary(s);
  }
  let index: number = s.cdBlockMap[address >> s.cdBlockBits];
  while (address >= s.cdChunkOffsets[index + 1]) {
    index++;
  }
  // The copy must end inside the dictionary. Upstream Java/JS have this
  // comparison reversed; this matches the C decoder
  if (address + length > s.cdTotalSize) {
    makeError(s, -9);
  }
  if (length > s.metaBlockLength) {
    makeError(s, -10);
  }
  // Not when the last distance was reused. Upstream Java/JS always update
  if (s.distanceSymbol > 0) {
    s.distRbIdx = (s.distRbIdx + 1) & 0x3;
    s.rings[s.distRbIdx] = s.distance;
  }
  s.metaBlockLength -= length;
  let offset: number = address - s.cdChunkOffsets[index];
  let pos: number = s.pos;
  let left: number = length;
  while (left > 0) {
    const chunk: Uint8Array | Int8Array = s.cdChunks[index];
    let n: number = chunk.length - offset;
    if (n > left) {
      n = left;
    }
    s.out.set(chunk.subarray(offset, offset + n), pos);
    pos += n;
    left -= n;
    index++;
    offset = 0;
  }
  s.pos = pos;
}
// Copies decodeCommands hands back: long, tightly overlapping, or too near
// the end of the output for wide writes
function copySlow(s: State): void {
  const out: Uint8Array = s.out;
  const distance: number = s.distance;
  const length: number = s.copyLength;
  const dst: number = s.pos;
  const src: number = dst - distance;
  if (distance >= length) {
    out.copyWithin(dst, src, src + length);
  } else if (distance === 1) {
    out.fill(out[src], dst, dst + length);
  } else {
    // Period `distance`: lay it down once, then double
    out.copyWithin(dst, src, dst);
    let written: number = distance;
    while (written < length) {
      const chunk: number = Math.min(written, length - written);
      out.copyWithin(dst + written, dst, dst + chunk);
      written += chunk;
    }
  }
  s.pos = dst + length;
  s.metaBlockLength -= length;
}
// Insert and copy extra bits that do not fit one 16-bit window
function readLongExtras(s: State): void {
  const cmdCode: number = s.copyLength;
  const a: number = CMD_A[cmdCode];
  const b: number = CMD_B[cmdCode];
  const insertBits: number = a & 0xFF;
  const copyBits: number = (a >> 8) & 0xFF;
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  s.insertLength = (b & 0xFFFF) + ((insertBits <= 16) ? readFewBits(s, insertBits) : readManyBits(s, insertBits));
  if (s.bitOffset >= 16) {
    s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
    s.bitOffset -= 16;
  }
  s.copyLength = (b >>> 16) + ((copyBits <= 16) ? readFewBits(s, copyBits) : readManyBits(s, copyBits));
  s.distanceCode = a >> 16;
  s.j = 0;
  if (s.insertLength > s.metaBlockLength) {
    makeError(s, -10);
  }
  s.phase = 1;
}
// Returning this often lets optimized code take over mid-decode
const COMMANDS_PER_CALL = 256;

// The command loop: command, literals, distance, copy.
//
// Rare cases leave through an exit code and are handled by the caller. That
// keeps this function small, and a branch first taken after optimization
// deopts it unless the branch only sets locals and breaks
function decodeCommands(s: State): number {
  let _bo: number = s.bitOffset;
  let _ac: number = s.accumulator32;
  let _ho: number = s.halfOffset;
  const _sb: Int16Array = s.shortBuffer;
  const _hoMax: number = s.halfLimit;
  const out: Uint8Array = s.out;
  const _dv: DataView = s.outView;
  // Wide copies write up to 68 bytes from their start
  const _wideEnd: number = out.length - 68;
  let _pos: number = s.pos;
  let _mbl: number = s.metaBlockLength;
  let _phase: number = s.phase;
  const _ctg: Int32Array = s.commandTreeGroup;
  const _dtg: Int32Array = s.distanceTreeGroup;
  const _ltg: Int32Array = s.literalTreeGroup;
  const _ctb: Int32Array = s.ctb;
  const _dctb: Int32Array = s.dctb;
  const _dExtra: Int8Array = s.distExtraBits;
  const _dOffset: Int32Array = s.distOffset;
  const _rings: Int32Array = s.rings;
  const _pk: Int32Array = PK;
  const _dpb: number = s.distancePostfixBits;
  const _maxBack: number = s.maxBackwardDistance;
  // These change only at a block switch, which happens outside
  const _cti: number = s.commandTreeIdx;
  const _dcms: number = s.distContextMapSlice;
  const _ctbOff: number = s.ctbOff;
  const _pkOff: number = s.pkOff;
  const _plain: number = s.literalPlain;
  let _cbl: number = s.commandBlockLength;
  let _lbl: number = s.literalBlockLength;
  let _dbl: number = s.distanceBlockLength;
  let _drbi: number = s.distRbIdx;
  let _il: number = s.insertLength;
  let _cpl: number = s.copyLength;
  let _dcode: number = s.distanceCode;
  let _dist: number = s.distance;
  let _j: number = s.j;
  // Set only on the way out to a dictionary reference
  let _dsym = 0;
  let _exit: number = X_BUDGET;
  let _budget = COMMANDS_PER_CALL;
  while (true) {
    // === Phase 0: command ===
    if (_phase === 0) {
      if (_mbl <= 0) {
        _exit = X_DONE;
        break;
      }
      if (--_budget < 0) {
        break;
      }
      if (_ho > _hoMax) {
        _exit = -16;
        break;
      }
      if (_cbl === 0) {
        _exit = X_CMD_SWITCH;
        break;
      }
      _cbl--;
      if (_bo >= 16) { _ac = (_sb[_ho++] << 16) | (_ac >>> 16); _bo -= 16; }
      let cmdCode: number;
      {
        const _v: number = _ac >>> _bo;
        const _off: number = _ctg[_cti] + (_v & 0xFF);
        const _e0: number = _ctg[_off];
        const _bits: number = _e0 >>> 24;
        if (_bits <= 8) {
          _bo += _bits;
          cmdCode = _e0 & 0xFFFF;
        } else {
          const _e1: number = _ctg[_off + (_e0 & 0xFFFF) + ((_v & ((1 << _bits) - 1)) >>> 8)];
          _bo += (_e1 >>> 24) + 8;
          cmdCode = _e1 & 0xFFFF;
        }
      }
      const a: number = CMD_A[cmdCode];
      const b: number = CMD_B[cmdCode];
      const insertBits: number = a & 0xFF;
      const copyBits: number = (a >> 8) & 0xFF;
      if (insertBits + copyBits > 16) {
        _cpl = cmdCode;
        _exit = X_LONG_EXTRA;
        break;
      }
      // Both extras come out of one 16-bit window
      if (_bo >= 16) { _ac = (_sb[_ho++] << 16) | (_ac >>> 16); _bo -= 16; }
      const extra: number = _ac >>> _bo;
      _il = (b & 0xFFFF) + (extra & ((1 << insertBits) - 1));
      _cpl = (b >>> 16) + ((extra >>> insertBits) & ((1 << copyBits) - 1));
      _bo += insertBits + copyBits;
      _dcode = a >> 16;
      _j = 0;
      if (_il > _mbl) {
        _exit = -10;
        break;
      }
      _phase = 1;
    }
    // === Phase 1: literals ===
    if (_phase === 1) {
      if (_j < _il) {
        if (_lbl === 0) {
          _exit = X_LIT_SWITCH;
          break;
        }
        // At most one halfword per literal, so capping the run by the input
        // left needs no bounds check inside
        let n: number = _il - _j;
        if (_lbl < n) n = _lbl;
        const inputLeft: number = _hoMax + 1 - _ho;
        if (inputLeft < n) n = inputLeft;
        if (n <= 0) {
          _exit = -16;
          break;
        }
        // Context from the two previous bytes, zero before the start of the
        // output. Masks, not a branch: one taken once per stream would deopt
        const m1: number = ~((_pos - 1) >> 31);
        const m2: number = ~((_pos - 2) >> 31);
        const x1: number = _pk[_pkOff + (out[(_pos - 1) & m1] & m1)];
        const x2: number = _pk[_pkOff + (out[(_pos - 2) & m2] & m2)];
        // Outer loop picks the tree from the context, inner loop decodes.
        // With context modelling the inner loop runs once per turn; without
        // it the inner loop takes the whole run and skips the lookup. One
        // body for both, so neither kind of stream finds unvisited code
        let e: number = x1;
        let c2: number = x2 >>> 16;
        const end: number = _pos + n;
        do {
          const base: number = _ctb[_ctbOff + (((e >>> 8) & 0xFF) | c2)];
          c2 = (e >>> 16) & 0xFF;
          do {
            if (_bo >= 16) {
              _ac = (_sb[_ho++] << 16) | (_ac >>> 16);
              _bo -= 16;
            }
            const v: number = _ac >>> _bo;
            const idx: number = base + (v & 0xFF);
            e = _ltg[idx];
            const len: number = e >>> 24;
            if (len <= 8) {
              _bo += len;
            } else {
              e = _ltg[idx + (e & 0xFFFF) + ((v & ((1 << len) - 1)) >>> 8)];
              _bo += (e >>> 24) + 8;
            }
            out[_pos++] = e;
          } while (_pos < end && _plain !== 0);
        } while (_pos < end);
        _j += n;
        _lbl -= n;
        if (_j < _il) {
          continue;
        }
      }
      _mbl -= _il;
      if (_mbl <= 0) {
        _phase = 0;
        _exit = X_DONE;
        break;
      }
      _phase = 2;
    }
    // === Phase 2: distance, then copy ===
    let dsym: number = _dcode;
    if (dsym < 0) {
      _dist = _rings[_drbi];
    } else {
      if (_dbl === 0) {
        _exit = X_DIST_SWITCH;
        break;
      }
      _dbl--;
      if (_bo >= 16) { _ac = (_sb[_ho++] << 16) | (_ac >>> 16); _bo -= 16; }
      {
        const _v: number = _ac >>> _bo;
        const _off: number = _dctb[_dcms + dsym] + (_v & 0xFF);
        const _e0: number = _dtg[_off];
        const _bits: number = _e0 >>> 24;
        if (_bits <= 8) {
          _bo += _bits;
          dsym = _e0 & 0xFFFF;
        } else {
          const _e1: number = _dtg[_off + (_e0 & 0xFFFF) + ((_v & ((1 << _bits) - 1)) >>> 8)];
          _bo += (_e1 >>> 24) + 8;
          dsym = _e1 & 0xFFFF;
        }
      }
      if (dsym < 16) {
        _dist = _rings[(_drbi + DISTANCE_SHORT_CODE_INDEX_OFFSET[dsym]) & 0x3] + DISTANCE_SHORT_CODE_VALUE_OFFSET[dsym];
        if (_dist <= 0) {
          _exit = -12;
          break;
        }
      } else {
        // Up to 24 extra bits, always as two parts of at most 16, so far
        // distances do not hit unvisited code
        const n: number = _dExtra[dsym];
        const n1: number = n < 16 ? n : 16;
        const n2: number = n - n1;
        if (_bo >= 16) { _ac = (_sb[_ho++] << 16) | (_ac >>> 16); _bo -= 16; }
        let bits: number = (_ac >>> _bo) & ((1 << n1) - 1);
        _bo += n1;
        if (_bo >= 16) { _ac = (_sb[_ho++] << 16) | (_ac >>> 16); _bo -= 16; }
        bits |= ((_ac >>> _bo) & ((1 << n2) - 1)) << n1;
        _bo += n2;
        _dist = _dOffset[dsym] + (bits << _dpb);
      }
    }
    _phase = 0;
    if (_dist > (_pos < _maxBack ? _pos : _maxBack)) {
      _dsym = dsym;
      _exit = X_DICT;
      break;
    }
    if (dsym > 0) {
      _drbi = (_drbi + 1) & 0x3;
      _rings[_drbi] = _dist;
    }
    if (_cpl > _mbl) {
      _exit = -9;
      break;
    }
    if (_dist >= 4) {
      if (_cpl > 64 || _pos > _wideEnd) {
        _exit = X_COPY;
        break;
      }
      // Four bytes at a time: the source is at least four back
      const src: number = _pos - _dist;
      _dv.setUint32(_pos, _dv.getUint32(src, true), true);
      _dv.setUint32(_pos + 4, _dv.getUint32(src + 4, true), true);
      for (let k = 8; k < _cpl; k += 4) {
        _dv.setUint32(_pos + k, _dv.getUint32(src + k, true), true);
      }
    } else {
      if (_cpl > 16) {
        _exit = X_COPY;
        break;
      }
      const src: number = _pos - _dist;
      for (let k = 0; k < _cpl; ++k) {
        out[_pos + k] = out[src + k];
      }
    }
    _pos += _cpl;
    _mbl -= _cpl;
  }
  s.bitOffset = _bo; s.accumulator32 = _ac; s.halfOffset = _ho;
  s.pos = _pos; s.metaBlockLength = _mbl; s.phase = _phase;
  s.commandBlockLength = _cbl; s.literalBlockLength = _lbl; s.distanceBlockLength = _dbl;
  s.distRbIdx = _drbi;
  s.insertLength = _il; s.copyLength = _cpl;
  s.distanceCode = _dcode; s.distance = _dist; s.j = _j;
  s.distanceSymbol = _dsym;
  return _exit;
}
function decompress(s: State): void {
  const windowBits: number = decodeWindowBits(s);
  if (windowBits === -1) {
    makeError(s, -11);
  }
  s.maxBackwardDistance = (1 << windowBits) - 16;
  s.runningState = 2;
  while (s.runningState !== 10) {
    switch(s.runningState) {
      case 2:
        if (s.metaBlockLength < 0) {
          makeError(s, -10);
        }
        readNextMetablockHeader(s);
        continue;
      case 3:
        readMetablockHuffmanCodesAndContextMaps(s);
        s.phase = 0;
        s.runningState = 4;
        continue;
      case 4: {
        const code: number = decodeCommands(s);
        if (code < 0) {
          makeError(s, code);
        }
        switch (code) {
          case X_DONE:
            s.runningState = 2;
            break;
          case X_CMD_SWITCH:
            decodeCommandBlockSwitch(s);
            break;
          case X_LIT_SWITCH:
            decodeLiteralBlockSwitch(s);
            break;
          case X_DIST_SWITCH:
            decodeDistanceBlockSwitch(s);
            break;
          case X_LONG_EXTRA:
            readLongExtras(s);
            break;
          case X_DICT:
            doUseDictionary(s);
            break;
          case X_COPY:
            copySlow(s);
            break;
          default:
            break;
        }
        continue;
      }
      case 5:
        skipMetadata(s);
        continue;
      case 6:
        copyUncompressedData(s);
        continue;
      default:
        makeError(s, -28);
    }
  }
  if (s.metaBlockLength < 0) {
    makeError(s, -10);
  }
}

class Transforms {
  numTransforms = 0;
  triplets = new Int32Array(0);
  prefixSuffixStorage = new Int8Array(0);
  prefixSuffixHeads = new Int32Array(0);
  params = new Int16Array(0);
  constructor (numTransforms: number, prefixSuffixLen: number, prefixSuffixCount: number) {
    this.numTransforms = numTransforms;
    this.triplets = new Int32Array(numTransforms * 3);
    this.params = new Int16Array(numTransforms);
    this.prefixSuffixStorage = new Int8Array(prefixSuffixLen);
    this.prefixSuffixHeads = new Int32Array(prefixSuffixCount + 1);
  }
}

const RFC_TRANSFORMS = new Transforms(121, 167, 50);
function unpackTransforms(prefixSuffix: Int8Array, prefixSuffixHeads: Int32Array, transforms: Int32Array, prefixSuffixSrc: string, transformsSrc: string): void {
  const prefixSuffixBytes: Int32Array = toUtf8Runes(prefixSuffixSrc);
  const n: number = prefixSuffixBytes.length;
  let index = 1;
  let j = 0;
  for (let i = 0; i < n; ++i) {
    const c: number = prefixSuffixBytes[i];
    if (c === 35) {
      prefixSuffixHeads[index++] = j;
    } else {
      prefixSuffix[j++] = c;
    }
  }
  for (let i = 0; i < 363; ++i) {
    transforms[i] = transformsSrc.charCodeAt(i) - 32;
  }
}
{
  // typo:off
  unpackTransforms(RFC_TRANSFORMS.prefixSuffixStorage, RFC_TRANSFORMS.prefixSuffixHeads, RFC_TRANSFORMS.triplets, "# #s #, #e #.# the #.com/#\xC2\xA0# of # and # in # to #\"#\">#\n#]# for # a # that #. # with #'# from # by #. The # on # as # is #ing #\n\t#:#ed #(# at #ly #=\"# of the #. This #,# not #er #al #='#ful #ive #less #est #ize #ous #", "     !! ! ,  *!  &!  \" !  ) *   * -  ! # !  #!*!  +  ,$ !  -  %  .  / #   0  1 .  \"   2  3!*   4%  ! # /   5  6  7  8 0  1 &   $   9 +   :  ;  < '  !=  >  ?! 4  @ 4  2  &   A *# (   B  C& ) %  ) !*# *-% A +! *.  D! %'  & E *6  F  G% ! *A *%  H! D  I!+!  J!+   K +- *4! A  L!*4  M  N +6  O!*% +.! K *G  P +%(  ! G *D +D  Q +# *K!*G!+D!+# +G +A +4!+% +K!+4!*D!+K!*K");
  // typo:on
}
function transformDictionaryWord(dst: Uint8Array | Int8Array, dstOffset: number, src: ByteBuffer, srcOffset: number, wordLen: number, transforms: Transforms, transformIndex: number): number {
  let offset: number = dstOffset;
  const triplets: Int32Array = transforms.triplets;
  const prefixSuffixStorage: Int8Array = transforms.prefixSuffixStorage;
  const prefixSuffixHeads: Int32Array = transforms.prefixSuffixHeads;
  const transformOffset: number = 3 * transformIndex;
  const prefixIdx: number = triplets[transformOffset];
  const transformType: number = triplets[transformOffset + 1];
  const suffixIdx: number = triplets[transformOffset + 2];
  let prefix: number = prefixSuffixHeads[prefixIdx];
  const prefixEnd: number = prefixSuffixHeads[prefixIdx + 1];
  let suffix: number = prefixSuffixHeads[suffixIdx];
  const suffixEnd: number = prefixSuffixHeads[suffixIdx + 1];
  let omitFirst: number = transformType - 11;
  let omitLast: number = transformType;
  if (omitFirst < 1 || omitFirst > 9) {
    omitFirst = 0;
  }
  if (omitLast < 1 || omitLast > 9) {
    omitLast = 0;
  }
  while (prefix !== prefixEnd) {
    dst[offset++] = prefixSuffixStorage[prefix++];
  }
  let len: number = wordLen;
  if (omitFirst > len) {
    omitFirst = len;
  }
  let dictOffset: number = srcOffset + omitFirst;
  len -= omitFirst;
  len -= omitLast;
  let i: number = len;
  while (i > 0) {
    dst[offset++] = src[dictOffset++];
    i--;
  }
  if (transformType === 10 || transformType === 11) {
    let uppercaseOffset: number = offset - len;
    if (transformType === 10) {
      len = 1;
    }
    while (len > 0) {
      const c0: number = dst[uppercaseOffset] & 0xFF;
      if (c0 < 0xC0) {
        if (c0 >= 97 && c0 <= 122) {
          dst[uppercaseOffset] = dst[uppercaseOffset] ^ 32;
        }
        uppercaseOffset += 1;
        len -= 1;
      } else if (c0 < 0xE0) {
        dst[uppercaseOffset + 1] = dst[uppercaseOffset + 1] ^ 32;
        uppercaseOffset += 2;
        len -= 2;
      } else {
        dst[uppercaseOffset + 2] = dst[uppercaseOffset + 2] ^ 5;
        uppercaseOffset += 3;
        len -= 3;
      }
    }
  } else if (transformType === 21 || transformType === 22) {
    let shiftOffset: number = offset - len;
    const param: number = transforms.params[transformIndex];
    let scalar: number = (param & 0x7FFF) + (0x1000000 - (param & 0x8000));
    while (len > 0) {
      let step = 1;
      const c0: number = dst[shiftOffset] & 0xFF;
      if (c0 < 0x80) {
        scalar += c0;
        dst[shiftOffset] = scalar & 0x7F;
      } else if (c0 < 0xC0) {
      } else if (c0 < 0xE0) {
        if (len >= 2) {
          const c1: number = dst[shiftOffset + 1];
          scalar += (c1 & 0x3F) | ((c0 & 0x1F) << 6);
          dst[shiftOffset] = 0xC0 | ((scalar >> 6) & 0x1F);
          dst[shiftOffset + 1] = (c1 & 0xC0) | (scalar & 0x3F);
          step = 2;
        } else {
          step = len;
        }
      } else if (c0 < 0xF0) {
        if (len >= 3) {
          const c1: number = dst[shiftOffset + 1];
          const c2: number = dst[shiftOffset + 2];
          scalar += (c2 & 0x3F) | ((c1 & 0x3F) << 6) | ((c0 & 0x0F) << 12);
          dst[shiftOffset] = 0xE0 | ((scalar >> 12) & 0x0F);
          dst[shiftOffset + 1] = (c1 & 0xC0) | ((scalar >> 6) & 0x3F);
          dst[shiftOffset + 2] = (c2 & 0xC0) | (scalar & 0x3F);
          step = 3;
        } else {
          step = len;
        }
      } else if (c0 < 0xF8) {
        if (len >= 4) {
          const c1: number = dst[shiftOffset + 1];
          const c2: number = dst[shiftOffset + 2];
          const c3: number = dst[shiftOffset + 3];
          scalar += (c3 & 0x3F) | ((c2 & 0x3F) << 6) | ((c1 & 0x3F) << 12) | ((c0 & 0x07) << 18);
          dst[shiftOffset] = 0xF0 | ((scalar >> 18) & 0x07);
          dst[shiftOffset + 1] = (c1 & 0xC0) | ((scalar >> 12) & 0x3F);
          dst[shiftOffset + 2] = (c2 & 0xC0) | ((scalar >> 6) & 0x3F);
          dst[shiftOffset + 3] = (c3 & 0xC0) | (scalar & 0x3F);
          step = 4;
        } else {
          step = len;
        }
      }
      shiftOffset += step;
      len -= step;
      if (transformType === 21) {
        len = 0;
      }
    }
  }
  while (suffix !== suffixEnd) {
    dst[offset++] = prefixSuffixStorage[suffix++];
  }
  return offset - dstOffset;
}

// Tallies how many symbols have each code length, into _scratchCount
function countCodeLengths(codeLengths: Int32Array, size: number): void {
  const count: Int32Array = _scratchCount;
  count.fill(0);
  for (let sym = 0; sym < size; ++sym) {
    count[codeLengths[sym]]++;
  }
}
function nextTableBitSize(count: Int32Array, len: number, rootBits: number): number {
  let bits: number = len;
  let left: number = 1 << (bits - rootBits);
  while (bits < 15) {
    left -= count[bits];
    if (left <= 0) {
      break;
    }
    bits++;
    left = left << 1;
  }
  return bits - rootBits;
}
// Builds a two-level table, returns its size. Entries store
// symMap[mapOff + symbol]. Expects code-length counts in _scratchCount and
// reads only the first codeLengthsSize lengths
function buildHuffmanTable(tableGroup: Int32Array, tableIdx: number, rootBits: number, codeLengths: Int32Array, codeLengthsSize: number, symMap: Int32Array, mapOff: number): number {
  const tableOffset: number = tableGroup[tableIdx];
  const sorted: Int32Array = _scratchSorted;
  const count: Int32Array = _scratchCount;
  const offset: Int32Array = _scratchOffset;
  offset[1] = 0;
  for (let len = 1; len < 15; ++len) {
    offset[len + 1] = offset[len] + count[len];
  }
  const numCoded: number = offset[15] + count[15];
  for (let sym = 0; sym < codeLengthsSize; ++sym) {
    const len: number = codeLengths[sym];
    if (len !== 0) {
      sorted[offset[len]++] = symMap[mapOff + sym];
    }
  }
  let tableBits: number = rootBits;
  let tableSize: number = 1 << tableBits;
  let totalSize: number = tableSize;
  if (numCoded === 1) {
    tableGroup.fill(sorted[0], tableOffset, tableOffset + totalSize);
    return totalSize;
  }
  // Codes go by length, then symbol. `key` is the code bit-reversed
  let key = 0;
  let symbol = 0;
  let step = 1;
  for (let len = 1; len <= rootBits; ++len) {
    step = step << 1;
    for (let left: number = count[len]; left > 0; --left) {
      const item: number = len << 24 | sorted[symbol++];
      for (let pos: number = tableOffset + key, end: number = tableOffset + tableSize; pos < end; pos += step) {
        tableGroup[pos] = item;
      }
      let bit: number = 1 << (len - 1);
      while ((key & bit) !== 0) {
        bit = bit >> 1;
      }
      key = (key & (bit - 1)) + bit;
    }
  }
  const mask: number = totalSize - 1;
  let low: number = -1;
  let currentOffset: number = tableOffset;
  step = 1;
  for (let len: number = rootBits + 1; len <= 15; ++len) {
    step = step << 1;
    while (count[len] > 0) {
      if ((key & mask) !== low) {
        currentOffset += tableSize;
        tableBits = nextTableBitSize(count, len, rootBits);
        tableSize = 1 << tableBits;
        totalSize += tableSize;
        low = key & mask;
        tableGroup[tableOffset + low] = (tableBits + rootBits) << 24 | (currentOffset - tableOffset - low);
      }
      const item: number = (len - rootBits) << 24 | sorted[symbol++];
      for (let pos: number = currentOffset + (key >> rootBits), end: number = currentOffset + tableSize; pos < end; pos += step) {
        tableGroup[pos] = item;
      }
      let bit: number = 1 << (len - 1);
      while ((key & bit) !== 0) {
        bit = bit >> 1;
      }
      key = (key & (bit - 1)) + bit;
      count[len]--;
    }
  }
  return totalSize;
}

// Called once the stream has been decoded: the reader must not have run past
// the end of the input
function checkHealth(s: State): void {
  const byteOffset: number = (s.halfOffset << 1) + ((s.bitOffset + 7) >> 3) - 4;
  if (byteOffset > s.tailBytes) {
    makeError(s, -13);
  }
}
function readFewBits(s: State, n: number): number {
  const v: number = (s.accumulator32 >>> s.bitOffset) & ((1 << n) - 1);
  s.bitOffset += n;
  return v;
}
function readManyBits(s: State, n: number): number {
  const low: number = readFewBits(s, 16);
  s.accumulator32 = (s.shortBuffer[s.halfOffset++] << 16) | (s.accumulator32 >>> 16);
  s.bitOffset -= 16;
  return low | (readFewBits(s, n - 16) << 16);
}
// The whole input is copied once into a zero-padded buffer whose halfwords
// the bit reader loads directly
function initBitReader(s: State, input: Uint8Array | Int8Array): void {
  const length: number = input.length;
  // Positions in the input are kept as 32-bit integers
  if (length > 0x7FFF0000) {
    throw new Error('Brotli input over 2 GB is not supported');
  }
  const halves: number = (length + 1) >> 1;
  const bytes = new Uint8Array((halves + INPUT_PAD_HALVES) << 1);
  bytes.set(input, 0);
  s.bytes = bytes;
  s.tailBytes = length;
  s.halfLimit = halves + INPUT_OVERRUN_HALVES;
  if (IS_LITTLE_ENDIAN) {
    s.shortBuffer = new Int16Array(bytes.buffer);
  } else {
    const shortBuffer = new Int16Array(halves + INPUT_PAD_HALVES);
    for (let i = 0; i < halves; ++i) {
      shortBuffer[i] = bytes[i * 2] | (bytes[(i * 2) + 1] << 8);
    }
    s.shortBuffer = shortBuffer;
  }
  seekInput(s, 0);
}
function jumpToByteBoundary(s: State): void {
  const padding: number = (32 - s.bitOffset) & 7;
  if (padding !== 0) {
    const paddingBits: number = readFewBits(s, padding);
    if (paddingBits !== 0) {
      makeError(s, -5);
    }
  }
}

const LOOKUP = new Int32Array(2048);
function unpackLookupTable(lookup: Int32Array, utfMap: string, utfRle: string): void {
  for (let i = 0; i < 256; ++i) {
    lookup[i] = i & 0x3F;
    lookup[512 + i] = i >> 2;
    lookup[1792 + i] = 2 + (i >> 6);
  }
  for (let i = 0; i < 128; ++i) {
    lookup[1024 + i] = 4 * (utfMap.charCodeAt(i) - 32);
  }
  for (let i = 0; i < 64; ++i) {
    lookup[1152 + i] = i & 1;
    lookup[1216 + i] = 2 + (i & 1);
  }
  let offset = 1280;
  for (let k = 0; k < 19; ++k) {
    const value: number = k & 3;
    const rep: number = utfRle.charCodeAt(k) - 32;
    for (let i = 0; i < rep; ++i) {
      lookup[offset++] = value;
    }
  }
  for (let i = 0; i < 16; ++i) {
    lookup[1792 + i] = 1;
    lookup[2032 + i] = 6;
  }
  lookup[1792] = 0;
  lookup[2047] = 7;
  for (let i = 0; i < 256; ++i) {
    lookup[1536 + i] = lookup[1792 + i] << 3;
  }
}
{
  unpackLookupTable(LOOKUP, "         !!  !                  \"#$##%#$&'##(#)#++++++++++((&*'##,---,---,-----,-----,-----&#'###.///.///./////./////./////&#'# ", "A/*  ':  & : $  \x81 @");
}

// PK[mode << 8 | byte] = context2 << 16 | context1 << 8 | byte: what the byte
// adds to the next literal's context and to the one after. Literal tables
// store this, so decoding a literal yields the next context
const PK = new Int32Array(1024);
for (let mode = 0; mode < 4; ++mode) {
  for (let b = 0; b < 256; ++b) {
    PK[(mode << 8) | b] = (LOOKUP[(mode << 9) + 256 + b] << 16) | (LOOKUP[(mode << 9) + b] << 8) | b;
  }
}

class State {
  // Input
  bytes: Uint8Array = EMPTY_U8;
  shortBuffer: Int16Array = EMPTY_I16;
  accumulator32 = 0;
  bitOffset = 0;
  halfOffset = 0;
  halfLimit = 0;
  tailBytes = 0;
  // Output
  out: Uint8Array = EMPTY_U8;
  outView: DataView = EMPTY_VIEW;
  pos = 0;
  maxOutputSize = -1;
  // Metablock
  runningState = 0;
  metaBlockLength = 0;
  inputEnd = 0;
  isUncompressed = 0;
  isMetadata = 0;
  isLargeWindow = 0;
  maxBackwardDistance = 0;
  contextModes: Int8Array = EMPTY_I8;
  contextMap: Uint8Array = EMPTY_U8;
  dctb: Int32Array = EMPTY_I32;
  distExtraBits: Int8Array = EMPTY_I8;
  distOffset: Int32Array = EMPTY_I32;
  rings: Int32Array;
  blockTrees: Int32Array = EMPTY_I32;
  literalTreeGroup: Int32Array = EMPTY_I32;
  commandTreeGroup: Int32Array = EMPTY_I32;
  distanceTreeGroup: Int32Array = EMPTY_I32;
  ctb: Int32Array = EMPTY_I32;
  ctbOff = 0;
  pkOff = 0;
  // Per literal block type: 1 if all its contexts select the same tree
  plainTypes: Uint8Array = EMPTY_U8;
  literalPlain = 0;
  literalBlockLength = 0;
  numLiteralBlockTypes = 0;
  commandBlockLength = 0;
  numCommandBlockTypes = 0;
  distanceBlockLength = 0;
  numDistanceBlockTypes = 0;
  commandTreeIdx = 0;
  distContextMapSlice = 0;
  numDirectDistanceCodes = 0;
  distancePostfixBits = 0;
  distRbIdx = 3;
  // The command in progress, between decodeCommands calls
  phase = 0;
  j = 0;
  insertLength = 0;
  copyLength = 0;
  distanceCode = 0;
  distance = 0;
  // Distance symbol of a dictionary reference: 0 or less if last distance reused
  distanceSymbol = 0;
  // Custom dictionary
  cdNumChunks = 0;
  cdTotalSize = 0;
  cdChunks: (Uint8Array | Int8Array)[] = [];
  cdChunkOffsets: Int32Array = EMPTY_I32;
  cdBlockBits = 0;
  cdBlockMap: Int8Array = EMPTY_I8;
  constructor () {
    const rings = new Int32Array(10);
    rings[0] = 16;
    rings[1] = 15;
    rings[2] = 11;
    rings[3] = 4;
    this.rings = rings;
  }
}

// Fixed-size tables, shared by every decode: decoding is never nested
const BLOCK_TREES = new Int32Array(3091);
const DIST_EXTRA_BITS = new Int8Array(MAX_DISTANCE_ALPHABET_LIMIT);
const DIST_OFFSET = new Int32Array(MAX_DISTANCE_ALPHABET_LIMIT);

type ByteBuffer = Uint8Array | Int8Array;

let data: Uint8Array = EMPTY_U8;
const offsets = new Int32Array(32);
const sizeBits = new Int32Array(32);

// The dictionary is set up the first time a stream refers to it
let dictionaryInitialized = false;
function ensureDictionary(): void {
  if (dictionaryInitialized) return;

  const dictSizeBits = new Int32Array([
    0, 0, 0, 0, 10, 10, 11, 11, 10, 10,
    10, 10, 10, 9, 9, 8, 7, 7, 8, 7,
    7, 6, 6, 5, 5
  ]);

  setData(getDictionary(), dictSizeBits);
  dictionaryInitialized = true;
}

function setData(newData: Uint8Array, newSizeBits: Int32Array): void {
  const dictionaryOffsets: Int32Array = offsets;
  const dictionarySizeBits: Int32Array = sizeBits;
  for (let i = 0; i < newSizeBits.length; ++i) {
    dictionarySizeBits[i] = newSizeBits[i];
  }
  let pos = 0;
  for (let i = 0; i < newSizeBits.length; ++i) {
    dictionaryOffsets[i] = pos;
    const bits: number = dictionarySizeBits[i];
    if (bits !== 0) {
      pos += i << (bits & 31);
    }
  }
  for (let i: number = newSizeBits.length; i < 32; ++i) {
    dictionaryOffsets[i] = pos;
  }
  data = newData;
}

function toUtf8Runes(src: string): Int32Array {
  const n: number = src.length;
  const result = new Int32Array(n);
  for (let i = 0; i < n; ++i) {
    result[i] = src.charCodeAt(i);
  }
  return result;
}
function makeError(_s: State | null, code: number): never {
  throw new Error("Brotli error code: " + code);
}

/**
 * Peek at brotli header to determine decoded size without allocating a State.
 * Returns the decoded size for single-metablock streams, or -1 if unknown.
 * Zero-allocation: reads bits directly from raw bytes.
 */
export function peekDecodedSize(bytes: Uint8Array | Int8Array): number {
  let bitPos = 0;
  const readBits = (n: number): number => {
    let val = 0;
    for (let i = 0; i < n; i++) {
      val |= ((bytes[bitPos >> 3] >> (bitPos & 7)) & 1) << i;
      bitPos++;
    }
    return val;
  };
  // Skip window bits
  if (readBits(1) !== 0) {
    const n = readBits(3);
    if (n === 0) {
      const m = readBits(3);
      if (m === 1) {
        // Large window extension
        if (readBits(1) !== 0) return -1;
        readBits(6);
      }
    }
  }
  // Metablock header
  const inputEnd = readBits(1);
  if (inputEnd !== 0 && readBits(1) !== 0) {
    return 0; // empty last block
  }
  const sizeNibbles = readBits(2) + 4;
  if (sizeNibbles === 7) {
    return -1; // metadata block
  }
  let metaBlockLength = 0;
  for (let i = 0; i < sizeNibbles; i++) {
    metaBlockLength |= readBits(4) << (i * 4);
  }
  metaBlockLength++;
  return inputEnd !== 0 ? metaBlockLength : -1;
}

/**
 * Decodes brotli stream.
 */
export function brotliDecode(
    bytes: Uint8Array | Int8Array, options?: BrotliDecodeOptions): Uint8Array {
  const s = new State();
  s.blockTrees = BLOCK_TREES;
  s.distExtraBits = DIST_EXTRA_BITS;
  s.distOffset = DIST_OFFSET;
  s.blockTrees[0] = 7;
  initBitReader(s, bytes);

  let outputSize = -1;
  if (options) {
    const customDictionary = options.customDictionary;
    if (customDictionary) attachDictionaryChunk(s, customDictionary);
    if (options.outputSize !== undefined && options.outputSize > 0) outputSize = options.outputSize;
    if (options.maxOutputSize !== undefined) s.maxOutputSize = options.maxOutputSize;
  }
  if (outputSize > 0) {
    s.out = new Uint8Array(outputSize);
    s.outView = new DataView(s.out.buffer);
  }

  decompress(s);

  // As the reference decoder: padding bits zero, end inside the input,
  // trailing bytes ignored
  jumpToByteBoundary(s);
  checkHealth(s);

  const produced: number = s.pos;
  if (outputSize < 0) {
    // An empty result is a new array, never the shared placeholder
    return produced === s.out.length && produced !== 0 ? s.out : s.out.slice(0, produced);
  }
  // Caller-given size: the result has it
  const out: Uint8Array = s.out.length === outputSize ? s.out : s.out.slice(0, outputSize);
  if (produced < outputSize) {
    out.fill(0, produced);
  }
  return out;
}
