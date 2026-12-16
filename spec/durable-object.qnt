// -*- mode: Bluespec; -*-
/**
 * Executable specification of the y-durableobjects Durable Object on SQLite.
 *
 * Source of truth: docs/superpowers/specs/2026-12-15-lowest-cost-sqlite-design.md
 * Section numbers in the comments below refer to that document.
 *
 * What is abstracted away:
 *  - A Yjs document is the set of the ids of the updates merged into it, because
 *    merging is commutative and idempotent. Updates that arrive before the
 *    updates they depend on are therefore not modelled.
 *  - One event (a message, a close, a timer, an RPC) is one atomic step, as in a
 *    Durable Object handler that does not await between storage writes. Messages
 *    in flight are not modelled: a message to a hibernated object wakes it.
 *  - Sizes are counted in updates, not in bytes. Awareness states always fit in the attachment, so the
 *    fallback of section 4.4 for states that are too large is not modelled.
 *  - Time is a counter of ticks, and a due timer fires before time moves on.
 */
module durable_object {
  /// Names of the clients. One client has at most one connection at a time.
  const CLIENTS: Set[str]
  /// Section 4.2: the longest time an update waits before it is written. 0 writes every update at once.
  const FLUSH_INTERVAL: int
  /// Section 4.2, rule 3: more pending updates than this are written at once.
  const PENDING_LIMIT: int
  /// Section 4.3: a tail row with more updates than this is compacted.
  const TAIL_LIMIT: int
  /// Updates held by one snapshot row (section 4.3: a row stays below 2 MB).
  const SNAPSHOT_ROW_SIZE: int
  /// Bounds that keep the state space finite.
  const MAX_UPDATES: int
  const MAX_TIME: int
  /// Crashes and failed writes in one run. A low number also leaves room for long runs without them.
  const MAX_FAULTS: int
  /// Name of the rule that is switched off, or "nothing". See check-sensitivity.mjs.
  const BROKEN: str

  // --- State ---------------------------------------------------------------

  type Client = {
    doc: Set[int],
    online: bool,
    // Other clients whose cursor this client shows.
    cursors: Set[str],
    // Awareness ids owned by the connection. They are kept in the WebSocket attachment together with their
    // states, so they survive hibernation.
    owned: Set[str],
  }

  /// What is lost on hibernation and on a crash.
  type Memory = {
    awake: bool,
    doc: Set[int],
    pending: Set[int],
    // When the flush timer is due, or NONE.
    timer: int,
    // Time of the last write, or NONE if this instance has not written yet.
    lastFlush: int,
    awareness: Set[str],
  }

  type Disk = { snapshot: Set[int], tail: Set[int] }

  /// Billed row writes. Creating the table (2 rows, once) is not counted.
  type Bill = { tailRows: int, compactionRows: int, compactions: int }

  type Message = { kind: str, cause: str, to: str }

  /// What the last step did. Only the properties read it.
  type Step = {
    sent: Set[Message],
    // Clients whose connection ended.
    closed: Set[str],
    // Awareness ids that the server or an online client stopped showing.
    dropped: Set[str],
    // Whether the step tried to write, and the updates it saved.
    wrote: bool,
    saved: Set[int],
    // A write by an edit or the timer less than FLUSH_INTERVAL after the previous one.
    hasty: bool,
    // Whether the object had to be constructed while connections were open, that is after hibernation.
    woke: bool,
    // Updates that were only in memory when the memory was lost.
    lost: Set[int],
  }

  /// Bookkeeping for the properties. No rule depends on it.
  type History = {
    // When the server last received each update.
    arrivedAt: int -> int,
    faults: int,
    // Updates for which updateYDoc() has returned.
    acked: Set[int],
    // Updates that a completed write has covered.
    saved: Set[int],
    // Updates that were lost in a crash, whether or not they came back.
    lost: Set[int],
    // The document when the object last hibernated.
    slept: Set[int],
  }

  type World = {
    now: int,
    nextUpdate: int,
    clients: str -> Client,
    memory: Memory,
    disk: Disk,
    bill: Bill,
    history: History,
    step: Step,
  }

  var world: World

  // --- Helpers -------------------------------------------------------------

  pure val NONE = -1
  pure val RPC = "rpc"

  pure def isBroken(rule: str): bool = BROKEN == rule

  pure val noMemory: Memory = {
    awake: false,
    doc: Set(),
    pending: Set(),
    timer: NONE,
    lastFlush: NONE,
    awareness: Set(),
  }

