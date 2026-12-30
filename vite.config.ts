import { createHash } from 'node:crypto'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [
    react(),
    {
      name: 'egri-ui-version',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          // Includes the hashed entry script, its dependency graph and styles.
          const version = createHash('sha256').update(html).digest('hex').slice(0, 20)
          return [{ tag: 'meta', attrs: { name: 'egri-ui', content: version } }]
        },
      },
    },
  ],
  server: { proxy: { '/api': 'http://127.0.0.1:3000' } },
})
