import type {
  BareDurableObject,
  CustomYDurableObjects,
  ImmediateYDurableObjects,
  KeyValueYDurableObjects,
  TracedYDurableObjects,
} from "./objects";
import type { YDurableObjects } from "../yjs";
import type { Env } from "hono";

interface CloudflareEnv {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects<Env>>;
  IMMEDIATE: DurableObjectNamespace<ImmediateYDurableObjects>;
  CUSTOM: DurableObjectNamespace<CustomYDurableObjects>;
  BARE: DurableObjectNamespace<BareDurableObject>;
  TRACED: DurableObjectNamespace<TracedYDurableObjects>;
  KEY_VALUE: DurableObjectNamespace<KeyValueYDurableObjects>;
}
