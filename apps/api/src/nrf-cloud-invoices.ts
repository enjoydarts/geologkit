import { Hono } from 'hono';
import { z } from 'zod';
import { CLOUD_METERS, getNrfCloudSettings } from './cloud-usage';
import type { Env, Vars } from './index';
const amount = z.number().finite().min(0).max(1000000);
const schema = z
  .strictObject({
    period_start_ms: z.number().int().nonnegative().safe(),
    period_end_ms: z.number().int().positive().safe(),
    invoice_ref: z.string().trim().min(1).max(128),
    currency: z.literal('USD'),
    total_usd: amount,
    tax_usd: amount.nullable(),
    meters: z
      .array(
        z.strictObject({
          meter: z.enum(CLOUD_METERS),
          units: z.number().int().nonnegative().safe(),
          cost_usd: amount,
        }),
      )
      .max(CLOUD_METERS.length),
    source: z.enum(['manual', 'admin_export']),
    confirmed: z.literal(true),
  })
  .refine((v) => v.tax_usd === null || v.tax_usd <= v.total_usd)
  .refine((v) => new Set(v.meters.map((m) => m.meter)).size === v.meters.length);
const micro = (n: number) => Math.round(n * 1e6);
const usd = (n: number) => n / 1e6;
type InvoiceRow = {
  id: string;
  org_scope: string;
  period_start_ms: number;
  period_end_ms: number;
  invoice_ref: string;
  total_micro_usd: number;
  tax_micro_usd: number | null;
  meters_json: string;
  source: string;
  imported_at_ms: number;
  currency: string;
};

async function listInvoices(db: D1Database, ownerId: string, org: string) {
  const rows = await db
    .prepare(
      'SELECT * FROM nrf_cloud_invoices WHERE owner_id=? AND org_scope=? ORDER BY period_start_ms DESC,imported_at_ms DESC,id DESC LIMIT 36',
    )
    .bind(ownerId, org)
    .all<InvoiceRow>();
  return Promise.all(
    rows.results.map(async (row) => {
      const usage = await db
        .prepare(
          'SELECT meter_key, SUM(attempted) AS attempted, SUM(estimated_micro_usd) AS estimated FROM nrf_cloud_usage_daily WHERE owner_id=? AND day_ms>=? AND day_ms<? GROUP BY meter_key',
        )
        .bind(ownerId, row.period_start_ms, row.period_end_ms)
        .all<{ meter_key: string; attempted: number; estimated: number }>();
      const local = new Map(usage.results.map((x) => [x.meter_key, x]));
      const provider = JSON.parse(row.meters_json) as {
        meter: string;
        units: number;
        cost_usd: number;
      }[];
      return {
        id: row.id,
        period_start_ms: row.period_start_ms,
        period_end_ms: row.period_end_ms,
        invoice_ref: row.invoice_ref,
        currency: row.currency,
        total_usd: usd(row.total_micro_usd),
        tax_usd: row.tax_micro_usd === null ? null : usd(row.tax_micro_usd),
        source: row.source,
        imported_at_ms: row.imported_at_ms,
        meters: provider.map((p) => ({
          ...p,
          local_attempted: local.get(p.meter)?.attempted ?? 0,
          local_estimated_usd: usd(local.get(p.meter)?.estimated ?? 0),
          unit_difference: p.units - (local.get(p.meter)?.attempted ?? 0),
        })),
        local_request_estimate_usd: usd(usage.results.reduce((s, r) => s + r.estimated, 0)),
      };
    }),
  );
}
export const invoiceRoutes = new Hono<{ Bindings: Env; Variables: Vars }>();
invoiceRoutes.get('/api/usage/nrf-cloud/invoices', async (c) => {
  const owner = c.get('ownerId'),
    settings = await getNrfCloudSettings(c.env.DB, owner);
  if (!settings.plan.org_scope) return c.json({ invoices: [] });
  return c.json({ invoices: await listInvoices(c.env.DB, owner, settings.plan.org_scope) });
});
invoiceRoutes.post('/api/usage/nrf-cloud/invoices', async (c) => {
  const owner = c.get('ownerId'),
    settings = await getNrfCloudSettings(c.env.DB, owner);
  if (!settings.plan.org_scope) return c.json({ code: 'org_scope_unknown' }, 422);
  if (Number(c.req.header('Content-Length') ?? 0) > 16384)
    return c.json({ code: 'invalid_invoice' }, 422);
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ code: 'invalid_invoice' }, 422);
  const v = parsed.data,
    start = new Date(v.period_start_ms);
  if (
    start.getUTCDate() !== 1 ||
    start.getUTCHours() !== 0 ||
    start.getUTCMinutes() !== 0 ||
    start.getUTCSeconds() !== 0 ||
    start.getUTCMilliseconds() !== 0 ||
    v.period_end_ms !== Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1) ||
    v.period_end_ms > Date.now()
  )
    return c.json({ code: 'invalid_invoice_period' }, 422);
  const result = await c.env.DB.prepare(
    `INSERT INTO nrf_cloud_invoices(id,owner_id,org_scope,period_start_ms,period_end_ms,invoice_ref,currency,total_micro_usd,tax_micro_usd,meters_json,source,imported_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,org_scope,invoice_ref) DO NOTHING`,
  )
    .bind(
      crypto.randomUUID(),
      owner,
      settings.plan.org_scope,
      v.period_start_ms,
      v.period_end_ms,
      v.invoice_ref,
      v.currency,
      micro(v.total_usd),
      v.tax_usd === null ? null : micro(v.tax_usd),
      JSON.stringify(v.meters),
      v.source,
      Date.now(),
    )
    .run();
  if (!result.meta.changes) return c.json({ code: 'invoice_reference_exists' }, 409);
  return c.json({ invoices: await listInvoices(c.env.DB, owner, settings.plan.org_scope) }, 201);
});
