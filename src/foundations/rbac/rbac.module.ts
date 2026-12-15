import { DynamicModule, Module, Provider, Type } from "@nestjs/common";
import { RbacController } from "./controllers/rbac.controller";
import { RbacModulePathsController } from "./controllers/rbac-module-paths.controller";
import { RbacRepository } from "./repositories/rbac.repository";
import { RbacService } from "./services/rbac.service";
import { RbacReconcilerService } from "./services/rbac-reconciler.service";
import { PermissionMappingSerialiser } from "./serialisers/permission-mapping.serialiser";
import { ModulePathsSerialiser } from "./serialisers/module-paths.serialiser";
import { MODULE_USER_PATHS_TOKEN } from "./rbac.constants";
import { RBAC_MATRIX_TOKEN } from "./rbac.tokens";
import type { RbacMatrix } from "./dsl/types";
import { RbacDevController } from "./controllers/rbac-dev.controller";
import { createWorkerProvider } from "../../common/decorators/conditional-service.decorator";
import { RbacAccessRegistry } from "./access/rbac-access.registry";

@Module({})
export class RbacModule {
  static register(options: {
    moduleUserPaths: Record<string, readonly string[]>;
    rbac?: RbacMatrix;
    /** The app's label → module id map (`module-id.map.json`). Required when `rbac` is passed. */
    moduleIds?: Record<string, string>;
    devMode?: boolean;
  }): DynamicModule {
    if (options.rbac && !options.moduleIds) {
      throw new Error("RbacModule.register: moduleIds is required when rbac is passed");
    }
    RbacAccessRegistry.configure({ rbac: options.rbac ?? null, moduleIds: options.moduleIds ?? {} });

    const providers: Provider[] = [
      RbacRepository,
      RbacService,
      PermissionMappingSerialiser,
      ModulePathsSerialiser,
      createWorkerProvider(RbacReconcilerService),
      {
        provide: MODULE_USER_PATHS_TOKEN,
        useValue: options.moduleUserPaths,
      },
      {
        provide: RBAC_MATRIX_TOKEN,
        useValue: options.rbac ?? null,
      },
    ];

    const controllers: Type<any>[] = [RbacController, RbacModulePathsController];
    // The dev editor writes source files: never mounted in production, whatever the caller passes.
    if (options.devMode && process.env.NODE_ENV !== "production") {
      controllers.push(RbacDevController);
    }

    return {
      module: RbacModule,
      controllers,
      providers,
      exports: [RbacService],
    };
  }
}
