import { Injectable } from "@nestjs/common";
import { DataModelInterface } from "../../../common/interfaces/datamodel.interface";
import { PolymorphicConfig } from "../../../common/interfaces/entity.schema.interface";
import { modelRegistry } from "../../../common/registries/registry";
import { unwrapNeo4jIntegers } from "../../../common/helpers/unwrap-neo4j-integer";
import { TokenResolverService } from "../services/token-resolver.service";

@Injectable()
export class EntityFactory {
  constructor(private readonly tokenResolverService: TokenResolverService) {}

  /**
   * The stored properties of a node-shaped value: a driver Node, or the `{ labels, properties }`
   * map `AbstractRepository.projectNodeOmitting` returns. Neo4j stores no null properties, so a
   * null key can only come from a projection that lists a property the node does not store: it
   * is dropped, and the mapper reads the property as absent, as with a plain node column.
   */
  private static storedProperties(properties: Record<string, unknown> | undefined): Record<string, unknown> {
    const stored: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(properties ?? {})) {
      if (value !== null) stored[key] = value;
    }
    return stored;
  }

  createGraphList<T extends DataModelInterface<any>>(params: { model: T; records: any[] }): ReturnType<T["mapper"]>[] {
    const nodeMap = new Map<string, any>();
    const rootEntityIds = new Set<string>();

    for (const record of params.records) {
      const rootEntity = this.createOrMerge({
        model: params.model,
        record,
        name: params.model.nodeName,
        nodeMap,
      });

      if (rootEntity?.id) {
        rootEntityIds.add(rootEntity.id);
      }

      this.processRelationships({
        record,
        nodeMap,
      });
    }

    const prefix = `${params.model.nodeName}#`;
    const finalResults: any[] = [];
    nodeMap.forEach((obj: any, key: string) => {
      if (key.startsWith(prefix) && rootEntityIds.has(obj.id)) {
        finalResults.push(obj);
      }
    });

    return finalResults;
  }

  private processRelationships(params: { record: any; nodeMap: Map<string, any> }): void {
    if (!modelRegistry) return;

    const relationshipFields = params.record.keys.filter(
      (key: string) => key.includes("_") && !["_element", "_node"].some((suffix) => key.endsWith(suffix)),
    );

    for (const fieldName of relationshipFields) {
      const relationship = params.record.get(fieldName);
      if (!relationship || !relationship.type || !relationship.properties) {
        continue;
      }

      const parts = fieldName.split("_");
      if (parts.length < 2) continue;

      const entityType = parts[parts.length - 1];
      const childModel = modelRegistry.get(entityType);

      if (!childModel) continue;

      const relationId = relationship.elementId || `${relationship.identity.low}`;
      const mapKey = `${entityType}#${relationId}`;

      if (params.nodeMap.has(mapKey)) continue;

      const entity = childModel.mapper({
        data: {
          id: relationId,
          ...relationship.properties,
          type: relationship.type,
        },
        record: params.record,
        entityFactory: this,
        name: fieldName,
      });

      params.nodeMap.set(mapKey, entity);

      if (relationship.startNodeElementId) {
        const startParts = relationship.startNodeElementId.split(":");
        const startId = startParts[startParts.length - 1].split("_")[0];
        const startType = this.getNodeTypeFromElementId(relationship.startNodeElementId);

        if (startType) {
          const startModel = modelRegistry.get(startType.toLowerCase());
          if (startModel) {
            const startKey = `${startType.toLowerCase()}#${startId}`;
            const startEntity = params.nodeMap.get(startKey);
            if (startEntity) {
              entity.startNode = startEntity;
            }
          }
        }
      }

      if (relationship.endNodeElementId) {
        const endParts = relationship.endNodeElementId.split(":");
        const endId = endParts[endParts.length - 1].split("_")[0];
        const endType = this.getNodeTypeFromElementId(relationship.endNodeElementId);

        if (endType) {
          const endModel = modelRegistry.get(endType.toLowerCase());
          if (endModel) {
            const endKey = `${endType.toLowerCase()}#${endId}`;
            const endEntity = params.nodeMap.get(endKey);
            if (endEntity) {
              entity.endNode = endEntity;
            }
          }
        }
      }
    }
  }

  private getNodeTypeFromElementId(elementId: string): string | null {
    const parts = elementId.split(":");
    if (parts.length < 2) return null;

    return null;
  }

  /**
   * Maps the column `name` of a record read through a `readAs: "list"` relationship (or nested
   * inside one), whatever its shape:
   * - a node (or an `{ labels, properties }` node-shaped map) or a relationship: one entity, read
   *   from the record as is;
   * - a list (the pattern-comprehension column `buildReturnStatement` returns for a `many`
   *   relationship): one entity per item;
   * - an item map `{ node, <key>: … }` (a list item carrying nested includes or polymorphic
   *   discriminator data): the entity of `node`, mapped against an overlay record where `name`
   *   reads `node` and `name_<key>` reads `item[key]`, every other column falling through to the
   *   record. createOrMerge, the `_hasParent` / `_discTarget` reads, the mappers and the edge props
   *   then read an item exactly as they read separate columns.
   *
   * Every entity it maps is mapped with `listRead`, so its own relationships are read the same way.
   * A relationship without `readAs: "list"` keeps the single-column read of `createOrMerge`.
   */
  private createOrMergeAll<T extends DataModelInterface<any>>(params: {
    model: T;
    record: any;
    name: string;
    nodeMap: Map<string, any>;
    polymorphic?: PolymorphicConfig;
  }): ReturnType<T["mapper"]>[] {
    if (!params.record?.has?.(params.name)) return [];
    const value = params.record.get(params.name);
    if (value === null || value === undefined) return [];

    if (!Array.isArray(value) && !EntityFactory.isItemMap(value)) {
      const entity = this.createOrMerge({ ...params, listRead: true });
      return entity ? [entity] : [];
    }

    const entities: ReturnType<T["mapper"]>[] = [];
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === null || item === undefined) continue;
      const overlay: Record<string, unknown> = {};
      if (EntityFactory.isItemMap(item)) {
        overlay[params.name] = item.node;
        for (const [key, itemValue] of Object.entries(item)) {
          if (key !== "node") overlay[`${params.name}_${key}`] = itemValue;
        }
      } else {
        overlay[params.name] = item;
      }
      const entity = this.createOrMerge({
        ...params,
        record: EntityFactory.overlayRecord(params.record, overlay),
        listRead: true,
      });
      if (entity) entities.push(entity);
    }
    return entities;
  }

  /** A list item map `{ node, … }` built by `buildReturnStatement`, as opposed to a node-shaped value. */
  private static isItemMap(value: unknown): value is { node: unknown; [key: string]: unknown } {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      "node" in value &&
      !("labels" in value) &&
      !("properties" in value)
    );
  }

  /**
   * A record whose `overlay` columns shadow the record's own. `keys` lists the overlay columns
   * first, so a lookup by key suffix finds the item's own column before an outer one.
   */
  private static overlayRecord(record: any, overlay: Record<string, unknown>): any {
    const overlayKeys = Object.keys(overlay);
    const baseKeys: string[] = (record?.keys ?? []).filter((key: string) => !(key in overlay));
    return {
      keys: [...overlayKeys, ...baseKeys],
      has: (key: string) => key in overlay || !!record?.has?.(key),
      get: (key: string) => (key in overlay ? overlay[key] : record?.get?.(key)),
    };
  }

  private createOrMerge<T extends DataModelInterface<any>>(params: {
    model: T;
    record: any;
    name: string;
    nodeMap: Map<string, any>;
    /**
     * When set, this relationship is polymorphic. For multi-label polymorphism
     * (i.e. polymorphic WITHOUT `discriminatorRelationship`), the discriminator
     * is invoked per row against the Neo4j node's labels to pick the correct
     * target model — so Order/Account/Person rows get mapped with their own
     * mappers, not the placeholder descriptor's. For the same-label taxonomy case
     * (discriminatorRelationship set) the placeholder path is used unchanged
     * because all candidates share a single Neo4j shape.
     */
    polymorphic?: PolymorphicConfig;
    /**
     * Set when the entity was reached through a `readAs: "list"` relationship (or nested inside
     * one): its relationships are list columns or item-map keys, read by `createOrMergeAll`.
     */
    listRead?: boolean;
  }): ReturnType<T["mapper"]> | undefined {
    if (!params.record.has(params.name)) return undefined;

    const data = params.record.get(params.name);
    if (!data) return undefined;

    const isNode = data.labels !== undefined;
    const isRelationship = data.type !== undefined && data.properties !== undefined;

    if (!isNode && !isRelationship) return undefined;

    // Multi-label polymorphic: resolve the target model via the discriminator
    // using the actual node labels from the row. Falls back to the placeholder
    // model if the discriminator throws or the resolved model isn't registered.
    let effectiveModel: DataModelInterface<any> = params.model;
    if (isNode && params.polymorphic && !params.polymorphic.discriminatorRelationship && modelRegistry) {
      try {
        const resolved = params.polymorphic.discriminator({
          properties: EntityFactory.storedProperties(data.properties),
          labels: data.labels ?? [],
        });
        const resolvedModel = modelRegistry.get(resolved.nodeName);
        if (resolvedModel) effectiveModel = resolvedModel;
      } catch {
        // Keep effectiveModel = params.model. The downstream mapper will produce
        // a shallow entity; better than crashing the whole query.
      }
    }

    const nodeType = effectiveModel.nodeName;
    let nodeId: string | undefined;
    let mapKey: string | undefined;

    if (isNode) {
      nodeId = data.properties?.id;
      if (!nodeId) return undefined;
      mapKey = `${nodeType}#${nodeId}`;
    } else if (isRelationship) {
      nodeId = data.elementId || `${data.identity.low}`;
      mapKey = `${nodeType}#${nodeId}`;
    }

    if (!mapKey || !nodeId) return undefined;

    let entity = params.nodeMap.get(mapKey);
    if (!entity) {
      if (isNode) {
        // Check for polymorphic discriminator data (e.g., skill_taxonomy_hasParent)
        const hasParentKey = `${params.name}_hasParent`;
        const hasParentValue = params.record.has(hasParentKey) ? params.record.get(hasParentKey) : undefined;

        entity = effectiveModel.mapper({
          data: {
            ...EntityFactory.storedProperties(data.properties),
            labels: data.labels,
          },
          record: params.record,
          entityFactory: this,
          name: params.name,
        });
        // Add _hasParent AFTER mapper (mapper doesn't preserve unknown properties)
        if (hasParentValue !== undefined) {
          entity._hasParent = hasParentValue;
        }

        // Check for polymorphic discriminator target (parent) in record
        const discTargetKey = `${params.name}_discTarget`;
        if (params.record.has(discTargetKey)) {
          const parentNode = params.record.get(discTargetKey);
          if (parentNode && parentNode.properties) {
            // Create parent entity using the resolved model's mapper
            const parentEntity = effectiveModel.mapper({
              data: {
                ...EntityFactory.storedProperties(parentNode.properties),
                labels: parentNode.labels,
              },
              record: params.record,
              entityFactory: this,
              name: discTargetKey,
            });
            // Store on entity - polymorphic factory will assign to correct property
            entity._discTarget = parentEntity;
          }
        }
      } else if (isRelationship) {
        entity = effectiveModel.mapper({
          data: {
            id: nodeId,
            ...data.properties,
            type: data.type,
          },
          record: params.record,
          entityFactory: this,
          name: params.name,
        });
      }

      params.nodeMap.set(mapKey, entity);
    }

    if (!modelRegistry) return entity;

    const model = effectiveModel as any;

    // Handle SINGLE relationships - prefer new relationship info if available
    if (model.singleChildrenRelationships && model.singleChildrenRelationships.length > 0) {
      for (const relInfo of model.singleChildrenRelationships) {
        const childModel =
          (relInfo.type ? modelRegistry.getByType(relInfo.type) : undefined) ?? modelRegistry.get(relInfo.nodeName);
        if (!childModel) continue;

        // Use relationship name for Cypher column (matches buildReturnStatement)
        const childName = `${params.name}_${relInfo.relationshipName}`;
        const childParams = {
          model: childModel,
          record: params.record,
          name: childName,
          nodeMap: params.nodeMap,
          polymorphic: relInfo.polymorphic,
        };
        const childEntity = params.listRead ? this.createOrMergeAll(childParams)[0] : this.createOrMerge(childParams);

        if (childEntity) {
          // Use relationship name for property assignment
          entity[relInfo.relationshipName] = childEntity;
        }
      }
    } else if (model.singleChildrenTokens) {
      // Fallback for backwards compatibility
      for (const token of model.singleChildrenTokens) {
        const childModel = modelRegistry.get(token);
        if (!childModel) continue;

        const childName = `${params.name}_${childModel.nodeName}`;
        const childEntity = this.createOrMerge({
          model: childModel,
          record: params.record,
          name: childName,
          nodeMap: params.nodeMap,
        });

        if (childEntity) {
          entity[childModel.nodeName] = childEntity;
        }
      }
    }

    // Handle MANY relationships - prefer new relationship info if available
    if (model.childrenRelationships && model.childrenRelationships.length > 0) {
      for (const relInfo of model.childrenRelationships) {
        const childModel =
          (relInfo.type ? modelRegistry.getByType(relInfo.type) : undefined) ?? modelRegistry.get(relInfo.nodeName);
        if (!childModel) continue;

        // Use relationship name for Cypher column (matches buildReturnStatement)
        const childName = `${params.name}_${relInfo.relationshipName}`;
        const childParams = {
          model: childModel,
          record: params.record,
          name: childName,
          nodeMap: params.nodeMap,
          polymorphic: relInfo.polymorphic,
        };
        const childEntities =
          params.listRead || relInfo.readAs === "list"
            ? this.createOrMergeAll(childParams)
            : [this.createOrMerge(childParams)].filter((childEntity) => !!childEntity);

        for (const childEntity of childEntities) {
          // Use relationship name for property assignment
          if (!Array.isArray(entity[relInfo.relationshipName])) {
            entity[relInfo.relationshipName] = [];
          }
          const already = entity[relInfo.relationshipName].some((x: any) => x.id === childEntity.id);
          if (!already) {
            entity[relInfo.relationshipName].push(childEntity);
          }
        }
      }
    } else if (model.childrenTokens) {
      // Fallback for backwards compatibility
      for (const token of model.childrenTokens) {
        const childModel = modelRegistry.get(token);
        if (!childModel) continue;

        const childName = `${params.name}_${childModel.nodeName}`;
        const childEntity = this.createOrMerge({
          model: childModel,
          record: params.record,
          name: childName,
          nodeMap: params.nodeMap,
        });

        if (childEntity) {
          if (!Array.isArray(entity[childModel.nodeName])) {
            entity[childModel.nodeName] = [];
          }
          const already = entity[childModel.nodeName].some((x: any) => x.id === childEntity.id);
          if (!already) {
            entity[childModel.nodeName].push(childEntity);
          }
        }
      }
    }

    // Process edge properties collections for MANY relationships with fields
    this.processEdgePropsCollections({
      entity,
      record: params.record,
      parentName: params.name,
      skipOwnCollection: params.listRead,
    });

    // Process dynamic patterns
    this.processDynamicTokens({
      model: params.model,
      entity,
      record: params.record,
      parentName: params.name,
      nodeMap: params.nodeMap,
    });

    return entity;
  }

  private processDynamicTokens<T extends DataModelInterface<any>>(params: {
    model: T;
    entity: any;
    record: any;
    parentName: string;
    nodeMap: Map<string, any>;
  }): void {
    if (!modelRegistry) return;

    const availableFields = params.record.keys;
    const model = params.model as any;

    // Process dynamic single children patterns
    if (model.dynamicSingleChildrenPatterns) {
      for (const pattern of model.dynamicSingleChildrenPatterns) {
        const resolved = this.tokenResolverService.resolveDynamicTokens({
          pattern,
          parentName: params.parentName,
          availableFields,
        });

        for (const { model: childModel, fieldName, dynamicPart } of resolved) {
          const childEntity = this.createOrMerge({
            model: childModel,
            record: params.record,
            name: fieldName,
            nodeMap: params.nodeMap,
          });

          if (childEntity) {
            params.entity[dynamicPart] = childEntity;
          }
        }

        // Handle cases where dynamic part doesn't resolve to a specific model
        const regex = this.tokenResolverService.patternToRegex(pattern, params.parentName);

        for (const fieldName of availableFields) {
          const match = fieldName.match(regex);
          if (match && match.groups?.dynamicPart) {
            const dynamicPart = match.groups.dynamicPart;

            // Check if we already processed this via resolved models
            const alreadyProcessed = resolved.some((r) => r.fieldName === fieldName);
            if (!alreadyProcessed && params.record.has(fieldName)) {
              // Try to resolve model based on Neo4j labels
              const data = params.record.get(fieldName);

              if (data) {
                const resolvedModel = this.resolveModelFromLabels(data);

                if (resolvedModel) {
                  // Use the resolved model to create a proper entity
                  const childEntity = this.createOrMerge({
                    model: resolvedModel,
                    record: params.record,
                    name: fieldName,
                    nodeMap: params.nodeMap,
                  });
                  if (childEntity) {
                    // For dynamic children patterns, create array and add to it
                    if (!Array.isArray(params.entity[dynamicPart])) {
                      params.entity[dynamicPart] = [];
                    }
                    const already = params.entity[dynamicPart].some((x: any) => x.id === childEntity.id);
                    if (!already) {
                      params.entity[dynamicPart].push(childEntity);
                    }
                  }
                } else {
                  // Fallback to generic entity
                  if (!Array.isArray(params.entity[dynamicPart])) {
                    params.entity[dynamicPart] = [];
                  }
                  const genericEntity = this.createGenericEntity(data);
                  if (genericEntity) {
                    params.entity[dynamicPart].push(genericEntity);
                  }
                }
              }
            }
          }
        }
      }
    }

    // Process dynamic children patterns
    if (model.dynamicChildrenPatterns) {
      for (const pattern of model.dynamicChildrenPatterns) {
        const resolved = this.tokenResolverService.resolveDynamicTokens({
          pattern,
          parentName: params.parentName,
          availableFields,
        });

        for (const { model: childModel, fieldName, dynamicPart } of resolved) {
          const childEntity = this.createOrMerge({
            model: childModel,
            record: params.record,
            name: fieldName,
            nodeMap: params.nodeMap,
          });

          if (childEntity) {
            // For dynamic children patterns, create array and add to it using dynamicPart
            if (!Array.isArray(params.entity[dynamicPart])) {
              params.entity[dynamicPart] = [];
            }
            const already = params.entity[dynamicPart].some((x: any) => x.id === childEntity.id);
            if (!already) {
              params.entity[dynamicPart].push(childEntity);
            }
          }
        }

        // Handle cases where dynamic part doesn't resolve to a specific model
        const regex = this.tokenResolverService.patternToRegex(pattern, params.parentName);

        for (const fieldName of availableFields) {
          const match = fieldName.match(regex);
          if (match && match.groups?.dynamicPart) {
            const dynamicPart = match.groups.dynamicPart;

            // Check if we already processed this via resolved models
            const alreadyProcessed = resolved.some((r) => r.fieldName === fieldName);
            if (!alreadyProcessed && params.record.has(fieldName)) {
              // Try to resolve model based on Neo4j labels
              const data = params.record.get(fieldName);

              if (data) {
                const resolvedModel = this.resolveModelFromLabels(data);

                if (resolvedModel) {
                  // Use the resolved model to create a proper entity
                  const childEntity = this.createOrMerge({
                    model: resolvedModel,
                    record: params.record,
                    name: fieldName,
                    nodeMap: params.nodeMap,
                  });
                  if (childEntity) {
                    // For dynamic children patterns, create array and add to it
                    if (!Array.isArray(params.entity[dynamicPart])) {
                      params.entity[dynamicPart] = [];
                    }
                    const already = params.entity[dynamicPart].some((x: any) => x.id === childEntity.id);
                    if (!already) {
                      params.entity[dynamicPart].push(childEntity);
                    }
                  }
                } else {
                  // Fallback to generic entity
                  if (!Array.isArray(params.entity[dynamicPart])) {
                    params.entity[dynamicPart] = [];
                  }
                  const genericEntity = this.createGenericEntity(data);
                  if (genericEntity) {
                    params.entity[dynamicPart].push(genericEntity);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  private resolveModelFromLabels(data: any): DataModelInterface<any> | undefined {
    if (!modelRegistry) return undefined;

    if (data && data.labels && Array.isArray(data.labels)) {
      for (const label of data.labels) {
        const model = modelRegistry.resolveModel(label);
        if (model) {
          return model;
        }
      }
    }

    return undefined;
  }

  private createGenericEntity(data: any): any {
    if (!data) return undefined;

    // Handle Neo4j node structure
    if (data.properties !== undefined) {
      return {
        id: data.properties.id,
        ...EntityFactory.storedProperties(data.properties),
        labels: data.labels,
      };
    }

    // Handle direct data
    return data;
  }

  /**
   * Process edge properties collections for MANY relationships with fields.
   * Looks for *_edgePropsCollection keys in the record and converts them
   * to EdgeProps maps on the entity.
   */
  private processEdgePropsCollections(params: {
    entity: any;
    record: any;
    parentName: string;
    /** Skip `<parentName>_edgePropsCollection` (set on the list read only). */
    skipOwnCollection?: boolean;
  }): void {
    if (!params.record?.keys) return;

    // Look for edge props collection keys (e.g., "photograph_photographs_edgePropsCollection")
    const collectionSuffix = "_edgePropsCollection";
    const prefix = `${params.parentName}_`;

    for (const key of params.record.keys) {
      if (key.startsWith(prefix) && key.endsWith(collectionSuffix)) {
        // Extract relationship name from key
        // e.g., "contactsheet_photographs_edgePropsCollection" -> "photographs"
        const relNameWithSuffix = key.slice(prefix.length);
        const relName = relNameWithSuffix.slice(0, -collectionSuffix.length);
        // On the list read, `<parentName>_edgePropsCollection` is the collection of the
        // relationship that reached this entity, not one of its own.
        if (params.skipOwnCollection && !relName) continue;

        const collection = params.record.get(key);
        if (!collection || !Array.isArray(collection)) continue;

        // Build edge props map from collection. Edge values are raw Cypher
        // map values — Cypher integers come back as neo4j-driver `Integer`
        // (`{ low, high }`); unwrap to plain JS numbers so downstream
        // consumers (JSON:API meta, frontend models) see normal scalars.
        const edgePropsMap: Record<string, Record<string, any>> = {};
        for (const item of collection) {
          if (item?.nodeId && item?.edgeProps) {
            edgePropsMap[item.nodeId] = unwrapNeo4jIntegers(item.edgeProps);
          }
        }

        // Store on entity
        if (Object.keys(edgePropsMap).length > 0) {
          params.entity[`${relName}EdgeProps`] = edgePropsMap;
        }
      }
    }
  }
}
