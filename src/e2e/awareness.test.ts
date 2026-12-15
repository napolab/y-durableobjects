import { TestClient } from "./client";
import { sleep } from "./clock";
import { TestRoom } from "./room";

/** Opens a room with one client for each state. */
const join = async (...states: (object | undefined)[]) => {
  const room = new TestRoom();
  const clients: TestClient[] = [];
  for (const state of states) {
    clients.push(await TestClient.connect(room.stub, { state }));
  }
  await sleep(20);

  return { room, clients };
};

const idsOf = (...clients: TestClient[]) =>
  clients.map(({ doc }) => doc.clientID).sort();

const othersOf = (client: TestClient) => client.others.sort();

describe("awareness", () => {
  it("shows the states of the others, and not one's own", async () => {
    const { clients } = await join({ name: "alice" }, { name: "bob" });
    const [alice, bob] = clients;

    expect(alice.awareness.getStates().get(bob.doc.clientID)).toEqual({
      name: "bob",
    });
    expect(othersOf(bob)).toEqual(idsOf(alice));
  });

  it("goes back to its sender, who would take silence for a dead connection", async () => {
    const { clients } = await join({});
    const [alice] = clients;
    alice.received.length = 0;
    // y-protocols renews the state every 15 seconds
    alice.announce({});
    await sleep(20);

    expect(alice.received).toEqual(["awareness"]);
  });

  it("removes only the state of the connection that closes", async () => {
    const { clients } = await join({}, {}, {});
    const [alice, bob, carol] = clients;
    await bob.close();

    expect(othersOf(alice)).toEqual(idsOf(carol));
    expect(othersOf(carol)).toEqual(idsOf(alice));
  });

  it("removes a state that its owner takes back", async () => {
    const { room, clients } = await join({}, {});
    const [alice, bob] = clients;
    bob.announce(null);
    await sleep(20);
    expect(othersOf(alice)).toEqual([]);

    alice.received.length = 0;
    await bob.close();
    expect(alice.received).toEqual([]);
    await room.run(({ doc }) => {
      expect(doc.awareness.getStates().size).toBe(1);
    });
  });

  it("leaves a state with its owner when another client sends it back", async () => {
    const { clients } = await join({}, {}, undefined);
    const [alice, bob, carol] = clients;
    // Newer than what the server knows, as after a message on another path
    alice.awareness.setLocalState({ moved: true });
    bob.awareness.meta.set(alice.doc.clientID, {
      ...alice.awareness.meta.get(alice.doc.clientID)!,
    });
    bob.relay(alice.doc.clientID);
    await sleep(20);

    await bob.close();
    expect(othersOf(carol)).toEqual(idsOf(alice));
    await alice.close();
    expect(othersOf(carol)).toEqual([]);
  });

  it("still knows the owner after another client took the state for dead", async () => {
    const { clients } = await join({}, {}, undefined);
    const [alice, bob, carol] = clients;
    bob.awareness.states.delete(alice.doc.clientID);
    bob.relay(alice.doc.clientID);
    await sleep(20);
    expect(othersOf(carol)).toEqual(idsOf(bob));

    alice.announce({});
    await sleep(20);
    await bob.close();
    expect(othersOf(carol)).toEqual(idsOf(alice));
    await alice.close();
    expect(othersOf(carol)).toEqual([]);
  });

  it("keeps the owner if a third client has news after that", async () => {
    const { clients } = await join({}, {}, undefined, undefined);
    const [alice, bob, carol, dave] = clients;
    bob.awareness.states.delete(alice.doc.clientID);
    bob.relay(alice.doc.clientID);
    await sleep(20);
    carol.awareness.states.set(alice.doc.clientID, {});
    carol.awareness.meta.set(alice.doc.clientID, { clock: 9, lastUpdated: 0 });
    carol.relay(alice.doc.clientID);
    await sleep(20);
    await carol.close();

    expect(othersOf(dave)).toEqual(idsOf(alice, bob));
  });

  it("leaves the state of a client that reconnects before the old connection is gone", async () => {
    const { room, clients } = await join({}, {});
    const [alice, bob] = clients;
    const old = await room.run(({ sessions }) =>
      Array.from(sessions.keys()).at(-1),
    );
    // The server closes the connection, and its close event comes late.
    await bob.send(new Uint8Array());
    const again = await TestClient.connect(room.stub, { doc: bob.doc });
    again.awareness.meta.set(bob.doc.clientID, { clock: 9, lastUpdated: 0 });
    again.announce({});
    await sleep(20);
    await room.run((instance) => instance.webSocketClose(old!));
    await sleep(20);

    expect(othersOf(alice)).toEqual(idsOf(again));
    const carol = await TestClient.connect(room.stub);
    expect(othersOf(carol)).toEqual(idsOf(alice, again));
  });

  describe("after hibernation", () => {
    it("sends nothing to the open connections", async () => {
      const { room, clients } = await join({}, {});
      const [alice, bob] = clients;
      await room.hibernate();
      for (const client of clients) client.received.length = 0;
      await room.run(({ sessions }) => {
        expect(sessions.size).toBe(2);
      });
      await sleep(20);

      expect([...alice.received, ...bob.received]).toEqual([]);
    });

    it("still delivers between the open connections", async () => {
      const { room, clients } = await join(undefined, undefined);
      const [alice, bob] = clients;
      await alice.type("before ");
      await room.hibernate();
      await bob.type("after");

      expect(alice.text).toBe("before after");
    });

    it("shows the states to a client that joins later", async () => {
      const { room, clients } = await join({ name: "alice" }, {});
      await room.hibernate();
      const carol = await TestClient.connect(room.stub);

      expect(othersOf(carol)).toEqual(idsOf(...clients));
      expect(carol.awareness.getStates().get(clients[0].doc.clientID)).toEqual({
        name: "alice",
      });
    });

    it("removes the state of a connection that closes, for everyone", async () => {
      const { room, clients } = await join({}, {});
      const [alice, bob] = clients;
      await room.hibernate();
      const carol = await TestClient.connect(room.stub);
      await room.hibernate();
      await bob.close();

      expect(othersOf(alice)).toEqual([]);
      expect(othersOf(carol)).toEqual(idsOf(alice));
    });

    it("removes a state that was renewed before", async () => {
      const { room, clients } = await join({}, {});
      const [alice, bob] = clients;
      // The same state with a newer clock. A removal with the old one would be ignored.
      bob.announce({});
      await sleep(20);
      await room.hibernate();
      await bob.close();

      expect(othersOf(alice)).toEqual([]);
    });

    it("still knows every state of a connection that renews one of them", async () => {
      const { room, clients } = await join({}, undefined);
      const [alice, bob] = clients;
      // A second state, such as that of another tab
      alice.awareness.states.set(7, {});
      alice.awareness.meta.set(7, { clock: 1, lastUpdated: 0 });
      alice.relay(7);
      await sleep(20);
      await room.hibernate();
      alice.announce({});
      await sleep(20);
      await room.hibernate();
      expect(bob.others).toHaveLength(2);
      await alice.close();

      expect(othersOf(bob)).toEqual([]);
    });

    it("leaves a state with its owner when another client sends it back", async () => {
      const { room, clients } = await join({}, {}, undefined);
      const [alice, bob, carol] = clients;
      await room.hibernate();
      bob.relay(alice.doc.clientID);
      await sleep(20);
      await bob.close();

      expect(othersOf(carol)).toEqual(idsOf(alice));
    });

    it("keeps what else the attachment holds", async () => {
      const { room } = await join({});

      await room.run((_, state) => {
        const [ws] = state.getWebSockets();
        expect(ws.deserializeAttachment()).toEqual({
          roomId: "room",
          connectedAt: expect.any(Date) as Date,
          awareness: expect.any(Uint8Array) as Uint8Array,
        });
      });
    });
  });

  describe("a state that does not fit in the attachment", () => {
    const large = { text: "a".repeat(20_000) };

    it("is shown as long as the Durable Object is awake", async () => {
      const { clients } = await join(large, {});

      expect(othersOf(clients[1])).toEqual(idsOf(clients[0]));
    });

    it("is removed after hibernation when its connection closes", async () => {
      const { room, clients } = await join(large, {});
      const [alice, bob] = clients;
      await room.hibernate();
      await alice.close();

      expect(othersOf(bob)).toEqual([]);
    });

    it("is back for those who joined later once its owner renews it", async () => {
      const { room, clients } = await join(large, {});
      const [alice, bob] = clients;
      await room.hibernate();
      const carol = await TestClient.connect(room.stub);
      expect(othersOf(carol)).toEqual(idsOf(bob));

      alice.announce(large);
      await sleep(20);
      expect(othersOf(carol)).toEqual(idsOf(alice, bob));
      await alice.close();
      expect(othersOf(carol)).toEqual(idsOf(bob));
    });

    it("goes back to the attachment when it fits again", async () => {
      const { room, clients } = await join(large);
      clients[0].announce({ small: true });
      await sleep(20);
      await room.hibernate();
      const bob = await TestClient.connect(room.stub);

      expect(othersOf(bob)).toEqual(idsOf(clients[0]));
    });
  });
});
