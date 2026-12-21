// Business figures for the assistant (spec ERP-19): the contract an app registers
// definitions against, the engine, formatting and reading, the get_figure and
// count_records tools, and the stored-result access rules.
export * from "./interfaces/figure.interface";
export * from "./services/figure.engine";
export * from "./services/figure.format";
export * from "./services/figure.reading";
export * from "./services/figure.registry";
export * from "./services/figure.binding.service";
export * from "./services/figure.result.access";
export * from "./tools/get-figure.tool";
export { FiguresModule } from "./figures.module";
export { CountRecordsTool } from "../graph/tools/count-records.tool";
export type { CountRecordsInput, CountRecordsContext } from "../graph/tools/count-records.tool";
export type { AggregateRow, AggregateParams } from "../../core/neo4j/abstracts/abstract.repository";
