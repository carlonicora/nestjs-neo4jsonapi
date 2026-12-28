import { DynamicModule, Global, Module, Provider, Type } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { DiscoveryModule } from "@nestjs/core";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { EntityServiceRegistry } from "../common/registries/entity.service.registry";
import { AI_SOURCE_QUERY, AiSourceQueryProvider } from "../common/repositories/ai-source-query.provider";
import { AgentScopeFilterService } from "../common/repositories/agent-scope.filter";
import { DefaultAiSourceQueryProvider } from "../common/repositories/default.ai-source-query.provider";
import {
  HandbookAiSourceQueryProvider,
  INNER_AI_SOURCE_QUERY,
} from "../common/repositories/handbook.ai-source-query.provider";
import { BaseConfigInterface, ConfigJwtInterface } from "../config/interfaces";
import { validateJwtDurations } from "../config/jwt-durations";

// Import all core modules
import { BlockNoteModule } from "./blocknote/blocknote.module";
import { CacheModule } from "./cache/cache.module";
import { EncryptionModule } from "./encryption/encryption.module";
import { HealthModule } from "./health/health.module";
import { CorsModule } from "./cors/cors.module";
import { EmailModule } from "./email/email.module";
import { JsonApiModule } from "./jsonapi/jsonapi.module";
import { LLMModule } from "./llm/llm.module";
import { LoggingModule } from "./logging/logging.module";
import { MigratorModule } from "./migrator/migrator.module";
import { Neo4JModule } from "./neo4j/neo4j.module";
import { QueueModule } from "./queue/queue.module";
import { RedisModule } from "./redis/redis.module";
import { SecurityModule } from "./security/security.module";
import { SecurityService } from "./security/services/security.service";
import { TracingModule } from "./tracing/tracing.module";
import { VersionModule } from "./version/version.module";
import { WebsocketModule } from "./websocket/websocket.module";

/**
 * Get all core modules to import (some require .forRoot())
 * Modules that have .forRoot() methods and need configuration are called with .forRoot()
 *
 * Order is important:
 * 1. Config-dependent modules with no external connections first
 * 2. External service connections (Redis, Neo4j) second
 * 3. Services using external connections last
 *
 * QueueModule is loaded for ALL modes:
 * - API mode needs it to add jobs to queues (BullModule.registerQueue)
 * - Worker mode needs it to process jobs
 *
 * @param queueIds - Additional queue IDs to register (library's CHUNK queue is always included)
 * @param securityService - Optional custom SecurityService subclass (see SecurityModule.forRoot)
 */
function getCoreModules(queueIds: string[] = [], securityService?: Type<SecurityService>, includeMigrator = true) {
  return [
    // Discovery module - required by bootstrap/graceful-shutdown.ts to find every worker on shutdown
    DiscoveryModule,
    // JWT and Passport for authentication - uses ConfigService async
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService<BaseConfigInterface>) => {
        const jwt = configService.get<ConfigJwtInterface>("jwt");
        const durations = validateJwtDurations(jwt);
        return {
          secret: jwt.secret,
          signOptions: { expiresIn: durations.expiresInSeconds },
        };
      },
    }),
    PassportModule,
    // 1. Config-dependent but no external connections
    SecurityModule.forRoot(securityService),
    CorsModule.forRoot(),
    VersionModule.forRoot(),
    LoggingModule,
    JsonApiModule.forRoot(),
    TracingModule.forRoot(),
    // 2. External service connections (Redis, Neo4j)
    Neo4JModule,
    RedisModule,
    CacheModule,
    EncryptionModule,
    // 3. Health module - needs Neo4j and Redis for health checks
    HealthModule,
    // 4. Queue module - uses ConfigService for Redis, explicit queue IDs for registration
    QueueModule.forRootWithQueues(queueIds),
    // 5. Services using external connections
    EmailModule.forRoot(),
    WebsocketModule,
    LLMModule,
    BlockNoteModule,
    ...(includeMigrator ? [MigratorModule] : []),
    VersionModule,
  ];
}

/**
 * Get core modules for export
 * QueueModule is exported for ALL modes (API needs it to add jobs)
 */
function getCoreModuleExports() {
  return [
    JwtModule,
    PassportModule,
    Neo4JModule,
    RedisModule,
    CacheModule,
    EncryptionModule,
    SecurityModule,
    EmailModule,
    CorsModule,
    VersionModule,
    HealthModule,
    WebsocketModule,
    LLMModule,
    BlockNoteModule,
    JsonApiModule,
    TracingModule,
    LoggingModule,
    QueueModule,
    VersionModule,
  ];
}

/**
 * Options for CoreModule.forRoot()
 */
export interface CoreModuleOptions {
  /**
   * Queue IDs to register with BullMQ.
   * The library's CHUNK queue is always registered automatically.
   * Pass additional queue IDs here for app-specific queues.
   */
  queueIds?: string[];
  /**
   * Optional custom SecurityService subclass.
   * When provided, the DI token SecurityService resolves to this subclass.
   * Default undefined keeps the base SecurityService (existing behavior unchanged).
   */
  securityService?: Type<SecurityService>;
  /** Optional custom AiSourceQueryProvider. Default keeps the generic
   *  company-scoped behavior (existing apps unchanged). */
  aiSourceQuery?: Type<AiSourceQueryProvider>;
  /** Set false to skip the library migrator (app provides its own). Default true. */
  migrator?: boolean;
}

/**
 * CoreModule - Centralized module that provides all core infrastructure
 *
 * All services use ConfigService for configuration - no static baseConfig usage.
 *
 * Usage:
 * ```typescript
 * @Module({
 *   imports: [
 *     CoreModule.forRoot({
 *       queueIds: ['my-queue-1', 'my-queue-2'],
 *     }),
 *   ],
 * })
 * export class AppModule {}
 * ```
 */
@Global()
@Module({})
export class CoreModule {
  /**
   * Configure CoreModule with all core infrastructure modules
   */
  static forRoot(options?: CoreModuleOptions): DynamicModule {
    const providers: Provider[] = [
      EntityServiceRegistry,
      // The app-configured (or default) provider, bound behind the handbook
      // decorator rather than directly to AI_SOURCE_QUERY.
      { provide: INNER_AI_SOURCE_QUERY, useClass: options?.aiSourceQuery ?? DefaultAiSourceQueryProvider },
      // Handbook scoping wraps it: an app that overrides its source query cannot
      // drop developer-documentation isolation with it. Every non-handbook turn
      // delegates to INNER_AI_SOURCE_QUERY unchanged.
      { provide: AI_SOURCE_QUERY, useClass: HandbookAiSourceQueryProvider },
      // Applied on TOP of whatever AI_SOURCE_QUERY returns, so an app that
      // overrides its source query cannot drop scope enforcement with it.
      AgentScopeFilterService,
    ];

    return {
      module: CoreModule,
      imports: getCoreModules(options?.queueIds ?? [], options?.securityService, options?.migrator ?? true),
      providers,
      exports: [...getCoreModuleExports(), EntityServiceRegistry, AI_SOURCE_QUERY, AgentScopeFilterService],
      global: true,
    };
  }
}
