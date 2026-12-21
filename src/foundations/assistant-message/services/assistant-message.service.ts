import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { filterFigureResultsInDocument } from "../../../agents/figures/services/figure.result.access";
import {
  JsonApiListDocument,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { AssistantMessage, AssistantMessageDescriptor } from "../entities/assistant-message";
import { AssistantMessageRepository } from "../repositories/assistant-message.repository";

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
  ) {
    super(jsonApiService, assistantMessageRepository, clsService, AssistantMessageDescriptor.model);
  }

  /** A stored message as the reader may see it today: figure results they lost access to are dropped (spec C14). */
  async findById(params: { id: string }): Promise<JsonApiSingleDocument> {
    const document = await super.findById(params);
    await this.filterFigures(document);
    return document;
  }

  /** A thread's messages as the reader may see them today (spec C14). */
  async findByRelated(
    params: Parameters<
      AbstractService<AssistantMessage, typeof AssistantMessageDescriptor.relationships>["findByRelated"]
    >[0],
  ): Promise<JsonApiListDocument> {
    const document = await super.findByRelated(params);
    await this.filterFigures(document);
    return document;
  }

  private async filterFigures(document: JsonApiSingleDocument | JsonApiListDocument): Promise<void> {
    await filterFigureResultsInDocument(document, (moduleId) =>
      this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" }),
    );
  }
}
