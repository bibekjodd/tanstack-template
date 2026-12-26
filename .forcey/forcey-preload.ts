// Dev-only: lists every script a page will ask for as <link rel="modulepreload"> at the top of its
// HTML (the platform monorepo, plans/platform.md).
//
// In dev, Vite serves each module as its own file and the browser only finds a module's imports
// after it has that module, so a page loads in waves, one round trip per level of imports: about
// ten waves for ~150 modules, 10 s through the sandbox's preview address. The server can follow the
// same imports itself without the round trips, so it does that before the page is asked for (as
// soon as the first render, the platform's own readiness request, is answered) and the browser
// fetches everything at once, on the first load as on every later one.
//
// Platform code, like the rest of .forcey/: never synced into a project, exported or deployed, and
// inert in production builds (`apply: 'serve'`).
import type { ServerResponse } from 'node:http';
import {
  parseAst,
  type Connect,
  type DevEnvironment,
  type EnvironmentModuleNode,
  type Plugin,
  type TransformResult,
  type ViteDevServer
} from 'vite';

const MAX_LINKS = 300;
// How long a page may wait for its list. The work goes on past it: the browser asks for the same
// modules, and Vite compiles each once.
const LIST_WAIT_MS = 1_500;
const CLIENT_ENTRY = '/@id/virtual:tanstack-start-dev-client-entry';
const ENTRIES = ['/@vite/client', '/@react-refresh', CLIENT_ENTRY];

// What Vite's own middleware does to an address before it compiles the module.
const moduleOf = (url: string) =>
  url.startsWith('/@id/') ? url.slice('/@id/'.length).replace('__x00__', '\0') : url;

const pathOf = (url: string): string => url.split('?')[0] || '/';

const escapeAttribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const isDocument = (req: Connect.IncomingMessage) =>
  req.method === 'GET' &&
  (req.headers['sec-fetch-dest'] === 'document' || req.headers['sec-fetch-dest'] === 'iframe');

// The platform asks for a page this way before it hands out the address: no browser, no header.
const isReadinessCheck = (req: Connect.IncomingMessage) =>
  req.method === 'GET' && !req.headers['sec-fetch-dest'] && req.url === '/';

// Stylesheets are never preloaded: Vite hot-updates CSS by swapping the first <link> whose href
// names the file, and a modulepreload placed first in <head> would be swapped instead of the
// stylesheet, so a class first used after the page loaded would never get its CSS.
const isStylesheet = (url: string) => /\.(css|scss|sass|less|styl)$/.test(pathOf(url));

const segmentsOf = (path: string) => path.split('/').filter(Boolean);

// Whether a route's component is on this page: the page's own route, or a layout around it.
const isRouteOnPage = (routeId: string, page: string): boolean => {
  const route = segmentsOf(routeId).filter(
    (part) => !part.startsWith('_') && !/^\(.*\)$/.test(part)
  );
  const parts = segmentsOf(page);
  if (route.length > parts.length || (routeId.endsWith('/') && route.length !== parts.length))
    return false;
  return route.every((part, i) => part.startsWith('$') || part.replace(/_$/, '') === parts[i]);
};

type Imports = { always: string[]; routeId: string | null; route: string[] };

const NO_IMPORTS: Imports = { always: [], routeId: null, route: [] };

const literalImports = (code: string, pattern: RegExp) =>
  [...code.matchAll(pattern)].map((match) => match[1]!);

