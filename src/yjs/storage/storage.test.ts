import { env, runInDurableObject } from "cloudflare:test";
import { Doc, applyUpdate, encodeStateAsUpdate } from "yjs";

import { RowMeter } from "../../e2e/meter";

import { UpdateStorage } from ".";

const run = <T>(test: (storage: DurableObjectStorage) => T) =>
  runInDurableObject(env.BARE.get(env.BARE.newUniqueId()), (_, state) =>
    test(state.storage),
  );

/** An update that depends on no other one. */
const createUpdate = (key: string, size = 1) => {
  const doc = new Doc();
  doc.getMap("root").set(key, key.padEnd(size, "."));

  return encodeStateAsUpdate(doc);
};

const restore = (storage: DurableObjectStorage) => {
  const doc = new Doc();
  for (const update of new UpdateStorage(storage).load()) {
    applyUpdate(doc, update);
  }

  return doc;
};

const keysOf = (doc: Doc) => Array.from(doc.getMap("root").keys()).sort();

const rowsOf = (storage: DurableObjectStorage) =>
  storage.sql
    .exec<{
      id: number;
      size: number;
    }>("SELECT id, length(data) AS size FROM updates ORDER BY id")
    .toArray();

const unused = () => {
  throw new Error("compacted");
};

/** Applies and saves updates like the Durable Object does. */
const createWriter = (
  storage: DurableObjectStorage,
  limits: ConstructorParameters<typeof UpdateStorage>[1],
) => {
  const doc = new Doc();
  const subject = new UpdateStorage(storage, limits);
  subject.load();

  return {
    doc,
    save: (...updates: Uint8Array[]) => {
      for (const update of updates) applyUpdate(doc, update);
      subject.save(updates, () => encodeStateAsUpdate(doc));
    },
  };
};

