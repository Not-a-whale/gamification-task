import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RowDataPacket } from 'mysql2';
import { pool } from '../db.ts';
import { toNumber } from '../common.ts';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().optional(),
});

interface LeaderboardRow extends RowDataPacket {
  user_id: string;
  username: string;
  total_score: string;
  score_count: number;
  last_activity: Date;
}

// Query plan (EXPLAIN):
//   - user_stats: range scan on idx_user_stats_leaderboard
//     (total_score DESC, user_id ASC), reads up to LIMIT rows.
//   - users: PRIMARY key lookup via JOIN.
// Total cost: O(log n + limit) regardless of total user count.

function parseCursor(cursor: string): { totalScore: number; userId: number } | null {
  const parts = cursor.split('_');
  if (parts.length !== 2) return null;
  const totalScore = Number(parts[0]);
  const userId = Number(parts[1]);
  if (!Number.isFinite(totalScore) || !Number.isFinite(userId)) return null;
  return { totalScore, userId };
}

export async function leaderboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/leaderboard', async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid query parameters',
        details: parsed.error.flatten(),
      });
    }

    const { limit, cursor } = parsed.data;

    let whereClause = '';
    const params: (number | string)[] = [];

    if (cursor) {
      const parsed = parseCursor(cursor);
      if (!parsed) {
        return reply.code(400).send({ error: 'Invalid cursor' });
      }
      whereClause = 'WHERE s.total_score < ? OR (s.total_score = ? AND s.user_id > ?)';
      params.push(parsed.totalScore, parsed.totalScore, parsed.userId);
    }

    params.push(limit);

    const [rows] = await pool.query<LeaderboardRow[]>(
      `
      SELECT
        s.user_id,
        u.username,
        s.total_score,
        s.score_count,
        s.last_activity
      FROM user_stats s
      JOIN users u ON u.id = s.user_id
      ${whereClause}
      ORDER BY s.total_score DESC, s.user_id ASC
      LIMIT ?
      `,
      params,
    );

    const baseRank = cursor ? null : 1;

    const entries = rows.map((row, i) => ({
      rank: baseRank !== null ? baseRank + i : null,
      user_id: row.user_id,
      username: row.username,
      total_score: toNumber(row.total_score),
      average_score: row.score_count > 0
        ? Number((toNumber(row.total_score) / row.score_count).toFixed(2))
        : 0,
      last_activity: row.last_activity.toISOString(),
    }));

    const lastRow = rows[rows.length - 1];
    const nextCursor =
      rows.length === limit && lastRow
        ? `${lastRow.total_score}_${lastRow.user_id}`
        : null;

    return reply.send({
      entries,
      next_cursor: nextCursor,
    });
  });
}