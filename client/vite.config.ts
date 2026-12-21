import { defineConfig } from 'vite';
import path from 'path';

export default defineConfig(({ command }) => ({
  plugins: [{
    name: 'deep-mine-connect-src',
    transformIndexHtml(html) {
      // Only the dev server needs HMR and direct access to the game on port 9001.
      const sources = command === 'serve' ? 'ws: wss: http: https:' : 'wss://deep-mine.pontes.uk';
      return html.replace('__CONNECT_SOURCES__', sources);
    }
  }],
  server: {
    port: 3000
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@shared': path.resolve(__dirname, '../packages/shared/src')
    }
  }
}));
