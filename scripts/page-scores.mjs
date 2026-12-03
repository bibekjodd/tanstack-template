/* global console, fetch, process, setTimeout */
// Lighthouse on the template's production build: a typical page (header, hero picture, cards,
// footer) built for Cloudflare, served by wrangler, scored on mobile and desktop. Fails when any
// category is under the floor, and prints every audit that did not pass.
//
//   node scripts/page-scores.mjs
//
// Needs Chrome (present on GitHub's ubuntu runners). Lighthouse is fetched by npx at the version
// PageSpeed Insights runs, so it never becomes a dependency of the template.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const LIGHTHOUSE = 'lighthouse@13.6.0';
const FLOOR = 95;
const PORT = 8799;
const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'page-scores-'));

const page = `import { Photo } from '@/components/kit/photo';
import { Reveal } from '@/components/kit/reveal';
import { Button } from '@/components/ui/button';
import { seo } from '@/lib/seo';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/')({
  head: () => seo({ title: 'Home', description: 'Fresh coffee roasted every morning.', path: '/' }),
  component: HomePage
});

const items = ['Single origin', 'House blend', 'Cold brew', 'Decaf', 'Espresso', 'Seasonal'];

function HomePage() {
  return (
    <div className="min-h-svh">
      <header className="flex items-center justify-between px-6 py-4">
        <a href="/" className="font-semibold">Roastery</a>
        <nav className="flex gap-4 text-sm">
          <a href="/menu">Menu</a>
          <a href="/about">About</a>
        </nav>
      </header>
      <main>
        <section className="grid gap-8 px-6 py-16 md:grid-cols-2">
          <div className="space-y-4">
            <h1 className="text-4xl font-bold tracking-tight">Coffee roasted this morning</h1>
            <p className="text-muted-foreground">Small batches from farms we visit, brewed for you.</p>
            <Button>Order ahead</Button>
          </div>
          <Photo src="/og.png" alt="The roastery" width={1200} height={630} priority rounded />
        </section>
        <section className="grid gap-4 px-6 py-16 sm:grid-cols-3">
          {items.map((item, i) => (
            <Reveal key={item} delay={i * 80}>
              <div className="bg-card rounded-xl border p-6">
                <h2 className="font-semibold">{item}</h2>
                <p className="text-muted-foreground text-sm">Roasted to bring out sweetness.</p>
              </div>
            </Reveal>
          ))}
        </section>
      </main>
      <footer className="text-muted-foreground px-6 py-8 text-sm">© Roastery</footer>
    </div>
  );
}
`;

// Output is shown only when the command fails.
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: work, encoding: 'utf8', ...options });
  if (result.status !== 0) {
    console.error(`${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-20_000));
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}`);
  }
};

const waitForServer = async () => {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('wrangler dev did not answer within 60 s');
};

let server;
let failed = false;
try {
  const tracked = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  for (const file of tracked.stdout.split('\0').filter(Boolean)) {
    cpSync(join(root, file), join(work, file), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'));
  writeFileSync(join(work, 'src/routes/index.tsx'), page);

  run('npx', ['vite', 'build'], { env: { ...process.env, NITRO_PRESET: 'cloudflare-module' } });
  server = spawn(
    'npx',
    ['wrangler', 'dev', '--config', '.output/server/wrangler.json', '--port', String(PORT)],
    { cwd: work, stdio: 'ignore', detached: true }
  );
  await waitForServer();

  for (const device of ['mobile', 'desktop']) {
    const output = join(work, `lighthouse-${device}.json`);
    run('npx', [
      '-y',
      LIGHTHOUSE,
      `http://127.0.0.1:${PORT}/`,
      ...(device === 'desktop' ? ['--preset=desktop'] : []),
      '--quiet',
      '--chrome-flags=--headless=new --no-sandbox',
      '--output=json',
      `--output-path=${output}`
    ]);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    if (report.runtimeError) throw new Error(`Lighthouse: ${report.runtimeError.message}`);
    const scores = ['performance', 'accessibility', 'best-practices', 'seo'].map((id) => [
      id,
      Math.round(report.categories[id].score * 100)
    ]);
    console.log(`${device}: ${scores.map(([id, score]) => `${id} ${score}`).join(', ')}`);
    for (const [id, score] of scores) {
      if (score < FLOOR) {
        failed = true;
        console.error(`  ${id} is ${score}, under ${FLOOR}`);
      }
    }
    for (const [id, audit] of Object.entries(report.audits)) {
      const scored = !['manual', 'informative', 'notApplicable'].includes(audit.scoreDisplayMode);
      if (scored && audit.score !== null && audit.score < 1) {
        console.log(
          `  - ${id}: ${audit.title}${audit.displayValue ? ` (${audit.displayValue})` : ''}`
        );
      }
    }
  }
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  if (server?.pid) {
    try {
      process.kill(-server.pid);
    } catch {
      // already gone
    }
  }
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
