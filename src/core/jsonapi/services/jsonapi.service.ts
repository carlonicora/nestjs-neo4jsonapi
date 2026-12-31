import { HttpException, HttpStatus, Inject, Injectable, OnApplicationBootstrap, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ClsService } from "nestjs-cls";
import { BaseConfigInterface, ConfigApiInterface } from "../../../config/interfaces";
import { DataModelInterface, JsonApiSerialiserFactory } from "../factories/jsonapi.serialiser.factory";
import { JsonApiDataInterface } from "../interfaces/jsonapi.data.interface";
import { JsonApiPaginator } from "../serialisers/jsonapi.paginator";
import { JsonApiIncludedFields } from "../types/JsonApiIncludedFields";
import { JsonApiDocument } from "../interfaces/jsonapi.document.interface";
import {
  FIELD_ACCESS_RESOLVER,
  FieldAccessResolver,
  UNRESTRICTED_FIELD_ACCESS,
} from "../../../common/interfaces/field-access.interface";
import { assertFieldAccessConfigured } from "../../../common/helpers/assert-field-access-configured";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";

/**
 * Read access to restricted fields for one serialisation: module id -> pending answer.
 * Built lazily, so a list asks the resolver once per module however many items it holds.
 */
type FieldReadAccess = {
  allows(moduleId: string): Promise<boolean>;
};

export interface LoggingService {
  error(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  log(message: string, ...args: any[]): void;
  debug(message: string, ...args: any[]): void;
}

@Injectable()
export class JsonApiService implements OnApplicationBootstrap {
  private readonly fieldAccess: FieldAccessResolver;

  constructor(
    private readonly serialiserFactory: JsonApiSerialiserFactory,
    private readonly clsService: ClsService,
    private readonly configService: ConfigService<BaseConfigInterface>,
    @Optional() @Inject(FIELD_ACCESS_RESOLVER) private readonly registeredFieldAccess?: FieldAccessResolver,
  ) {
    this.fieldAccess = registeredFieldAccess ?? UNRESTRICTED_FIELD_ACCESS;
  }

  /**
   * Fails closed: refuses to start when any descriptor `defineEntity()` registered (projections
   * included) declares a `restrictedTo` field or edge field and no FIELD_ACCESS_RESOLVER is
   * registered. Runs after every module's `onModuleInit`, when every descriptor is defined.
   */
  onApplicationBootstrap(): void {
    assertFieldAccessConfigured({
      descriptors: entityDescriptorRegistry.all(),
      resolver: this.registeredFieldAccess,
    });
  }

  /**
   * The field access resolver: the registered FIELD_ACCESS_RESOLVER, else
   * `UNRESTRICTED_FIELD_ACCESS`, which allows everything. The fallback is reachable only in an
   * app where no field is restricted: `onApplicationBootstrap` refuses to start otherwise.
   * Call `fieldAccessResolver.allows(...)` directly; never default a missing answer to true.
   */
  get fieldAccessResolver(): FieldAccessResolver {
    return this.fieldAccess;
  }

  private createReadAccess(): FieldReadAccess {
    const resolver = this.fieldAccess;
    const answers = new Map<string, Promise<boolean>>();
    return {
      allows: (moduleId: string) => {
        let answer = answers.get(moduleId);
        if (!answer) {
          answer = resolver.allows({ moduleId, action: "read" });
          answers.set(moduleId, answer);
        }
        return answer;
      },
    };
  }

  /** True when the value guarded by `moduleId` (if any) may be sent. */
  private async mayRead(access: FieldReadAccess | undefined, moduleId: string | undefined): Promise<boolean> {
    if (!moduleId) return true;
    return (access ?? this.createReadAccess()).allows(moduleId);
  }

  private get apiConfig(): ConfigApiInterface {
    return this.configService.get<ConfigApiInterface>("api");
  }

