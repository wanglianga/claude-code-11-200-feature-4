import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 相对 base，产物可直接放入任意静态目录或由 nginx 托管
export default defineConfig({
  base: './',
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
});
