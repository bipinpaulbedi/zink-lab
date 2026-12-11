---
type: concept
title: "Paxos is a building block, not an architecture"
description: "Paxos and Raft give a leader–follower model — but FoundationDB, Snowflake and Cloudflare all use consensus differently. How Paxos, leases, fencing tokens and quorum reads actually combine in production systems."
stage: evolving
created: 2026-12-06
updated: 2026-12-11
topics: [technology]
---

[github notebook](https://github.com/bipinpaulbedi/notebooks/blob/main/consensus-lab.ipynb)

Paxos and Raft give us a very simple model of distributed databases (a leader, some followers and a majority agreeing on every write). FoundationDB breaks that model.

Snowflake stores its critical metadata in FoundationDB, which provides strict serializability across its entire key space. None of the transaction commits actually run Paxos, though. Active Disk Paxos protects cluster coordination and configuration. The actual commits use a different replication path.

The key point is that Paxos and Raft are building blocks rather than architectures. The real engineering problem is figuring out where you need consensus, what state you need to agree on, and how you'll handle failures.

We'll look at this in three different systems: FoundationDB has consensus off the hot path, Snowflake has its own set of ownership rules, and Cloudflare can make progress without a stable leader.

## About the algorithm

Consensus gets a group of servers to agree on a value (even if some of them go down). Single-decree Paxos does this for a single value. Multi-Paxos runs a sequence of these instances (one per log slot) to create a replicated log. Raft does the same thing but is designed to be a lot easier for engineers to understand and implement.

Classic Paxos is founded on a very simple observation: in a group of 2f+1 servers, any two majorities must have at least one server in common. The mere fact of that overlap is not sufficient. It's only when you combine that with the acceptor's promise rule and the proposer's value selection rule that you get the property of preserving previous decisions and ensuring that any future decision doesn't contradict a previous one. Majorities are the classic choice, but not the only one. There are variants (e.g. [Flexible Paxos](https://arxiv.org/abs/1608.06696)) which demonstrate that all you actually need is for the Phase 1 and Phase 2 quorums to overlap.

The acceptor enforces this guarantee with simple logic: it processes a request, updates its state, and returns a reply:

```text
Ballot = (round, proposer_id) // compare round first; proposer_id breaks ties
promised ← (0, 0) // highest ballot promised so far
accepted ← NONE  // (ballot, value) last accepted, if any
function handle(request): // a real node persists its state before replying
    if request is PREPARE(b) and b > promised: // Phase 1
        promised ← b
        return PROMISE(accepted)

    if request is ACCEPT(b, v) and b ≥ promised: // Phase 2
        promised ← b
        accepted ← (b, v)
        return ACK
        
    return NACK(promised)
```

The proposer does this: once it has PROMISE replies from a majority, it reuses the previously accepted value (if any) with the highest accepted ballot. Because majorities overlap, this ensures that if a value has already been decided upon, it will be the value ultimately decided upon.

```text
function choose_value(my_value, promises):
    previous ← the promises whose accepted is not NONE
    if previous is empty:
        return my_value
    return the value in previous with the highest accepted ballot
```
This safety comes at a cost: on its own, every log entry needs two round trips to a majority (Phase 1 and Phase 2). A stable leader is a performance win: it runs Phase 1 once, under one ballot, for all future slots, and then needs only Phase 2 (one round trip) per entry. Without a leader, competing proposers constantly interrupt each other. You also need a timer to detect leader failure.

```text
// The only place time is ever an issue. It decides when to try; it never decides what is right.
if now() − last_heartbeat > election_timeout:
    start_election(ballot = (current_round + 1, my_id))
```
If the timeout is too short, we end up with a cluster of nodes all going off and triggering elections. Suppose it's too long; recovery time after a real failure will be very long. This is a perfect example of the fundamental principle that underpins both core protocols: safety is time-independent; progress is time-dependent. The handle function makes no clock reads and gets no timing information, so its correctness is time-independent. Election timeouts are what let Raft and Multi-Paxos make progress after a leader fails, and progress also requires a quorum of servers that can communicate. The only exception is lease-based reads, where the operation's safety does depend on timing assumptions.

### How Paxos and Raft differ

Paxos and Raft are almost always presented as competing protocols, but they're pretty much the same. In 2020, Heidi Howard and Richard Mortier published [a simplified version of Paxos using Raft terminology](https://arxiv.org/abs/2004.05074) and made a very clear comparison between Raft and a particular variant of Multi-Paxos that maintains a contiguous log. The key difference in that variant is how the leader is elected and how the new leader brings the log up to date.

In Multi-Paxos, any server can become the leader. It may well have nothing at all. It runs Phase 1 to learn which values it must preserve in the slots it plans to lead. The promises it gets in Phase 1 will contain the entries each acceptor has accepted for each slot that a promise reports; the new leader must repropose the value accepted with the highest ballot. The slots that are not constrained by any promise are free for new commands. Entries flow to the leader:

```text
procedure become_leader():
    b ← a ballot higher than any seen
    send PREPARE(b, from_slot = first_unchosen_slot) to all acceptors
    wait for PROMISE from a majority          // each carries accepted (slot, ballot, value)
    for each slot from first_unchosen_slot to the highest slot reported:
        v ← choose_value(NO_OP, promises for this slot)   // NO_OP fills any gap
        send ACCEPT(b, slot, v) to all acceptors
    // Slots above the highest one reported are unconstrained.
```
Raft, on the other hand, ensures that the leader has all committed entries before it is even elected. It does this by restricting voting so that a server will not vote for any candidate whose log is less up-to-date than its own.

To determine which log is up to date, the server compares the terms of the last entry in each log. The one with the highest term in its last entry is the more up-to-date. If the terms are the same, the longer log is more up-to-date.

A candidate must receive votes from a majority of voters to become leader, and committed entries are replicated across a majority of servers. Because a candidate must receive a majority of votes to become leader, every new leader will have all previously committed entries. That's the Raft leader completeness property.

Unlike in Multi-Paxos, the candidate doesn't need to collect or recover the accepted entries from the other servers during the election. All that gets passed around is the voting information and log metadata, so no actual entries get passed around:

```text
function on_request_vote(term, candidate_id, last_log_index, last_log_term):
    if term < current_term:
        return VOTE_DENIED
    if term > current_term:
        current_term ← term
        voted_for ← NONE
        become follower                       // a stale leader or candidate steps down
    up_to_date ← last_log_term > my_last_log_term
                 or (last_log_term = my_last_log_term and last_log_index ≥ my_last_log_index)

    if up_to_date and voted_for ∈ {NONE, candidate_id}:
        voted_for ← candidate_id // persist before replying
        reset election timer
        return VOTE_GRANTED
    return VOTE_DENIED
```
Once elected, the Raft leader uses its own log as the source of truth and overwrites conflicting entries in follower logs. Log entries only go from the leader to the followers:

```text
function on_append_entries(term, prev_index, prev_term, entries, leader_commit):
    if term < current_term:
        return FAIL
    if term > current_term:
        current_term ← term
        voted_for ← NONE
    become follower                          // a candidate in this term steps down too
    reset election timer                     // this message doubles as the heartbeat
    if my log has no entry at prev_index with term prev_term:
        return FAIL                          // the leader retries further back

    delete conflicting entries; append the new ones
    last_verified ← prev_index + len(entries)   // defined even for an empty heartbeat
    if leader_commit > commit_index:
        commit_index ← max(commit_index, min(leader_commit, last_verified))   // never move backwards
    return SUCCESS
```
On the leader side, there are two rules for when an entry is committed. A voting leader counts as part of the majority with its own durable copy, so in a 5-server cluster it needs 2 follower acks. It can commit an entry directly by counting replicas provided that the entry is from its own current term. An entry from an earlier term is committed indirectly once some entry from its current term (i.e. the one that comes after it in the log) has committed.

### Similar concepts, different terminology

Much of the confusion between Paxos and Raft comes down to different terminology. A Paxos ballot is to a Raft term as a Paxos slot is to a Raft log index. Paxos has proposers, acceptors and learners, whereas Raft has leaders, followers and candidates. Paxos Phase 1 (prepare and promise) is serve related roles as Raft's vote requests, and Phase 2 (accept) is essentially the same as Raft's append-entries messages. A value that is chosen in Paxos is committed in Raft. Paxos leaves heartbeats to the developer, whereas Raft uses empty append-entries messages as heartbeats.

One key difference is between a Paxos ballot and a Raft term. In Raft, the candidate increments the term and must win an election to become the leader for that term. You can end up leaderless for a term because of a split vote. In Paxos, you have a single proposer from the outset for each ballot, which is why the ballot we're looking at here has a proposer ID.

### Handling reads in Paxos and Raft

Serialisability and linearizability are two different consistency models. Serialisability means that the concurrent transactions appear to have executed serially (one after the other). Linearizability means that a read will see all writes completed before the read even begins.

FoundationDB provides the guarantees and, as such, has strict serialisability—Paxos and Raft only guarantee agreement on the replicated log. If you want linearisable reads, you have to do further work in the system design.

Both protocols face the same issue: a leader can be replaced without followers knowing, which means local reads can be unsafe. There are three main ways of dealing with this. The first is to treat reads as writes and send them through the replicated log (this requires a full consensus round). The second is to check that the leader is still the leader before serving any reads. Etcd (a Raft implementation) uses ReadIndex to do this, and Multi-Paxos can do the same via heartbeats.

ReadIndex has three requirements. The leader must first have committed an entry from its current term (which is why a new Raft leader will append a no-op); until it does, its commit_index may not yet cover entries committed by previous leaders. It then needs to confirm its leadership with fresh acks from a majority (those sent after the read has arrived). It also has to wait until its state machine has applied everything up to the read index.

```text
function linearizable_read(key):
    wait until an entry from current_term is committed  // e.g. the leader's no-op
    read_index ← commit_index
    send a heartbeat to every follower
    while waiting for a majority, including itself, to acknowledge this heartbeat round:
        if any reply carries a higher term:
            step down; return RETRY       // at once, without waiting for the quorum
    wait until last_applied ≥ read_index
    return state_machine.get(key)
```

The third is a time-based lease that lets the leader serve reads locally until the lease expires. In Paxos systems (e.g. Google's Chubby), these are known as master leases and in Raft systems as lease reads. This is the fastest option, though, unlike the other two, its safety depends on timing assumptions (e.g., bounded clock drift).

### Timers, messages and log structure

Raft builds the timers directly into the algorithm. The leader sends out regular heartbeats, and each follower waits for a randomised election timeout before becoming a candidate. Randomised timeouts make split votes less likely, because one server usually times out and starts its election before the others. Paxos itself doesn't specify the use of timers - that's down to the implementation. In a multi-Paxos scenario, you'd use the timers to trigger Phase 1 - without the randomness, you'd have competing proposers constantly interrupting each other.

In normal operation, both algorithms have the same communication cost. With a stable leader, each new entry requires one round trip (the leader sends a message to each of the followers and waits for a majority to ack, counting itself). Commit notifications can be piggybacked on the subsequent messages so there's no extra communication cost - though some Paxos implementations send a separate commit notification.

When the cluster is idle, Raft's leader still sends heartbeats. Paxos leaves that to the implementation.

The key difference is during a leader change. The new Paxos leader gathers all entries already accepted via promise messages, then runs another round of accepts for the slots whose chosen status is unresolved. The new Raft leader does the vote exchange (there's no exchange of log entries during the election) and then catches up the followers that are behind.

Raft and Paxos maintain their logs very differently. Raft commits entries in order with no gaps. If two logs have the same entry at the same index and term, then all the entries before that point must be identical. That's why on_append_entries only needs to do one consistency check to see if there's a divergence.

In Lamport's Multi-Paxos, each log slot is decided independently, so you can actually choose to decide on a later slot before you've decided on an earlier one. That gives you a great deal of flexibility in terms of pipelining, though it can lead to temporary gaps (which a new leader can fill in with no-ops as per become_leader). The variants that maintain a contiguous log (Howard and Mortier's comparison with Raft being the obvious example) don't suffer from those gaps.

Log recovery differs between the two systems. The Paxos leader pulls the entries that have been accepted from the other servers. The Raft leader, on the other hand, pushes its own log to the followers, finds the last entry they both have, and then replaces any entries that come after that and conflict.

Both Raft and Paxos are crash-only protocols. They assume a server is either working correctly or has crashed. A Byzantine fault is when a server is running but sending incorrect information. To handle Byzantine faults, you need a protocol such as PBFT, which requires 3f+1 servers (rather than 2f+1) to tolerate f faults, with a quorum of 2f+1.

## How FoundationDB uses Paxos

The FoundationDB paper at SIGMOD 2021 describes an unbundled architecture where the control plane and data plane are completely separate. They're each separate sets of processes that can fail and recover independently.

FoundationDB uses Paxos exclusively in the control plane (for coordination and configuration). A small number of servers (the Coordinators) use Active Disk Paxos to maintain the key configuration (i.e. which servers are the current transaction log servers) and to elect a single ClusterController. The ClusterController then monitors the cluster and brings in the Sequencer, who in turn brings in the proxies, resolvers and log servers that make up the transaction system. It is in the data plane. A commit passes through it like this:

```text
// Illustrative outcomes: COMMITTED (version), CONFLICT or EPOCH_ENDED
// The real client API can also report commit_unknown_result (see below).
function commit(tx):
     // 1. Ordering: a single ever-increasing version for the whole cluster.
    //    (The proxy gets one commit version per batch of transactions.)
    (prev_version, version) ← sequencer.next_commit_version()
    // 2. Isolation: did anything this transaction read change after its read version?
    if resolvers.has_conflict(tx.read_version, tx.read_ranges, tx.write_ranges, version):
        return CONFLICT                     // the client's run_transaction loop retries
    // 3. Durability: every assigned log replica must confirm durable persistence
    entry ← (epoch, prev_version, version, tx.mutations)
    if append_to_all(log_replicas_for(entry), entry):
        return COMMITTED(version)
    return EPOCH_ENDED                      // a log replica failed: recovery takes over
     // 4. Storage servers then pull the mutations from the logs and serve reads. Not on this path.
```
The third step is the heart of the matter, and it reads most clearly beside its Raft counterpart:

```text
// Raft and Multi-Paxos: 2f+1 replicas; wait for any f+1 (the leader counts itself).

function append_to_quorum(replicas, entry):
    send entry to every replica in parallel
    wait until f+1 have acknowledged, or too many have failed for that to happen
    return (f+1 acknowledged)
// FoundationDB: each record has f+1 designated log replicas; wait for all of them.
// A failure is not routed around.

function append_to_all(logs, entry):
    send entry to every log in parallel
    wait for every log to answer
    return (every log acknowledged)
```
Durability is the same in both: a committed record sits on f+1 copies. The difference is write availability. To keep committing with one replica down, Raft needs three voters; FoundationDB keeps each record on two log replicas but pauses to reconfigure when one fails. To tolerate two failures, Raft needs 5 voters; FoundationDB keeps 3 copies. Even Raft pauses writes when its leader fails, until an election completes. The coordinators still need a majority, but they only store a few kilobytes of configuration rather than the full write stream. That reduces the hardware cost and write amplification on every commit.

What happens when a process in the transaction system (e.g. a log server) fails? append_to_all returns false, commit returns EPOCH_ENDED, and FoundationDB just stops processing writes. The ClusterController recruits a new Sequencer. The Sequencer locks the old logs, establishes a safe recovery point, recruits the new proxies, resolvers and logs, and only then publishes the new configuration, as a new epoch, through the Coordinators. A storage server failure is a completely different case. There's no recovery in the case of a storage server failure, and the data distribution moves the data off that server to the others.

```text
procedure recover():                                    // runs on the new Sequencer
    old ← coordinators.read_config()                    // Paxos-backed read
    new_epoch ← old.epoch + 1
    // Lock the reachable old logs so that no proxy from the old epoch can commit.
    survivors ← lock_reachable_logs(old.logs, new_epoch)
    // Each acknowledged commit reached all f+1 replicas assigned to its records, so with
    // at most f failures, every record survives somewhere. A single survivor holds only
    // the records assigned to it: rebuilding the full log could take several survivors.
    recovery_version ← choose_recovery_version(survivors)  // exact rule: see the paper
    next ← recruit_transaction_system(new_epoch, recovery_version)
    // The write that actually matters is the one that swaps the config, guarded on the epoch.
    // (Real FoundationDB also tracks recovery progress via the Coordinators.)
    coordinators.compare_and_set(
        expected_epoch = old.epoch,
        new_config     = old with { epoch = new_epoch, logs = next.logs })
```
The paper reports a median reconfiguration time of 3.08 seconds. The benefit is that normal writes are cheaper and crashes, upgrades and config changes all go through the same recovery process. The recovery code therefore runs continuously as part of normal operation. The downside is that writes do go blank for a moment when a transaction system process fails.

From the client's point of view, a transaction conflict and a recovery failure are both handled the same way: back off and retry. The run_transaction loop is what deals with both of those, so the transaction body itself must be idempotent. Internally, commit treats the two as different outcomes. There's one other outcome that we have to be careful about: commit_unknown_result, which means the commit may have already succeeded. An automatic retry in that case could then reapply the transaction's effects twice. A transaction which is not naturally idempotent will therefore have to check that it hasn't already written the data before reapplying.

FoundationDB addresses geographical distance by ensuring each commit is durable in the primary datacentre and a satellite datacentre in the same region. The writes don't have to wait for the replication to go all the way around the world. The remote secondary region catches up asynchronously. If the primary datacentre goes away, then a surviving, up-to-date satellite can provide the missing log, and we can recover with no data loss at all. The guarantee is a little more limited than that may appear. If the primary datacentre and all its satellites are lost at the same time, the asynchronous secondary region may be behind, and a forced failover to it can lose recent commits that never reached it. Within those constraints, it keeps write latency extremely low without compromising durability.

FoundationDB relies on deterministic simulation testing to validate this design. You can simulate the entire cluster (the network, the disks, and the clocks) in a single process, inject the faults, and get the same failure. Paxos provides a solid foundation, and the simulation tests the correctness of everything built on top of it.

![](./fondation-db.webp)

Paxos runs entirely in the control plane, and commits don't wait for a vote. A commit is considered durable once all of the f+1 log replicas that have been assigned to its records have it. A transaction system failure triggers a reconfiguration, and a storage server failure is handled via data redistribution.

## How Snowflake manages its metadata

For standard analytical tables, the customer data is stored in cloud object storage as immutable files (micro-partitions). Object storage is fantastically cheap and fantastically reliable, but it doesn't know which file is which in terms of a table or who has the lock on it. That metadata has to be correct, so Snowflake has used FoundationDB to manage it since 2014 (hybrid tables are the exception, since FoundationDB underpins their storage too).

Metadata is a very small proportion of the total data volume, yet it underpins pretty much every major Snowflake feature. It's the metadata that contains the query history and execution statistics; it's the metadata that contains the micro-partitioning information for each table version; it's the metadata that enables Time Travel (historical metadata is stored). Locking is handled by FoundationDB, which notifies any entries waiting on a key when that key changes. Data Sharing within a region is also metadata-driven: metadata references let a consumer access shared data without a copy. Sharing across regions or clouds replicates the data into the target region first.

```text
// Illustrative only: Snowflake doesn't publish its key layout or transaction payload.
// Key ("tbl", table_id, "ver", version) → the micro-partition files in that version.
// Versions are immutable and are never overwritten. Previous versions remain until retention expires.
// An insert (i.e. one that creates new files) is one small transaction.

function commit_new_version(table, added_files, removed_files):
    in transaction tx:
        latest ← tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", ∞))
        current ← latest.value if latest exists, else { version: 0, files: [] }
        next ← { version: current.version + 1,
                 files:   (current.files minus removed_files) plus added_files }
        // Two concurrent writers both read the same latest key, so the resolver
        // rejects one of them. No table-level lock is required for correctness.
        tx.set(("tbl", table, "ver", next.version), next)
        return next.version
// Time Travel: "the newest version at or before v" is a single reverse range read.
function as_of(table, v):
    in transaction tx:
        return tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", v + 1))
```
Snowflake tracks which micro-partitions belong to each table version. The table rows live in micro-partition files in object storage, which are written first and never altered.

For the tables, Snowflake doesn't need consensus across petabytes of data. It uses FoundationDB transactions to maintain the relatively small amount of metadata that describes the data. The data itself, once it's written, doesn't change, so it only needs to be stored reliably. Snowflake's [2026 engineering post](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/) names FoundationDB as its metadata store, but also points out that strict consistency on its own doesn't solve the problem.

### Execution Anchors: locking without relying on clocks

A strongly consistent store ensures atomic transactions that are executed in a consistent order. The correct process for writing is still the application's responsibility. In May 2026, Snowflake explained [how they solved this](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/).

In Snowflake, a Global Services instance would handle each query. Over time, with retries, crash recovery and async flushing, multiple paths could end up updating the same query metadata. Snowflake relied on convention, timeouts, and lifecycle to ensure only one instance wrote the metadata for a given query. In that older architecture, if those safeguards failed, two instances could finalise the same query, resulting in inconsistent or duplicated metadata.

A common solution is a distributed lock with a time-based lease. But this approach has a flaw:

```text
lease ← lock_service.acquire("query/42", ttl = 10 seconds)
result ← finalize_query(42)        // a 15-second GC pause occurs here...
metadata.write(42, result)        // ...the lease has expired and another owner exists; the write proceeds anyway
```
The process can continue after its lease expires and write even if it no longer owns the lock. As Martin Kleppmann details in his essay on distributed locking ([link](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)), the solution is fencing: the storage layer itself has to be configured to reject the writes from the superseded owner.

Snowflake handles this via an execution anchor, which is effectively a small record in FoundationDB that tells you who the current owner of a query is. In the published Snowflake design, the fast path is an in-memory ownership guard such that an instance will only write the metadata for a query whilst it is the owner of that query. A voluntary transfer first drains the pending writes for the query (each gets a bounded timeout to commit or abort), then atomically moves the anchor and revokes the old instance's in-memory authority at the same time. Crash recovery uses a durable death record for the failed instance and a conditional claim on the anchor, which succeeds only if that record exists and the anchor still names the dead instance. Every transaction also carries a heartbeat check, so an instance that has started missing heartbeats is blocked before it can commit.

A stricter variant, reads the anchor inside each write transaction. Then, if the anchor moves before the transaction commits, the write is rejected.

```text
held ← empty set              // in memory, for example: the queries this instance currently owns
// Every metadata write for a query goes through here.
// Outcomes: OK, NOT_OWNER or UNHEALTHY.
function write_for_query(q, body):
    if q not in held:
        return NOT_OWNER  // in-memory guard: nearly free (Snowflake's fast path)
    in transaction tx:
        if this instance is unhealthy:
            return UNHEALTHY  // a sick instance blocks itself
        // Stricter variant (not Snowflake's): reading the anchor puts it in the read-conflict
        // set so if anyone moves it before the commit, the resolver will abort this transaction.
        if tx.get(("anchor", q)) ≠ self:
            return NOT_OWNER
        body(tx)
        return OK

// Voluntary transfer (e.g. a retry moves the query to another instance).
function hand_off(q, next_owner):
    flush_or_abort_pending_writes(q)
    in transaction tx:
        if tx.get(("anchor", q)) ≠ self:
            return false
        tx.set(("anchor", q), next_owner)
    remove q from held // after the commit; late writes now fail
    return true

// Involuntary transfer: claiming a crashed owner's query. No timers.
function try_claim_after_crash(q, dead_instance):
    in transaction tx:
        death_recorded ← tx.get(("dead", dead_instance)) // written by the control plane
        owner ← tx.get(("anchor", q))
        if not death_recorded or owner ≠ dead_instance:
            return false   // the conditional write fails
        tx.set(("anchor", q), self)
    add q to held  // side effects only after the commit
    return true
```
Three points to note. First, held is updated only after commit, as the transaction body may be executed more than once. Secondly, hand_off leaves a small window between the commit and the removal of q from held, and a write could potentially slip through the in-memory guard during that window. Snowflake closes it by draining (completing or aborting) pending writes first and revoking the in-memory entry atomically with the anchor transfer; the stricter variant closes it by reading the anchor within the transaction. Thirdly, write_for_query returns explicit results so the caller can immediately see if they have lost ownership.

The anchor controls who can write. Heartbeats only help an unhealthy instance stop itself: the check embedded in each transaction blocks it before it commits. Ownership itself rests on FoundationDB's serialisable transactions and the explicit death record, not on clocks. As with the acceptor's handle, timing can help progress but is never the basis of correctness.

Consensus is all about a single shared record. The system on top has to decide who's allowed to write to that record and who's actually failed as an owner.

## Cloudflare and QuePaxa: dealing with slow leaders

FoundationDB and Snowflake both run in the cloud in regions that are effectively fast and where outages are fairly easy to deal with. Cloudflare's situation is quite different. In 2026, they announced Meerkat (an experimental consensus service that maintains a replicated log across continents). In November, they published their reasoning for choosing [QuePaxa over Raft, Multi-Paxos and Viewstamped Replication](https://blog.cloudflare.com/choosing-quepaxa/).

Cloudflare points to the same election-timeout problem we saw with Paxos and Raft. It's very hard to tell globally whether a leader is slow or dead. No election timeout is going to work in all cases. With a leader-based protocol, you end up hanging through the election process trying to find a new leader, and the competing candidates can, in fact, block the election even after the first failure has gone away. They cite a partial network switch failure in 2020 where the switch itself was back up in minutes; the incident lasted six hours and 33 minutes, during which the dashboard was at times up to 80 times slower than usual. The etcd cluster was read-only until the switch recovered, about six minutes after it failed; a database replica rebuild caused the long tail.

This is the third cost: the system was safe but made very little headway.

QuePaxa (introduced at SOSP 2023 by Tennage, Băsescu and co.) makes progress without a leader and without failure detection. Each round has four phases.

Proposers pick the highest priority value that they've seen and pass that on to the other replicas. If the protocol's decision checks pass across a majority, that value is decided. If not, then the best value gets carried forward to the next round.

The two key differences between QuePaxa and Raft are shown below in very simple pseudocode rather than a full implementation.

The first idea was hedging. In the original QuePaxa design, each client would broadcast its request to all replicas, and the replicas would then stagger their proposals. Rather than trying to work out whether the leader has failed, the other replicas wait a short time before stepping in.

```text
// Original QuePaxa: runs on every replica when a client request arrives;
// Clients broadcast to all replicas.
procedure on_client_request(cmd):
    if this replica is not the designated leader:
        sleep(hedge_delay)  // give the leader's fast path a head start
    if cmd is already decided:
        return   // usually the leader got there first
    propose(cmd)  // otherwise step in. No one was declared dead;
    // the waiting stopped.
```
Meerkat moves the delay to the client - rather than the replicas just sitting around waiting after the broadcast, it's the client that gets delayed when it issues the request to the other replicas.

In Raft, a timeout triggers a leader election, which can fail and take the whole thing down with it. In QuePaxa, a timeout results in another proposal. If the leader was just slow, the hedge delay is a tuning knob: lowering it reacts faster to leader trouble, but costs extra bandwidth and can slow decisions because more proposers compete.

The second is convergence. In classic Paxos, competing proposers can block each other forever. QuePaxa avoids that by giving each proposal a random priority and having proposers adopt the highest-priority proposal they've seen.
```text
// Adopt rather than compete. Go with the one that's highest priority.
function adopt(mine, seen):
    return the proposal in {mine} ∪ seen with the highest priority

// Each proposer, each round. A sketch only: the real protocol spreads and checks
// these proposals across recorders in separate phases, and it omits the checks
// that determine when a value may be committed.
function run_round(round, my_value):
    mine ← { value: my_value, priority: a random number }
    seen ← collect_from_majority(round, mine)
    return adopt(mine, seen)
    // Everyone drifts toward the same highest-priority value,
     // so rounds converge rather than livelock.
```
This is just the convergence bit. Safety is still based on overlapping majorities and the protocol's decision rules, which together ensure that two different values cannot be decided.

Cloudflare's results show that when the leader's proposal reaches a majority first in the first round, a decision takes one round trip. Otherwise the slower path takes three round trips, and possibly more rounds. When Cloudflare experienced a leader failure, the decision rate dropped to about 65% of normal, and slow-path throughput could fall to a third or less. Even so, the system kept working. QuePaxa is still less tested than Raft or Paxos, and Cloudflare is formally verifying their implementation.

FoundationDB and QuePaxa handle failures in different ways. FoundationDB is designed for low latency and writes to all log replicas for a record. When a failure happens, it pauses briefly to recover, assuming failures are rare and recovery is fast. QuePaxa works across continents with varying latencies. Normally, the leader makes decisions in one round trip. If the leader is slow or fails, the system continues without it, though performance drops. QuePaxa is designed to keep making progress when leaders are slow or unavailable and values making progress over finishing in a single round trip.

## Key lessons

These examples give us six practical lessons for anyone designing distributed systems who has studied Paxos and Raft.

Firstly, protect just the critical state that governs the rest of the system. FoundationDB uses Paxos for configuration rather than for data. Snowflake enforces strict consistency on its metadata rather than on the petabytes of data.

Second, quorum-based writes are a design choice, not a requirement. FoundationDB writes each record to all of its f+1 assigned log replicas and handles failures via reconfiguration. That's a textbook example of the trade-off between replication cost and the availability you get in the face of failure.

Thirdly, use timers only for progress. Never use them for safety. Paxos, FoundationDB's recovery, Snowflake's death records and QuePaxa all work on that basis. If a design is time-based (lease reads, lease-based locks, etc.), then the time assumptions become part of the safety argument and the locks must also provide fencing at the point of write.

Fourthly, consider the network when you're looking at a consensus protocol. Raft is excellent in a data centre scenario. When you're spanning across the world, however, a slow leader can be a massive bottleneck, and in that case leaderless protocols like QuePaxa are much more attractive.

Fifthly, correct consensus does not necessarily lead to a correct system. Snowflake still requires explicit ownership rules on top of FoundationDB, whereas FoundationDB is reliant on simulation to test the system as a whole.

Finally, pick the data store based on your workload. Strictly consistent behaviour is ideal for a high volume of small transactions but can get quite expensive for large transactions.

Paxos and Raft help machines agree safely even when some fail. The key to building reliable distributed systems is knowing what needs consensus and using it only where necessary.

