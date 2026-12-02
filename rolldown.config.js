import { defineConfig } from 'rolldown'

// Build entries together so each format shares implementation chunks.
export default defineConfig({
  input: {
    index: 'src/index.ts',
    encode: 'src/encode.ts',
    'encode-no-dict': 'src/encode-no-dict.ts',
    decode: 'src/decode.ts',
  },
  output: [
    { dir: 'dist', format: 'esm', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
    { dir: 'dist', format: 'cjs', entryFileNames: '[name].cjs', chunkFileNames: 'chunks/[name]-[hash].cjs' },
  ],
})
