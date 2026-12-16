// biome-ignore-all lint/performance/noBarrelFile: Opt-in provider registry subpath re-exports stock dialects.
export {
  STOCK_DIALECT_LIST,
  STOCK_DIALECTS,
  type StockDialectKey,
  templateDialectForPath,
} from "../dialects";
