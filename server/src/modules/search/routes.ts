import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireProjectAccess } from '../../middleware/auth.js';
import { projectParams } from '../../utils/validation.js';
import { DEFAULT_PAGE_SIZE, MAX_OFFSET, MAX_PAGE_SIZE, findWordPage, parseSearchConditions } from './query.js';

const searchBody = z.object({
  text: z.string().max(1000).optional(),
  conditions: z.unknown().optional(),
  sort: z.object({
    field: z.string().min(1),
    order: z.enum(['asc', 'desc']).default('asc'),
  }).optional(),
  offset: z.number().int().nonnegative().default(0).transform((offset) => Math.min(offset, MAX_OFFSET)),
  limit: z.number().int().positive().default(DEFAULT_PAGE_SIZE).transform((limit) => Math.min(limit, MAX_PAGE_SIZE)),
});

export async function searchRoutes(app: FastifyInstance) {
  const projectPrefix = '/api/v1/projects/:projectId';

  app.post(`${projectPrefix}/words/search`, {
    schema: { tags: ['Search'] },
    preHandler: [await requireProjectAccess('viewer')],
  }, async (request) => {
    const { projectId } = projectParams.parse(request.params);
    const body = searchBody.parse(request.body);

    return findWordPage(projectId, {
      text: body.text,
      conditions: body.conditions === undefined || body.conditions === null
        ? undefined
        : parseSearchConditions(body.conditions),
      sort: body.sort,
      offset: body.offset,
      limit: body.limit,
    });
  });
}