  async buildSingle<T extends DataModelInterface<any>>(
    model: T,
    record: any,
    paginator?: JsonApiPaginator,
  ): Promise<any> {
    const builder = this.serialiserFactory.create(model) as any;
    if (!record) throw new HttpException(`not found`, HttpStatus.NOT_FOUND);

    if (typeof record[`${builder.id}`] === "string")
      return await this.serialise(
        record,
        builder.create(),
        `${this.apiConfig.url}${builder.endpoint}/${record[`${builder.id}`]}`,
        paginator,
      );

    return await this.serialise(
      record,
      builder.create(),
      `${this.apiConfig.url}${builder.endpoint}/${record[`${builder.id}`]}`,
      paginator,
    );
  }

  /**
   * A document with no resource (`{ "data": null }`), answered with 200. For a write that
   * succeeded and whose result the caller may no longer see, e.g. a save that ended the caller's
   * own access. A record that was not found stays a 404 from {@link buildSingle}.
   */
  async buildEmpty(): Promise<JsonApiDocument<null>> {
    return { data: null };
  }

  async buildList<T extends DataModelInterface<any>>(
    model: T,
    records: any[],
    paginator?: JsonApiPaginator,
    options?: {
      /** Values about the whole list, added to the document's `meta`. They never replace what the library puts there. */
      meta?: Record<string, unknown>;
    },
  ): Promise<any> {
    const builder = this.serialiserFactory.create(model) as any;

    // Use request URL from CLS if available, fallback to model endpoint
    const requestUrl = this.clsService?.get("requestUrl");
    const url = requestUrl || `${this.apiConfig.url}${builder.endpoint}${builder.endpointParameters}`;

    const document = await this.serialise(records, builder.create(), url, paginator);
    if (options?.meta) document.meta = { ...options.meta, ...document.meta };
    return document;
  }

  private _addToIncluded(includedElements: any[], newElements: any[], _paginator?: JsonApiPaginator) {
    const uniqueIdentifiers = new Set(includedElements.map((e) => `${e.type}-${e.id}`));

    newElements.forEach((element) => {
      // Note: filtering by relationship name now happens in serialiseData
      // when adding to includedElements. We just need to dedupe here.
      const identifier = `${element.type}-${element.id}`;

      if (!uniqueIdentifiers.has(identifier)) {
        includedElements.push(element);
        uniqueIdentifiers.add(identifier);
      }
    });
  }

  async serialise<T, R extends JsonApiDataInterface>(
    data: T | T[],
    builder: R,
    url: string,
    paginator?: JsonApiPaginator,
  ): Promise<JsonApiDocument> {
    const access = this.createReadAccess();
    const response: any = {
      links: {
        self: url,
      },
      data: undefined,
    };

    // Add meta.total - check CLS first (auto-computed by Neo4jService), then paginator (manually set).
    // A list that drops rows after reading them has none: the total would count the dropped rows.
    const queryTotal = this.clsService?.get("queryTotal");
    const total = queryTotal ?? paginator?.total;
    if (total !== undefined && !paginator?.omitsTotal) {
      response.meta = { total };
    }

    if (paginator && Array.isArray(data)) {
      if (url) {
        const links = paginator.generateLinks(data, url);
        response.links.self = links.self;
        if (links.next) response.links.next = links.next;
        if (links.previous) response.links.prev = links.previous;
      } else {
        delete response.links;
      }
    }

    const included: any[] = [];

    if (Array.isArray(data)) {
      const serialisedResults = await Promise.all(
        data.map((item: T) => this.serialiseData(item, builder, paginator, access)),
      );

      response.data = serialisedResults.map((result) => result.serialisedData);

      this._addToIncluded(
        included,
        ([] as any[]).concat(...serialisedResults.map((result) => result.includedElements)),
        paginator,
      );
    } else {
      const { serialisedData, includedElements } = await this.serialiseData(data, builder, paginator, access);
      response.data = serialisedData;
      this._addToIncluded(included, includedElements, paginator);
    }

    if (included.length > 0) response.included = included;

    return response;
  }