// What a module makes the browser fetch, as the URLs Vite wrote into it. An `import()` counts only
// where the page always runs it: the client entry's, and a route's component on that route's page.
const readImports = (url: string, code: string): Imports => {
  const at = (specifier: string) => {
    const resolved = new URL(specifier, `http://localhost${url}`);
    return resolved.origin === 'http://localhost' ? resolved.pathname + resolved.search : null;
  };
  const urls = (specifiers: string[]) => specifiers.map(at).filter((u): u is string => u !== null);
  const statics = parseAst(code).body.flatMap((node) =>
    (node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration') &&
    node.source
      ? [String(node.source.value)]
      : []
  );
  const entry = url === CLIENT_ENTRY ? literalImports(code, /\bimport\(\s*["']([^"']+)["']/g) : [];
  return {
    always: urls([...statics, ...entry]),
    routeId: /\bcreateFileRoute\(\s*["'`]([^"'`]+)/.exec(code)?.[1] ?? null,
    route: urls(literalImports(code, /\bimport\(\s*["']([^"']+\?tsr-split=[^"']+)["']/g))
  };
};

export function forceyPreload(): Plugin {
  const read = new WeakMap<TransformResult, Imports>();
  const compiledOnce = new WeakSet<EnvironmentModuleNode>();

  // Reading a module Vite already compiled is a lookup, so every load gets the list as the files
  // are now. Compiling a new one can find a package Vite has not bundled yet, and it then reloads
  // every open page: a tab on its way here would reload the page it is leaving instead of arriving.
  // So with a page open, a module nobody asked for yet is listed but not looked into.
  const importsOf = async (
    url: string,
    client: DevEnvironment,
    pageOpen: boolean
  ): Promise<Imports | null> => {
    try {
      const id = moduleOf(url);
      const before = await client.moduleGraph.getModuleByUrl(id);
      const mayCompile = !pageOpen || (before !== undefined && compiledOnce.has(before));
      const result =
        before?.transformResult ?? (mayCompile ? await client.transformRequest(id) : undefined);
      if (result === undefined) return NO_IMPORTS;
      if (result === null) return null;
      const node = before ?? (await client.moduleGraph.getModuleByUrl(id));
      if (node) compiledOnce.add(node);
      let imports = read.get(result);
      if (!imports) {
        imports = readImports(url, result.code);
        read.set(result, imports);
      }
      return imports;
    } catch {
      // A module that does not compile is left for the browser to ask for, and to report.
      return null;
    }
  };

  const scriptsOf = async (page: string, server: ViteDevServer): Promise<string[]> => {
    const client = server.environments.client;
    const pageOpen = server.ws.clients.size > 0;
    const scripts = new Set<string>();
    const visit = async (url: string): Promise<void> => {
      if (scripts.has(url) || isStylesheet(url)) return;
      scripts.add(url);
      const imports = await importsOf(url, client, pageOpen);
      if (!imports) {
        scripts.delete(url);
        return;
      }
      const onPage = imports.routeId === null || isRouteOnPage(imports.routeId, page);
      await Promise.all([...imports.always, ...(onPage ? imports.route : [])].map(visit));
    };
    await Promise.all(ENTRIES.map(visit));
    return [...scripts].slice(0, MAX_LINKS);
  };

  const linksFor = async (page: string, server: ViteDevServer): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), LIST_WAIT_MS);
    });
    const scripts = await Promise.race([scriptsOf(page, server), late]);
    clearTimeout(timer);
    return scripts
      .map((url) => `<link rel="modulepreload" href="${escapeAttribute(url)}">`)
      .join('');
  };

  // Puts the links straight after <head> in the first chunk that has it, and only into an
  // uncompressed HTML response whose Content-Length it could drop (Node closes a response whose
  // body outgrows its declared length). Anything else passes through untouched.
  const injectInto = (res: ServerResponse, links: string) => {
    let state: 'undecided' | 'inject' | 'pass' = 'undecided';
    const write = res.write.bind(res) as (...args: unknown[]) => boolean;
    const end = res.end.bind(res) as (...args: unknown[]) => unknown;
    const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => unknown;

    const decide = (headers: [string, string][]) => {
      const value = (name: string) =>
        headers.find(([key]) => key.toLowerCase() === name)?.[1] ??
        String(res.getHeader(name) ?? '');
      state =
        value('content-type').includes('text/html') && !value('content-encoding')
          ? 'inject'
          : 'pass';
      if (state === 'inject') res.removeHeader('content-length');
    };

    // writeHead takes headers as an object, a flat [name, value, ...] list (srvx, which serves
    // the SSR page) or a list of pairs; drop Content-Length from whichever it got.
    res.writeHead = ((...args: unknown[]) => {
      const index = args.findIndex((a) => a !== null && typeof a === 'object');
      const raw = index === -1 ? undefined : args[index];
      let pairs: [string, string][] = [];
      if (Array.isArray(raw)) {
        pairs = Array.isArray(raw[0])
          ? (raw as [string, string][]).map(([k, v]) => [String(k), String(v)])
          : Array.from({ length: Math.floor(raw.length / 2) }, (_, i) => [
              String(raw[i * 2]),
              String(raw[i * 2 + 1])
            ]);
      } else if (raw) {
        pairs = Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
      }
      if (state === 'undecided') decide(pairs);
      if (state === 'inject' && raw) {
        const kept = pairs.filter(([key]) => key.toLowerCase() !== 'content-length');
        args[index] = Array.isArray(raw)
          ? Array.isArray(raw[0])
            ? kept
            : kept.flat()
          : Object.fromEntries(kept);
      }
      return writeHead(...args);
    }) as typeof res.writeHead;

    const rewrite = (chunk: unknown): unknown => {
      if (state === 'undecided') {
        if (res.headersSent) state = 'pass';
        else decide([]);
      }
      if (state !== 'inject') return chunk;
      // Bytes, not text: a chunk can end inside a multi-byte character.
      const bytes =
        typeof chunk === 'string'
          ? Buffer.from(chunk)
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : null;
      if (bytes === null) return chunk;
      // `<head>` or `<head ...>`, never `<header`.
      let open = bytes.indexOf('<head');
      while (open !== -1 && !/[\s>]/.test(String.fromCharCode(bytes[open + 5] ?? 0)))
        open = bytes.indexOf('<head', open + 5);
      const close = open === -1 ? -1 : bytes.indexOf('>', open);
      if (close === -1) return chunk;
      state = 'pass';
      return Buffer.concat([
        bytes.subarray(0, close + 1),
        Buffer.from(links),
        bytes.subarray(close + 1)
      ]);
    };

    res.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(rewrite(chunk), ...rest)) as typeof res.write;
    res.end = ((chunk?: unknown, ...rest: unknown[]) =>
      typeof chunk === 'function' || chunk === undefined
        ? end(chunk, ...rest)
        : end(rewrite(chunk), ...rest)) as typeof res.end;
  };

  return {
    name: 'forcey-preload',
    apply: 'serve',

    configureServer(server) {
      const handle: Connect.NextHandleFunction = (req, res, next) => {
        if (isDocument(req)) {
          linksFor(pathOf(req.url ?? '/'), server)
            .then((links) => {
              if (links) injectInto(res as ServerResponse, links);
            })
            .catch(() => {})
            .finally(() => next());
          return;
        }
        if (isReadinessCheck(req))
          res.on('finish', () => void scriptsOf('/', server).catch(() => {}));
        next();
      };
      // First in the stack: the document is answered by the SSR middleware, which ends the
      // response before anything registered after it runs.
      server.middlewares.stack.unshift({ route: '', handle });
    }
  };
}
