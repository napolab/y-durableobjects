import type {
  BareDurableObject,
  CustomYDurableObjects,
  ImmediateYDurableObjects,
  KeyValueYDurableObjects,
  TracedYDurableObjects,
} from "./objects";
import type { YDurableObjects } from "../yjs";

interface CloudflareEnv {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects>;
  IMMEDIATE: DurableObjectNamespace<ImmediateYDurableObjects>;
  CUSTOM: DurableObjectNamespace<CustomYDurableObjects>;
  BARE: DurableObjectNamespace<BareDurableObject>;
  TRACED: DurableObjectNamespace<TracedYDurableObjects>;
  KEY_VALUE: DurableObjectNamespace<KeyValueYDurableObjects>;
}
