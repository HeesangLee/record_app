import { defineConfig } from 'vite';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Mermaid(다이어그램, 약 3.5MB)는 묶음에 넣지 않고 배포판 파일 하나를 버전 이름으로 복사해 두고, 그 블록이 있을 때만 불러온다.
// 묶음에 넣으면 화면 코드를 고칠 때마다 조각 파일 80여 개의 이름이 바뀌어 저장소·업데이트가 커지기 때문.
const MERMAID_VER = JSON.parse(readFileSync(resolve('node_modules/mermaid/package.json'), 'utf8')).version;
const MERMAID_FILE = `mermaid-${MERMAID_VER}.min.js`;
const copyMermaid = {
  name: 'copy-mermaid',
  apply: 'build',
  writeBundle(opts) {
    const dir = resolve(opts.dir, 'assets');
    mkdirSync(dir, { recursive: true });
    copyFileSync(resolve('node_modules/mermaid/dist/mermaid.min.js'), resolve(dir, MERMAID_FILE));
  },
};

// 빌드 결과는 서버가 제공하는 app/static 으로. 개발 시에는 API를 8770 서버로 넘김.
export default defineConfig({
  base: '/',
  define: { __MERMAID_URL__: JSON.stringify(`/assets/${MERMAID_FILE}`) },
  plugins: [copyMermaid],
  build: { outDir: '../app/static', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8770', '/rec': 'http://127.0.0.1:8770' },
  },
});
