import type { YDurableObjects } from "../yjs";

interface CloudflareEnv {
  Y_DURABLE_OBJECTS: DurableObjectNamespace<YDurableObjects>;
}
