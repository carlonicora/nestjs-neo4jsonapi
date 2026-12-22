// packages/nestjs-neo4jsonapi/src/agents/graph/graph.module.ts
import { Global, Module } from "@nestjs/common";
import { SCOPE_PREDICATE_SOURCE } from "../../common/repositories/scope-predicate.source";
import { BlockNoteModule } from "../../core/blocknote/blocknote.module";
import { LLMModule } from "../../core/llm/llm.module";
import { OPERATOR_RELATED_LINK_WRITER, OperatorRelatedLinkWriter } from "./interfaces/related-link-writer.interface";
import { UserModulesRepository } from "./repositories/user-modules.repository";
import { GraphIndexManager } from "./services/graph.index.manager";
import { GraphSearchService } from "./services/graph.search.service";
import { GraphDescriptorRegistry } from "./services/descriptor.source";
import { GraphCatalogService } from "./services/graph.catalog.service";
import { ToolFieldFormatterService } from "./services/field-formatting";
import { RelatedEdgesService } from "./services/related-edges.service";
import { ScopeGuard } from "./services/scope.guard";
import { ScopePredicateService } from "./services/scope.predicate.service";
import { CountRecordsTool } from "./tools/count-records.tool";
import { DescribeEntityTool } from "./tools/describe-entity.tool";
import { ReadEntityTool } from "./tools/read-entity.tool";
import { ResolveEntityTool } from "./tools/resolve-entity.tool";
import { SearchEntitiesTool } from "./tools/search-entities.tool";
import { ToolFactory } from "./tools/tool.factory";
import { TraverseTool } from "./tools/traverse.tool";
import { FiguresModule } from "../figures/figures.module";

/**
 * `@Global()` so the CORE layer can resolve `SCOPE_PREDICATE_SOURCE` without
 * importing this module. Core-layer retrieval must be able to ask "is this node
 * in the run's scope root?", but the answer is compiled from the catalog, which
 * lives here — above core. A global token is the seam that keeps the dependency
 * pointing one way. Consumers that never load GraphModule simply have no scope
 * roots, and retrieval stays company-scoped exactly as before.
 */
@Global()
@Module({
  // FiguresModule: CountRecordsTool injects FigureRegistry. Imported here, not only by AgentsModule,
  // so an app that boots with `agents: false` but loads a module importing GraphModule still starts.
  // FiguresModule imports nothing, so there is no cycle; with AgentsModule loaded it is the same global module.
  imports: [LLMModule, BlockNoteModule, FiguresModule],
  providers: [
    GraphDescriptorRegistry,
    {
      provide: GraphCatalogService,
      useFactory: (src: GraphDescriptorRegistry, writer?: OperatorRelatedLinkWriter) =>
        new GraphCatalogService(src, writer),
      inject: [GraphDescriptorRegistry, { token: OPERATOR_RELATED_LINK_WRITER, optional: true }],
    },
    ToolFactory,
    ResolveEntityTool,
    DescribeEntityTool,
    SearchEntitiesTool,
    ReadEntityTool,
    TraverseTool,
    // Injects FigureRegistry from FiguresModule (imported above).
    CountRecordsTool,
    UserModulesRepository,
    GraphIndexManager,
    GraphSearchService,
    ScopeGuard,
    ScopePredicateService,
    ToolFieldFormatterService,
    RelatedEdgesService,
    { provide: SCOPE_PREDICATE_SOURCE, useExisting: ScopePredicateService },
  ],
  exports: [
    // Re-exported: the operator's write tools (OperatorModule, which imports
    // GraphModule) need BlockNoteService to store markdown in a rich-text field
    // as a BlockNote document. A module that exports a consumer of a non-global
    // provider must re-export that provider's module, or the consumer cannot be
    // constructed in the importing module's injector.
    BlockNoteModule,
    GraphDescriptorRegistry,
    GraphCatalogService,
    UserModulesRepository,
    ToolFactory,
    ResolveEntityTool,
    DescribeEntityTool,
    SearchEntitiesTool,
    ReadEntityTool,
    TraverseTool,
    CountRecordsTool,
    GraphSearchService,
    ScopeGuard,
    ScopePredicateService,
    ToolFieldFormatterService,
    RelatedEdgesService,
    SCOPE_PREDICATE_SOURCE,
  ],
})
export class GraphModule {}