  private async serialiseData<T, R extends JsonApiDataInterface>(
    data: T,
    builder: R,
    paginator?: JsonApiPaginator,
    access?: FieldReadAccess,
  ): Promise<{
    serialisedData: any | any[];
    includedElements: any[];
  }> {
    const includedElements: any[] = [];
    const serialisedData: any = {
      type: builder.type,
    };

    if (typeof builder.id === "function") {
      serialisedData.id = builder.id(data);
    } else {
      serialisedData.id = (data as any)[builder.id];
    }

    if (builder.links) {
      serialisedData.links = {
        self: builder.links.self(data),
      };
    }

    serialisedData.attributes = {};
    const restricted = builder.restrictedAttributes ?? {};

    for (const attribute of Object.keys(builder.attributes)) {
      if (!(await this.mayRead(access, restricted[attribute]))) continue;
      let includedField;
      if (paginator) {
        includedField = paginator.includedFields.find(
          (includedField: JsonApiIncludedFields) => includedField.type === builder.type,
        );
      }
      if (!paginator || !includedField || (includedField && includedField.fields.includes(attribute))) {
        if (typeof builder.attributes[attribute] === "function") {
          serialisedData.attributes[attribute] = await builder.attributes[attribute](data);
        } else {
          // Use the mapped property name to read from data
          const dataProperty = builder.attributes[attribute];
          serialisedData.attributes[attribute] = (data as any)[dataProperty];
        }
      }
    }

    if (builder.meta) {
      serialisedData.meta = {};
      for (const meta of Object.keys(builder.meta)) {
        if (!(await this.mayRead(access, restricted[meta]))) continue;
        if (typeof builder.meta[meta] === "function") {
          serialisedData.meta[meta] = await builder.meta[meta](data);
        } else {
          serialisedData.meta[meta] = (data as any)[meta];
        }
      }
    }

    if (builder.relationships) {
      serialisedData.relationships = {};

      for (const [key, relationship] of Object.entries(builder.relationships)) {
        let resourceLinkage: any = {};
        const manyToManyRelationships = key.split("__");

        if (relationship.resourceIdentifier) {
          const minimalData: any = {
            type: relationship.resourceIdentifier.type,
          };

          try {
            if (typeof relationship.resourceIdentifier.id === "function") {
              minimalData.id = relationship.resourceIdentifier.id(data);
            } else {
              minimalData.id = (data as any)[relationship.resourceIdentifier.id];
            }

            resourceLinkage = {
              data: minimalData,
            };
            if (relationship.links && relationship.links.related) {
              resourceLinkage.links = {
                related: relationship.links.related(data),
              };
            }

            serialisedData.relationships[relationship.name ?? key] = resourceLinkage;
          } catch (e) {
            console.error(e);
          }
        } else if ((data as any)[key]) {
          const { minimalData, relationshipLink, additionalIncludeds } = await this.serialiseRelationship(
            (data as any)[key],
            await relationship.data?.create(),
            paginator,
            relationship,
            data, // Pass parent entity for per-item meta access
            access,
          );

          resourceLinkage = relationship.forceSingle === true ? { data: minimalData[0] } : { data: minimalData };

          if (relationshipLink) {
            resourceLinkage.links = relationshipLink;
          } else if (relationship.links && relationship.links.related) {
            resourceLinkage.links = {
              related: relationship.links.related(data),
            };
          }

          // Add relationship meta (for edge properties like position)
          if (relationship.meta) {
            resourceLinkage.meta = {};
            for (const metaKey of Object.keys(relationship.meta)) {
              if (typeof relationship.meta[metaKey] === "function") {
                resourceLinkage.meta[metaKey] = await relationship.meta[metaKey](data);
              } else {
                resourceLinkage.meta[metaKey] = (data as any)[relationship.meta[metaKey]];
              }
            }
          }

          // Edge properties of a to-one relationship built from a descriptor: the
          // parent entity carries each value under the field's name. `edgeFields`
          // and `perItemMeta` are set by DescriptorBasedSerialiser and are not part
          // of JsonApiDataInterface, so they are read untyped, as
          // buildMinimalDataWithPerItemMeta reads them (`relationship?: any`).
          const rel = relationship as any;
          if (rel.edgeFields && !rel.perItemMeta) {
            const edgeMeta = await this.buildEdgeMeta(data as Record<string, unknown>, rel.edgeFields, access);
            if (edgeMeta) resourceLinkage.meta = { ...(resourceLinkage.meta ?? {}), ...edgeMeta };
          }

          // Only add to included if:
          // 1. include parameter was not specified (include all), OR
          // 2. this relationship is explicitly in the include list
          const relationshipName = relationship.name ?? key;
          const shouldIncludeRelated =
            !paginator?.includeSpecified ||
            paginator.includedType.some((t) => t.toLowerCase() === relationshipName.toLowerCase());

          if (!relationship.excluded && shouldIncludeRelated && additionalIncludeds.length > 0) {
            includedElements.push(...additionalIncludeds);
          }

          serialisedData.relationships[relationship.name ?? key] = resourceLinkage;
        } else if (
          manyToManyRelationships.length > 1 &&
          (data as any)[manyToManyRelationships[0]] !== undefined &&
          (data as any)[manyToManyRelationships[0]].length > 0
        ) {
          serialisedData.relationships[relationship.name ?? key] = { data: [] };
          for (const item of (data as any)[manyToManyRelationships[0]]) {
            const { minimalData, additionalIncludeds } = await this.serialiseRelationship(
              item[manyToManyRelationships[1]],
              await relationship.data?.create(),
              paginator,
              relationship,
              item, // Pass parent item for per-item meta access
              access,
            );

            // Only add to included if relationship is in the include list
            const m2mRelationshipName = relationship.name ?? key;
            const shouldIncludeM2mRelated =
              !paginator?.includeSpecified ||
              paginator.includedType.some((t) => t.toLowerCase() === m2mRelationshipName.toLowerCase());

            if (!relationship.excluded && shouldIncludeM2mRelated && additionalIncludeds.length > 0) {
              includedElements.push(...additionalIncludeds);
            }

            if (relationship.forceSingle === true) {
              serialisedData.relationships[relationship.name ?? key] = {
                data: minimalData,
              };
            } else {
              serialisedData.relationships[relationship.name ?? key].data.push(minimalData);
            }
          }
        } else if (relationship.links && relationship.links.related) {
          const related = relationship.links.related(data);

          if (related) {
            resourceLinkage.links = {
              related: related,
            };
            serialisedData.relationships[relationship.name ?? key] = resourceLinkage;
          }
        }
      }

      if (Object.keys(serialisedData.relationships).length === 0) delete serialisedData.relationships;
    }

    return {
      serialisedData: serialisedData,
      includedElements: includedElements,
    };
  }

