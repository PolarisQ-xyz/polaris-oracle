import { readFileSync } from 'fs';
import { join } from 'path';

const repoRoot = join(__dirname, '..');

/**
 * Regression for a real bug found deploying this image to Fly for the
 * first time: `nest build`'s output is flat (`dist/main.js`) because
 * `nest-cli.json`'s `sourceRoot: "src"` makes tsc treat `src` itself as
 * the effective rootDir — but the Dockerfile's CMD pointed at
 * `dist/src/main`, a path that never existed. Nothing had ever actually
 * run this Docker image before (only `npm start`/`npm run build` locally,
 * which never exercise the container's CMD), so the mismatch shipped
 * silently until a real deploy crash-looped on it.
 *
 * This file itself MUST live under `src/`, not the repo root — a
 * top-level `.spec.ts` file widens tsc's inferred rootDir back to the
 * repo root (since it's no longer just `src/**`), which flips the build
 * output to `dist/src/main.js` and breaks this exact check in the other
 * direction. Caught live while first writing this test at the repo root.
 *
 * This check intentionally inspects the build *configuration* rather than
 * running `npm run build`: the unit suite must not compile or write to
 * `dist/`. The CI workflow separately verifies the built entrypoint file
 * exists after `npm run build`.
 */
describe('Dockerfile CMD matches the real build output', () => {
  it('points at the file the build configuration produces', () => {
    const tsconfig = JSON.parse(readFileSync(join(repoRoot, 'tsconfig.json'), 'utf8')) as {
      compilerOptions?: { outDir?: string; rootDir?: string };
    };
    const nestCli = JSON.parse(readFileSync(join(repoRoot, 'nest-cli.json'), 'utf8')) as {
      sourceRoot?: string;
    };

    const outDir = tsconfig.compilerOptions?.outDir ?? 'dist';
    // `nest-cli.json`'s `sourceRoot` makes tsc treat that directory as the
    // effective rootDir, so the output is flat under `outDir`.
    const sourceRoot = nestCli.sourceRoot ?? 'src';
    const rootDir = tsconfig.compilerOptions?.rootDir ?? sourceRoot;
    const relativeRoot = rootDir.replace(/^\.\//, '').replace(/\/$/, '');
    const expectedEntrypoint = join(outDir, 'main.js').replace(/\\/g, '/');

    const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');
    const match = dockerfile.match(/^CMD \["node", "([^"]+)"\]/m);
    if (!match) throw new Error('Dockerfile has no `CMD ["node", "..."]` entrypoint to check');

    const entrypoint = `${match[1]}.js`;
    expect(relativeRoot).toBe(sourceRoot);
    expect(entrypoint).toBe(expectedEntrypoint);
  });

  it('start:prod script points at the same file as the Dockerfile CMD', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const startProd = pkg.scripts?.['start:prod'];
    if (!startProd) throw new Error('package.json has no "start:prod" script');

    // Extract the path argument from `node <path>`.
    const scriptMatch = startProd.match(/^node\s+(\S+)/);
    if (!scriptMatch) throw new Error(`start:prod does not start with "node <path>": ${startProd}`);
    const scriptPath = scriptMatch[1];

    const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');
    const dockerMatch = dockerfile.match(/^CMD \["node", "([^"]+)"\]/m);
    if (!dockerMatch) throw new Error('Dockerfile has no `CMD ["node", "..."]` entrypoint to check');

    expect(scriptPath).toBe(dockerMatch[1]);
  });
});
