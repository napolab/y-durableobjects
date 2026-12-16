// Simulates the model and writes a small set of its runs to spec/traces.json.
// src/e2e/trace.test.ts replays them against the real Durable Object.
//
//   node spec/export-traces.mjs            writes the file
//   SEED=0x1 node spec/export-traces.mjs   samples other runs
//   node spec/export-traces.mjs --check    fails if the file is out of date
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const OUTPUT = new URL("./traces.json", import.meta.url);
const WORLD = "coalescing::durable_object::world";
const MAX_TRACES = 40;
/** Seeds that are close to each other lead to mostly the same traces. */
const SEED = process.env.SEED ?? "0x5eed";
const STEPS = ["step", "editingStep"];

/** The events that can write, and so can fail. */
const WRITING = new Set([
  ...["connect", "disconnect", "edit"],
  ...["fireTimer", "rpcKnownUpdate", "rpcNewUpdate"],
]);

/** Turns the ITF encoding of integers, sets, maps and options into plain JSON. */
const decode = (value) => {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value;
  if ("#bigint" in value) return Number(value["#bigint"]);
  if ("#set" in value) return value["#set"].map(decode).sort(compare);
  if ("#map" in value) return Object.fromEntries(value["#map"].map(decode));

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decode(entry)]),
  );
};
const compare = (a, b) => (a < b ? -1 : 1);

const simulate = (step) => {
  const directory = mkdtempSync(path.join(tmpdir(), "quint-traces-"));
  try {
    execFileSync(
      "quint",
      [
        ...["run", "spec/design.qnt", "--main=coalescing", "--mbt"],
        ...["--n-traces=700", "--max-samples=700", "--max-steps=40"],
        ...[`--step=${step}`, `--seed=${SEED}`, "--verbosity=0"],
        `--out-itf=${path.join(directory, "{seq}.itf.json")}`,
      ],
      { stdio: "inherit" },
    );

    return readdirSync(directory)
      .sort((a, b) => Number.parseInt(a) - Number.parseInt(b))
      .map((name) =>
        JSON.parse(readFileSync(path.join(directory, name), "utf8")),
      );
  } finally {
    rmSync(directory, { recursive: true });
  }
};

/** Keeps the event of each step and the part of the state that can be observed. */
const simplify = ({ states }) =>
  states.slice(1).map((state, index) => {
    const before = decode(states[index][WORLD]);
    const world = decode(state[WORLD]);
    const event = state["mbt::actionTaken"];
    // quint also records the picks of events that do not use them.
    const picks = Object.entries(decode(state["mbt::nondetPicks"]))
      .filter(([, pick]) => pick.tag === "Some")
      .filter(([name]) => name !== "writeOk" || WRITING.has(event))
      .map(([name, pick]) => [name, pick.value]);
    const { now, clients, memory, disk, bill, step } = world;

    return {
      event,
      ...Object.fromEntries(picks),
      newUpdate: before.nextUpdate,
      wakes: !before.memory.awake && memory.awake,
      now,
      clients,
      memory,
      disk,
      sent: step.sent.map(({ kind, to }) => `${kind} to ${to}`).sort(compare),
      rows: bill.tailRows + bill.compactionRows,
      compactions: bill.compactions,
    };
  });

/** What a trace exercises. The chosen traces cover all that occurs in any of them. */
const featuresOf = (steps) => {
  const features = steps.flatMap((step, index) => {
    const previous = steps[index - 1];
    const name = `${step.event}${step.writeOk === false ? " that fails" : ""}`;
    const online = Object.values(step.clients).filter((c) => c.online).length;

    return [
      name,
      `${previous?.event} before ${step.event}`,
      ...(step.wakes ? [`${name} wakes`] : []),
      ...(step.compactions > (previous?.compactions ?? 0)
        ? [`${name} compacts`]
        : []),
      ...(step.memory.pending.length > 0 ? [`${name} with pending`] : []),
      ...(step.event === "disconnect" ? [`${name} leaves ${online}`] : []),
    ];
  });

  return new Set(features);
};

/** Takes the trace that adds the most until no trace adds anything. */
const select = (traces) => {
  const candidates = traces.map((steps) => ({
    steps,
    features: featuresOf(steps),
  }));
  const missing = new Set(candidates.flatMap((c) => Array.from(c.features)));
  const selected = [];
  const gain = ({ features }) =>
    Array.from(features).filter((feature) => missing.has(feature)).length;

  while (missing.size > 0 && selected.length < MAX_TRACES) {
    const best = candidates.reduce((a, b) => (gain(b) > gain(a) ? b : a));
    for (const feature of best.features) missing.delete(feature);
    selected.push(best.steps);
  }

  return { selected, missing };
};

const { selected, missing } = select(
  STEPS.flatMap((step) => simulate(step).map(simplify)),
);
const json = `[\n${selected
  .map((steps) => `[\n${steps.map((s) => JSON.stringify(s)).join(",\n")}\n]`)
  .join(",\n")}\n]\n`;
const steps = selected.reduce((total, trace) => total + trace.length, 0);

if (process.argv.includes("--check")) {
  if (readFileSync(OUTPUT, "utf8") !== json) {
    console.error("spec/traces.json is out of date. Run: pnpm spec:traces");
    process.exit(1);
  }
  console.log("spec/traces.json is up to date.");
} else {
  writeFileSync(OUTPUT, json);
  console.log(
    `Wrote ${selected.length} traces with ${steps} steps. Not covered: ${missing.size}`,
    Array.from(missing),
  );
}
