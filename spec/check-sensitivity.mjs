/**
 * Checks that the specification is able to fail.
 *
 * 1. Every observation is reached. The properties would hold trivially if, say, the object never crashed.
 * 2. Switching off a rule leads to a counterexample to the property that the rule protects. A property that
 *    survives its broken rule would check nothing.
 *
 * Usage: [SEED=0x1] node spec/check-sensitivity.mjs [part of an observation or rule name]
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The seed makes the result reproducible. A run stops at the first trace that it is looking for. */
const LIMITS = [
  `--seed=${process.env.SEED ?? "0x5eed"}`,
  "--max-samples=20000",
  "--max-steps=50",
];

/** [rule, the property that must fail without it, the mode to check if it is not the default one] */
const EXPECTED = [
  ["pending updates arm the timer", "pendingHasTimer"],
  ["pending updates arm the timer", "hibernationKeepsTheDocument"],
  ["the timer is due in time", "unsavedIsRecent"],
  ["a write clears the timer", "idleCanHibernate"],
  ["the awareness interval is cleared", "idleCanHibernate"],
  ["edits keep their distance", "editsAreCoalesced"],
  ["pending updates are limited", "pendingIsLimited"],
  ["updateYDoc writes before it returns", "rpcIsSaved"],
  ["updateYDoc writes a known pending update", "rpcIsSaved"],
  ["the last close writes", "lastCloseLeavesNothingPending"],
  ["a close without pending updates writes nothing", "atMostOneRowPerUpdate"],
  ["a failed write resets the object", "unsavedIsRecent"],
  ["a failed write resets the object", "connectedIsInSync"],
  ["the server asks for missing updates", "connectedIsInSync"],
  ["compaction keeps the old snapshot", "savedStaysSaved"],
  ["compaction is one transaction", "savedStaysSaved"],
  ["a close removes its own awareness only", "onlyClosedCursorsDrop"],
  ["a relayed cursor keeps its owner", "onlyClosedCursorsDrop"],
  ["attachment keeps awareness owner", "noGhostCursors"],
  ["waking restores the awareness states", "everyCursorIsShown"],
  ["a reply goes to the requester only", "deliveryIsTargeted"],
  ["no echo to the sender", "deliveryIsTargeted"],
  ["awareness goes back to its sender", "awarenessReachesEveryone"],
  ["only a full tail is compacted", "compactionIsRare"],
  ["an interval of 0 writes at once", "zeroIntervalNeverWaits", "immediate"],
];

const here = import.meta.dirname;
const spec = await readFile(path.join(here, "durable-object.qnt"), "utf8");
const design = await readFile(path.join(here, "design.qnt"), "utf8");

const namesIn = (pattern) =>
  new Set(Array.from(spec.matchAll(pattern), (match) => match[1]));
const missingFrom = (names, column) =>
  Array.from(names).filter(
    (name) => !EXPECTED.some((row) => row[column] === name),
  );

const rules = namesIn(/isBroken\("([^"]+)"\)/g);
const unlisted = [
  ...missingFrom(rules, 0),
  ...missingFrom(namesIn(/^ {2}invariant (\w+)/gm), 1),
  ...EXPECTED.map(([rule]) => rule).filter((rule) => !rules.has(rule)),
];
if (unlisted.length > 0) {
  throw new Error(
    `EXPECTED does not match the specification: ${unlisted.join(", ")}`,
  );
}

const directory = await mkdtemp(path.join(tmpdir(), "quint-broken-"));
await writeFile(path.join(directory, "durable-object.qnt"), spec);

/** Returns the length of a counterexample, or undefined if there is none. */
const findCounterexample = async (rule, invariant, mode, index) => {
  const file = path.join(directory, `broken-${index}.qnt`);
  const out = path.join(directory, `broken-${index}.json`);
  await writeFile(
    file,
    design.replaceAll('BROKEN = "nothing"', `BROKEN = "${rule}"`),
  );

  const args = ["run", file, `--main=${mode}`, `--invariant=${invariant}`];
  // Quint exits with an error when it finds a violation, so the result is read from its output file.
  const failure = await run("quint", [...args, ...LIMITS, `--out=${out}`]).then(
    () => undefined,
    (error) => error,
  );
  const result = JSON.parse(
    await readFile(out, "utf8").catch(() => {
      throw failure ?? new Error("quint wrote no result");
    }),
  );
  if (result.status === "violation") return result.trace.length - 1;
  if (result.status === "ok") return undefined;
  throw new Error(`${rule}: ${JSON.stringify(result.errors?.[0])}`);
};

const filter = process.argv[2] ?? "";

try {
  let failures = 0;
  for (const observation of namesIn(/^ {2}observation (\w+)/gm)) {
    if (!observation.includes(filter)) continue;

    // Quint exits with an error when no trace reaches the observation. Any other failure is rethrown.
    const isReached = await run("quint", [
      "run",
      path.join(here, "design.qnt"),
      "--main=coalescing",
      `--observation=${observation}`,
      ...LIMITS,
    ]).then(
      () => true,
      (error) => {
        if (String(error.stderr).includes("Observation not reached"))
          return false;
        throw error;
      },
    );
    if (!isReached) failures += 1;
    console.log(`${observation} ${isReached ? "reached" : "NOT REACHED"}`);
  }

  for (const [
    index,
    [rule, invariant, mode = "coalescing"],
  ] of EXPECTED.entries()) {
    if (!rule.includes(filter)) continue;

    const steps = await findCounterexample(rule, invariant, mode, index);
    if (steps === undefined) failures += 1;
    const verdict =
      steps === undefined ? "NOT VIOLATED" : `violated after ${steps} steps`;
    console.log(`without "${rule}": ${invariant} ${verdict}`);
  }
  if (failures > 0) process.exitCode = 1;
} finally {
  await rm(directory, { recursive: true });
}
