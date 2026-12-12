/**
 * Framework support for executors that run tools on user machines.
 */
import * as protocol from "./protocol.js";
export { protocol };
export { ExecutorLink, InMemoryDispatchLedger, default_translate } from "./link.js";
export type {
  DispatchLedger,
  ExecutorDispatchOptions,
  SendFn,
  StreamSink,
  Translate,
} from "./link.js";