describe("UpdateStorage", () => {
  let meter: RowMeter;

  beforeEach(async () => {
    meter = await run((storage) => new RowMeter(storage.sql));
  });

  afterEach(() => {
    meter.restore();
  });

  describe("load", () => {
    it("returns nothing and writes nothing without a table", async () => {
      await run((storage) => {
        expect(new UpdateStorage(storage).load()).toEqual([]);
        expect(meter.table + meter.data).toBe(0);
      });
    });

    it("returns what another instance saved", async () => {
      await run((storage) => {
        new UpdateStorage(storage).save([createUpdate("a")], unused);

        expect(keysOf(restore(storage))).toEqual(["a"]);
      });
    });
  });

  describe("save", () => {
    it("creates the table once, with the first write", async () => {
      await run((storage) => {
        const subject = new UpdateStorage(storage);
        subject.save([createUpdate("a")], unused);
        expect(meter.table).toBe(2);

        subject.save([createUpdate("b")], unused);
        expect(meter.table).toBe(2);
      });
    });

    it("bills one row per write, however many updates it holds", async () => {
      await run((storage) => {
        const subject = new UpdateStorage(storage);
        subject.save([createUpdate("a")], unused);
        expect(meter.data).toBe(1);

        subject.save([createUpdate("b"), createUpdate("c")], unused);
        expect(meter.data).toBe(2);
        expect(rowsOf(storage)).toHaveLength(1);
        expect(keysOf(restore(storage))).toEqual(["a", "b", "c"]);
      });
    });

    it("adds to the tail that an earlier instance left", async () => {
      await run((storage) => {
        new UpdateStorage(storage).save([createUpdate("a")], unused);
        const next = new UpdateStorage(storage);
        next.load();
        next.save([createUpdate("b")], unused);

        expect(keysOf(restore(storage))).toEqual(["a", "b"]);
      });
    });

    it("keeps updates whose dependencies are missing", async () => {
      const source = new Doc();
      const updates: Uint8Array[] = [];
      source.on("update", (update) => updates.push(update));
      for (const text of ["a", "b", "c"]) {
        source.getText("text").insert(source.getText("text").length, text);
      }
      const [first, second, third] = updates;

      await run((storage) => {
        new UpdateStorage(storage).save([first, third], unused);
        const doc = restore(storage);
        expect(doc.getText("text").toJSON()).toBe("a");

        applyUpdate(doc, second);
        expect(doc.getText("text").toJSON()).toBe("abc");
      });
    });
  });

  describe("compaction", () => {
    it("happens only when the tail exceeds its limit", async () => {
      const update = createUpdate("a", 100);

      await run((storage) => {
        const subject = new UpdateStorage(storage, {
          tailBytes: update.byteLength,
        });
        subject.save([update], unused);
        expect(rowsOf(storage)).toEqual([{ id: 0, size: update.byteLength }]);
      });
      await run((storage) => {
        createWriter(storage, { tailBytes: update.byteLength - 1 }).save(
          update,
        );
        expect(rowsOf(storage)).toEqual([{ id: 1, size: update.byteLength }]);
      });
    });

    it("bills the snapshot rows and the deleted tail", async () => {
      await run((storage) => {
        const { save } = createWriter(storage, { tailBytes: 150 });
        save(createUpdate("a", 100));
        meter.reset();

        save(createUpdate("b", 100));
        expect(meter.data).toBe(2);
        expect(rowsOf(storage).map(({ id }) => id)).toEqual([1]);
        expect(keysOf(restore(storage))).toEqual(["a", "b"]);
      });
    });

    it("starts a new tail after it", async () => {
      await run((storage) => {
        const { save } = createWriter(storage, { tailBytes: 150 });
        save(createUpdate("a", 100), createUpdate("b", 100));
        save(createUpdate("c", 20));

        expect(rowsOf(storage).map(({ id }) => id)).toEqual([0, 1]);
        expect(rowsOf(storage)[0].size).toBeLessThan(100);
        expect(keysOf(restore(storage))).toEqual(["a", "b", "c"]);
      });
    });

    it("splits the snapshot into rows of limited size", async () => {
      await run((storage) => {
        const { doc, save } = createWriter(storage, {
          tailBytes: 10,
          rowBytes: 100,
        });
        save(createUpdate("a", 250));

        const size = encodeStateAsUpdate(doc).byteLength;
        expect(rowsOf(storage)).toEqual([
          { id: 1, size: 100 },
          { id: 2, size: 100 },
          { id: 3, size: size - 200 },
        ]);
        expect(encodeStateAsUpdate(restore(storage))).toEqual(
          encodeStateAsUpdate(doc),
        );
      });
    });

    it("does not add an empty row when the rows are filled exactly", async () => {
      const update = createUpdate("a", 100);
      await run((storage) => {
        createWriter(storage, {
          tailBytes: 10,
          rowBytes: update.byteLength / 1,
        }).save(update);

        expect(rowsOf(storage)).toEqual([{ id: 1, size: update.byteLength }]);
      });
    });

    it("overwrites the old snapshot and deletes only what is left over", async () => {
      await run((storage) => {
        const { doc, save } = createWriter(storage, {
          tailBytes: 10,
          rowBytes: 100,
        });
        save(createUpdate("a", 350));
        expect(rowsOf(storage)).toHaveLength(4);
        meter.reset();

        // The old value becomes garbage, so the snapshot shrinks.
        const before = encodeStateAsUpdate(doc);
        const editor = new Doc();
        applyUpdate(editor, before);
        editor.getMap("root").set("a", "short".repeat(20));
        save(encodeStateAsUpdate(editor));

        expect(rowsOf(storage)).toHaveLength(2);
        expect(meter.data).toBe(4);
        expect(restore(storage).getMap("root").toJSON()).toEqual({
          a: "short".repeat(20),
        });
      });
    });

    it("keeps updates whose dependencies are missing", async () => {
      const source = new Doc();
      const updates: Uint8Array[] = [];
      source.on("update", (update) => updates.push(update));
      source.getText("text").insert(0, "a".repeat(50));
      source.getText("text").insert(50, "b");

      await run((storage) => {
        createWriter(storage, { tailBytes: 1 }).save(updates[1]);
        expect(rowsOf(storage).map(({ id }) => id)).toEqual([1]);

        const doc = restore(storage);
        expect(doc.getText("text").toJSON()).toBe("");
        applyUpdate(doc, updates[0]);
        expect(doc.getText("text").toJSON()).toBe(`${"a".repeat(50)}b`);
      });
    });

    it("keeps a document and an update of more than 2 MB", async () => {
      await run((storage) => {
        const { save } = createWriter(storage, {});
        const large = createUpdate("large", 5_000_000);
        save(large);
        expect(rowsOf(storage).map(({ id }) => id)).toEqual([1, 2, 3]);
        expect(
          Math.max(...rowsOf(storage).map(({ size }) => size)),
        ).toBeLessThanOrEqual(2_000_000);
        expect(meter.data).toBe(3);

        save(createUpdate("small"));
        expect(keysOf(restore(storage))).toEqual(["large", "small"]);
        expect(meter.data).toBe(4);
      });
    });
  });

  describe("failure", () => {
    const breakStorage = (storage: DurableObjectStorage, event: string) =>
      storage.sql.exec(
        `CREATE TRIGGER broken BEFORE ${event} ON updates
         BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
      );

    it("throws and keeps what was saved", async () => {
      await run((storage) => {
        const { save } = createWriter(storage, {});
        save(createUpdate("a"));
        breakStorage(storage, "INSERT");

        expect(() => save(createUpdate("b"))).toThrow("the disk is full");
        expect(keysOf(restore(storage))).toEqual(["a"]);
      });
    });

    it("leaves no half of a compaction behind", async () => {
      await run((storage) => {
        const { save } = createWriter(storage, { tailBytes: 150 });
        save(createUpdate("a", 100));
        // The snapshot is written, then deleting the tail fails.
        breakStorage(storage, "DELETE");

        expect(() => save(createUpdate("b", 100))).toThrow("the disk is full");
        expect(rowsOf(storage).map(({ id }) => id)).toEqual([0]);
        expect(keysOf(restore(storage))).toEqual(["a"]);
      });
    });
  });
});
