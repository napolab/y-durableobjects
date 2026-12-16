import { createEncoder, toUint8Array, writeVarUint } from "lib0/encoding";
import { applyUpdate } from "yjs";

import { TestClient } from "./client";
import { sleep } from "./clock";
import { createSyncMessage } from "./helper";
import { TestRoom } from "./room";

const frame = (...bytes: number[]) => new Uint8Array(bytes);

describe("delivery", () => {
  it("brings a new client up to date, and its document to the others", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await alice.type("hello");
    expect(alice.received).toEqual(["step 1", "step 2"]);

    const bob = await TestClient.connect(room.stub);
    expect(bob.text).toBe("hello");
  });

  it("merges what a client wrote while it was offline", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const bob = await TestClient.connect(room.stub);
    await bob.close();
    bob.edit((doc) => doc.getText("root").insert(0, "offline"));
    await TestClient.connect(room.stub, { doc: bob.doc });

    expect(alice.text).toBe("offline");
  });

  it("sends an update to everyone but its sender", async () => {
    const room = new TestRoom();
    const [alice, bob, carol] = [
      await TestClient.connect(room.stub),
      await TestClient.connect(room.stub),
      await TestClient.connect(room.stub),
    ];
    for (const client of [alice, bob, carol]) client.received.length = 0;
    await alice.type("hello");

    expect(alice.received).toEqual([]);
    expect(bob.received).toEqual(["update"]);
    expect(carol.received).toEqual(["update"]);
    expect([bob.text, carol.text]).toEqual(["hello", "hello"]);
  });

  it("replies to the requester only", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const bob = await TestClient.connect(room.stub);
    alice.received.length = 0;
    bob.received.length = 0;
    bob.requestSync();
    await sleep(20);

    expect(alice.received).toEqual([]);
    expect(bob.received).toEqual(["step 2"]);
  });

  it("sends an update that had to wait to the one who completes it, too", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const bob = await TestClient.connect(room.stub);
    const first = alice.edit((doc) => doc.getText("root").insert(0, "a"));
    const second = alice.edit((doc) => doc.getText("root").insert(1, "b"));

    await alice.sendUpdate(second);
    expect(bob.text).toBe("");
    bob.edit((doc) => doc.getMap("other").set("key", 1));
    await bob.sendUpdate(first);
    expect(bob.text).toBe("ab");
  });

  it("does the same for a deletion that had to wait", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const bob = await TestClient.connect(room.stub);
    const insertion = alice.edit((doc) => doc.getText("root").insert(0, "ab"));
    const deletion = alice.edit((doc) => doc.getText("root").delete(0, 1));

    await alice.sendUpdate(deletion);
    applyUpdate(bob.doc, insertion);
    expect(bob.text).toBe("ab");
    await bob.sendUpdate(insertion);
    expect(bob.text).toBe("b");
  });

  it("sends an update of updateYDoc() to everyone", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const other = new TestRoom();
    const writer = await TestClient.connect(other.stub);
    await writer.type("copied");
    await room.stub.updateYDoc(await other.stub.getYDoc());
    await sleep(20);

    expect(alice.text).toBe("copied");
  });

  it("completes the closing handshake", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await alice.close();

    expect(alice.closeCode).not.toBeNull();
  });

  it("blames nobody for a connection that a subclass has closed", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    const bob = await TestClient.connect(room.stub);
    const update = alice.edit((doc) => doc.getText("root").insert(0, "a"));
    await room.run(async (instance) => {
      const [first, second] = Array.from(instance.sessions.keys());
      second.close(4000, "kicked");
      await instance.webSocketMessage(
        first,
        createSyncMessage(update).slice().buffer,
      );
    });
    await sleep(20);

    expect(bob.closeCode).toBe(4000);
    expect(alice.closeCode).toBeNull();
    expect(await room.storedText()).toBe("a");
  });

  it("forgets the listener of a connection that ends", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await TestClient.connect(room.stub);
    await alice.close();

    await room.run(({ doc, sessions }) => {
      expect(sessions.size).toBe(1);
      const { listeners } = doc as unknown as {
        listeners: Map<unknown, unknown>;
      };
      expect(listeners.size).toBe(1);
    });
  });

  it("answers a ping without waking the Durable Object", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await room.hibernate();
    alice.received.length = 0;
    await alice.send("ping");

    expect(alice.received).toEqual(["pong"]);
  });

  it("ignores other text and unknown kinds of messages", async () => {
    const room = new TestRoom();
    const alice = await TestClient.connect(room.stub);
    await alice.send("hello");
    await alice.send(frame(42, 1, 2, 3));
    await alice.type("still here");

    expect(alice.closeCode).toBeNull();
    expect(await room.storedText()).toBe("still here");
  });

  describe("a malformed message", () => {
    const unknownSyncType = createEncoder();
    for (const value of [0, 9, 0]) writeVarUint(unknownSyncType, value);

    it.each([
      ["an empty message", frame()],
      ["an unknown sync message", toUint8Array(unknownSyncType)],
      ["a cut off sync message", frame(0, 2, 100, 1)],
      ["a broken state vector", frame(0, 0, 2, 200, 200)],
      ["a broken update", frame(0, 2, 3, 1, 1, 5)],
      ["a broken awareness message", frame(1, 4, 1, 7, 1, 123)],
    ])("closes only the connection of its sender: %s", async (_, message) => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      const mallory = await TestClient.connect(room.stub);
      await mallory.send(message);
      expect(mallory.closeCode).toBe(1007);
      expect(mallory.closeReason).toBe("Invalid message");

      await alice.type("still here");
      expect(alice.closeCode).toBeNull();
      expect(await room.storedText()).toBe("still here");

      // Nothing of it stays behind to break the next start.
      await room.hibernate();
      const bob = await TestClient.connect(room.stub);
      expect(bob.text).toBe("still here");
    });

    it("stops delivery to its sender at once", async () => {
      const room = new TestRoom();
      const alice = await TestClient.connect(room.stub);
      const mallory = await TestClient.connect(room.stub, { state: {} });
      await sleep(20);
      expect(alice.others).toEqual([mallory.doc.clientID]);
      await mallory.send(frame());

      expect(alice.others).toEqual([]);
      await room.run(({ sessions }) => {
        expect(sessions.size).toBe(1);
      });
    });

    it("applies no part of a broken awareness message", async () => {
      const room = new TestRoom();
      const mallory = await TestClient.connect(room.stub);
      // Client 7 with state {}, then one that is cut off
      await mallory.send(frame(1, 8, 2, 7, 1, 2, 123, 125, 8, 1));

      await room.run(({ doc }) => {
        expect(doc.awareness.getStates().size).toBe(0);
      });
    });
  });
});
