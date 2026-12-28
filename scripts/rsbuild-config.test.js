import path from 'node:path';

import { createRsbuild, loadConfig } from '@rsbuild/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

describe('rsbuild.config.js', () => {
  let compiler;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (compiler) await new Promise((resolve) => compiler.close(resolve));
    compiler = undefined;
  });

  it('creates a development compiler with the installed bundler', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { content } = await loadConfig({ cwd: PROJECT_ROOT });
    const rsbuild = await createRsbuild({
      cwd: PROJECT_ROOT,
      rsbuildConfig: {
        ...content,
        source: {
          ...content.source,
          entry: { 'main/index': path.join(PROJECT_ROOT, 'src/main/index.ts') },
        },
      },
    });

    compiler = await rsbuild.createCompiler();

    expect(compiler.options.mode).toBe('development');
    expect(compiler.options.optimization.minimize).toBe(false);
  });
});
