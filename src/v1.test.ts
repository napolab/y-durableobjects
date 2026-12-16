import { env, SELF } from "cloudflare:test";

import { TestClient } from "./e2e/client";
import { sleep } from "./e2e/clock";

describe("v1", () => {
  const open = async (path: string) =>
    TestClient.connect({
      fetch: (_: string, init: Parameters<typeof SELF.fetch>[1]) =>
        SELF.fetch(`http://localhost${path}`, init),
    } as unknown as DurableObjectStub);

  it("runs on the key-value storage backend and is copied to v2", async () => {
    const name = crypto.randomUUID();
    const old = await TestClient.connect(env.V1.get(env.V1.idFromName(name)));
    await old.type("from v1");
    await old.close();

    const alice = await open(`/migrated/${name}`);
    expect(alice.text).toBe("from v1");

    await alice.type(", edited in v2");
    await alice.close();
    await sleep(20);

    // Opening the room copies it again
    const bob = await open(`/migrated/${name}`);
    expect(bob.text).toBe("from v1, edited in v2");
    await bob.close();
  });
});
