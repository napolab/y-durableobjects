import { env, runInDurableObject } from "cloudflare:test";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

import { TestClient } from "./client";
import { FakeClock, sleep } from "./clock";
import { createSyncMessage } from "./helper";
import { RowMeter } from "./meter";
import { TestRoom } from "./room";

/** An update that inserts `text` and depends on nothing. */
const createUpdate = (text: string) => {
  const doc = new Doc();
  doc.getText("root").insert(0, text);

  return encodeStateAsUpdate(doc);
};

describe("persistence", () => {
  const clock = new FakeClock();
  let meter: RowMeter;

  beforeEach(async () => {
    meter = await runInDurableObject(
      env.BARE.get(env.BARE.newUniqueId()),
      (_, state) => new RowMeter(state.storage.sql),
    );
    clock.install();
  });

  afterEach(() => {
    clock.uninstall();
    meter.restore();
  });

  /** Moves on to the time when the pending updates are due, and writes them. */
  const fire = (room: TestRoom) => {
    clock.now = Math.max(clock.now, ...clock.due);

    return room.run(() => {
      clock.fire();
    });
  };

  describe("billed rows", () => {
    it("are 0 for a room that nobody edits", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub, { state: {} });
      await TestClient.connect(room.stub);
      await room.hibernate();
      await alice.close();

      expect(meter.data + meter.table).toBe(0);
      expect(clock.due).toEqual([]);
      // The meter does not see the key-value methods, which look for a document
      // of v1. They would keep their rows in a table of their own.
      await room.run((_, { storage }) => {
        expect(
          storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
        ).toEqual([]);
      });
    });

    it("are 1 for a single edit, and 2 once for the table", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      await alice.type("a");

      expect(meter.data).toBe(1);
      expect(meter.table).toBe(2);
      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toBe("a");
    });

    it("are 2 for a burst: its first edit, and the rest together", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      for (const text of "hello") await alice.type(text);
      expect(meter.data).toBe(1);

      await fire(room);
      expect(meter.data).toBe(2);
      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toBe("hello");
    });

    it("are 0 for the last close when nothing is pending", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      await alice.type("a");
      meter.reset();
      await alice.close();

      expect(meter.data).toBe(0);
    });

    it("are 0 for an update that is known and saved", async () => {
      const room = new TestRoom();
      const update = createUpdate("a");
      await room.stub.updateYDoc(update);
      meter.reset();
      await room.stub.updateYDoc(update);

      expect(meter.data).toBe(0);
    });

    it("are 61 for a minute of typing with 300 edits", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      // 5 edits per second
      for (let edit = 0; edit < 300; edit++) {
        alice.ws.send(
          createSyncMessage(
            alice.edit((doc) => doc.getText("root").insert(edit, "a")),
          ),
        );
        await sleep(0);
        clock.now += 200;
        await room.run(() => {
          clock.fire();
        });
      }
      await alice.close();

      expect(await room.storedText()).toBe("a".repeat(300));
      // At 0, 1, ..., 60 seconds. The last edit is at 59.8 seconds.
      expect(meter.data).toBe(61);
    });
  });

  describe("pending updates", () => {
    const openWithPending = async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      const bob = await TestClient.connect(room.stub);
      await alice.type("saved ");
      await alice.type("pending");
      expect(meter.data).toBe(1);
      expect(await room.storedText()).toBe("saved ");

      return { room, alice, bob };
    };

    it("are written when the last connection closes", async () => {
      const { room, alice, bob } = await openWithPending();
      await alice.close();
      expect(meter.data).toBe(1);

      await bob.close();
      expect(meter.data).toBe(2);
      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toBe("saved pending");
    });

    it("are written when the last connection fails", async () => {
      const { room } = await openWithPending();
      await room.run(async (instance) => {
        for (const ws of Array.from(instance.sessions.keys())) {
          await instance.webSocketError(ws);
        }
      });

      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toBe("saved pending");
    });

    it("are written when the last connection is closed for a malformed message", async () => {
      const { room, alice, bob } = await openWithPending();
      await alice.close();
      await bob.send(new Uint8Array());

      expect(await room.storedText()).toBe("saved pending");
    });

    it("are written before updateYDoc() returns, with the new update", async () => {
      const { room } = await openWithPending();
      await room.stub.updateYDoc(createUpdate("!"));

      expect(meter.data).toBe(2);
      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toHaveLength("saved pending!".length);
    });

    it("are written by updateYDoc() when it brings one of them", async () => {
      const { room, alice } = await openWithPending();
      await room.stub.updateYDoc(encodeStateAsUpdate(alice.doc));

      expect(await room.storedText()).toBe("saved pending");
    });

    it("are lost in a crash, and come back with a client that has them", async () => {
      const { room, alice } = await openWithPending();
      await room.crash();
      clock.forget();
      expect(alice.closeCode).toBe(1006);
      expect(await room.storedText()).toBe("saved ");

      await TestClient.connect(room.stub, { doc: alice.doc });
      expect(await room.storedText()).toBe("saved pending");
    });
  });

  it("keeps the document over hibernation and a crash", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await alice.type("a");
    await room.hibernate();
    await alice.type("b");
    await room.crash();
    const bob = await TestClient.connect(room.stub);

    expect(bob.text).toBe("ab");
  });

  it("saves updates that arrive out of order before it knows what they need", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const updates = Array.from("abc", (text, index) =>
      alice.edit((doc) => doc.getText("root").insert(index, text)),
    );
    await room.stub.updateYDoc(updates[2]);
    await room.crash();
    await room.stub.updateYDoc(updates[1]);
    await room.crash();
    expect(await room.storedText()).toBe("");

    await room.stub.updateYDoc(updates[0]);
    await room.crash();
    expect(await room.storedText()).toBe("abc");
  });

  it("keeps a document and a single update of more than 2 MB", async () => {
    const room = new TestRoom();
    const text = "0123456789".repeat(300_000);
    const alice = await TestClient.connect(room.stub);
    await alice.type(text);
    await alice.type("end");
    await sleep(50);
    await alice.close();
    await room.crash();

    expect(await room.storedText()).toBe(`${text}end`);
    const bob = await TestClient.connect(room.stub);
    await sleep(50);
    expect(bob.text).toBe(`${text}end`);
  });

  it("round-trips a document from getYDoc() to updateYDoc()", async () => {
    const source = new TestRoom();
    await source.stub.updateYDoc(createUpdate("hello"));
    const copy = new TestRoom();
    await copy.stub.updateYDoc(await source.stub.getYDoc());

    expect(await copy.storedText()).toBe("hello");
  });

  it("refuses the sync protocol messages that updateYDoc() took in v1", async () => {
    const room = new TestRoom();
    await room.run(async (instance) => {
      await expect(
        instance.updateYDoc(createSyncMessage(createUpdate("hello"))),
      ).rejects.toThrow("updateYDoc() takes a Yjs update since v2");
    });
    expect((await room.stored()).store.pendingDs).toBeNull();
  });

  it("takes a deletion that looks like the start of such a message", async () => {
    // [type 0, number of clients, length 3, payload] as a sync message
    const doc = new Doc();
    doc.clientID = 3;
    doc.getText("root").insert(0, "a");
    const room = new TestRoom();
    await room.stub.updateYDoc(encodeStateAsUpdate(doc));
    const deletion = new Promise<Uint8Array>((resolve) => {
      doc.on("update", resolve);
    });
    doc.getText("root").delete(0, 1);
    expect(Array.from(await deletion)).toEqual([0, 1, 3, 1, 0, 1]);
    await room.stub.updateYDoc(await deletion);

    expect(await room.storedText()).toBe("");
  });

  it("takes a deletion that contains such a message", async () => {
    const source = new Doc();
    for (const client of [9, 5, 4]) {
      const doc = new Doc();
      doc.clientID = client;
      doc.getText("root").insert(0, "a");
      applyUpdate(source, encodeStateAsUpdate(doc));
    }
    const room = new TestRoom();
    await room.stub.updateYDoc(encodeStateAsUpdate(source));
    const deletion = new Promise<Uint8Array>((resolve) => {
      source.on("update", resolve);
    });
    source.getText("root").delete(0, 3);
    await room.stub.updateYDoc(await deletion);

    expect(await room.storedText()).toBe("");
  });

  it("bills nothing for an empty document that updateYDoc() gets", async () => {
    const room = new TestRoom();
    await room.stub.updateYDoc(await new TestRoom().stub.getYDoc());

    expect(meter.data + meter.table).toBe(0);
  });

  // v1 only used the key-value methods, which SQLite-backed classes have, too.
  describe("a document that v1 saved in the same SQLite-backed class", () => {
    const openV1 = async () => {
      const room = new TestRoom();
      const doc = new Doc();
      const updates: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => updates.push(update));
      for (const text of ["c", "b", "a"]) doc.getText("root").insert(0, text);
      await room.run(async (_, { storage }) => {
        await storage.put("ydoc:state:bytes", 1);
        await storage.put("ydoc:state:count", 2);
        await storage.put("ydoc:state:doc", updates[0]);
        await storage.put("ydoc:update:1", updates[1]);
        await storage.put("ydoc:update:2", updates[2]);
      });
      await room.crash();

      return room;
    };

    it("is taken over, in one row", async () => {
      const room = await openV1();
      const alice = await TestClient.connect(room.stub);

      expect(alice.text).toBe("abc");
      expect(await room.storedText()).toBe("abc");
      expect(meter.data).toBe(1);
      expect(clock.due).toEqual([]);
    });

    it("is not looked at again", async () => {
      const room = await openV1();
      const alice = await TestClient.connect(room.stub);
      await alice.type("d");
      await alice.close();
      await room.run(async (_, { storage }) => {
        await storage.put("ydoc:update:3", new Uint8Array([1, 2, 3]));
      });
      await room.crash();
      clock.forget();

      expect((await TestClient.connect(room.stub)).text).toBe("abcd");
    });
  });

  it("saves every update at once with an interval of 0", async () => {
    const room = new TestRoom("IMMEDIATE");
    const alice = await TestClient.connect(room.stub);
    for (const text of "abc") await alice.type(text);

    expect(meter.data).toBe(3);
    expect(clock.due).toEqual([]);
    expect(await room.storedText()).toBe("abc");
  });

  describe("a subclass that changes the document itself", () => {
    const stubOf = (room: TestRoom) => env.CUSTOM.get(room.id);

    it("has its changes saved, in one row for each call", async () => {
      const room = new TestRoom("CUSTOM");
      const alice = await TestClient.connect(room.stub);
      await stubOf(room).write("a", "b", "c");
      await sleep(20);

      expect(alice.text).toBe("cba");
      expect(meter.data).toBe(1);
      expect(await room.storedText()).toBe("cba");
    });

    it("has updates saved that wait for their dependencies", async () => {
      const room = new TestRoom("CUSTOM");
      const alice = await TestClient.connect(new TestRoom().stub);
      const first = alice.edit((doc) => doc.getText("root").insert(0, "a"));
      const second = alice.edit((doc) => doc.getText("root").insert(1, "b"));
      await stubOf(room).apply(second);
      await room.crash();
      await stubOf(room).apply(first);

      expect(await room.storedText()).toBe("ab");
    });

    it("can pass on messages as in v1", async () => {
      const room = new TestRoom("CUSTOM");
      await stubOf(room).handle(createSyncMessage(createUpdate("a")));
      await stubOf(room).handle(createSyncMessage(createUpdate("a")));

      expect(clock.due).toEqual([]);
      expect(await room.storedText()).toBe("aa");
    });
  });

  describe("when a write fails", () => {
    /** Two clients in a room where the disk fills up after the first edit. */
    const openBroken = async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      const bob = await TestClient.connect(room.stub);
      await alice.type("saved ");
      await room.breakStorage();

      return { room, alice, bob };
    };

    const expectRecovery = async (room: TestRoom, client: TestClient) => {
      await room.repairStorage();
      expect(await room.storedText()).toBe("saved ");
      const again = await TestClient.connect(room.stub, { doc: client.doc });
      expect(await room.storedText()).toBe(client.text);
      expect(again.text).toBe(client.text);
    };

    it("closes every connection and starts over from storage", async () => {
      const { room, alice, bob } = await openBroken();
      const first = await room.run((instance) => instance.doc);
      clock.now += 1000;
      await alice.type("lost");

      expect([alice.closeCode, bob.closeCode]).toEqual([1011, 1011]);
      expect(alice.closeReason).toBe("The document could not be saved");
      expect(await room.run((instance) => instance.doc === first)).toBe(false);
      await expectRecovery(room, alice);
    });

    it("does the same for the timer, which has no caller", async () => {
      const { room, alice, bob } = await openBroken();
      await alice.type("lost");
      expect(alice.closeCode).toBeNull();
      await fire(room);
      await sleep(20);

      expect([alice.closeCode, bob.closeCode]).toEqual([1011, 1011]);
      expect(clock.due).toEqual([]);
      await expectRecovery(room, alice);
    });

    it("does the same for the last close", async () => {
      const { room, alice, bob } = await openBroken();
      await alice.type("lost");
      await bob.close();
      await alice.close();

      expect(clock.due).toEqual([]);
      await expectRecovery(room, alice);
    });

    it("rejects updateYDoc()", async () => {
      const { room, alice } = await openBroken();
      await room.run(async (instance) => {
        await expect(instance.updateYDoc(createUpdate("!"))).rejects.toThrow(
          "the disk is full",
        );
        // Until the instance is gone, it does nothing more.
        await expect(instance.getYDoc()).rejects.toMatchObject({
          message: expect.stringContaining("the disk is full") as string,
          cause: expect.any(Error) as Error,
        });
        await expect(instance.updateYDoc(createUpdate("!"))).rejects.toThrow(
          "the disk is full",
        );
        expect(() => instance.createRoom("room")).toThrow("the disk is full");
      });
      await sleep(20);

      expect(alice.closeCode).toBe(1011);
      await expectRecovery(room, alice);
    });
  });
});
