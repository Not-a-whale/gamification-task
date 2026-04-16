import Fastify from 'fastify';
import { config } from './config.ts';
import { pool, ping } from './db.ts';
import { userRoutes } from './routes/users.ts';
import { scoresRoutes } from './routes/scores.ts';
import { leaderboardRoutes } from './routes/leaderboard.ts';
import { registerErrorHandlers } from './error-handler.ts';
import rateLimit from '@fastify/rate-limit';

const app = Fastify({
    logger: {
        level: config.NODE_ENV === 'production' ? 'info' : 'debug',
        transport:
            config.NODE_ENV === 'development'
                ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } }
                : undefined,
    },
    disableRequestLogging: false,
});

app.get('/health', async () => {
    await ping();
    return { status: 'ok' };
});


registerErrorHandlers(app);

await app.register(scoresRoutes);
await app.register(leaderboardRoutes);
await app.register(userRoutes);

await app.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    allowList: (request) => request.method === 'GET',
  });

async function start() {
    try {
        await ping();
        app.log.info('Database connection established');

        await app.listen({ port: config.PORT, host: config.HOST });
    } catch (err) {
        app.log.error(err);
        await pool.end().catch(() => { });
        process.exit(1);
    }
}

const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down gracefully`);
    try {
        await app.close();
        await pool.end();
        process.exit(0);
    } catch (err) {
        app.log.error({ err }, 'Error during shutdown');
        process.exit(1);
    }
};


process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

void start();