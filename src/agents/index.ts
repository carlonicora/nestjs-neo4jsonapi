// Centralized AgentsModule - prompts configured via baseConfig.prompts
export { AgentsModule } from "./agents.modules";

// Default prompts for reference
export * from "./prompts";

// Cost attribution shared by the agents. `CallerAttributionState` appears in the
// public signatures of `ContextualiserService.run` and `DriftSearchService.search`
// (both sub-agents bill their caller), so consumers must be able to name it.
export type { CallerAttributionState, ScopeAttribution } from "./common/usage-attribution";

// Community Detector (DRIFT)
export { CommunityDetectorModule } from "./community.detector/community.detector.module";
export { CommunityDetectorService } from "./community.detector/services/community.detector.service";

// Community Summariser (DRIFT)
export { CommunitySummariserModule } from "./community.summariser/community.summariser.module";
export { CommunitySummariserService } from "./community.summariser/services/community.summariser.service";

// DRIFT Search
export { DriftModule } from "./drift/drift.module";
export { DriftSearchService, DriftSearchResult, DriftConfig } from "./drift/services/drift.search.service";
export { DriftMigrationService, MigrationResult } from "./drift/services/drift.migration.service";
export { FollowUpAnswer, DriftContextState } from "./drift/contexts/drift.context";

// Contextualiser (GraphRAG)
export { ContextualiserModule } from "./contextualiser/contextualiser.module";
export { ContextualiserService } from "./contextualiser/services/contextualiser.service";
export { ContextualiserContextFactoryService } from "./contextualiser/factories/contextualiser.context.factory";
export { ContextualiserResponseInterface } from "./contextualiser/interfaces/contextualiser.response.interface";
export { RETRIEVAL_SOURCES, CONTEXTUALISER_TOOLS } from "./contextualiser/interfaces/retrieval.source.interface";
export type {
  RetrievalSourceContribution,
  RetrievalSourceEntry,
  RetrievalSourceContext,
} from "./contextualiser/interfaces/retrieval.source.interface";

// Graph Creator
export { GraphCreatorModule } from "./graph.creator/graph.creator.module";
export {
  GraphCreatorService,
  // The extraction contract and the post-extraction gate. An app that supplies
  // its own `prompts.graphCreator` needs the first to know what that prompt must
  // instruct, and the second to measure what its output actually costs it.
  graphCreatorOutputSchema,
  buildGraphCreatorOutputSchema,
  isValidKeyConcept,
} from "./graph.creator/services/graph.creator.service";
export { ChunkAnalysisInterface, ChunkDateInterface } from "./graph.creator/interfaces/chunk.analysis.interface";

// Responder
export { ResponderModule } from "./responder/responder.module";
export { ResponderService } from "./responder/services/responder.service";
export { ResponderResponseInterface } from "./responder/interfaces/responder.response.interface";
export type { EntityReference } from "./responder/interfaces/entity.reference.interface";
export type { UnifiedTrace } from "./responder/interfaces/unified.trace.interface";
export { UPFRONT_CATALOG_MAX_TOKENS } from "./responder/nodes/graph.node.service";

// Summariser
export { SummariserModule } from "./summariser/summariser.module";
export { SummariserService } from "./summariser/services/summariser.service";

