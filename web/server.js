import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const distDir = path.resolve(__dirname, 'dist');

function readFirebaseConfig() {
  const candidates = [
    path.resolve(__dirname, 'firebase-applet-config.json'),
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
  ];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) {
      continue;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && parsed.apiKey && parsed.projectId) {
        return { configured: true, ...parsed };
      }
    } catch (error) {
      console.error(`Failed to parse Firebase config at ${filePath}:`, error);
    }
  }
  return null;
}

// Preserve window.opener for /ext-auth (opened from chrome-extension:// Side Panel)
// while allowing Firebase Auth popups across all routes.
app.use((req, res, next) => {
  if (req.path === '/ext-auth' || req.path.startsWith('/ext-auth/')) {
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
  } else {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const config = readFirebaseConfig();
  if (!config) {
    res.json({ configured: false });
    return;
  }
  res.json(config);
});

app.use(
  express.static(distDir, {
    index: false,
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);

app.get('*', (_req, res) => {
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    res.status(503).type('text/plain').send('Web bundle not built yet. Run npm run build.');
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(indexPath);
});

app.listen(PORT, host, () => {
  console.log(`YouTube KTV Web listening on http://localhost:${PORT}`);
});
