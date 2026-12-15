import {
  createDecoder,
  hasContent,
  readVarUint,
  readVarUint8Array,
} from "lib0/decoding";
import { decodeUpdate } from "yjs";

import { messageType } from "./message-type";

/**
 * Until v1, updateYDoc() took a message of the sync protocol, which is an update
 * behind a header. Yjs reads such a message as an update without an error and
 * stores garbage, so it has to be refused here.
 */
export const assertRawUpdate = (update: Uint8Array): void => {
  if (isSyncMessage(update)) {
    throw new TypeError(
      "updateYDoc() takes a Yjs update since v2. Pass the update itself instead of a sync protocol message.",
    );
  }
};

const isSyncMessage = (bytes: Uint8Array): boolean => {
  try {
    const decoder = createDecoder(bytes);
    if (readVarUint(decoder) !== messageType.sync) return false;
    readVarUint(decoder); // sync step 1, sync step 2 or update
    const payload = readVarUint8Array(decoder);
    if (hasContent(decoder)) return false;
    decodeUpdate(payload);

    return true;
  } catch {
    return false;
  }
};
