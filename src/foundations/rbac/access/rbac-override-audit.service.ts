import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { DiscoveryService } from "@nestjs/core";
import { AbstractRepository } from "../../../core/neo4j/abstracts/abstract.repository";
import { RBAC_SAFE_OVERRIDE_METADATA } from "./rbac-access.constants";
import { RbacAccessRegistry } from "./rbac-access.registry";

/** The `AbstractRepository` methods that apply the record rule. Overriding one can drop it. */
export const RBAC_GUARDED_METHODS: readonly string[] = [
  "buildDefaultMatch",
  "find",
  "findById",
  "findByIds",
  "findByRelated",
  "findByRelatedEdge",
  "create",
  "put",
  "patch",
  "delete",
  "addToRelationship",
  "removeFromRelationship",
];

/**
 * Boot check for scoped RBAC paths (spec §5.8).
 *
 * Compiles every path once (`RbacAccessRegistry.warmUp`), then refuses to start when a repository
 * whose descriptor label has a path overrides a method of `RBAC_GUARDED_METHODS` anywhere in its
 * class chain below `AbstractRepository`, unless the override is marked `@RbacSafeOverride()`.
 * The error names the label, the class and the method of every such override.
 */
@Injectable()
export class RbacOverrideAuditService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RbacOverrideAuditService.name);

  constructor(private readonly discovery: DiscoveryService) {}

  async onApplicationBootstrap(): Promise<void> {
    RbacAccessRegistry.warmUp(this.logger);

    const pathLabels = new Set(RbacAccessRegistry.pathLabels());
    if (pathLabels.size === 0) return;

    const findings: string[] = [];
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;
      if (!(instance instanceof AbstractRepository)) continue;

      // `descriptor` is protected on AbstractRepository; the check reads only its label.
      const label = (instance as unknown as { descriptor?: { model?: { labelName?: string } } }).descriptor?.model
        ?.labelName;
      if (!label || !pathLabels.has(label)) continue;

      for (
        let prototype = Object.getPrototypeOf(instance);
        prototype && prototype !== AbstractRepository.prototype;
        prototype = Object.getPrototypeOf(prototype)
      ) {
        for (const method of RBAC_GUARDED_METHODS) {
          if (!Object.prototype.hasOwnProperty.call(prototype, method)) continue;
          const override = prototype[method];
          if (typeof override === "function" && Reflect.getMetadata(RBAC_SAFE_OVERRIDE_METADATA, override) === true)
            continue;
          findings.push(`${label} ${prototype.constructor.name}.${method}`);
        }
      }
    }

    if (findings.length > 0) {
      throw new Error(`rbac: repositories override guarded methods on path labels: ${findings.join(", ")}`);
    }
  }
}