  private async serialiseRelationship<T, R extends JsonApiDataInterface>(
    data: T | T[],
    builder: R,
    paginator?: JsonApiPaginator,
    relationship?: any,
    parentEntity?: any,
    access?: FieldReadAccess,
  ): Promise<{
    minimalData: any | any[];
    relationshipLink: any;
    additionalIncludeds: any[];
  }> {
    const response: {
      minimalData: any;
      relationshipLink: any;
      additionalIncludeds: any[];
    } = {
      minimalData: undefined as any,
      relationshipLink: undefined as any,
      additionalIncludeds: [],
    };

    if (Array.isArray(data)) {
      // Check if this relationship has a dynamic factory
      if (relationship?.dynamicFactory) {
        const serialisedResults = await Promise.all(
          data.map(async (item: T) => {
            try {
              const dynamicSerializer = relationship.dynamicFactory.createDynamicRelationship(item);
              const dynamicBuilder = dynamicSerializer ? await dynamicSerializer.create() : null;
              const actualBuilder = dynamicBuilder || builder;
              return this.serialiseData(item, actualBuilder, paginator, access);
            } catch (error) {
              throw error;
            }
          }),
        );

        const serialisedData = serialisedResults.map((result) => result.serialisedData);
        const includedElements = serialisedResults.map((result) => result.includedElements).flat();

        response.minimalData = await this.buildMinimalDataWithPerItemMeta(
          serialisedData,
          relationship,
          parentEntity,
          access,
        );

        this._addToIncluded(response.additionalIncludeds, includedElements.concat(serialisedData));
      } else {
        // Use Promise.all to handle async operations within map (original logic)
        const serialisedResults = await Promise.all(
          data.map((item: T) => this.serialiseData(item, builder, paginator, access)),
        );

        const serialisedData = serialisedResults.map((result) => result.serialisedData);

        const includedElements = serialisedResults.map((result) => result.includedElements).flat();

        response.minimalData = await this.buildMinimalDataWithPerItemMeta(
          serialisedData,
          relationship,
          parentEntity,
          access,
        );

        this._addToIncluded(response.additionalIncludeds, includedElements.concat(serialisedData));
      }
    } else {
      // Polymorphic single-cardinality: resolve the per-instance serializer
      // via the dynamic factory (mirrors the array branch above). Without
      // this, source/target on a polymorphic to-one relationship would emit
      // with the base meta's type instead of the discriminated type.
      let actualBuilder = builder;
      if (relationship?.dynamicFactory && data) {
        const dynamicSerializer = relationship.dynamicFactory.createDynamicRelationship(data);
        const dynamicBuilder = dynamicSerializer ? await dynamicSerializer.create() : null;
        actualBuilder = dynamicBuilder || builder;
      }

      const { serialisedData, includedElements } = await this.serialiseData(data, actualBuilder, paginator, access);

      response.minimalData = {
        type: serialisedData.type,
        id: serialisedData.id,
      };

      if (serialisedData.links) {
        response.relationshipLink = {
          self: serialisedData.links.self,
        };
      }

      this._addToIncluded(response.additionalIncludeds, [...includedElements, serialisedData]);
    }

    return response;
  }

