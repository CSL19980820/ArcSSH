import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
              test: /[\\/]node_modules[\\/](?:@codemirror|@lezer|crelt|style-mod|w3c-keyname)[\\/]/,
              priority: 30
            },
            {
              name: 'vendor-radix',
              test: /[\\/]node_modules[\\/](?:radix-ui|@radix-ui)[\\/]/,
              priority: 25
            },
            {
              name: 'vendor-phosphor',
              test: /[\\/]node_modules[\\/]@phosphor-icons[\\/]/,
              priority: 20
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
