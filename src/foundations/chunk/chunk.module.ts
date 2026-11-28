import { BullModule } from "@nestjs/bullmq";
import { Module, OnModuleInit } from "@nestjs/common";
import { GraphCreatorModule } from "../../agents/graph.creator/graph.creator.module";
import { createWorkerProvider } from "../../common/decorators/conditional-service.decorator";
import { modelRegistry } from "../../common/registries/registry";
import { LLMModule } from "../../core/llm/llm.module";
import { AtomicFactModule } from "../atomicfact/atomicfact.module";
import { KeyConceptModule } from "../keyconcept/keyconcept.module";
import { S3Module } from "../s3/s3.module";
import { TokenUsageModule } from "../tokenusage/tokenusage.module";
import { ChunkController } from "./controllers/chunk.controller";
import { ChunkFinalisationRunSweepCronService } from "./crons/chunk.finalisation-run.sweep.cron.service";
import { ChunkDescriptor } from "./entities/chunk.entity";
import { ChunkEmbeddingProcessor } from "./processors/chunk.embedding.processor";
import { ChunkProcessor } from "./processors/chunk.processor";
import { ChunkStatusRepository } from "./repositories/chunk-status.repository";
import { ChunkRepository } from "./repositories/chunk.repository";
import { ChunkService } from "./services/chunk.service";

/**
 * ChunkModule - Handles document chunking and graph generation.
 *
 * The content-processing queue (CHUNK) is provided by the @Global QueueModule.
 * The embedding-rebuild queues backing ChunkController's @InjectQueue() and the
 * ChunkEmbeddingProcessor are registered LOCALLY here so the module is
 * self-contained — every consuming app (api/corpus/neural-erp/phlow) loads
 * ChunkModule without having to register these queues in its own config, and
 * without declaring the rebuild routes itself (which previously duplicated).
 *
 * `CompanyModule` is deliberately NOT imported (same rule as
 * `agents/drift/drift.module.ts`): it declares `CompanyController`, so
 * importing it here mounts `companies/*` into every consumer of ChunkModule and
 * crashes any app that replaces the company foundation with its own controller
 * — `FastifyError: Method 'GET' already declared for route '/companies'`. The
 * processors' credit gate therefore goes through the optional
 * `CREDIT_VALIDATOR` seam instead; see `common/helpers/credit-gate.ts`.
 */
@Module({
  controllers: [ChunkController],
  providers: [
    ChunkDescriptor.model.serialiser,
    ChunkService,
    ChunkRepository,
    ChunkStatusRepository,
    createWorkerProvider(ChunkProcessor),
    createWorkerProvider(ChunkEmbeddingProcessor),
    createWorkerProvider(ChunkFinalisationRunSweepCronService),
  ],
  exports: [ChunkService, ChunkRepository, ChunkStatusRepository],
  imports: [
    AtomicFactModule,
    GraphCreatorModule,
    KeyConceptModule,
    S3Module,
    LLMModule,
    TokenUsageModule,
    BullModule.registerQueue({ name: "embedding-chunks" }),
    BullModule.registerQueue({ name: "embedding-keyconcepts" }),
  ],
})
export class ChunkModule implements OnModuleInit {
  onModuleInit() {
    modelRegistry.register(ChunkDescriptor.model);
  }
}
