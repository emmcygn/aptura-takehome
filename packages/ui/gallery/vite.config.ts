import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The root is this folder, not the package. Tailwind then cannot find the classes in ../src by
// itself, so a working build proves that styles.css brings them in (see src/build.test.ts).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss()],
  server: { port: 5190, strictPort: true },
});
