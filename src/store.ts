// SQLite history: every report sent (so a scheduled report is never posted twice, even after a restart
// or when two instances run) plus the headline numbers of each run (audit trail / trend export).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Report } from './report.ts';

export interface SentRow {
  client: string;
  period_key: string;
  kind: string;
  status: string;
  sent_at: number;
  mrr: number;
  arr: number;
  customers: number;
  churn_rate: number | null;
  detail: string | null;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reports (
        client TEXT NOT NULL,
        period_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,          -- sending | sent | failed
        sent_at INTEGER NOT NULL,
        mrr REAL NOT NULL DEFAULT 0,
        arr REAL NOT NULL DEFAULT 0,
        customers INTEGER NOT NULL DEFAULT 0,
        churn_rate REAL,
        detail TEXT,
        PRIMARY KEY (client, period_key, kind)
      );
    `);
  }

  /**
   * Claim the right to send (client, period, kind). Returns false when it was already sent, or another
   * process claimed it in the last 10 minutes. A failed or stale claim can be retaken.
   */
  claim(client: string, periodKey: string, kind: string, now = Date.now()): boolean {
    const row = this.db.prepare('SELECT status, sent_at FROM reports WHERE client = ? AND period_key = ? AND kind = ?').get(client, periodKey, kind) as
      | { status: string; sent_at: number }
      | undefined;
    if (row?.status === 'sent') return false;
    if (row?.status === 'sending' && now - row.sent_at < 10 * 60_000) return false;
    const res = this.db
      .prepare(
        `INSERT INTO reports (client, period_key, kind, status, sent_at) VALUES (?, ?, ?, 'sending', ?)
         ON CONFLICT (client, period_key, kind) DO UPDATE SET status = 'sending', sent_at = excluded.sent_at
         WHERE reports.status = 'failed' OR (reports.status = 'sending' AND reports.sent_at < ?)`,
      )
      .run(client, periodKey, kind, now, now - 10 * 60_000);
    return Number(res.changes) > 0;
  }

  finish(client: string, periodKey: string, kind: string, status: 'sent' | 'failed', report: Report | null, detail: string | null, now = Date.now()): void {
    const c = report?.current;
    this.db
      .prepare(
        `INSERT INTO reports (client, period_key, kind, status, sent_at, mrr, arr, customers, churn_rate, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client, period_key, kind) DO UPDATE SET status = excluded.status, sent_at = excluded.sent_at,
           mrr = excluded.mrr, arr = excluded.arr, customers = excluded.customers, churn_rate = excluded.churn_rate, detail = excluded.detail`,
      )
      .run(client, periodKey, kind, status, now, c?.closingMrr ?? 0, c?.arr ?? 0, c?.closingCustomers ?? 0, c?.customerChurnRate ?? null, detail);
  }

  /** Forget a sent report so it can be sent again (`report --force`). */
  release(client: string, periodKey: string, kind: string): void {
    this.db.prepare('DELETE FROM reports WHERE client = ? AND period_key = ? AND kind = ?').run(client, periodKey, kind);
  }

  history(limit = 50, client?: string): SentRow[] {
    if (client) return this.db.prepare('SELECT * FROM reports WHERE client = ? ORDER BY sent_at DESC LIMIT ?').all(client, limit) as unknown as SentRow[];
    return this.db.prepare('SELECT * FROM reports ORDER BY sent_at DESC LIMIT ?').all(limit) as unknown as SentRow[];
  }

  close(): void {
    this.db.close();
  }
}