  pure val quietStep: Step = {
    sent: Set(), closed: Set(), dropped: Set(), wrote: false, saved: Set(), hasty: false, woke: false, lost: Set(),
  }

  pure val emptyWorld: World = {
    now: 0,
    nextUpdate: 1,
    clients: CLIENTS.mapBy(_ => { doc: Set(), online: false, cursors: Set(), owned: Set() }),
    memory: noMemory,
    disk: { snapshot: Set(), tail: Set() },
    bill: { tailRows: 0, compactionRows: 0, compactions: 0 },
    history: {
      arrivedAt: 1.to(MAX_UPDATES).mapBy(_ => 0),
      faults: 0, acked: Set(), saved: Set(), lost: Set(), slept: Set(),
    },
    step: quietStep,
  }

  pure def stored(w: World): Set[int] = w.disk.snapshot.union(w.disk.tail)

  /// Updates that exist on the server in memory only.
  pure def unsaved(w: World): Set[int] = w.memory.doc.exclude(w.stored())

  pure def online(w: World): Set[str] = CLIENTS.filter(c => w.clients.get(c).online)

  pure def cooledDown(w: World): bool =
    w.memory.lastFlush == NONE or w.now - w.memory.lastFlush >= FLUSH_INTERVAL

  pure def rowsFor(doc: Set[int]): int =
    (doc.size() + SNAPSHOT_ROW_SIZE - 1) / SNAPSHOT_ROW_SIZE

  /// Runs before every event. An object that is not in memory is constructed from storage and from the
  /// attachments of the open connections. Section 4.4: it does not ask those connections to sync again.
  pure def wake(w: World): World =
    if (w.memory.awake) { ...w, step: quietStep }
    else {
      pure val clients = if (isBroken("attachment keeps awareness owner"))
          w.clients.keys().mapBy(c => { ...w.clients.get(c), owned: Set() })
        else w.clients
      pure val restored = if (isBroken("waking restores the awareness states")) Set()
        else CLIENTS.map(c => clients.get(c).owned).flatten()
      {
        ...w,
        memory: { ...noMemory, awake: true, doc: w.stored(), awareness: restored },
        step: { ...quietStep, woke: w.online() != Set() },
        clients: clients,
      }
    }

  /// The instance is gone: a crash, a deploy, or section 4.5. Every connection closes with it.
  pure def loseMemory(w: World): World = {
    ...w,
    memory: noMemory,
    history: { ...w.history, faults: w.history.faults + 1 },
    clients: CLIENTS.mapBy(c => { ...w.clients.get(c), online: false, cursors: Set(), owned: Set() }),
    step: { ...w.step, sent: Set(), closed: w.online(), dropped: Set(), lost: w.unsaved() },
  }

  // --- Writing (sections 4.2 and 4.3) --------------------------------------

  pure def needsCompaction(updates: Set[int]): bool =
    updates.size() > TAIL_LIMIT or isBroken("only a full tail is compacted")

  /// Writes the pending updates. `forced` is true for the writes that may not wait.
  pure def write(w: World, forced: bool): World = {
    pure val newTail = w.disk.tail.union(w.memory.pending)
    pure val compacts = newTail.needsCompaction()
    pure val snapshot =
      if (isBroken("compaction keeps the old snapshot")) newTail else w.memory.doc
    pure val oldRows = rowsFor(w.disk.snapshot)
    pure val newRows = rowsFor(snapshot)
    {
      ...w,
      memory: {
        ...w.memory,
        pending: Set(),
        timer: if (isBroken("a write clears the timer")) w.memory.timer else NONE,
        lastFlush: w.now,
      },
      disk: if (compacts) { snapshot: snapshot, tail: Set() }
        else { ...w.disk, tail: newTail },
      bill: if (compacts) {
          // Overwrites the old snapshot rows, deletes the ones left over, and deletes the tail row.
          ...w.bill,
          compactions: w.bill.compactions + 1,
          compactionRows: w.bill.compactionRows
            + (if (newRows > oldRows) newRows else oldRows)
            + (if (w.disk.tail == Set()) 0 else 1),
        } else { ...w.bill, tailRows: w.bill.tailRows + 1 },
      history: { ...w.history, saved: w.history.saved.union(w.memory.pending) },
      step: { ...w.step, wrote: true, saved: w.memory.pending, hasty: not(forced) and not(w.cooledDown()) },
    }
  }

