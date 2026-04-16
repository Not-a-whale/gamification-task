import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RowDataPacket } from 'mysql2';
import { pool } from '../db.ts';
import { toNumber } from '../common.ts';

const paramsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

interface UserStatsRow extends RowDataPacket {
  user_id: string;
  username: string;
  total_score: string | null;
  score_count: number | null;
}

interface RankRow extends RowDataPacket {
  rank_above: string;
}

// Query plan (EXPLAIN):
//   - Range scan on idx_user_stats_leaderboard for total_score > X.
//   - Plus index lookup for the equal-score, smaller-id tail.
// Cost: O(log n + k) where k = number of users above this one.
// For top users this is near-instant; for bottom users worst-case O(n).
// Mitigation in production: cache rank with TTL or use a Redis ZSET.

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get('/users/:id/rank', async (request, reply) => {
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid user id' });
    }
    const { id } = parsed.data;

    const [userRows] = await pool.query<UserStatsRow[]>(
      `
      SELECT
        u.id         AS user_id,
        u.username,
        s.total_score,
        s.score_count
      FROM users u
      LEFT JOIN user_stats s ON s.user_id = u.id
      WHERE u.id = ?
      `,
      [id],
    );

    const user = userRows[0];
    if (!user) {
      return reply.code(404).send({ error: 'User not found' });
    }

    if (user.total_score === null) {
      return reply.send({
        user_id: user.user_id,
        username: user.username,
        rank: null,
        total_score: 0,
      });
    }

    const totalScore = toNumber(user.total_score);

    const [rankRows] = await pool.query<RankRow[]>(
      `
      SELECT COUNT(*) AS rank_above
      FROM user_stats
      WHERE total_score > ?
         OR (total_score = ? AND user_id < ?)
      `,
      [totalScore, totalScore, id],
    );

    const rank = toNumber(rankRows[0]!.rank_above) + 1;

    return reply.send({
      user_id: user.user_id,
      username: user.username,
      rank,
      total_score: totalScore,
    });
  });
}