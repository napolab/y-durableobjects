import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

import { onUnsavedUpdate } from ".";

/** Updates that each need the one before. */
const createChain = (...texts: string[]) => {
  const doc = new Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update) => updates.push(update));
  for (const text of texts) {
    doc.getText("text").insert(doc.getText("text").length, text);
  }

  return { doc, updates };
};

const watch = (doc = new Doc()) => {
  const unsaved: Uint8Array[] = [];
  onUnsavedUpdate(doc, (update) => unsaved.push(update));

  return { doc, unsaved };
};

const replay = (updates: Uint8Array[]) => {
  const doc = new Doc();
  for (const update of updates) applyUpdate(doc, update);

  return doc;
};

describe("onUnsavedUpdate", () => {
  it("reports what was applied, once", () => {
    const { doc, unsaved } = watch();
    const [update] = createChain("a").updates;
    applyUpdate(doc, update);
    expect(unsaved).toEqual([update]);

    applyUpdate(doc, update);
    expect(unsaved).toHaveLength(1);
  });

  it("reports an update that waits for its dependencies, once", () => {
    const { doc, unsaved } = watch();
    const { updates } = createChain("a", "b");
    applyUpdate(doc, updates[1]);
    expect(unsaved).toHaveLength(1);
    applyUpdate(doc, updates[1]);
    expect(unsaved).toHaveLength(1);

    expect(
      replay([...unsaved, updates[0]])
        .getText("text")
        .toJSON(),
    ).toBe("ab");
  });

  it("reports a second update that has to wait as well", () => {
    const { doc, unsaved } = watch();
    const { updates } = createChain("a", "b", "c", "d");
    applyUpdate(doc, updates[1]);
    applyUpdate(doc, updates[3]);

    expect(
      replay([...unsaved, updates[0], updates[2]])
        .getText("text")
        .toJSON(),
    ).toBe("abcd");
  });

  it("reports a deletion that waits for what it deletes, once", () => {
    const source = createChain("a", "b");
    source.doc.getText("text").delete(1, 1);
    const [first, second, deletion] = source.updates;

    const { doc, unsaved } = watch();
    applyUpdate(doc, deletion);
    applyUpdate(doc, deletion);
    expect(unsaved).toHaveLength(1);

    expect(
      replay([...unsaved, first, second])
        .getText("text")
        .toJSON(),
    ).toBe("a");
  });

  it("reports everything when the dependency arrives", () => {
    const { doc, unsaved } = watch();
    const { updates } = createChain("a", "b");
    applyUpdate(doc, updates[1]);
    applyUpdate(doc, updates[0]);

    expect(unsaved).toHaveLength(2);
    expect(replay([unsaved[1]]).getText("text").toJSON()).toBe("ab");
  });

  it("does not report what the document was loaded with", () => {
    const { updates } = createChain("a", "b", "c");
    const loaded = new Doc();
    applyUpdate(loaded, updates[2]);
    const { doc, unsaved } = watch(replay([encodeStateAsUpdate(loaded)]));

    doc.getMap("other").set("key", 1);
    expect(unsaved).toHaveLength(1);
    expect(replay(unsaved).store.pendingStructs).toBeNull();
  });
});
