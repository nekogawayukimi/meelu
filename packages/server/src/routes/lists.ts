import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireScope, actorOf } from '../http.js';
import { audit } from '../audit.js';
import { DomainName, Email } from '../validation.js';
import { assertList, createList, deleteList, getList, listLists, mailman, mm, updateList } from '../services/lists.js';
import { notFound } from '../errors.js';

const Kind = z.enum(['discussion', 'announce']);
const Policy = z.enum(['open', 'confirm', 'moderate', 'confirm_then_moderate']);
const Role = z.enum(['member', 'owner', 'moderator']);
const Settings = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(''),
  kind: Kind.default('discussion'),
  subscriptionPolicy: Policy.default('confirm'),
  allowedSenders: z.array(Email).max(200).default([]),
  replyToList: z.boolean().default(false),
});

export function listRoutes(ctx: Ctx): Router {
  const r = Router();
  const addr = (v: unknown) => Email.parse(String(v));

  r.get(
    '/lists',
    requireScope('lists:read'),
    wrap(async (req, res) => {
      const domain = req.query.domain ? DomainName.parse(String(req.query.domain)) : undefined;
      res.json(await listLists(ctx, domain));
    }),
  );

  r.post(
    '/lists',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const b = Settings.extend({ address: Email, owners: z.array(Email).max(20).default([]) }).parse(req.body);
      const { address, owners, ...settings } = b;
      const list = await createList(ctx, address, settings, owners);
      audit(ctx.db, actorOf(req), 'list.created', address);
      res.status(201).json(list);
    }),
  );

  r.get(
    '/lists/:address',
    requireScope('lists:read'),
    wrap(async (req, res) => {
      res.json(await getList(ctx, addr(req.params.address)));
    }),
  );

  r.patch(
    '/lists/:address',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      const patch = Settings.partial()
        .extend({ description: z.string().trim().max(500).optional(), allowedSenders: z.array(Email).max(200).optional() })
        .strict()
        .parse(req.body);
      const list = await updateList(ctx, address, patch);
      audit(ctx.db, actorOf(req), 'list.updated', address);
      res.json(list);
    }),
  );

  r.delete(
    '/lists/:address',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      await deleteList(ctx, address);
      audit(ctx.db, actorOf(req), 'list.deleted', address);
      res.status(204).end();
    }),
  );

  // --- Abonnés, propriétaires, modérateurs ---
  r.get(
    '/lists/:address/members',
    requireScope('lists:read'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const role = Role.parse(req.query.role ?? 'member');
      const members = await mm(() => mailman(ctx).roster(address, role));
      res.json(members.map((m) => ({ email: m.email, name: m.display_name ?? '', role: m.role })));
    }),
  );

  r.post(
    '/lists/:address/members',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const b = z
        .object({ email: Email, name: z.string().trim().max(120).optional(), role: Role.default('member'), confirm: z.boolean().default(false), welcome: z.boolean().optional() })
        .parse(req.body);
      const out = await mm(() => mailman(ctx).subscribe(address, b.email, { displayName: b.name, role: b.role, confirm: b.confirm && b.role === 'member', welcome: b.welcome }));
      audit(ctx.db, actorOf(req), out.pending ? 'list.subscription_pending' : 'list.subscribed', `${b.email} → ${address} (${b.role})`);
      res.status(out.pending ? 202 : 201).json({ email: b.email, role: b.role, pending: out.pending });
    }),
  );

  r.delete(
    '/lists/:address/members/:email',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const email = Email.parse(String(req.params.email));
      const role = Role.parse(req.query.role ?? 'member');
      if (!(await mm(() => mailman(ctx).unsubscribe(address, email, role)))) throw notFound('Abonné');
      audit(ctx.db, actorOf(req), 'list.unsubscribed', `${email} → ${address} (${role})`);
      res.status(204).end();
    }),
  );

  // --- Modération ---
  r.get(
    '/lists/:address/held',
    requireScope('lists:read'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const held = await mm(() => mailman(ctx).held(address));
      res.json(held.map((h) => ({ id: h.request_id, sender: h.sender, subject: h.subject, reason: h.reason, date: h.hold_date ?? null })));
    }),
  );

  r.post(
    '/lists/:address/held/:id',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const id = z.coerce.number().int().min(0).parse(req.params.id);
      const { action } = z.object({ action: z.enum(['accept', 'discard', 'reject']) }).parse(req.body);
      await mm(() => mailman(ctx).moderate(address, id, action));
      audit(ctx.db, actorOf(req), `list.message_${action}`, `${address} #${id}`);
      res.status(204).end();
    }),
  );

  r.get(
    '/lists/:address/requests',
    requireScope('lists:read'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const pending = await mm(() => mailman(ctx).pending(address));
      res.json(pending.filter((p) => p.token_owner === 'moderator').map((p) => ({ token: p.token, email: p.email, name: p.display_name ?? '', date: p.when ?? null })));
    }),
  );

  r.post(
    '/lists/:address/requests/:token',
    requireScope('lists:write'),
    wrap(async (req, res) => {
      const address = addr(req.params.address);
      assertList(ctx, address);
      const token = z.string().regex(/^[A-Za-z0-9]{8,64}$/).parse(req.params.token);
      const { action } = z.object({ action: z.enum(['accept', 'discard', 'reject']) }).parse(req.body);
      await mm(() => mailman(ctx).handleRequest(address, token, action));
      audit(ctx.db, actorOf(req), `list.request_${action}`, address);
      res.status(204).end();
    }),
  );

  return r;
}
