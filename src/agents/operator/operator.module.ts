import { forwardRef, Module } from "@nestjs/common";
import { LLMModule } from "../../core/llm/llm.module";
import { AssistantModule } from "../../foundations/assistant/assistant.module";
import { ContextualiserModule } from "../contextualiser/contextualiser.module";
import { DriftModule } from "../drift/drift.module";
import { GraphModule } from "../graph/graph.module";
import { OperatorController } from "./controllers/operator.controller";
import { OperatorCheckpointerService } from "./services/operator.checkpointer.service";
import { MentionLinkResolver } from "./services/mention-link.resolver";
import { OperatorService } from "./services/operator.service";
import { EntityWriteTools } from "./tools/entity-write.tools";
import { LoadSkillTool } from "./tools/load-skill.tool";
import { OperatorTestActionTool } from "./tools/operator-test-action.tool";
import { OperatorToolRegistry } from "./tools/operator.tool.registry";
import { SearchCommunitiesTool } from "./tools/search-communities.tool";
import { SearchDocumentsTool } from "./tools/search-documents.tool";

@Module({
  // forwardRef: OperatorController needs AssistantService (operator turn
  // orchestration) while AssistantModule imports this module for
  // OperatorService — the cycle requires forwardRef on both sides.
  imports: [LLMModule, GraphModule, ContextualiserModule, DriftModule, forwardRef(() => AssistantModule)],
  controllers: [OperatorController],
  providers: [
    OperatorService,
    OperatorToolRegistry,
    OperatorCheckpointerService,
    SearchDocumentsTool,
    SearchCommunitiesTool,
    OperatorTestActionTool,
    // Needs GraphCatalogService + ScopeGuard (GraphModule, imported above) and
    // EntityServiceRegistry, which the bootstrap registers globally.
    EntityWriteTools,
    // Resolves the assistant's mention links; same dependencies as EntityWriteTools.
    MentionLinkResolver,
    // Built per turn only when an ASSISTANT_SKILL_PROVIDER is bound.
    LoadSkillTool,
  ],
  exports: [OperatorService, OperatorToolRegistry, OperatorCheckpointerService],
})
export class OperatorModule {}
