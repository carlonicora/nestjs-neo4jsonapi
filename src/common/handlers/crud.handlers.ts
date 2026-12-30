import { FastifyReply } from "fastify";
import { AbstractService, JsonApiDTOData } from "../../core/neo4j/abstracts/abstract.service";

/**
 * Standard query parameters for list operations
 */
export interface ListQueryParams {
  query: any;
  search?: string;
  fetchAll?: boolean;
  /** Legacy single-field order (`name`, `createdAt DESC`). Ignored when `sort` is present. */
  orderBy?: string;
  /** JSON:API `sort` (`-publicationDate,name`), validated by the service against its descriptor. Wins over `orderBy`. */
  sort?: string;
  /** Apply the request's `filter[...]` keys through the filters the service declares (`listFilters`); ignored when it declares none. */
  listFilters?: boolean;
}

/**
 * Creates handler functions for standard CRUD operations.
 * Controllers call these from their decorated methods, delegating
 * the actual logic while retaining their route and cross-cutting decorators.
 *
 * @param getService - Lambda returning the service instance (for DI compatibility)
 * @returns Object with findAll, findById, create, update, patch, delete handlers
 *
 * @example
 * ```typescript
 * @Controller()
 * export class CullController {
 *   private readonly crud = createCrudHandlers(() => this.cullService);
 *
 *   constructor(private readonly cullService: CullService) {}
 *
 *   @Get(endpoint)
 *   async findAll(@Res() reply, @Query() query, @Query("search") search?, ...) {
 *     return this.crud.findAll(reply, { query, search, fetchAll, orderBy, sort });
 *   }
 *
 *   @Put(`${endpoint}/:id`)
 *   @ValidateId("id")
 *   @CacheInvalidate(meta, "id")
 *   async update(@Res() reply, @Body() body: PutDTO) {
 *     return this.crud.update(reply, body);
 *   }
 * }
 * ```
 */
export function createCrudHandlers<TService extends AbstractService<any, any>>(getService: () => TService) {
  return {
    /**
     * Handle findAll requests with standard pagination/search
     */
    async findAll(reply: FastifyReply, params: ListQueryParams): Promise<void> {
      const response = await getService().find({
        term: params.search,
        query: params.query,
        fetchAll: params.fetchAll,
        orderBy: params.orderBy,
        sort: params.sort,
        listFilters: params.listFilters,
      });
      reply.send(response);
    },

    /**
     * Handle findById requests
     */
    async findById(reply: FastifyReply, id: string): Promise<void> {
      const response = await getService().findById({ id });
      reply.send(response);
    },

    /**
     * Handle create requests from JSON:API DTO
     *
     * Forwards `body.included` (JSON:API sidepost resources) to the service so
     * that subclass overrides of `createFromDTO` / `create` can consume them.
     * Existing callers that send no `included` receive `undefined`, which the
     * abstract implementation silently ignores — fully backward-compatible.
     */
    async create(reply: FastifyReply, body: { data: any; included?: any[] }): Promise<void> {
      const service = getService();
      // Restricted fields the user may not update never reach the write.
      const data = await service.restrictWrites(body.data as unknown as JsonApiDTOData);
      const response = await service.createFromDTO({
        data,
        included: body.included,
      });
      reply.send(response);
    },

    /**
     * Handle update (PUT) requests from JSON:API DTO
     *
     * Forwards `body.included` (JSON:API sidepost resources) to the service so
     * that subclass overrides of `putFromDTO` / `put` can consume them.
     * Existing callers that send no `included` receive `undefined`, which the
     * abstract implementation silently ignores — fully backward-compatible.
     */
    async update(reply: FastifyReply, body: { data: any; included?: any[] }): Promise<void> {
      const service = getService();
      // Restricted fields the user may not update never reach the write.
      const data = await service.restrictWrites(body.data as unknown as JsonApiDTOData);
      const response = await service.putFromDTO({
        data,
        included: body.included,
      });
      reply.send(response);
    },

    /**
     * Handle partial update (PATCH) requests from JSON:API DTO
     */
    async patch(reply: FastifyReply, body: { data: any }): Promise<void> {
      const service = getService();
      // Restricted fields the user may not update never reach the write.
      const data = await service.restrictWrites(body.data as unknown as JsonApiDTOData);
      const response = await service.patchFromDTO({ data });
      reply.send(response);
    },

    /**
     * Handle delete requests
     */
    async delete(reply: FastifyReply, id: string): Promise<void> {
      await getService().delete({ id });
      reply.send();
    },
  };
}