  /**
   * Build minimal data array with per-item meta for MANY relationships with edge properties.
   * If the relationship has perItemMeta flag, adds meta from the EdgePropsMap to each item.
   * An item whose edge stores none of the declared properties carries no meta.
   */
  private async buildMinimalDataWithPerItemMeta(
    serialisedData: any[],
    relationship?: any,
    parentEntity?: any,
    access?: FieldReadAccess,
  ): Promise<any[]> {
    if (relationship?.perItemMeta && relationship?.edgePropsKey && parentEntity) {
      const edgePropsMap = parentEntity[relationship.edgePropsKey];
      return Promise.all(
        serialisedData.map(async (result) => {
          const minData: any = { type: result.type, id: result.id };
          if (edgePropsMap && relationship.edgeFields) {
            const meta = await this.buildEdgeMeta(edgePropsMap[result.id], relationship.edgeFields, access);
            if (meta) minData.meta = meta;
          }
          return minData;
        }),
      );
    }

    // Default behavior: return type and id only
    return serialisedData.map((result) => ({ type: result.type, id: result.id }));
  }

  /**
   * The JSON:API meta of one edge: each declared edge field the edge stores. Neo4j stores no
   * null properties, so a null or undefined value is an absent property and is left out (a
   * client reads it as absent, never as a value). Undefined when no field remains, so an empty
   * meta object is never sent. An edge field marked `restrictedTo` is left out when the user
   * may not Read its module.
   */
  private async buildEdgeMeta(
    values: Record<string, unknown> | undefined,
    edgeFields: Array<{ name: string; restrictedTo?: string }>,
    access?: FieldReadAccess,
  ): Promise<Record<string, unknown> | undefined> {
    if (!values) return undefined;
    const meta: Record<string, unknown> = {};
    for (const field of edgeFields) {
      if (!(await this.mayRead(access, field.restrictedTo))) continue;
      const value = values[field.name];
      if (value !== undefined && value !== null) meta[field.name] = value;
    }
    return Object.keys(meta).length > 0 ? meta : undefined;
  }
}
