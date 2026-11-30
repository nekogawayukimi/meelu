import { z } from 'zod';
import { SERVICES, TARGETS, JAILS } from './targets.js';

const Domain = z.string().max(253).regex(/^(?!-)[a-z0-9-]{1,63}(\.(?!-)[a-z0-9-]{1,63})+$/);
const Selector = z.string().regex(/^[a-z0-9]{1,32}$/);
const Pem = z
  .string()
  .max(8192)
  .regex(/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END PRIVATE KEY-----\n?$/);

const CertChain = z
  .string()
  .max(65536)
  .regex(/^(-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?)+$/);

export const Request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({ action: z.literal('quota-usage') }).strict(),
  z.object({ action: z.literal('queue-list') }).strict(),
  z.object({ action: z.literal('queue-flush') }).strict(),
  z.object({ action: z.literal('queue-delete'), id: z.string().regex(/^[0-9A-Za-z]{6,20}$/) }).strict(),
  z.object({ action: z.literal('bans') }).strict(),
  z.object({ action: z.literal('unban'), jail: z.enum(JAILS), ip: z.union([z.ipv4(), z.ipv6()]) }).strict(),
  z.object({ action: z.literal('install-config'), names: z.array(z.enum(Object.keys(TARGETS) as [string, ...string[]])).min(1).max(50) }).strict(),
  z.object({ action: z.literal('write-dkim-key'), domain: Domain, selector: Selector, pem: Pem }).strict(),
  z.object({ action: z.literal('install-cert'), host: Domain, fullchain: CertChain, key: Pem }).strict(),
  z.object({ action: z.literal('remove-dkim-key'), domain: Domain, selector: Selector }).strict(),
  z.object({ action: z.literal('reload'), service: z.enum(Object.keys(SERVICES) as [keyof typeof SERVICES, ...(keyof typeof SERVICES)[]]) }).strict(),
]);
export type Request = z.infer<typeof Request>;

export type Response = { ok: true; data?: unknown } | { ok: false; error: string };
