// @neondatabase/serverless の差し替え。テストの中だけで動く使い捨ての Postgres(PGlite)につなぐ。
// store.ts が使っている範囲(pool.query / pool.connect → client.query / release)だけを用意してある。
import { PGlite } from '@electric-sql/pglite';

let db: PGlite | null = null;

export function testDb(): PGlite {
	if (!db) db = new PGlite();
	return db;
}

export async function resetTestDb(): Promise<void> {
	if (db) await db.close();
	db = new PGlite();
}

async function run(text: string, params: unknown[] = []) {
	const result = await testDb().query(text, params as never[]);
	return { rows: result.rows as Record<string, unknown>[], rowCount: result.affectedRows ?? result.rows.length };
}

export class Pool {
	constructor(_options?: unknown) {}
	query(text: string, params?: unknown[]) {
		return run(text, params);
	}
	async connect() {
		return { query: run, release() {} };
	}
}
