import { Global, Module } from "@nestjs/common";
import { RedisModule } from "../redis/redis.module";
import { AiConnectionModule } from "../../foundations/ai-connection/ai-connection.module";
import { TokenUsageModule } from "../../foundations/tokenusage/tokenusage.module";
import { AiConnectionResolverService } from "./services/ai-connection-resolver.service";
import { AudioLLMService } from "./services/audio.llm.service";
import { DecisionLLMService } from "./services/decision.llm.service";
import { EmbedderService } from "./services/embedder.service";
import { EmbedderTokenBucketService } from "./services/embedder-token-bucket.service";
import { LLMCacheService } from "./services/llm-cache.service";
import { DocumentAiService } from "./services/document-ai.service";
import { ImageLLMService } from "./services/image.llm.service";
import { LLMCallDumper } from "./services/llm-call-dumper.service";
import { LLMService } from "./services/llm.service";
import { ModelService } from "./services/model.service";
import { VectorIndexSizeCheckService } from "./services/vector-index-size-check.service";
import { VisionLLMService } from "./services/vision.llm.service";

const LLM_SERVICES = [
  LLMService,
  ModelService,
  AiConnectionResolverService,
  EmbedderService,
  EmbedderTokenBucketService,
  VisionLLMService,
  ImageLLMService,
  DocumentAiService,
  AudioLLMService,
  DecisionLLMService,
  LLMCallDumper,
  LLMCacheService,
  VectorIndexSizeCheckService,
];

/**
 * LLM Module
 *
 * Provides LLM (Large Language Model) integration services.
 * Configuration is read from `baseConfig.ai` directly.
 *
 * Features:
 * - Multi-provider support (OpenAI, OpenRouter, etc.)
 * - Embeddings generation
 * - Vision/image analysis
 * - Image generation (ImageLLMService, driven by the `ai.image` config block)
 * - Decision calls: yes/no, pick-one and score questions (DecisionLLMService, driven by the `decision` connection chain and the `ai.decision` config block)
 * - Model selection and configuration
 * - Token usage tracking
 * - Optional per-call JSON dumps for debugging (gated by ASSISTANT_DUMP_LLM_CALLS)
 */
@Global()
@Module({
  // RedisModule provides RedisClientStorageService for EmbedderTokenBucketService's
  // distributed token bucket. RedisModule is NOT @Global, so it must be imported here.
  // AiConnectionModule provides the repository + encryption service the
  // AiConnectionResolverService reads its snapshot through.
  imports: [AiConnectionModule, TokenUsageModule, RedisModule],
  providers: LLM_SERVICES,
  exports: LLM_SERVICES,
})
export class LLMModule {}
