import { DynamicModule, Module, Provider, Type } from "@nestjs/common";
import { RbacController } from "./controllers/rbac.controller";
import { RbacModulePathsController } from "./controllers/rbac-module-paths.controller";
import { RbacRepository } from "./repositories/rbac.repository";
import { RbacService } from "./services/rbac.service";
import { RbacReconcilerService } from "./services/rbac-reconciler.service";
import { PermissionMappingSerialiser } from "./serialisers/permission-mapping.serialiser";
import { ModulePathsSerialiser } from "./serialisers/module-paths.serialiser";
import { MODULE_USER_PATHS_TOKEN } from "./rbac.constants";
import { RBAC_IMPORT_LINES_TOKEN, RBAC_MATRIX_TOKEN } from "./rbac.tokens";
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
    /** Mounts the dev RBAC editor, which writes the matrix file. Ignored in production. */
    devMode?: boolean;
    /**
     * The app's permissions-file header: import lines the dev editor writes
     * verbatim, in order, at the head of the generated matrix file. Required
     * when `devMode` is on. Use the same list you pass to `dumpRbacMatrix`.
     *
     * ```ts
     * importLines: [
     *   `import { RoleId, ModuleId } from "@your-app/shared";`,
     *   `import { perm, defineRbac } from "@carlonicora/nestjs-neo4jsonapi";`,
     *   `import { MODULE_USER_PATHS } from "../features/rbac/module-relationships.map";`,
     * ]
     * ```
     */
    importLines?: string[];
  }): DynamicModule {
    if (options.rbac && !options.moduleIds) {
      throw new Error("RbacModule.register: moduleIds is required when rbac is passed");
    }
    // The dev editor writes source files: never mounted in production, whatever the caller passes.
    const mountDevController = !!options.devMode && process.env.NODE_ENV !== "production";
    if (mountDevController && !options.importLines?.length) {
      throw new Error(
        "RbacModule.register: importLines is required when devMode is on (the permissions-file header the dev editor writes)",
      );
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
      {
        provide: RBAC_IMPORT_LINES_TOKEN,
        useValue: options.importLines ?? [],
      },
    ];

    const controllers: Type<any>[] = [RbacController, RbacModulePathsController];
    if (mountDevController) {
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
