/**
 * Applies tools/data/quote-corrections-2026-12.json: quotes credited to the wrong
 * person get the right author; entries with `to: null` are taken down
 * (status 'rejected', not deleted).
 *
 * Each correction runs once. The old values are kept in quote_corrections, which
 * also stops a later deploy from overriding an edit made in /control. A quote
 * whose author was already changed by hand is left alone.
 *
 * To undo everything:
 *   UPDATE runtime_quotes q SET author=c.old_author, status=c.old_status,
 *     enrichment=c.old_enrichment FROM quote_corrections c WHERE c.quote_id=q.id;
 *
 *   DATABASE_URL=... node tools/apply-quote-corrections.mjs
 */
import fs from "node:fs";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[corrections] DATABASE_URL not set");
  process.exit(1);
}
const list = JSON.parse(fs.readFileSync(new URL("./data/quote-corrections-2026-12.json", import.meta.url), "utf8"));

const client = new pg.Client({
  connectionString: url,
  ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false },
  connectionTimeoutMillis: 10_000,
});
await client.connect();
try {
  await client.query("BEGIN");
  await client.query(`CREATE TABLE IF NOT EXISTS quote_corrections (
    quote_id       TEXT PRIMARY KEY,
    old_author     TEXT NOT NULL,
    old_status     TEXT NOT NULL,
    old_enrichment JSONB,
    new_author     TEXT,
    applied_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const input = JSON.stringify(list);
  // Record the old values first; only rows recorded by this run are changed.
  const { rows } = await client.query(
    `INSERT INTO quote_corrections (quote_id, old_author, old_status, old_enrichment, new_author)
     SELECT q.id, q.author, q.status, q.enrichment, c."to"
       FROM jsonb_to_recordset($1::jsonb) AS c(id text, "from" text, "to" text)
       JOIN runtime_quotes q ON q.id = c.id AND q.author = c."from" AND q.status = 'published'
     ON CONFLICT (quote_id) DO NOTHING
     RETURNING quote_id`,
    [input],
  );
  const ids = rows.map((r) => r.quote_id);
  // The saved Deep Dive (enrichment) was written about the wrong author, so it is
  // cleared and gets generated again.
  await client.query(
    `UPDATE runtime_quotes q
        SET author     = COALESCE(c.new_author, q.author),
            status     = CASE WHEN c.new_author IS NULL THEN 'rejected' ELSE q.status END,
            enrichment = CASE WHEN c.new_author IS NULL THEN q.enrichment ELSE NULL END
       FROM quote_corrections c
      WHERE c.quote_id = q.id AND q.id = ANY($1)`,
    [ids],
  );
  await client.query("COMMIT");
  const done = new Set(ids);
  const renamed = list.filter((c) => done.has(c.id) && c.to).length;
  console.log(`[corrections] renamed ${renamed}, taken down ${ids.length - renamed}, already done or changed by hand ${list.length - ids.length}`);
} catch (e) {
  await client.query("ROLLBACK");
  throw e;
} finally {
  await client.end();
}
