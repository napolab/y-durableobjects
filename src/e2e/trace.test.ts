import { env, runInDurableObject } from "cloudflare:test";
import { applyUpdate, Doc, encodeStateAsUpdate, mergeUpdates } from "yjs";

import traces from "../../spec/traces.json";

import { TestClient } from "./client";
import { FakeClock, sleep } from "./clock";
import { RowMeter } from "./meter";
import { TRACE } from "./objects";
import { TestRoom } from "./room";

/**
 * Replays runs of the Quint specification (spec/durable-object.qnt) against the
 * real Durable Object, SQLite and WebSockets, and compares the state after each
 * step. `pnpm spec:traces` generates the runs.
 */
type ModelClient = {
  online: boolean;
  doc: number[];
  cursors: string[];
  owned: string[];
};
type Step = {
  event: string;
  client?: string;
  subject?: string;
  update?: number;
  writeOk?: boolean;
  /** The id that an event which creates an update gives it. */
  newUpdate: number;
  now: number;
  clients: Record<string, ModelClient>;
  memory: {
    awake: boolean;
    doc: number[];
    pending: number[];
    timer: number;
    lastFlush: number;
    awareness: string[];
  };
  disk: { snapshot: number[]; tail: number[] };
  /** Such as "update to bob". */
  sent: string[];
  rows: number;
};

const NAMES = ["alice", "bob", "carol"];
const KINDS: Record<string, string> = {
  "step 1": "request",
  "step 2": "reply",
  update: "update",
  awareness: "awareness",
};
const NONE = -1;
const START = 1_000_000;
const time = (ticks: number) => START + ticks * TRACE.tick;

/** In the model, an update needs no other one. So each has its own author. */
const createUpdate = (id: number) => {
  const doc = new Doc();
  doc.clientID = 1000 + id;
  doc.getMap("updates").set(String(id), "a".repeat(TRACE.updateSize));

  return encodeStateAsUpdate(doc);
};

const updatesIn = (doc: Doc) =>
  Array.from(doc.getMap("updates").keys(), Number).sort((a, b) => a - b);

const decode = (...updates: Uint8Array[]) => {
  const doc = new Doc();
  for (const update of updates) applyUpdate(doc, update);

  return updatesIn(doc);
};

const namesOf = (clients: Iterable<number>) =>
  Array.from(clients, (client) => NAMES[client - 1]).sort();

class Replay {
  readonly room = new TestRoom("TRACED");
  private readonly docs = new Map<string, Doc>();
  private readonly connections = new Map<string, TestClient>();

  constructor(
    private readonly clock: FakeClock,
    private readonly meter: RowMeter,
  ) {
    NAMES.forEach((name, index) => {
      const doc = new Doc();
      doc.clientID = index + 1;
      this.docs.set(name, doc);
    });
  }

  async run(step: Step): Promise<void> {
    for (const { received } of this.connections.values()) received.length = 0;

    if (step.writeOk === false) {
      await this.room.breakStorage();
      await this.perform(step);
      await sleep(10);
      await this.room.repairStorage();
    } else {
      await this.perform(step);
    }
  }

  private async perform(step: Step): Promise<void> {
    const { event, client = "", subject = "", update = 0, newUpdate } = step;
    const connection = this.connections.get(client);

    switch (event) {
      case "connect": {
        const clock = connection?.awareness.meta.get(
          connection.doc.clientID,
        )?.clock;
        const next = await TestClient.connect(this.room.stub, {
          doc: this.docs.get(client),
        });
        // The page is still the same, so its clock goes on.
        next.awareness.meta.set(next.doc.clientID, {
          clock: clock ?? 0,
          lastUpdated: 0,
        });
        this.connections.set(client, next);

        return;
      }
      case "disconnect":
        return connection?.close();
      case "edit": {
        const edit = createUpdate(newUpdate);
        applyUpdate(this.docs.get(client)!, edit);
        if (connection?.closeCode === null) await connection.sendUpdate(edit);

        return;
      }
      case "rpcNewUpdate":
        return this.call(newUpdate, step.writeOk === true);
      case "rpcKnownUpdate":
        return this.call(update, step.writeOk === true);
      case "fireTimer":
        return this.room.run(() => {
          this.clock.fire();
        });
      case "announce":
        connection?.announce({ name: client });

        return sleep(10);
      case "relay":
        connection?.relay(NAMES.indexOf(subject) + 1);

        return sleep(10);
      case "hibernate":
        expect(this.clock.due).toEqual([]);
        await this.room.hibernate();

        return;
      case "crash":
        await this.room.crash();
        this.clock.forget();

        return;
      case "tick":
        this.clock.now = time(step.now);

        return;
      default:
        throw new Error(`Unknown event: ${event}`);
    }
  }

  /** updateYDoc() resolves exactly if the update has been saved. */
  private async call(update: number, succeeds: boolean): Promise<void> {
    const result = await this.room
      .run((instance) => instance.updateYDoc(createUpdate(update)))
      .then(
        () => true,
        () => false,
      );
    expect(result).toBe(succeeds);
    await sleep(10);
  }

