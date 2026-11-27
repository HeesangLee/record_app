import { defineConfig } from 'vite';

// 빌드 결과는 서버가 제공하는 app/static 으로. 개발 시에는 API를 8770 서버로 넘김.
export default defineConfig({
  base: '/',
  build: { outDir: '../app/static', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8770', '/rec': 'http://127.0.0.1:8770' },
  },
});