  /// Section 4.5: a failed write leaves storage as it was and gives up the instance.
  pure def failWrite(w: World): World = {
    pure val compacts = w.disk.tail.union(w.memory.pending).needsCompaction()
    pure val left = if (compacts and isBroken("compaction is one transaction"))
        // The tail was already deleted when the new snapshot could not be written.
        { ...w, disk: { ...w.disk, tail: Set() } }
      else w
    pure val failed = if (isBroken("a failed write resets the object"))
        // Goes on serving updates that were never saved.
        { ...left, memory: { ...left.memory, pending: Set(), timer: NONE } }
      else left.loseMemory()
    { ...failed, step: { ...failed.step, wrote: true } }
  }

  pure def writeOrFail(w: World, forced: bool, writeOk: bool): World =
    if (writeOk) w.write(forced) else w.failWrite()

  // --- Receiving updates (sections 4.2 and 4.6) ----------------------------

  /// Merges `updates` from `origin` (a client, or RPC) and passes the new ones on to the other connections.
  pure def merge(w: World, updates: Set[int], origin: str): World = {
    pure val fresh = updates.exclude(w.memory.doc)
    if (fresh == Set()) w
    else {
      pure val receivers = if (isBroken("no echo to the sender")) w.online()
        else w.online().exclude(Set(origin))
      {
        ...w,
        memory: {
          ...w.memory,
          doc: w.memory.doc.union(fresh),
          pending: w.memory.pending.union(fresh),
        },
        clients: CLIENTS.mapBy(c => {
          pure val client = w.clients.get(c)
          if (receivers.contains(c)) { ...client, doc: client.doc.union(fresh) } else client
        }),
        history: {
          ...w.history,
          arrivedAt: w.history.arrivedAt.keys().mapBy(u =>
            if (fresh.contains(u)) w.now else w.history.arrivedAt.get(u)),
        },
        step: {
          ...w.step,
          sent: w.step.sent.union(receivers.map(c => { kind: "update", cause: origin, to: c })),
        },
      }
    }
  }

  /// Section 4.2, rules 1, 2 and 4, and the size limit of rule 3.
  pure def receive(w: World, updates: Set[int], origin: str, writeOk: bool): World = {
    pure val merged = w.merge(updates, origin)
    pure val isFirst = w.memory.pending == Set()
      and (w.cooledDown() or isBroken("edits keep their distance"))
      and not(FLUSH_INTERVAL == 0 and isBroken("an interval of 0 writes at once"))
    pure val isFull = merged.memory.pending.size() > PENDING_LIMIT
    if (merged.memory.pending == w.memory.pending) merged
    else if (isFull and not(isBroken("pending updates are limited"))) merged.writeOrFail(true, writeOk)
    else if (isFirst) merged.writeOrFail(false, writeOk)
    else if (merged.memory.timer != NONE or isBroken("pending updates arm the timer")) merged
    else {
      pure val delay = if (isBroken("the timer is due in time")) FLUSH_INTERVAL + 1 else FLUSH_INTERVAL
      { ...merged, memory: { ...merged.memory, timer: w.memory.lastFlush + delay } }
    }
  }

  // --- Events --------------------------------------------------------------

  /// A client changes its document, online or not.
  pure def edited(w: World, client: str, writeOk: bool): World = {
    pure val update = w.nextUpdate
    pure val self = w.clients.get(client)
    pure val local = {
      ...w,
      nextUpdate: update + 1,
      clients: w.clients.set(client, { ...self, doc: self.doc.union(Set(update)) }),
      step: quietStep,
    }
    if (self.online) local.wake().receive(Set(update), client, writeOk) else local
  }

  /// A client connects and both sides exchange what the other one lacks.
  /// A client that returns after a crash takes this step too.
  pure def connected(w: World, client: str, writeOk: bool): World = {
    pure val awake = w.wake()
    pure val self = awake.clients.get(client)
    pure val offered = if (isBroken("the server asks for missing updates")) Set() else self.doc
    pure val replyTo = if (isBroken("a reply goes to the requester only"))
        awake.online().union(Set(client))
      else Set(client)
    pure val joined = {
      ...awake,
      clients: awake.clients.set(client, {
        doc: self.doc.union(awake.memory.doc),
        online: true,
        cursors: awake.memory.awareness,
        owned: Set(),
      }),
      step: {
        ...awake.step,
        sent: replyTo.map(c => { kind: "reply", cause: client, to: c })
          .union(Set({ kind: "request", cause: client, to: client })),
      },
    }
    joined.receive(offered, client, writeOk)
  }

