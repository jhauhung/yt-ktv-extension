import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function firebaseConfigDevPlugin(): Plugin {
  return {
    name: 'firebase-config-dev-middleware',
    configureServer(server) {
      server.middlewares.use('/api/config', (_req, res) => {
        const candidates = [
          path.resolve(__dirname, 'firebase-applet-config.json'),
          path.resolve(__dirname, '..', 'firebase-applet-config.json'),
        ];
        for (const candidate of candidates) {
          if (fs.existsSync(candidate)) {
            try {
              const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              res.end(JSON.stringify({ configured: true, ...raw }));
              return;
            } catch {
              // Fall through to next candidate
            }
          }
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ configured: false }));
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), firebaseConfigDevPlugin()],
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    host: 'localhost',
    port: 5173,
  },
});
