import { vi } from "vitest";

import { FakeClock } from "../../e2e/clock";

import { UpdateWriter } from ".";

const bytes = (...values: number[]) => new Uint8Array(values);

describe("UpdateWriter", () => {
  const clock = new FakeClock();
  const save = vi.fn<(updates: readonly Uint8Array[]) => void>();
  const onError = vi.fn();
  const create = (flushInterval = 1000, pendingBytes = 100) =>
    new UpdateWriter({ flushInterval, pendingBytes, save, onError });

  const saved = () => save.mock.calls.map(([updates]) => updates);
  /** Adds updates as one event would, and lets the event finish. */
  const add = async (writer: UpdateWriter, ...updates: Uint8Array[]) => {
    for (const update of updates) writer.add(update);
    await Promise.resolve();
  };

  beforeEach(() => {
    save.mockReset();
    onError.mockReset();
    clock.install();
  });

  afterEach(() => {
    clock.uninstall();
  });

  it("writes the first update at once and sets no timer", async () => {
    await add(create(), bytes(1));

    expect(saved()).toEqual([[bytes(1)]]);
    expect(clock.due).toEqual([]);
  });

  it("writes the updates of one event together", async () => {
    await add(create(), bytes(1), bytes(2));

    expect(saved()).toEqual([[bytes(1), bytes(2)]]);
  });

  it("collects the updates that follow until the interval is over", async () => {
    const writer = create();
    await add(writer, bytes(1));
    clock.now += 400;
    await add(writer, bytes(2));
    clock.now += 400;
    await add(writer, bytes(3));

    expect(saved()).toHaveLength(1);
    expect(clock.due).toEqual([clock.now + 200]);

    clock.now += 200;
    clock.fire();
    expect(saved()[1]).toEqual([bytes(2), bytes(3)]);
    expect(clock.due).toEqual([]);
  });

  it("writes at once again when the interval is over", async () => {
    const writer = create();
    await add(writer, bytes(1));
    clock.now += 999;
    await add(writer, bytes(2));
    expect(saved()).toHaveLength(1);

    clock.now += 1;
    clock.fire();
    clock.now += 1000;
    await add(writer, bytes(3));
    expect(saved()).toEqual([[bytes(1)], [bytes(2)], [bytes(3)]]);
    expect(clock.due).toEqual([]);
  });

  it("counts the interval from the last write of any kind", async () => {
    const writer = create();
    await add(writer, bytes(1));
    clock.now += 600;
    await add(writer, bytes(2));
    writer.flush();
    await add(writer, bytes(3));

    expect(saved()).toHaveLength(2);
    expect(clock.due).toEqual([clock.now + 1000]);
  });

  it("writes at once when more than the limit is pending", async () => {
    const writer = create();
    await add(writer, bytes(1));
    await add(writer, new Uint8Array(60));
    await add(writer, new Uint8Array(40));
    expect(saved()).toHaveLength(1);

    await add(writer, bytes(1));
    expect(saved()).toHaveLength(2);
    expect(saved()[1]).toHaveLength(3);
    expect(clock.due).toEqual([]);
  });

  it("holds 256 KiB by default", async () => {
    const writer = new UpdateWriter({ flushInterval: 1000, save, onError });
    await add(writer, bytes(1));
    await add(writer, new Uint8Array(256 * 1024));
    expect(saved()).toHaveLength(1);

    await add(writer, bytes(1));
    expect(saved()).toHaveLength(2);
  });

  it("never waits with an interval of 0", async () => {
    const writer = create(0);
    await add(writer, bytes(1));
    await add(writer, bytes(2));

    expect(saved()).toEqual([[bytes(1)], [bytes(2)]]);
    expect(clock.due).toEqual([]);
  });

  describe("flush", () => {
    it("writes nothing when nothing is pending", async () => {
      const writer = create();
      writer.flush();
      await add(writer, bytes(1));
      writer.flush();

      expect(saved()).toHaveLength(1);
    });

    it("writes what is pending and clears the timer", async () => {
      const writer = create();
      await add(writer, bytes(1));
      await add(writer, bytes(2));
      writer.flush();

      expect(saved()[1]).toEqual([bytes(2)]);
      expect(clock.due).toEqual([]);
    });

    it("leaves no timer behind when it runs within the event", async () => {
      const writer = create();
      writer.add(bytes(1));
      writer.flush();
      await Promise.resolve();

      expect(saved()).toEqual([[bytes(1)]]);
      expect(clock.due).toEqual([]);
    });
  });

  describe("when a write fails", () => {
    const failure = new Error("the disk is full");

    beforeEach(() => {
      save.mockImplementation(() => {
        throw failure;
      });
    });

    it("reports a write that has no caller", async () => {
      const writer = create();
      save.mockImplementationOnce(() => undefined);
      await add(writer, bytes(1));
      await add(writer, bytes(2));
      expect(onError).not.toHaveBeenCalled();

      clock.now += 1000;
      clock.fire();
      expect(onError.mock.calls).toEqual([[failure]]);
    });

    it("stops", async () => {
      const writer = create();
      await add(writer, bytes(1));
      await add(writer, bytes(2));
      writer.flush();

      expect(save).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(clock.due).toEqual([]);
    });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses an interval of %d",
    (flushInterval) => {
      expect(() => create(flushInterval)).toThrow(
        new RangeError(
          `flushInterval must be a number of milliseconds, 0 or more. Received ${flushInterval}`,
        ),
      );
    },
  );
});
