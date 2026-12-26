import { defineConfig } from 'vitest/config';

// The frontend's own tests: the stores' logic and what the assistant's pane
// draws. The app as a whole is exercised by the dev probe (src/dev/probe.ts).
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});