  /// A connection ends (webSocketClose or webSocketError).
  pure def disconnected(w: World, client: str, writeOk: bool): World = {
    pure val awake = w.wake()
    pure val gone = if (isBroken("a close removes its own awareness only"))
        awake.memory.awareness
      else awake.clients.get(client).owned
    pure val closed = {
      ...awake,
      memory: { ...awake.memory, awareness: awake.memory.awareness.exclude(gone) },
      clients: CLIENTS.mapBy(c => {
        pure val other = awake.clients.get(c)
        if (c == client) { ...other, online: false, cursors: Set(), owned: Set() }
        else { ...other, cursors: other.cursors.exclude(gone) }
      }),
      step: { ...awake.step, closed: Set(client), dropped: gone },
    }
    pure val isLast = closed.online() == Set() and not(isBroken("the last close writes"))
    pure val needsWrite = closed.memory.pending != Set()
      or isBroken("a close without pending updates writes nothing")
    if (isLast and needsWrite) closed.writeOrFail(true, writeOk) else closed
  }

  /// updateYDoc(update) runs to its end. It returns only if the write succeeded.
  pure def rpcUpdated(w: World, update: int, writeOk: bool): World = {
    pure val awake = w.wake()
    pure val merged = awake.merge(Set(update), RPC)
    pure val isKnown = merged.memory.doc == awake.memory.doc
    pure val buffers = isBroken("updateYDoc writes before it returns")
      or (isKnown and isBroken("updateYDoc writes a known pending update"))
    pure val done = if (buffers) awake.receive(Set(update), RPC, writeOk)
      else if (merged.memory.pending == Set()) merged
      else merged.writeOrFail(true, writeOk)
    if (not(writeOk)) done
    else { ...done, history: { ...done.history, acked: done.history.acked.union(Set(update)) } }
  }

  /// A client sets, changes or renews its own cursor. The message goes back to the sender, too: y-websocket takes
  /// a connection for dead when it hears nothing for 30 seconds, not even its own awareness.
  pure def announced(w: World, client: str): World = {
    pure val awake = w.wake()
    {
      ...awake,
      memory: { ...awake.memory, awareness: awake.memory.awareness.union(Set(client)) },
      clients: CLIENTS.mapBy(c => {
        pure val other = awake.clients.get(c)
        if (c == client) { ...other, owned: other.owned.union(Set(client)) }
        else if (other.online) { ...other, cursors: other.cursors.union(Set(client)) }
        else other
      }),
      step: {
        ...awake.step,
        sent: awake.online()
          .exclude(if (isBroken("awareness goes back to its sender")) Set(client) else Set())
          .map(c => { kind: "awareness", cause: client, to: c }),
      },
    }
  }

  /// A client sends back the cursor of someone else. y-websocket does this for every awareness change it
  /// receives. It is enabled only while the object hibernates: otherwise the server knows that cursor already.
  pure def relayed(w: World, client: str, subject: str): World = {
    pure val awake = w.wake()
    pure val hasOwner = CLIENTS.exists(c => awake.clients.get(c).owned.contains(subject))
    pure val takesOver = not(hasOwner) or isBroken("a relayed cursor keeps its owner")
    pure val self = awake.clients.get(client)
    {
      ...awake,
      memory: { ...awake.memory, awareness: awake.memory.awareness.union(Set(subject)) },
      clients: if (takesOver)
          awake.clients.set(client, { ...self, owned: self.owned.union(Set(subject)) })
        else awake.clients,
    }
  }

  /// The platform hibernates an object only if it has no timer (section 4.4).
  pure def canHibernate(w: World): bool =
    w.memory.awake and w.memory.timer == NONE
      and not(isBroken("the awareness interval is cleared"))

  pure def crashed(w: World): World = {
    ...w,
    history: { ...w.history, lost: w.history.lost.union(w.unsaved()) },
    step: quietStep,
  }.loseMemory()

  pure def hibernated(w: World): World = {
    ...w,
    memory: noMemory,
    history: { ...w.history, slept: w.memory.doc },
    step: quietStep,
  }

  // --- Actions -------------------------------------------------------------
  // `writeOk` is whether a storage write, if the event makes one, succeeds.
  // `writeOk == false` is enabled only for events that do write.

