import { Global, Module } from "@nestjs/common";
import { FigureBindingService } from "./services/figure.binding.service";
import { FigureRegistry } from "./services/figure.registry";
import { GetFigureTool } from "./tools/get-figure.tool";

/**
 * The figure catalogue and its `get_figure` tool. `@Global()` and imports
 * nothing: `ToolFactory` comes from the global `GraphModule`,
 * `EntityServiceRegistry` from the global `CoreModule`, and the app's
 * `FIGURE_DEFINITIONS` (optional) from its own global module.
 */
@Global()
@Module({
  providers: [FigureRegistry, FigureBindingService, GetFigureTool],
  exports: [FigureRegistry, FigureBindingService, GetFigureTool],
})
export class FiguresModule {}