  /** What the clients have received in this step, in the words of the model. */
  get sent(): string[] {
    return Array.from(this.connections).flatMap(([name, { received }]) =>
      Array.from(new Set(received), (kind) => `${KINDS[kind]} to ${name}`),
    );
  }

  get clients() {
    return NAMES.map((name) => {
      const connection = this.connections.get(name);
      const online = connection?.closeCode === null;

      return {
        name,
        online,
        doc: updatesIn(this.docs.get(name)!),
        cursors: online ? namesOf(connection.others) : [],
      };
    });
  }

  /**
   * Looking into the Durable Object would wake it, so this is only for steps
   * after which it is awake anyway.
   */
  async inspect() {
    const server = await this.room.run(async ({ doc, writer }, { storage }) => {
      const rows = storage.sql
        .exec<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE name = 'updates'")
        .toArray()
        .flatMap(() =>
          storage.sql
            .exec<{
              id: number;
              data: ArrayBuffer;
            }>("SELECT id, data FROM updates ORDER BY id")
            .toArray(),
        );
      const tail = rows.filter(({ id }) => id === 0);
      const snapshot = rows.filter(({ id }) => id > 0);

      return {
        doc: updatesIn(doc),
        pending:
          writer.pending.length > 0 ? decode(mergeUpdates(writer.pending)) : [],
        lastFlush: writer.lastFlush,
        awareness: namesOf(doc.awareness.getStates().keys()),
        tail: decode(...tail.map(({ data }) => new Uint8Array(data))),
        snapshotRows: snapshot.length,
        snapshot: await new Response(new Blob(snapshot.map(({ data }) => data)))
          .arrayBuffer()
          .then((data) =>
            data.byteLength > 0 ? decode(new Uint8Array(data)) : [],
          ),
      };
    });

    return { ...server, due: this.clock.due, rows: this.meter.data };
  }
}

/**
 * The model only records the awareness messages that pass on an announcement,
 * not the ones for a client that joins or leaves.
 */
const deliveries = ({ event }: Step, sent: string[]) =>
  sent
    .filter(
      (message) => event === "announce" || !message.startsWith("awareness"),
    )
    .sort();

const expectedClients = ({ clients }: Step) =>
  NAMES.map((name) => {
    const { online, doc, cursors } = clients[name];

    return {
      name,
      online,
      doc,
      cursors: cursors.filter((cursor) => cursor !== name),
    };
  });

const expectedServer = ({ memory, disk, rows }: Step) => ({
  doc: memory.doc,
  pending: memory.pending,
  lastFlush: memory.lastFlush === NONE ? null : time(memory.lastFlush),
  awareness: memory.awareness,
  tail: disk.tail,
  snapshot: disk.snapshot,
  snapshotRows: Math.ceil(disk.snapshot.length / 2),
  due: memory.timer === NONE ? [] : [time(memory.timer)],
  rows,
});

describe("the runs of the specification", () => {
  const clock = new FakeClock();
  let meter: RowMeter;

  beforeEach(async () => {
    meter = await runInDurableObject(
      env.BARE.get(env.BARE.newUniqueId()),
      (_, state) => new RowMeter(state.storage.sql),
    );
    clock.now = START;
    clock.install();
  });

  afterEach(() => {
    clock.uninstall();
    meter.restore();
  });

  it("contain every event, and a failed write of every event that writes", () => {
    const steps = traces.flat() as Step[];
    const events = new Set(steps.map(({ event }) => event));
    const failures = new Set(
      steps.filter((s) => s.writeOk === false).map(({ event }) => event),
    );

    expect(Array.from(events).sort()).toEqual([
      ...["announce", "connect", "crash", "disconnect", "edit", "fireTimer"],
      ...["hibernate", "relay", "rpcKnownUpdate", "rpcNewUpdate", "tick"],
    ]);
    expect(Array.from(failures).sort()).toEqual([
      ...["connect", "disconnect", "edit", "fireTimer"],
      ...["rpcKnownUpdate", "rpcNewUpdate"],
    ]);
  });

  it.each(
    (traces as unknown as Step[][]).map((steps, index) => ({ index, steps })),
  )(
    "are what the Durable Object does: $index",
    { timeout: 60_000 },
    async ({ steps }) => {
      const replay = new Replay(clock, meter);

      for (const [index, step] of steps.entries()) {
        await replay.run(step);
        // The position is part of the comparison, to find a difference.
        const at = `step ${index}: ${step.event} ${step.client ?? ""}`;
        expect({ at, clients: replay.clients }).toEqual({
          at,
          clients: expectedClients(step),
        });
        if (step.writeOk !== false) {
          expect({ at, sent: deliveries(step, replay.sent) }).toEqual({
            at,
            sent: step.sent,
          });
        }
        if (step.memory.awake) {
          expect({ at, ...(await replay.inspect()) }).toEqual({
            at,
            ...expectedServer(step),
          });
        }
      }
    },
  );
});
