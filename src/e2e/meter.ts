/**
 * Counts the rows that SQLite reports as written, the figure Cloudflare bills.
 * Durable Objects run in the same isolate as the tests, so patching the
 * prototype covers every instance, also one that an event has just woken up.
 */
export class RowMeter {
  private cursors: { query: string; cursor: SqlStorageCursor<never> }[] = [];
  private readonly prototype: SqlStorage;
  private readonly exec: SqlStorage["exec"];

  constructor(sql: SqlStorage) {
    this.prototype = Object.getPrototypeOf(sql) as SqlStorage;
    this.exec = Reflect.get(this.prototype, "exec") as SqlStorage["exec"];
    const { exec, cursors } = this;
    this.prototype.exec = function (query, ...bindings) {
      const cursor = exec.call(this, query, ...bindings);
      cursors.push({ query, cursor: cursor as SqlStorageCursor<never> });

      return cursor as never;
    };
  }

  /** Rows written by the statements that start with one of `verbs`. */
  rows(...verbs: string[]): number {
    return this.cursors
      .filter(({ query }) =>
        verbs.some((verb) => query.trim().startsWith(verb)),
      )
      .reduce((total, { cursor }) => total + cursor.rowsWritten, 0);
  }

  /** Rows of data, without the two that creating the table costs once. */
  get data(): number {
    return this.rows("INSERT", "UPDATE", "DELETE", "REPLACE");
  }

  get table(): number {
    return this.rows("CREATE");
  }

  reset(): void {
    this.cursors.length = 0;
  }

  restore(): void {
    this.prototype.exec = this.exec;
  }
}
