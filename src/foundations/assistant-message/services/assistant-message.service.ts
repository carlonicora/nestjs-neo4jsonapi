import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { filterFigureResultsInDocument } from "../../../agents/figures/services/figure.result.access";
import {
  JsonApiListDocument,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { AssistantMessage, AssistantMessageDescriptor } from "../entities/assistant-message";
import { AssistantMessageRepository } from "../repositories/assistant-message.repository";
import { filterUnreadableRecordsInDocument } from "./linked.record.access";

@Injectable()
export class AssistantMessageService extends AbstractService<
  AssistantMessage,
  typeof AssistantMessageDescriptor.relationships
> {
  protected readonly descriptor = AssistantMessageDescriptor;

  constructor(
    jsonApiService: JsonApiService,
    assistantMessageRepository: AssistantMessageRepository,
    clsService: ClsService,
    private readonly entityServices: EntityServiceRegistry,
  ) {
    super(jsonApiService, assistantMessageRepository, clsService, AssistantMessageDescriptor.model);
  }

  /** A stored message as the reader may see it today: figure results (spec C14) and cited records they lost access to are dropped. */
  async findById(params: { id: string }): Promise<JsonApiSingleDocument> {
    const document = await super.findById(params);
    await this.filterForReader(document);
    return document;
  }

  /** A thread's messages as the reader may see them today (spec C14). */
  async findByRelated(
    params: Parameters<
      AbstractService<AssistantMessage, typeof AssistantMessageDescriptor.relationships>["findByRelated"]
    >[0],
  ): Promise<JsonApiListDocument> {
    const document = await super.findByRelated(params);
    await this.filterForReader(document);
    return document;
  }

  private async filterForReader(document: JsonApiSingleDocument | JsonApiListDocument): Promise<void> {
    await filterUnreadableRecordsInDocument(document, this.entityServices);
    await filterFigureResultsInDocument(document, (moduleId) =>
      this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" }),
    );
  }
}
