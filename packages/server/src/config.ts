import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';

export const Mode = z.enum(['prod', 'local']);
export type Mode = z.infer<typeof Mode>;

const ConfigSchema = z.object({
  /** Fully qualified host name of the mail server (e.g. mail.example.org). */
  hostname: z.string().min(1).default('mail.localhost'),
  /** Initial mode; the live value is stored in the settings table afterwards. */
  mode: Mode.default('local'),
  /** Address the HTTP server binds to. */
  listenHost: z.string().default('127.0.0.1'),
  listenPort: z.coerce.number().int().min(1).max(65535).default(8443),
  /** SQLite database file, also read (read-only) by Postfix and Dovecot. */
  dbPath: z.string().default('/var/lib/meelu/meelu.db'),
  /** 32-byte key used to encrypt secrets at rest (DKIM private keys, provider tokens, TOTP seeds). */
  secretKeyPath: z.string().default('/etc/meelu/secret.key'),
  /** Unix socket of the privileged meelu-agent. */
  agentSocket: z.string().default('/run/meelu/agent.sock'),
  /** Directory where generated configuration is staged before the agent installs it. */
  stagingDir: z.string().default('/var/lib/meelu/staging'),
  /** Directory holding the compiled React UI. */
  webDir: z.string().optional(),
  /** TLS certificate and key for the HTTPS listener (UI, API, MTA-STS). Plain HTTP when absent (development). */
  tlsCertPath: z.string().optional(),
  tlsKeyPath: z.string().optional(),
  /** Plain HTTP port answering Let's Encrypt HTTP-01 challenges and redirecting to HTTPS (80 in production). */
  acmeHttpPort: z.coerce.number().int().min(1).max(65535).optional(),
  /** Mailman 3 Core REST API (local only). Mailing lists are disabled when absent. */
  mailman: z.object({ url: z.string().default('http://127.0.0.1:8001/3.1'), user: z.string(), password: z.string() }).optional(),
  /** Set when served behind TLS (cookies get the Secure flag). */
  secureCookies: z.boolean().default(true),
  /** Trust X-Forwarded-For from these proxies (Express "trust proxy" value). */
  trustProxy: z.union([z.boolean(), z.string()]).default(false),
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(path = process.env.MEELU_CONFIG ?? '/etc/meelu/meelu.json'): Config {
  const fromFile = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const env: Record<string, unknown> = {};
  if (process.env.MEELU_DB) env.dbPath = process.env.MEELU_DB;
  if (process.env.MEELU_PORT) env.listenPort = process.env.MEELU_PORT;
  if (process.env.MEELU_HOST) env.listenHost = process.env.MEELU_HOST;
  if (process.env.MEELU_SECRET_KEY) env.secretKeyPath = process.env.MEELU_SECRET_KEY;
  if (process.env.MEELU_WEB_DIR) env.webDir = process.env.MEELU_WEB_DIR;
  if (process.env.MEELU_INSECURE_COOKIES === '1') env.secureCookies = false;
  return ConfigSchema.parse({ ...fromFile, ...env });
}

export function configFrom(partial: Partial<Config>): Config {
  return ConfigSchema.parse(partial);
}
