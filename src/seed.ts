// Generating all this stuff with faker.js
import { faker } from '@faker-js/faker';
import { config } from './config.ts';
import { pool } from './db.ts';

// ----------------------------------------------------------------------------
// Tunables
// ----------------------------------------------------------------------------
const USER_COUNT = config.SEED_USERS;
const SCORE_COUNT = config.SEED_SCORES;
const USER_BATCH = 5_000;
const SCORE_BATCH = 10_000;

// Power-law distribution of score activity across users.
// Activity weights determine relative probability of a user being chosen
// as the author of a random score event.
const COHORTS = [
  { name: 'whales', share: 0.1, weight: 6 }, // top 10% generate ~60% of scores
  { name: 'regulars', share: 0.3, weight: 1 }, // mid 30% generate ~30%
  { name: 'casual', share: 0.6, weight: 0.17 }, // bottom 60% generate ~10%
] as const;

// Scores are distributed across the last N days.
const ACTIVITY_DAYS = 90;

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------
function logStep(msg: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${msg}`);
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  logStep(`▶ ${label}`);
  const result = await fn();
  const elapsed = ((Date.now() - start) / 1000).toFixed(2);
  logStep(`✓ ${label} (${elapsed}s)`);
  return result;
}

/**
 * Build a weighted index lookup for picking a random user id
 * proportional to cohort activity weight.
 * Returns a function that yields a user id in [1, USER_COUNT].
 */
function buildWeightedPicker(userCount: number): () => number {
  const boundaries: { startId: number; endId: number; weight: number }[] = [];
  let cursor = 1;
  for (const cohort of COHORTS) {
    const size = Math.floor(userCount * cohort.share);
    boundaries.push({
      startId: cursor,
      endId: cursor + size - 1,
      weight: cohort.weight * size,
    });
    cursor += size;
  }
  // Assign leftover users (due to rounding) to the last cohort.
  const last = boundaries[boundaries.length - 1]!;
  if (cursor <= userCount) {
    last.endId = userCount;
    last.weight = COHORTS[COHORTS.length - 1]!.weight * (last.endId - last.startId + 1);
  }

  const totalWeight = boundaries.reduce((sum, b) => sum + b.weight, 0);

  return () => {
    let r = Math.random() * totalWeight;
    for (const b of boundaries) {
      if (r < b.weight) {
        return b.startId + Math.floor(Math.random() * (b.endId - b.startId + 1));
      }
      r -= b.weight;
    }
    return last.endId;
  };
}

// ----------------------------------------------------------------------------
// Seed users
// ----------------------------------------------------------------------------
async function seedUsers(): Promise<void> {
  const conn = await pool.getConnection();
  try {
    for (let offset = 0; offset < USER_COUNT; offset += USER_BATCH) {
      const size = Math.min(USER_BATCH, USER_COUNT - offset);
      const rows: (string | Date)[] = [];
      const placeholders: string[] = [];

      for (let i = 0; i < size; i++) {
        const id = offset + i + 1;
        const username = `${faker.internet.username().slice(0, 55)}_${id}`;
        const createdAt = faker.date.past({ years: 2 });
        rows.push(username, createdAt);
        placeholders.push('(?, ?)');
      }

      const sql = `INSERT INTO users (username, created_at) VALUES ${placeholders.join(',')}`;
      await conn.query(sql, rows);

      if ((offset + size) % 20_000 === 0 || offset + size === USER_COUNT) {
        logStep(`  users: ${offset + size}/${USER_COUNT}`);
      }
    }
  } finally {
    conn.release();
  }
}

// ----------------------------------------------------------------------------
// Seed scores
// ----------------------------------------------------------------------------
async function seedScores(): Promise<void> {
  const pickUser = buildWeightedPicker(USER_COUNT);
  const now = Date.now();
  const windowMs = ACTIVITY_DAYS * 24 * 60 * 60 * 1000;

  const conn = await pool.getConnection();
  try {
    // Disable FK and uniqueness checks for faster bulk insert.
    // Safe here: every user_id we emit is in [1, USER_COUNT], so all FKs hold.
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('SET UNIQUE_CHECKS = 0');

    for (let offset = 0; offset < SCORE_COUNT; offset += SCORE_BATCH) {
      const size = Math.min(SCORE_BATCH, SCORE_COUNT - offset);
      const rows: (number | Date)[] = [];
      const placeholders: string[] = [];

      for (let i = 0; i < size; i++) {
        const userId = pickUser();
        const value = faker.number.int({ min: 1, max: 1000 });
        const createdAt = new Date(now - Math.random() * windowMs);
        rows.push(userId, value, createdAt);
        placeholders.push('(?, ?, ?)');
      }

      const sql = `INSERT INTO scores (user_id, value, created_at) VALUES ${placeholders.join(',')}`;
      await conn.query(sql, rows);

      if ((offset + size) % 50_000 === 0 || offset + size === SCORE_COUNT) {
        logStep(`  scores: ${offset + size}/${SCORE_COUNT}`);
      }
    }
  } finally {
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    await conn.query('SET UNIQUE_CHECKS = 1');
    conn.release();
  }
}

// ----------------------------------------------------------------------------
// Rebuild user_stats from scores (single aggregate query)
// ----------------------------------------------------------------------------
async function rebuildUserStats(): Promise<void> {
  const conn = await pool.getConnection();
  try {
    await conn.query('TRUNCATE TABLE user_stats');
    await conn.query(`
      INSERT INTO user_stats (user_id, total_score, score_count, last_activity)
      SELECT user_id, SUM(value), COUNT(*), MAX(created_at)
      FROM scores
      GROUP BY user_id
    `);
  } finally {
    conn.release();
  }
}

// ----------------------------------------------------------------------------
// Main
// ----------------------------------------------------------------------------
async function main(): Promise<void> {
  logStep(`Seeding ${USER_COUNT} users, ${SCORE_COUNT} scores`);

  // Idempotency guard: if data is already present, skip with success exit.
  // This makes the seed container safe to include in `docker compose up`.
  const [rows] = await pool.query<{ count: number }[] & any[]>(
    'SELECT COUNT(*) AS count FROM users',
  );
  const existing = Number((rows as any)[0].count);
  if (existing > 0) {
    logStep(`Skipping seed: users table already has ${existing} rows`);
    await pool.end();
    return;
  }

  await timed('Insert users', seedUsers);
  await timed('Insert scores', seedScores);
  await timed('Rebuild user_stats', rebuildUserStats);

  // Quick sanity report.
  const [[{ u }]] = (await pool.query('SELECT COUNT(*) AS u FROM users')) as any;
  const [[{ s }]] = (await pool.query('SELECT COUNT(*) AS s FROM scores')) as any;
  const [[{ ustat }]] = (await pool.query('SELECT COUNT(*) AS ustat FROM user_stats')) as any;
  logStep(`Done. users=${u}, scores=${s}, user_stats=${ustat}`);

  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});