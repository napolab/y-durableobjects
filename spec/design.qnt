// -*- mode: Bluespec; -*-
/**
 * The design with every rule in place, in its two modes.
 *
 * The runs are concrete scenarios. They include the row counts that section 6 of the design asks of the
 * implementation.
 */

/// The default: updates wait for up to two ticks.
module coalescing {
  import durable_object(
    CLIENTS = Set("alice", "bob", "carol"),
    FLUSH_INTERVAL = 2, PENDING_LIMIT = 3, TAIL_LIMIT = 3, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 10, MAX_TIME = 20, MAX_FAULTS = 2, BROKEN = "nothing"
  ).* from "./durable-object"

  val rows = world.bill.tailRows + world.bill.compactionRows

  /// Clients that type, come and go, without the calls to updateYDoc() that make up half of `step`.
  /// export-traces.mjs samples this one too, because a timer that fires is rare otherwise.
  action editingStep = any {
    { nondet client = Set("alice", "bob", "carol").oneOf()
      nondet writeOk = Set(true, false).oneOf()
      any { connect(client, writeOk), edit(client, writeOk), disconnect(client, writeOk) } },
    { nondet client = Set("alice", "bob", "carol").oneOf()
      nondet writeOk = Set(true, false).oneOf()
      any { edit(client, writeOk), announce(client) } },
    { nondet writeOk = Set(true, false).oneOf()
      fireTimer(writeOk) },
    hibernate,
    tick,
  }

  run idleRoomWritesNothingTest =
    init.then(connect("alice", true)).then(announce("alice")).then(tick)
      .then(disconnect("alice", true))
      .expect(rows == 0)

  run singleEditWritesOneRowTest =
    init.then(connect("alice", true)).then(edit("alice", true))
      .expect(rows == 1 and world.stored() == Set(1) and world.canHibernate())

  run burstWritesTwoRowsTest =
    init.then(connect("alice", true))
      .then(edit("alice", true)).then(edit("alice", true)).then(tick).then(edit("alice", true))
      .expect(rows == 1 and world.memory.pending == Set(2, 3) and not(world.canHibernate()))
      .then(tick).then(fireTimer(true))
      .expect(rows == 2 and world.stored() == Set(1, 2, 3) and world.canHibernate())

  run lastCloseWithoutPendingWritesNothingTest =
    init.then(connect("alice", true)).then(edit("alice", true)).then(disconnect("alice", true))
      .expect(rows == 1)

  run lastCloseWritesPendingTest =
    init.then(connect("alice", true)).then(connect("bob", true))
      .then(edit("alice", true)).then(edit("alice", true))
      .then(disconnect("alice", true))
      .expect(world.memory.pending == Set(2))
      .then(disconnect("bob", true))
      .expect(world.stored() == Set(1, 2) and rows == 2)

  /// The update that the crash took away comes back with the client that made it.
  run reconnectRestoresLostUpdateTest =
    init.then(connect("alice", true)).then(edit("alice", true)).then(edit("alice", true))
      .then(crash)
      .expect(world.stored() == Set(1) and world.history.lost == Set(2))
      .then(connect("alice", true))
      .expect(world.stored() == Set(1, 2))

  run failedWriteClosesEveryoneTest =
    init.then(connect("alice", true)).then(connect("bob", true)).then(edit("alice", false))
      .expect(world.online() == Set() and world.stored() == Set())
      .then(connect("bob", true))
      .expect(world.stored() == Set(1))

  /// updateYDoc() saves an update that a client had sent before, and that was still waiting.
  run rpcSavesKnownPendingUpdateTest =
    init.then(connect("alice", true)).then(edit("alice", true)).then(edit("alice", true))
      .expect(world.memory.pending == Set(2))
      .then(rpcKnownUpdate(2, true))
      .expect(world.stored() == Set(1, 2) and world.memory.timer == -1)
      .then(rpcKnownUpdate(2, true))
      .expect(rows == 2)

  /// Waking up sends no sync request, and the cursor of a closed connection still goes away for the others.
  run closeAfterHibernationRemovesCursorTest =
    init.then(connect("alice", true)).then(connect("bob", true))
      .then(announce("alice")).then(announce("bob"))
      .then(hibernate)
      .expect(world.online() == Set("alice", "bob"))
      .then(disconnect("alice", true))
      .expect(world.step.sent == Set() and world.clients.get("bob").cursors == Set()
        and world.clients.get("alice").online == false)

  /// The owner stays silent, and the cursor is there at once.
  run joinerAfterHibernationSeesCursorsTest =
    init.then(connect("alice", true)).then(announce("alice")).then(hibernate)
      .then(connect("bob", true))
      .expect(world.clients.get("bob").cursors == Set("alice"))

  run compactionKeepsTheDocumentTest =
    init.then(connect("alice", true))
      .then(edit("alice", true)).then(edit("alice", true)).then(edit("alice", true)).then(edit("alice", true))
      .then(tick).then(tick).then(fireTimer(true))
      .expect(world.disk == { snapshot: Set(1, 2, 3, 4), tail: Set() })
      // One tail row for the first edit, then two snapshot rows and the deleted tail row.
      .expect(world.bill == { tailRows: 1, compactionRows: 3, compactions: 1 })
}

/// `flushInterval: 0`: every update is written at once.
module immediate {
  import durable_object(
    CLIENTS = Set("alice", "bob", "carol"),
    FLUSH_INTERVAL = 0, PENDING_LIMIT = 3, TAIL_LIMIT = 3, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 10, MAX_TIME = 20, MAX_FAULTS = 2, BROKEN = "nothing"
  ).* from "./durable-object"

  run everyEditIsWrittenAtOnceTest =
    init.then(connect("alice", true)).then(edit("alice", true)).then(edit("alice", true))
      .expect(world.bill == { tailRows: 2, compactionRows: 0, compactions: 0 } and world.stored() == Set(1, 2))
      .expect(world.canHibernate())
}

// The modules below are small enough for a model checker to visit every reachable state.

module small {
  import durable_object(
    CLIENTS = Set("alice", "bob"),
    FLUSH_INTERVAL = 1, PENDING_LIMIT = 1, TAIL_LIMIT = 1, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 3, MAX_TIME = 2, MAX_FAULTS = 1, BROKEN = "nothing"
  ).* from "./durable-object"
}

module small_immediate {
  import durable_object(
    CLIENTS = Set("alice", "bob"),
    FLUSH_INTERVAL = 0, PENDING_LIMIT = 1, TAIL_LIMIT = 1, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 3, MAX_TIME = 1, MAX_FAULTS = 1, BROKEN = "nothing"
  ).* from "./durable-object"
}

/// One client, but enough updates to compact twice.
module small_compaction {
  import durable_object(
    CLIENTS = Set("alice"),
    FLUSH_INTERVAL = 1, PENDING_LIMIT = 1, TAIL_LIMIT = 1, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 5, MAX_TIME = 2, MAX_FAULTS = 1, BROKEN = "nothing"
  ).* from "./durable-object"
}

/// Three clients, so that one can relay the cursor of another to a third.
module small_crowd {
  import durable_object(
    CLIENTS = Set("alice", "bob", "carol"),
    FLUSH_INTERVAL = 1, PENDING_LIMIT = 1, TAIL_LIMIT = 1, SNAPSHOT_ROW_SIZE = 2,
    MAX_UPDATES = 2, MAX_TIME = 2, MAX_FAULTS = 1, BROKEN = "nothing"
  ).* from "./durable-object"
}
