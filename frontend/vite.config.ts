import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

const LATIN_FONT_SPECS = new Map<string, { pkgJson: string; facePrefix: string }>([
  [
    '@fontsource-variable/inter/latin.css',
    {
      pkgJson: '@fontsource-variable/inter/package.json',
      facePrefix: 'inter-latin-wght-normal'
    }
  ],
  [
    '@fontsource-variable/jetbrains-mono/latin.css',
    {
      pkgJson: '@fontsource-variable/jetbrains-mono/package.json',
      facePrefix: 'jetbrains-mono-latin-wght-normal'
    }
  ]
])

/**
 * 仅裁剪出拉丁字重子集 @font-face（排除西里尔语/希腊语/越南语/latin-ext 等十余个多余 woff2）
 */
function fontsourceLatinOnlyPlugin(): Plugin {
  const virtualPrefix = '\0latin-font:'
  return {
    name: 'fontsource-latin-only',
    enforce: 'pre',
    resolveId(id) {
      const spec = LATIN_FONT_SPECS.get(id)
      if (!spec) return null
      const pkgDir = path.dirname(require.resolve(spec.pkgJson))
      const realCss = path.join(pkgDir, 'latin.css')
      if (fs.existsSync(realCss)) return realCss
      return `${virtualPrefix}${id}`
    },
    load(id) {
      if (!id.startsWith(virtualPrefix)) return null
      const rawId = id.slice(virtualPrefix.length)
      const spec = LATIN_FONT_SPECS.get(rawId)
      if (!spec) return null
      const pkgDir = path.dirname(require.resolve(spec.pkgJson))
      const fullCss = fs.readFileSync(path.join(pkgDir, 'index.css'), 'utf8')
      const blockRe = new RegExp(
        `/\\*\\s*${spec.facePrefix}\\s*\\*/\\s*@font-face\\s*\\{[\\s\\S]*?\\}`,
        'm'
      )
      const match = fullCss.match(blockRe)
      if (!match) {
        throw new Error(`未能在 ${rawId} 对应包中找到 ${spec.facePrefix} 字体声明`)
      }
      const filesUrl = path.join(pkgDir, 'files').replace(/\\/g, '/')
      return match[0].replace('./files/', `${filesUrl}/`)
    }
  }
}

export default defineConfig({
  plugins: [fontsourceLatinOnlyPlugin(), react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 40
            },
            {
              name: 'vendor-xterm',
              test: /[\\/]node_modules[\\/]@xterm[\\/]/,
              priority: 35
            },
            {
              name: 'vendor-codemirror',
              test: /[\\/]node_modules[\\/](?:@codemirror[\\/](?!lang-|legacy-modes)|@lezer[\\/](?:common|highlight|lr)[\\/]|crelt[\\/]|style-mod[\\/]|w3c-keyname[\\/])/,
              priority: 30
            },
            {
              name: 'vendor-radix',
              test: /[\\/]node_modules[\\/](?:radix-ui|@radix-ui)[\\/]/,
              priority: 25
            }
          ]
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18765',
        changeOrigin: true
      },
      '/events': {
        target: 'http://127.0.0.1:18765',
        changeOrigin: true
      }
    }
  }
})
