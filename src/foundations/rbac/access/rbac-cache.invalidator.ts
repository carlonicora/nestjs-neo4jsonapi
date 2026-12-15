import { Injectable, Logger } from "@nestjs/common";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";
import { CacheService } from "../../../core/cache/services/cache.service";
import { RbacAccessRegistry } from "./rbac-access.registry";

/**
 * Clears, by JSON:API type, the cached responses a committed write may have made wrong for
 * users other than the writer (spec §5.10, D-4): every path label whose compiled path crosses a
 * relationship the write changed, plus the written label itself when it is a path label and the write
 * changed a relationship its own path starts with. `dependentPathLabels` covers both: a path's first hop
 * starts at its own label, so a write of that relationship on the label maps back to it. A write that
 * changed no relationship (a name edit) clears nothing.
 *
 * Called by `AbstractRepository` after every library write that committed. Errors are logged,
 * never thrown: the write has already committed and cached entries expire on their own.
 */
@Injectable()
export class RbacCacheInvalidator {
  private readonly logger = new Logger(RbacCacheInvalidator.name);

  constructor(private readonly cacheService: CacheService) {}

  async afterWrite(params: { label: string; relationshipTypes: readonly string[] }): Promise<void> {
    try {
      const labels = new Set<string>(RbacAccessRegistry.dependentPathLabels(params));
      if (labels.size === 0) return;

      const types = new Set<string>();
      for (const label of labels)
        for (const descriptor of entityDescriptorRegistry.getByLabel(label))
          if (!descriptor.isProjection && descriptor.model?.endpoint) types.add(descriptor.model.endpoint);

      const results = await Promise.allSettled([...types].map((type) => this.cacheService.invalidateByType(type)));
      results.forEach((result, index) => {
        if (result.status === "rejected")
          this.logger.error(
            `RBAC cache invalidation failed for type ${[...types][index]} after a ${params.label} write: ${String(result.reason)}`,
          );
      });
    } catch (error) {
      this.logger.error(`RBAC cache invalidation failed after a ${params.label} write: ${String(error)}`);
    }
  }
}
