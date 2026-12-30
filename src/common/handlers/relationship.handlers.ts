import { FastifyReply } from "fastify";
import { AbstractService } from "../../core/neo4j/abstracts/abstract.service";
import { FilterCriterion } from "../../core/neo4j/types/filter.criterion";

/**
 * Parameters for findByRelated queries
 */
export interface RelatedQueryParams {
  relationship: string;
  id: string | string[];
  query: any;
  search?: string;
  fetchAll?: boolean;
  /** Legacy single-field order (`name`, `createdAt DESC`). Ignored when `sort` is present. */
  orderBy?: string;
  /** JSON:API `sort` (`-publicationDate,name`), validated by the service against its descriptor. Wins over `orderBy`. */
  sort?: string;
  filters?: FilterCriterion[];
  /** Apply the request's `filter[...]` keys through the filters the service declares (`listFilters`); ignored when it declares none. */
  listFilters?: boolean;
}

/**
 * Creates handlers for relationship-based queries and operations.
 * Used for controllers that need to query entities by related entity ID
 * or manage to-many relationships.
 *
 * @param getService - Lambda returning the service instance
 * @returns Object with findByRelated, addToRelationship, removeFromRelationship handlers
 *
 * @example
 * ```typescript
 * @Controller()
 * export class GalleryController {
 *   private readonly relationships = createRelationshipHandlers(() => this.galleryService);
 *
 *   constructor(private readonly galleryService: GalleryService) {}
 *
 *   @Get(`${ownerMeta.endpoint}/:userId/${GalleryDescriptor.model.endpoint}`)
 *   async findByOwner(@Res() reply, @Param("userId") userId, @Query() query, ...) {
 *     return this.relationships.findByRelated(reply, {
 *       relationship: GalleryDescriptor.relationshipKeys.owner,
 *       id: userId, query, search, fetchAll, orderBy, sort,
 *     });
 *   }
 *
 *   @Post(`${galleryMeta.endpoint}/:galleryId/${photographMeta.endpoint}`)
 *   async addPhotographs(@Res() reply, @Param("galleryId") galleryId, @Body() body) {
 *     return this.relationships.addToRelationship(
 *       reply, galleryId, GalleryDescriptor.relationshipKeys.photograph, body.data
 *     );
 *   }
 * }
 * ```
 */
export function createRelationshipHandlers<TService extends AbstractService<any, any>>(getService: () => TService) {
  return {
    /**
     * Find entities by a related entity ID
     */
    async findByRelated(reply: FastifyReply, params: RelatedQueryParams): Promise<void> {
      const response = await getService().findByRelated({
        relationship: params.relationship as any,
        id: params.id,
        term: params.search,
        query: params.query,
        fetchAll: params.fetchAll,
        orderBy: params.orderBy,
        sort: params.sort,
        filters: params.filters,
        listFilters: params.listFilters,
      });
      reply.send(response);
    },

    /**
     * Add items to a to-many relationship
     */
    async addToRelationship(reply: FastifyReply, entityId: string, relationship: string, data: any): Promise<void> {
      const service = getService();
      // Restricted edge meta the user may not update never reaches the write.
      const restricted = await service.restrictWrites({
        id: entityId,
        type: "",
        relationships: { [relationship]: { data } },
      });
      const response = await service.addToRelationshipFromDTO({
        id: entityId,
        relationship: relationship as any,
        data: restricted.relationships?.[relationship]?.data as any,
      });
      reply.send(response);
    },

    /**
     * Remove items from a to-many relationship
     */
    async removeFromRelationship(
      reply: FastifyReply,
      entityId: string,
      relationship: string,
      data: any[],
    ): Promise<void> {
      const response = await getService().removeFromRelationshipFromDTO({
        id: entityId,
        relationship: relationship as any,
        data,
      });
      reply.send(response);
    },
  };
}
