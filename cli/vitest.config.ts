import { tmpdir } from 'os';
import { join } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The install id and keyless quotes live under DELEGANCE_HOME; tests must
    // never write into the developer's real ~/.delegance.
    env: { DELEGANCE_HOME: join(tmpdir(), `delegance-cli-test-${process.pid}`) },
  },
});
