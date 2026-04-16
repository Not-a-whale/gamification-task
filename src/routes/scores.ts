import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ResultSetHeader } from 'mysql2';
import { pool } from '../db.ts';

// Two-statement transaction:
//   1. INSERT into scores (append-only event log).
//   2. UPSERT into user_stats: O(1) on primary key.
// Both use primary key access; no scans.

const postBodySchema = z.object({
  user_id: z.number().int().positive(),
  value: z.number().int(),
});

export async function scoresRoutes(app: FastifyInstance): Promise<void> {
  app.post('/scores', async (request, reply) => {
    const parsed = postBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid request body',
        details: parsed.error.flatten(),
      });
    }

    const { user_id, value } = parsed.data;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [scoreResult] = await conn.query<ResultSetHeader>(
        'INSERT INTO scores (user_id, value) VALUES (?, ?)',
        [user_id, value],
      );

      await conn.query(
        `INSERT INTO user_stats (user_id, total_score, score_count, last_activity)
         VALUES (?, ?, 1, NOW())
         ON DUPLICATE KEY UPDATE
           total_score   = total_score + VALUES(total_score),
           score_count   = score_count + 1,
           last_activity = GREATEST(last_activity, VALUES(last_activity))`,
        [user_id, value],
      );

      await conn.commit();

      return reply.code(201).send({
        score_id: String(scoreResult.insertId),
        user_id,
        value,
      });
    } catch (err: any) {
      await conn.rollback().catch(() => {});

      if (err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.errno === 1452) {
        return reply.code(404).send({ error: 'User not found' });
      }

      request.log.error({ err }, 'POST /scores failed');
      return reply.code(500).send({ error: 'Internal server error' });
    } finally {
      conn.release();
    }
  });
}