// Graph (was Chatbot — renamed in Task 2.1; symbols rewired in Phases 5-8)
export { GraphModule } from "./graph/graph.module";
export { GraphSearchService } from "./graph/services/graph.search.service";
export type { MatchMode, RunSearchParams } from "./graph/services/graph.search.service";
export {
  GRAPH_EXACT_MAX_RESULTS,
  GRAPH_FUZZY_MAX_RESULTS,
  GRAPH_SEMANTIC_MAX_RESULTS,
  GRAPH_SEMANTIC_MIN_SCORE,
} from "./graph/services/graph.search.service";
export { GraphDescriptorRegistry } from "./graph/services/descriptor.source";
// Builds the catalog from the registered descriptors; buildCatalog() throws on a
// reverse-relationship name collision, so apps can assert their catalog boots.
export { GraphCatalogService } from "./graph/services/graph.catalog.service";
export { ScopeGuard } from "./graph/services/scope.guard";
export { ScopePredicateService } from "./graph/services/scope.predicate.service";
export { buildScopePattern, buildScopeExists, scopePaths } from "./graph/services/scope.pattern";
export { UserModulesRepository } from "./graph/repositories/user-modules.repository";
// The graph tool builders, for app-side agents that bind the catalog tools to
// their own LLM calls (each .build(ctx, recorder) returns a DynamicStructuredTool).
export { ResolveEntityTool } from "./graph/tools/resolve-entity.tool";
export { DescribeEntityTool, describeCatalogEntity, renderEntitySchema } from "./graph/tools/describe-entity.tool";
export type { DescribeEntityResult, McpDescribeEntityResult } from "./graph/tools/describe-entity.tool";
export { filterFieldsMessage } from "./graph/tools/filter-fields.message";
// The compact text form of type descriptions: describe_entity's output, and a
// catalog of many types rendered together with one shared preamble.
export { renderCompactDescriptions } from "./graph/services/compact-description";
export type {
  EntityDescription,
  EntityFieldDescription,
  EntityRelationshipDescription,
  EntityDetailFieldDescription,
} from "./graph/services/compact-description";
export { SearchEntitiesTool } from "./graph/tools/search-entities.tool";
export { ReadEntityTool } from "./graph/tools/read-entity.tool";
export { TraverseTool } from "./graph/tools/traverse.tool";
export { ToolFieldFormatterService } from "./graph/services/field-formatting";
export { RelatedEdgesService } from "./graph/services/related-edges.service";
export type { UserContext, ToolCallRecord, RecordedEntity } from "./graph/tools/tool.factory";

// Figures (business questions: contract, engine, get_figure, count_records, stored results)
export * from "./figures";

// Operator
export { OperatorModule } from "./operator/operator.module";
export { operatorMeta } from "./operator/entities/operator.meta";
export { OperatorController } from "./operator/controllers/operator.controller";
export { OperatorService } from "./operator/services/operator.service";
export { MentionLinkResolver } from "./operator/services/mention-link.resolver";
export {
  PENDING_MENTION_PREFIX,
  mapMentions,
  collectMentions,
  runHashOf,
  parsePendingId,
  pendingIdOf,
} from "./graph/services/mention-links";
export type { MentionProps, MentionReplacement } from "./graph/services/mention-links";
export { OperatorTurnAbort } from "./operator/errors/operator-turn-abort.error";
export type { OperatorRunResult } from "./operator/services/operator.service";
export { OperatorContext } from "./operator/contexts/operator.context";
export type { OperatorCitation, OperatorContextState, OperatorFinalAnswer } from "./operator/contexts/operator.context";
export { defaultOperatorSystemPrompt } from "./operator/prompts/operator.system.prompt";
export {
  OPERATOR_SKILLS_LIST_FRAMING,
  OPERATOR_SKILLS_LOADED_FRAMING,
  renderLoadedSkillResult,
  renderLoadedSkills,
  renderSkillList,
} from "./operator/prompts/operator.skills.prompt";
export {
  GRAPH_NODE_SYSTEM_PROMPT_BASE,
  renderGraphNodeSystemPrompt,
  describeDomainLayer,
} from "./graph/prompts/graph.node.system.prompt";
export {
  OperatorCheckpointerService,
  OPERATOR_DEFAULT_APPROVAL_TTL_DAYS,
} from "./operator/services/operator.checkpointer.service";

// Operator (tool layer)
export {
  OPERATOR_CAPABILITY_SELECTOR,
  OPERATOR_TOOL_FILTER,
  OPERATOR_TOOLS,
} from "./operator/interfaces/operator.tool.interface";
export type {
  OperatorActionProposal,
  OperatorApprovalEdits,
  OperatorCapabilitySelection,
  OperatorCapabilitySelector,
  OperatorChunkCitation,
  OperatorEditableFieldKind,
  OperatorRetrievalContext,
  OperatorToolCallRecord,
  OperatorToolContribution,
  OperatorToolDefinition,
  OperatorToolFilter,
  ProposalRef,
} from "./operator/interfaces/operator.tool.interface";
export { OPERATOR_RELATED_LINK_WRITER } from "./graph/interfaces/related-link-writer.interface";
export type { OperatorRelatedLinkWriter } from "./graph/interfaces/related-link-writer.interface";
export { SearchDocumentsTool } from "./operator/tools/search-documents.tool";
export { SearchCommunitiesTool } from "./operator/tools/search-communities.tool";
export { OperatorTestActionTool } from "./operator/tools/operator-test-action.tool";
export { OperatorToolRegistry } from "./operator/tools/operator.tool.registry";
export { LoadSkillTool } from "./operator/tools/load-skill.tool";
