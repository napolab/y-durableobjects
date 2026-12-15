import { convertUpdateFormatV2ToV1 } from "yjs";

import type { Doc } from "yjs";

/**
 * Calls `listener` with every update that `doc` would lose if it were not saved.
 *
 * The `update` event of Yjs is not enough. An update whose dependencies have not
 * arrived yet is kept in the document, but it fires no event.
 */
export const onUnsavedUpdate = (
  doc: Doc,
  listener: (update: Uint8Array) => void,
): void => {
  const { store } = doc;
  let structs = store.pendingStructs?.update ?? null;
  let deletes = store.pendingDs;

  doc.on("update", (update: Uint8Array) => {
    listener(update);
  });
  doc.on("afterTransactionCleanup", () => {
    const nextStructs = store.pendingStructs?.update ?? null;
    const nextDeletes = store.pendingDs;

    for (const [before, after] of [
      [structs, nextStructs],
      [deletes, nextDeletes],
    ]) {
      if (after !== null && !isEqual(before, after)) {
        listener(convertUpdateFormatV2ToV1(after));
      }
    }
    structs = nextStructs;
    deletes = nextDeletes;
  });
};

const isEqual = (a: Uint8Array | null, b: Uint8Array): boolean =>
  a !== null &&
  a.byteLength === b.byteLength &&
  a.every((byte, index) => byte === b[index]);
