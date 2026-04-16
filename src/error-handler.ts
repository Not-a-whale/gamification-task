import type { FastifyInstance, FastifyError, FastifyRequest, FastifyReply } from 'fastify';
import { ZodError } from 'zod';

export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    reply.code(404).send({
      error: 'Not Found',
      message: `Route ${request.method} ${request.url} not found`,
    });
  });

  app.setErrorHandler((err: FastifyError, request: FastifyRequest, reply: FastifyReply) => {

    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'Validation failed',
        details: err.flatten(),
      });
    }

    if (err.validation) {
      return reply.code(400).send({
        error: 'Validation failed',
        details: err.validation,
      });
    }

    if (err.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return reply.code(400).send({ error: 'Invalid JSON body' });
    }

    request.log.error({ err }, 'Unhandled error');

    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    reply.code(statusCode).send({
      error: statusCode === 500 ? 'Internal server error' : err.message,
    });
  });
}