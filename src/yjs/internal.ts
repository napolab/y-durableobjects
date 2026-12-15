import type { UpdateWriter, UpdateWriterOptions } from "./persistence";
import type { WSSharedDoc } from "./remote";
import type { StorageLimits, UpdateStorage } from "./storage";

/** The private parts of YDurableObjects that the tests look at. */
export interface InternalYDurableObject {
  // private state
  doc: WSSharedDoc;
  storage: Omit<UpdateStorage, "limits"> & { limits: StorageLimits };
  writer: Omit<UpdateWriter, "options" | "pending" | "lastFlush"> & {
    options: UpdateWriterOptions;
    pending: Uint8Array[];
    lastFlush: number | null;
  };
  sessions: Map<WebSocket, () => void>;

  // private api
  createRoom(roomId: string): WebSocket;

  // public api
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void>;
  webSocketError(ws: WebSocket): Promise<void>;
  webSocketClose(ws: WebSocket): Promise<void>;

  getYDoc(): Promise<Uint8Array>;
  updateYDoc(update: Uint8Array): Promise<void>;

  // protected api
  unregisterWebSocket(ws: WebSocket): Promise<void>;
  cleanup(): Promise<void>;
}