  action takeStep(after: World, writeOk: bool): bool = all {
    writeOk or (after.step.wrote and world.history.faults < MAX_FAULTS),
    world' = after,
  }

  action init = world' = emptyWorld

  action edit(client: str, writeOk: bool): bool = all {
    world.nextUpdate <= MAX_UPDATES,
    takeStep(world.edited(client, writeOk), writeOk),
  }

  action connect(client: str, writeOk: bool): bool = all {
    not(world.clients.get(client).online),
    takeStep(world.connected(client, writeOk), writeOk),
  }

  action disconnect(client: str, writeOk: bool): bool = all {
    world.clients.get(client).online,
    takeStep(world.disconnected(client, writeOk), writeOk),
  }

  /// updateYDoc() with an update that nobody has seen.
  action rpcNewUpdate(writeOk: bool): bool = all {
    world.nextUpdate <= MAX_UPDATES,
    takeStep({ ...world, nextUpdate: world.nextUpdate + 1 }.rpcUpdated(world.nextUpdate, writeOk), writeOk),
  }

  /// updateYDoc() with an update that exists already, such as one copied from another room or sent twice.
  action rpcKnownUpdate(update: int, writeOk: bool): bool = all {
    update < world.nextUpdate,
    takeStep(world.rpcUpdated(update, writeOk), writeOk),
  }

  action fireTimer(writeOk: bool): bool = all {
    world.memory.timer != NONE,
    world.now >= world.memory.timer,
    takeStep({ ...world, step: quietStep }.writeOrFail(false, writeOk), writeOk),
  }

  action announce(client: str): bool = all {
    world.clients.get(client).online,
    world' = world.announced(client),
  }

  action relay(client: str, subject: str): bool = all {
    world.clients.get(client).online,
    world.clients.get(client).cursors.contains(subject),
    not(world.memory.awareness.contains(subject)),
    world' = world.relayed(client, subject),
  }

  action hibernate = all {
    world.canHibernate(),
    world' = world.hibernated(),
  }

  action crash = all {
    world.memory.awake,
    world.history.faults < MAX_FAULTS,
    world' = world.crashed(),
  }

  action tick = all {
    world.now < MAX_TIME,
    world.memory.timer == NONE or world.now < world.memory.timer,
    world' = { ...world, now: world.now + 1, step: quietStep },
  }

  action step = any {
    { nondet client = CLIENTS.oneOf()
      nondet writeOk = Bool.oneOf()
      any { connect(client, writeOk), disconnect(client, writeOk), edit(client, writeOk) } },
    { nondet writeOk = Bool.oneOf()
      any { rpcNewUpdate(writeOk), fireTimer(writeOk) } },
    { nondet update = 1.to(MAX_UPDATES).oneOf()
      nondet writeOk = Bool.oneOf()
      rpcKnownUpdate(update, writeOk) },
    { nondet client = CLIENTS.oneOf()
      announce(client) },
    { nondet client = CLIENTS.oneOf()
      nondet subject = CLIENTS.oneOf()
      relay(client, subject) },
    hibernate,
    crash,
    tick,
  }

  // --- Properties (section 5) ----------------------------------------------
  // Each comment starts with the row of the table in section 5, and the sections whose rules it protects.

  /// 休止の安全性 (4.4). Hibernation is safe: the document that went to sleep is the one that wakes up.
  invariant hibernationKeepsTheDocument =
    (not(world.memory.awake) and world.online() != Set())
      implies world.stored() == world.history.slept

  /// 保留の有限性 (4.2, rule 2). Pending updates are finite: something will write them.
  invariant pendingHasTimer =
    world.memory.pending != Set() implies world.memory.timer != NONE

  /// タイマーの節約 (4.2 rule 3, 4.4). No timer without a reason: an object with nothing to write may hibernate, and is not billed.
  invariant idleCanHibernate =
    (world.memory.awake and world.memory.pending == Set()) implies world.canHibernate()

  /// RPC の保証 (4.2, rule 3). updateYDoc() has returned, so the update is saved.
  invariant rpcIsSaved = world.history.acked.subseteq(world.stored())

  /// 切断時の保証 (4.2 rule 3, 4.5). Nobody is connected, so nothing is pending. If the write of the last close
  /// fails, the pending updates are lost, within the bound of unsavedIsRecent.
  invariant lastCloseLeavesNothingPending =
    world.online() == Set() implies world.memory.pending == Set()

