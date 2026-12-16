import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Thin wrapper around `gmgn-cli` (the official GMGN OpenAPI CLI). The CLI does the request
 * signing (Ed25519 API key, `X-Signature`); GMGN builds and submits the swap server-side for the
 * wallet bound to the API key. We call the CLI's JS entry with our own Node binary (no shell),
 * pass credentials through the child's environment only, and run it from an empty folder so it
 * never picks up some other `.env`.
 */
export interface GmgnRunner {
  run(args: string[]): Promise<unknown>;
}

export class GmgnError extends Error {
  constructor(
    message: string,
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

export function resolveGmgnCli(explicit?: string): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`live.gmgnCliPath not found: ${explicit}`);
    return explicit;
  }
  try {
    const req = createRequire(import.meta.url);
    const pkg = req.resolve('gmgn-cli/package.json');
    return path.join(path.dirname(pkg), 'dist', 'index.js');
  } catch {
    throw new Error('gmgn-cli not installed. Run: npm install --save-exact gmgn-cli@1.7.2');
  }
}

export class GmgnCli implements GmgnRunner {
  private cwd: string;

  constructor(
    private entry: string,
    private env: { apiKey: string; privateKey?: string },
    private timeoutMs = 30_000,
  ) {
    this.cwd = path.resolve('data', 'gmgn-cwd');
    fs.mkdirSync(this.cwd, { recursive: true });
  }

  run(args: string[]): Promise<unknown> {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT, // Windows needs it for networking
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      GMGN_API_KEY: this.env.apiKey,
    };
    if (this.env.privateKey) env.GMGN_PRIVATE_KEY = this.env.privateKey; // read-only calls don't need it
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [this.entry, ...args, '--raw'],
        { cwd: this.cwd, env, timeout: this.timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const out = stdout.trim();
          const errText = `${stderr}`.trim();
          if (err) {
            const msg = (errText || out || err.message).slice(0, 500);
            return reject(new GmgnError(`gmgn-cli ${args[0]}: ${msg}`, /429|RATE_LIMIT/.test(msg)));
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(lastJsonLine(out));
          } catch {
            return reject(new GmgnError(`gmgn-cli ${args[0]}: unreadable output: ${out.slice(0, 300)}`));
          }
          try {
            resolve(unwrap(parsed));
          } catch (e) {
            reject(e instanceof GmgnError ? new GmgnError(`gmgn-cli ${args[0]}: ${e.message}`, e.rateLimited) : e);
          }
        },
      );
    });
  }
}

function lastJsonLine(out: string): string {
  const lines = out.split(/\r?\n/).filter((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
  if (!lines.length) throw new Error('no JSON');
  return lines[lines.length - 1]!;
}

/** Accept both `{code, data: {...}}` envelopes and bare objects. Non-zero codes are errors. */
export function unwrap(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v) && 'data' in v) {
    const o = v as { code?: unknown; data: unknown; message?: unknown; msg?: unknown; error?: unknown };
    if (o.code !== undefined && o.code !== 0 && o.code !== '0' && o.code !== 200) {
      const msg = String(o.message ?? o.msg ?? o.error ?? `code ${String(o.code)}`);
      throw new GmgnError(msg, o.code === 429);
    }
    return o.data;
  }
  return v;
}

export interface GmgnOrder {
  order_id?: string;
  hash?: string;
  status?: string;
  error_code?: string;
  error_status?: string;
  report?: {
    input_amount?: string;
    input_token_decimals?: number;
    output_amount?: string;
    output_token_decimals?: number;
    gas_native?: string;
  };
}
