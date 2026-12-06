import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(THIS_DIR, '..', '..');

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function getFreePort() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = createServer((_request, response) => response.writeHead(204, { connection: 'close' }).end());
    await new Promise((ready, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', ready);
    });
    try {
      const { port } = server.address();
      // An ephemeral port can still be blocked by the Fetch standard (for example, 5061).
      await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) });
      return port;
    } catch (error) {
      if (error.cause?.message !== 'bad port') throw error;
    } finally {
      await new Promise((closed) => server.close(closed));
    }
  }
  throw new Error('Could not allocate a loopback port usable by Fetch');
}

async function waitForHealth(baseUrl, proc, getLogs, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`server.mjs exited prematurely (${proc.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.status === 200) {
        const body = await res.json();
        if (body && body.ok === true) return;
      }
    } catch {
      // keep polling until server is listening
    }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health:\n${getLogs()}`);
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolveStop();
    }, 2500);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });
}

export async function startApp(options = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'tsumiki-data-'));
  const ownsDataDir = !options.dataDir;
  let baseUrl;
  let logs = '';
  let proc = null;

  async function boot() {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    logs = '';
    proc = spawn(process.execPath, ['server.mjs'], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { logs += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { logs += d.toString('utf8'); });
    await waitForHealth(baseUrl, proc, () => logs);
  }

  await boot();

  async function req(method, path, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    let payload;
    if (body !== undefined) {
      if (typeof body === 'string') {
        payload = body;
        if (!headers['content-type'] && !headers['Content-Type']) {
          headers['content-type'] = 'application/json';
        }
      } else {
        payload = JSON.stringify(body);
        if (!headers['content-type'] && !headers['Content-Type']) {
          headers['content-type'] = 'application/json';
        }
      }
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: payload,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  async function restart() {
    await stopProcess(proc);
    await sleep(80);
    await boot();
  }

  async function stop() {
    await stopProcess(proc);
    proc = null;
  }

  async function start() {
    if (!proc) await boot();
  }

  async function cleanup() {
    await stopProcess(proc);
    proc = null;
    if (ownsDataDir) {
      for (let i = 0; i < 4; i += 1) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(80);
        }
      }
    }
  }

  async function collectFrontendBundle() {
    const visited = new Set();
    const chunks = [];
    const externalRefs = [];

    async function loadAsset(assetPath) {
      const normalized = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
      if (visited.has(normalized)) return;
      visited.add(normalized);
      const res = await fetch(`${baseUrl}${normalized}`);
      if (res.status !== 200) return;
      const body = await res.text();
      chunks.push(`/* ${normalized} */\n${body}`);

      const baseDir = normalized.endsWith('/') ? normalized : posix.dirname(normalized);
      // Scan HTML <script src> and <link href>
      for (const m of body.matchAll(/<(?:script|link)\b[^>]+(?:src|href)=["']([^"']+)["']/giu)) {
        const ref = m[1].trim();
        if (/^https?:\/\//iu.test(ref) || ref.startsWith('//')) {
          externalRefs.push(ref);
        } else if (!ref.startsWith('#') && !ref.startsWith('data:')) {
          const resolved = ref.startsWith('/') ? ref : posix.normalize(posix.join(baseDir, ref));
          await loadAsset(resolved);
        }
      }
      // Scan local ES module imports inside JS assets
      if (/\.m?js(?:\?|$)/iu.test(normalized)) {
        for (const m of body.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s+["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/gu)) {
          const ref = (m[1] || m[2] || '').trim();
          if (ref) {
            const resolved = posix.normalize(posix.join(baseDir, ref));
            await loadAsset(resolved);
          }
        }
      }
    }

    await loadAsset('/');
    return { text: chunks.join('\n'), externalRefs, assets: [...visited] };
  }

  async function openSse(path) {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    const events = [];
    let closed = false;
    const waiters = [];

    function notify() {
      while (waiters.length) {
        const fn = waiters.shift();
        fn();
      }
    }

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const pump = (async () => {
      if (!reader) {
        closed = true;
        notify();
        return;
      }
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const rawBlock = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const lines = rawBlock.split('\n');
            let eventName = 'message';
            const dataLines = [];
            for (const line of lines) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join('\n');
              let parsed = null;
              try { parsed = JSON.parse(rawData); } catch { /* leave null */ }
              events.push({ event: eventName, rawData, data: parsed });
              notify();
            }
          }
        }
      } catch {
        // aborted or disconnected
      } finally {
        closed = true;
        notify();
      }
    })();

    async function waitForEvent(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find(predicate);
        if (found) return found;
        if (closed) break;
        await new Promise((r) => {
          const t = setTimeout(r, Math.max(20, Math.min(200, deadline - Date.now())));
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
      throw new Error(`Timed out waiting for SSE event. Received so far: ${JSON.stringify(events)}`);
    }

    async function waitForClose(timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!closed && Date.now() < deadline) {
        await new Promise((r) => {
          const t = setTimeout(r, Math.max(20, Math.min(200, deadline - Date.now())));
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
      return closed;
    }

    function close() {
      controller.abort();
    }

    return {
      status: res.status,
      headers: res.headers,
      events,
      waitForEvent,
      waitForClose,
      close,
      pump,
    };
  }

  return {
    get baseUrl() { return baseUrl; },
    get dataDir() { return dataDir; },
    getLogs: () => logs,
    req,
    restart,
    stop,
    start,
    cleanup,
    collectFrontendBundle,
    openSse,
  };
}

export function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

export function stripFieldsInJsonFiles(dir, fieldsToStrip) {
  let modifiedFiles = 0;
  function transform(node) {
    if (Array.isArray(node)) {
      for (const item of node) transform(item);
    } else if (node && typeof node === 'object') {
      for (const f of fieldsToStrip) {
        if (Object.prototype.hasOwnProperty.call(node, f)) {
          delete node[f];
        }
      }
      for (const v of Object.values(node)) transform(v);
    }
  }
  for (const file of walkFiles(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      transform(parsed);
      writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf8');
      modifiedFiles += 1;
    } catch {
      // ignore non-JSON files
    }
  }
  return modifiedFiles;
}