  /// 損失の上限 (4.2, 4.5). Bounded loss: whatever a crash could take away arrived within the last FLUSH_INTERVAL.
  invariant unsavedIsRecent = world.unsaved().forall(u =>
    world.now - world.history.arrivedAt.get(u) <= FLUSH_INTERVAL)

  /// 収束 (4.4, 4.5). A connected client and the server have the same document. A client that returns after a
  /// crash therefore brings back everything that it holds.
  invariant connectedIsInSync = {
    val serverDoc = if (world.memory.awake) world.memory.doc else world.stored()
    world.online().forall(c => world.clients.get(c).doc == serverDoc)
  }

  /// awareness (4.6). Only the cursors of closed connections go away...
  invariant onlyClosedCursorsDrop = world.step.dropped.subseteq(world.step.closed)

  /// awareness (4.4, 4.6). ...and they do go away for everyone, also when the object hibernated in between.
  invariant noGhostCursors = world.online().forall(c =>
    world.clients.get(c).cursors.subseteq(world.online()))

  /// カーソルの表示 (4.4). A connected client shows every cursor that another open connection owns, also when it
  /// joined after the object hibernated.
  invariant everyCursorIsShown = world.online().forall(c =>
    world.online().exclude(Set(c)).forall(other =>
      world.clients.get(other).owned.exclude(Set(c)).subseteq(world.clients.get(c).cursors)))

  /// 配信 (4.6). Replies reach the requester only, and no update is sent back to its sender.
  invariant deliveryIsTargeted = world.step.sent.forall(m => and {
    (m.kind == "reply" or m.kind == "request") implies m.to == m.cause,
    m.kind == "update" implies m.to != m.cause,
  })

  /// 生存確認 (4.6). Awareness reaches every open connection, the one that it came from included.
  invariant awarenessReachesEveryone = world.step.sent.filter(m => m.kind == "awareness").forall(m =>
    world.online().forall(c => world.step.sent.contains({ kind: "awareness", cause: m.cause, to: c })))

  /// 圧縮 (4.3). Compaction, and every other write, keeps all that was saved before and adds nothing else.
  invariant savedStaysSaved = world.stored() == world.history.saved

  /// 費用 (4.2). Apart from compaction, at most one row per saved update.
  invariant atMostOneRowPerUpdate = world.bill.tailRows <= world.history.saved.size()

  /// まとめ書き (4.2, rules 1 and 2). While the object stays in memory, edits cause at most one write per FLUSH_INTERVAL, unless the size
  /// limit is hit. The writes of rule 3 for closes and updateYDoc() are not edits.
  invariant editsAreCoalesced = not(world.step.hasty)

  /// 保留の上限 (4.2, rule 3). The updates in memory are limited.
  invariant pendingIsLimited = world.memory.pending.size() <= PENDING_LIMIT

  /// 圧縮の頻度 (4.3). Every compaction is paid for by more than TAIL_LIMIT updates that were not in a snapshot yet.
  invariant compactionIsRare =
    world.bill.compactions * (TAIL_LIMIT + 1) <= world.history.saved.size()

  /// 即時モード (4.2, rule 4). With an interval of 0, every update is written at once.
  invariant zeroIntervalNeverWaits = FLUSH_INTERVAL == 0 implies world.memory.pending == Set()

  // --- States worth reaching -----------------------------------------------
  // The properties would hold trivially if these never happened. With FLUSH_INTERVAL = 0 nothing is ever
  // pending, so the first four cannot happen.

  observation timerIsPending = world.memory.timer != NONE
  observation oneWriteSavesSeveralUpdates = world.step.wrote and world.step.saved.exists(u =>
    world.step.saved.exists(v => world.history.arrivedAt.get(u) != world.history.arrivedAt.get(v)))
  observation crashLosesPending = not(world.step.wrote) and world.step.lost != Set()
  observation lostUpdateIsRestored = world.history.lost.intersect(world.stored()) != Set()
  observation failedWriteLosesUpdate = world.step.wrote and world.step.lost != Set()
  observation hibernatesWithConnections =
    not(world.memory.awake) and world.online() != Set() and world.stored() != Set()
  observation wakesWithConnections = world.step.woke
  observation compacts = world.disk.snapshot != Set()
  observation compactsTwice = world.disk.snapshot.size() > TAIL_LIMIT + PENDING_LIMIT + 1
  observation joinerSeesRestoredCursor = world.step.woke and world.step.sent.exists(m =>
    m.kind == "reply" and world.clients.get(m.to).cursors != Set())
}
