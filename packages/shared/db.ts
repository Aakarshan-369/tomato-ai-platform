import pg from "pg";
import { env } from "./env.ts";

pg.types.setTypeParser(20, Number); // bigint -> number: micro-rupee totals stay far below 2^53
export const db = new pg.Pool({
  connectionString: env.databaseUrl, max: Number(process.env.PG_POOL ?? 4), idleTimeoutMillis: 20_000,
});
db.on("error", (e) => console.error("postgres idle client error:", e.message));
export const q = async <T = any>(text: string, params: unknown[] = []): Promise<T[]> => (await db.query(text, params)).rows as T[];
export const one = async <T = any>(text: string, params: unknown[] = []): Promise<T | undefined> => (await q<T>(text, params))[0];
