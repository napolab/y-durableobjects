import { mergeUpdates } from "yjs";

export type StorageLimits = {
  /** The tail row is compacted into the snapshot when it exceeds this size. */
  tailBytes: number;
  /** The size of one snapshot row. */
  rowBytes: number;
};

const DEFAULT_LIMITS: StorageLimits = {
  tailBytes: 256 * 1024,
  // Cloudflare documents a limit of 8 MB per row, but workerd releases of 2025
  // reject more than 2 MiB.
  rowBytes: 2_000_000,
};

const MIGRATION_URL =
  "https://github.com/napolab/y-durableobjects#migrating-from-v1";

export const assertSqlite = (storage: DurableObjectStorage): void => {
  try {
    void storage.sql.databaseSize;
  } catch (cause) {
    throw new Error(
      `y-durableobjects v2 needs a Durable Object class with the SQLite storage backend, declared in "new_sqlite_classes". An existing key-value class cannot be converted: ${MIGRATION_URL}`,
      { cause },
    );
  }
};

/** The snapshot takes the rows from 1 on. */
const TAIL_ID = 0;

type Row = { id: number; data: ArrayBuffer };

/**
 * Keeps a document in as few row writes as possible, because Cloudflare bills
 * rows and not bytes.
 *
 * - The tail row holds recent updates merged into one. Saving overwrites it,
 *   which is one row however large it is.
 * - The snapshot rows hold the whole document, cut into pieces. They are
 *   rewritten only when the tail has grown past its limit.
 *
 * There is no AUTOINCREMENT, index or version table: each would add billed rows.
 */
export class UpdateStorage {
  private readonly limits: StorageLimits;
  private tail: Uint8Array | null = null;

  constructor(
    private readonly storage: DurableObjectStorage,
    limits: Partial<StorageLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Returns the saved updates. Call it once, before the first `save()`. */
  load(): Uint8Array[] {
    if (!this.hasTable()) return [];

    const snapshot: Uint8Array[] = [];
    for (const { id, data } of this.storage.sql.exec<Row>(
      "SELECT id, data FROM updates ORDER BY id",
    )) {
      if (id === TAIL_ID) {
        this.tail = new Uint8Array(data);
      } else {
        snapshot.push(new Uint8Array(data));
      }
    }

    return [
      ...(snapshot.length > 0 ? [concat(snapshot)] : []),
      ...(this.tail === null ? [] : [this.tail]),
    ];
  }

  /**
   * Saves `updates` in one transaction. `encodeDocument` returns the whole
   * document, with `updates` applied. It is called only to compact.
   */
  save(updates: readonly Uint8Array[], encodeDocument: () => Uint8Array): void {
    const tail = mergeUpdates(
      this.tail === null ? [...updates] : [this.tail, ...updates],
    );
    const isFull = tail.byteLength > this.limits.tailBytes;

    this.storage.transactionSync(() => {
      // A room that is opened but never edited does not pay for the table.
      this.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY, data BLOB NOT NULL)",
      );
      if (isFull) {
        this.writeSnapshot(encodeDocument());
      } else {
        this.writeRow(TAIL_ID, tail);
      }
    });
    this.tail = isFull ? null : tail;
  }

  private hasTable(): boolean {
    const tables = this.storage.sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'updates'",
    );

    return tables.toArray().length > 0;
  }

  private writeSnapshot(document: Uint8Array): void {
    const { rowBytes } = this.limits;
    const rows = Math.ceil(document.byteLength / rowBytes);
    for (let row = 0; row < rows; row++) {
      this.writeRow(
        row + 1,
        document.slice(row * rowBytes, (row + 1) * rowBytes),
      );
    }
    this.storage.sql.exec(
      "DELETE FROM updates WHERE id = ? OR id > ?",
      TAIL_ID,
      rows,
    );
  }

  private writeRow(id: number, data: Uint8Array): void {
    this.storage.sql.exec(
      "INSERT INTO updates (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      id,
      data,
    );
  }
}

const concat = (chunks: readonly Uint8Array[]): Uint8Array => {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
};
