---
type: concept
title: "Paxos is a building block, not an architecture"
description: "Design principles, trade-offs and practical applications in the construction of reliable and resilient distributed systems."
stage: evolving
created: 2026-12-11
updated: 2026-12-11
topics: [technology]
---

[github notebook](https://github.com/bipinpaulbedi/notebooks/blob/main/consensus-lab.ipynb)

Paxos and Raft give us a very simple model of distributed databases (a leader, some followers and a majority agreeing on every write). FoundationDB breaks that model.

Snowflake uses FoundationDB to manage its critical metadata and provides strict serializability across the entire key space. None of the transaction commits actually run Paxos, though. Active Disk Paxos protects cluster coordination and configuration. The actual commits use a different replication path.

The key point is that Paxos and Raft are building blocks rather than architectures. The actual engineering problem is working out where you need consensus, what state you need to agree on and how you're going to deal with failures.

We'll look at this in three different systems: FoundationDB has consensus off the hot path, Snowflake has its own set of ownership rules, and Cloudflare have simply given up on the stable leader entirely.

## About the algorithm

Consensus deals with getting a group of servers to agree on a value (even if some of them go down). Single-decree Paxos does this for a single value. Multi-Paxos runs a sequence of these instances (one per log slot) to create a replicated log. Raft does the same thing but is designed to be a lot easier for engineers to understand and implement.

Classic Paxos is founded on a very simple observation: in a group of 2f+1 servers, any two majorities must have at least one server in common. The mere fact of that overlap is not sufficient. It's only when you combine that with the acceptor's promise rule and the proposer's value selection rule (as described below) that you get the property of preserving previous decisions and ensuring that any future decision doesn't contradict a previous one. Majorities are the classic choice, but not the only one. There are variants (e.g. Flexible Paxos [Flexible Paxos](https://arxiv.org/abs/1608.06696)) which demonstrate that all you actually need is for the Phase 1 and Phase 2 quorums to overlap.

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

The proposer simply does this: if it has received a majority of PREPARE messages it will simply re-use the value that was previously accepted (if any) with the highest ballot number. As majorities will overlap this ensures that if a value has already been decided upon it will be the value that is ultimately decided upon.

```text
function choose_value(my_value, promises):
    previous ← the promises that are NONE
    if previous is empty:
        return my_value
    return the value in previous with the highest ballot
```
This safety comes at a cost in that every log entry requires a round trip to achieve a majority. A stable leader is a performance win as you can just do the phase 1 for the equivalent entries. Without a leader you have competing proposers constantly interrupting each other. You also need a timer to detect leader failure.

```text
// The only place time is ever an issue. It decides when to try; it never decides what is right.
if now() − last_heartbeat > election_timeout:
    start_election(ballot = (current_round + 1, my_id))
```
If the timeout is too short, we end up with a cluster of nodes all going off and triggering elections. If it's too long, the recovery time after a real failure is going to be very long. This is a perfect example of the fundamental principle that underpins both core protocols: safety is time-independent; progress is time-dependent. The handle function makes no clock reads and gets no timing information, so its correctness is time-independent. Election timeouts are the only thing that enables Raft and Multi-Paxos to make progress. The only exception is lease-based reads, where the operation's safety does depend on timing assumptions.

### How Paxos and Raft differ

Paxos and Raft are almost always presented as competing protocols, when in fact they're pretty much the same. In 2020 Heidi Howard and Richard Mortier published [a simplified version of Paxos using Raft terminology](https://arxiv.org/abs/2004.05074) and make a very clear comparison between a particular variant of Multi-Paxos that maintains a contiguous log. The key difference in that variant is how the leader is elected and how the new leader brings the log up to date.

In Multi-paxos any server can become the leader. It may well have nothing at all. To propose anything new it has to catch up. The promises it gets in Phase 1 will contain the entries which each acceptor has accepted. For each slot that a promise reports, the new leader must repropose the value which was accepted with the highest ballot. The slots that are not constrained by any promise are free for new commands. Entries flow to the leader:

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
Raft on the other hand makes sure that the leader has all the committed entries before it is even elected. It does this by restricting the voting such that a server will not vote for any candidate whose log is less up to date than its own.

To work out which log is up to date the server just compares the terms of the last entry in each log. The one with the highest term in its last entry is the more up to date. If the terms are the same then the one with the longer log is the more up to date.

A candidate must receive votes from a majority of the voters in order to become leader and committed entries are replicated across a majority of the servers. The requirement that a candidate must receive a majority of votes in order to become leader means that every new leader will have all the previously committed entries. That's the Raft leader completeness property.

Unlike in Multi-Paxos the candidate doesn't need to collect or recover the accepted entries from the other servers during the election. All that gets passed around is the voting information and log metadata so no actual entries get passed around:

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
Once elected the Raft leader uses its own log as the source of truth and will simply overwrite the entries in the follower logs that are in conflict. Log entries only go from the leader to the followers:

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
    if leader_commit > commit_index:         // never move commit_index backwards
        commit_index ← min(leader_commit, index of last new entry)
    return SUCCESS
```
On the leader side there are two rules for when an entry is committed. A voting leader counts as part of the majority with its own durable copy so in a 5 server cluster it needs 2 follower acks. It can commit an entry directly by counting replicas provided that the entry is from its own current term. An entry from an earlier term is committed indirectly once some entry from its current term (i.e. the one that comes after it in the log) has committed.

### Similar concepts, different terminology

A lot of the confusion between Paxos and Raft is down to different terminology. A Paxos ballot is to a Raft term as a Paxos slot is to a Raft log index. Paxos has proposers, acceptors and learners whereas Raft has leaders, followers and candidates. Paxos Phase 1 (prepare and promise) is essentially the same as Raft's vote requests and Phase 2 (accept) is essentially the same as Raft's append-entries messages. A value that is chosen in Paxos is committed in Raft. Paxos leaves the heartbeats to the developer whereas Raft uses the empty append-entries messages as its heartbeats.

One of the key differences is between a Paxos ballot and a Raft term. In Raft the candidate simply increments the term and has to win an election in order to become the leader for that term. You can end up leaderless for a term as a result of a split vote. In Paxos you have a single proposer from the outset for each ballot which is why the ballot we're looking at here has a proposer ID.

### Handling reads in Paxos and Raft

Serialisability and linearizability are two different consistency models. Serialisability means that the concurrent transactions appear to have executed serially (one after the other). Linearizability means that a read will see all the writes that have been completed prior to the read itself even beginning.

FoundationDB provides the guarantees and as such has strict serialisability. Paxos and Raft only guarantee agreement on the replicated log. If you want linearisable reads you have to do further work in the system design.

Both protocols are subject to the same issue: a leader can be replaced without the followers even knowing about it, which means local reads can be unsafe. There are three main ways of dealing with this. The first is to treat reads as writes and send them through the replicated log (this requires a full consensus round). The second is to check that the leader is still the leader before serving any reads. Etcd (a Raft implementation) uses ReadIndex to do this and Multi-Paxos can do the same via heartbeats.

ReadIndex has three requirements. The leader must first have committed an entry from its current term (which is why a new Raft leader will append a no-op); it can only be at parity with the commit index of the entries that previous leaders have committed. It then needs to confirm its leadership with fresh acks from a majority (those sent after the read has arrived). It also has to wait until its state machine has applied everything up to the read index.

```text
function linearizable_read(key):
    wait until an entry from current_term is committed  // e.g. the leader's no-op
    read_index ← commit_index
    send a heartbeat to every follower
    wait for a majority, including itself, to acknowledge this heartbeat round
    if a reply carries a higher term:
        step down; return RETRY
    wait until last_applied ≥ read_index
    return state_machine.get(key)
```

The third is a time based lease which allows the leader to serve reads locally until the lease expires. In Paxos systems (e.g. Google's Chubby) these are known as master leases and in Raft systems as lease reads. This is the fastest option, though again unlike the other two it's safety is predicated on timing assumptions (e.g. bounded clock drift).

### Timers, messages and log structure

Raft builds the timers directly into the algorithm. The leader sends out regular heartbeats and each follower waits for a randomised election timeout before becoming a candidate. It's the randomised timeouts that prevent split votes (i.e. one server starting an election before the others do). Paxos itself doesn't specify the use of timers - that's down to the implementation. In a multi-Paxos scenario you'd use the timers to trigger Phase 1 - without the randomness you'd have competing proposers constantly interrupting each other.

In normal operation both algorithms have the same communication cost. With a stable leader each new entry requires one round trip (the leader sends a message to each of the followers and waits for a majority to ack, counting itself). Commit notifications can be piggybacked on the subsequent messages so there's no extra communication cost - though Paxos will in fact send a separate commit notification.

When the cluster is idle Raft's leader will still be sending out heartbeats. Paxos leaves that to the implementation.

The key difference is during a leader change. The new Paxos leader gathers up all the entries that have already been accepted as a result of the promise messages, and then goes on to run another round of accepts for the slots that haven't yet been accepted. The new Raft leader just does the vote exchange (there's no exchange of log entries during the election) and then catches up the followers that are behind.

Raft and Multipaxos maintain their logs in a very different way. Raft commits entries in order with no gaps. If two logs have the same entry at the same index and term then all the entries prior to that point must be identical. That's why on_append_entries only needs to do one consistency check to see if there's a divergence.

In Lamport's Multi-Paxos each log slot is decided independently so you can actually choose to decide on a later slot before you've decided on an earlier one. That gives you a great deal of flexibility in terms of pipelining, though it can lead to temporary gaps (which a new leader can just fill in with no-ops as per become_leader). The variants that maintain a contiguous log (Howard and Mortier's comparison with Raft being the obvious example) don't suffer from those gaps.

Log recovery is different in the two systems. The Paxos leader simply pulls the entries that have been accepted from the other servers. The Raft leader on the other hand pushes its own log out to the followers, finds the last entry that they both have and then replaces any entries that come after that and are in conflict.

Both Raft and Paxos are crash only protocols. They assume a server is either working correctly or has crashed. A Byzantine fault is one where the server is running but is sending out bad / incorrect information. To deal with Byzantine faults you need a protocol such as PBFT which requires 3f+1 servers rather than 2f+1 to tolerate f faults, with a quorum of 2f+1.

## How FoundationDB uses Paxos

The FoundationDB paper at SIGMOD 2021 describes an unbundled architecture where the control plane and data plane are completely separate. They're each a separate set of processes that can fail and recover independently.

FoundationDB useFoundationDB uses Paxos exclusively in the control plane (for coordination and configuration). A small number of servers (the Coordinators) use Active Disk Paxos to maintain the key configuration (i.e. which servers are the current transaction log servers) and to elect a single ClusterController. The ClusterController then monitors the cluster and brings in the Sequencer, who in turn brings in the proxies, resolvers and log servers that make up the transaction system. is in the data plane. A commit passes through it like this:

```text
// Illustrative outcomes: COMMITTED (version), CONFLICT or EPOCH_ENDED
// The real client API can also report commit_unknown_result (see below).
function commit(tx):
    // 1. Ordering: // 1. Ordering: a single ever-increasing number for every transaction in the cluster.ion, version) ← sequencer.next_commit_version()
    // 2. Isolation: did anything this transaction read change after its read version?
    if resolvers.has_conflict(tx.read_version, tx.read_ranges, tx.write_ranges, version):
        return CONFLICT                     // the client's run_transaction loop retries
    // 3. Durability: every log replica assigned to these records has a vote.
    entry ← (epoch, prev_version, version, tx.mutations)
    if append_to_all(log_replicas_for(entry), entry):
        return COMMITTED(version)
    return EPOCH_ENDED                      // a log replica failed: recovery takes over
    // 4. The storage servers will then pull the reads out of the logs and serve them. Not on this path.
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
For each record to survive one failure Raft requires three log replicas, FoundationDB only two. For two failures Raft requires five, FoundationDB only three. The difference is in availability: Raft will keep committing through those failures, FoundationDB's transaction system will pause to reconfigure. The coordinators still need a majority, but they only store a few kilobytes of configuration rather than the full write stream. That reduces the hardware cost and write amplification on every commit.

What happens when a process in the transaction system (e.g. a log server) fails? append_to_all returns false, commit returns EPOCH_ENDED and FoundationDB just stops processing writes. The ClusterController then goes and selects a new Sequencer, locks the old logs, recovers the committed records from the old log, picks up the new proxies, resolvers and logs and only then publishes the new configuration as a new epoch. A storage server failure is a completely different case. There's no recovery in the case of a storage server failure and the data distribution just moves the data off that server to the others.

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
The paper reports a median reconfiguration time of 3.08 seconds. The benefit is that normal writes are cheaper and crashes, upgrades and config changes all go through the same recovery process. The recovery code is therefore being run all the time as part of normal operation. The downside is that writes do go blank for a moment when a transaction system process fails.

From the client's point of view a transaction conflict and a recovery failure are both dealt with in precisely the same way: back off and retry. The run_transaction loop is what deals with both of those so the transaction body itself must be idempotent. Internally commit treats the two as different outcomes. There's one other outcome that we have to be careful about: commit_unknown_result which means the commit may have already succeeded. An automatic retry in that case could then reapply the transaction's effects twice. A transaction which is not naturally idempotent will therefore have to check that it hasn't already written the data prior to reapplying.

FoundationDB deals with the issue of geographical distance by making sure that each commit is durable in the primary datacentre and in a satellite datacentre in the same region. The writes don't have to wait for the replication to go all the way around the world. The satellite simply catches up asynchronously. If the primary datacentre goes away then a surviving, up to date satellite can provide the missing log and we can recover with no data loss at all. The guarantee is a little more limited than that may appear. If the entire primary region (including the satellites) is lost at the same time then the async satellite may be behind and a forced recovery at that point could result in the loss of some of the more recent committed data. Within those constraints it keeps write latency extremely low with no compromise on durability whatsoever.

FoundationDB relies on deterministic simulation testing to validate this design. You can in fact simulate the entire cluster (the network, the disks and the clocks) in a single process, inject the faults and get the exact same failure. Paxos provides a solid foundation and the simulation tests the correctness of everything built on top of it.

![](./fondation-db.webp)

Paxos runs entirely in the control plane and commits don't wait for a vote. A commit is considered durable once all of the f+1 log replicas that have been assigned to its records have it. A transaction system failure results in a reconfiguration and a storage server failure is dealt with via data redistribution.

This diagram sums it up absolutely: recovery is driven through the control plane and commits occur in the data plane without waiting for a vote.

## How Snowflake manages its metadata

For standard analytical tables the customer data is stored in cloud object storage as immutable files (micro-partitions). Object storage is fantastically cheap and fantastically reliable, but it doesn't know which file is which in terms of a table or who has the lock on it. That metadata absolutely has to be correct so Snowflake have been using FoundationDB to manage that metadata since 2014 (hybrid tables are the exception to that in that FoundationDB underpins their storage too).

Metadata is a very small proportion of the total data volume, yet it underpins pretty much every major Snowflake feature. It's the metadata that contains the query history and execution statistics; it's the metadata that contains the micro-partitioning information for each table version; it's the metadata that enables Time Travel (historical metadata is stored). Locking is done via FoundationDB which will notify any entries that are waiting on a key when that key changes. Data Sharing is also entirely metadata driven in that it's the metadata references that allow a user to access the shared data without having to create a copy.

The diagram below is of course purely illustrative and not Snowflake's actual schema at all, but it does demonstrate the pattern works extremely well with FoundationDB.

```text
// Key ("tbl", table_id, "ver", version) → the micro-partition files in that version.
// Versions are immutable and are never overwritten. Previous versions remain until retention expires.
An insert (i.e. an insert that would have created new files) is one small transaction.

function commit_new_version(table, added_files, removed_files):
    in transaction tx:
        latest ← tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", ∞))
        current ← latest.value if latest exists, else { version: 0, files: [] }
        next ← { version: current.version + 1,
                 files:   (current.files minus removed_files) plus added_files }
        // Two concurrent writers both read the same latest key, so the resolver
        // rejects one of them. No table level lock is required for correctness.
        tx.set(("tbl", table, "ver", next.version), next)
        return next.version
// Time Travel: "the newest version at or before v" is a single reverse range read.
function as_of(table, v):
    in transaction tx:
        return tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", v + 1))
```
The transaction just contains the names of the partition files (no actual data). They get written to object storage first and are not in any way altered.

For those tablFor the tables that Snowflake doesn't need consensus across petabytes of data. It uses FoundationDB to get consensus on the relatively small amount of metadata that describes the data. The data itself once it's written doesn't change so it only needs to be stored reliably.s [2026 engineering post](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/) names FoundationDB as its metadata store, but also points out that strict consistency on its own doesn't solve the problem.

### Execution Anchors: locking without relying on clocks

A strongly consistent store ensures atomic transactions that are executed in a consistent order. The correct process doing the write is still the application's responsibility. May 2026 Snowflake explained [how they solved this](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/).

In Snowflake a Global Services instance would handle each query. Over time with retries, crash recovery and async flushing, multiple paths could end up updating the same query metadata. Snowflake was reliant on convention, timeouts and lifecycle to ensure that only one instance would end up writing the metadata for a given query. In that older architecture if those safeguards failed then two instances could end up finalising the same query, resulting in inconsistent or duplicated metadata.

A common solution is a distributed lock with a time-based lease. But this approach has a flaw:

```text
lease ← lock_service.acquire("query/42", ttl = 10 seconds)
result ← finalize_query(42)        // a 15 second GC pause occurs here...
metadata.write(42, result)        // ...the lease has expired and another owner exists; the write proceeds anyway
```
The process can carry on after its lease has expired and write even if it no longer owns the lock. As Martin Kleppmann details in his essay on distributed locking ([link](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)) the solution is fencing: the storage layer itself has to be configured to reject the writes from the superseded owner.

Snowflake deals with this via an execution anchor which is effectively a little record in FoundationDB that tells you who the current owner of a query is. In the published Snowflake design the fast path is an in-memory ownership guard such that an instance will only write the metadata for a query whilst it is the owner of that query. A voluntary transfer will first drain the pending writes for the query, then move the anchor and revoke the old instance's authority. Crash recovery in that scenario makes use of a durable death record for the failed instance and a conditional claim on the anchor.

A more rigorous approach is to look at the anchor within the transaction itself. That's not part of Snowflake's published design, but it does ensure that if the owner has committed prior to the transaction committing then the write is rejected.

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
        // set so if anyone moves it prior to the commit the resolver will abort this transaction.
        if tx.get(("anchor", q)) ≠ self:
            return NOT_OWNER
        body(tx)
        return OK

// Voluntary transfer (e.g. a retry causes the query to be transferred to another instance). instance.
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
Three points to note. Firstly held is only updated post-commit as the transaction body may be executed more than once. Secondly hand_off leaves a small window between the commit and the removal of q from held and a write could potentially slip through the in-memory guard during that window. Snowflake avoids this by either completing or aborting the pending writes first and by reading the anchor within the transaction. Thirdly write_for_query returns explicit results so the caller can immediately see if they have lost ownership. ownership.

The anchor controls who can write. Heartbeatsare  onlyever going to be useful in helping an unhealthy instance to terminate (they're entirely dependent on all the FoundationDBs serialisable transactions and the explicit de, not on clock at all). With respect toh the acceptor's handle, timing canbe of assistance in makinge progress but can never be the basis of correctnes.s.

Consensus is all about a single shared record. The system on top has to decide who's allowed to write to that record and who's actually failed as an owner.

## Cloudflare and QuePaxa: dealing with slow leaders

FoundationDB and Snowflake both run in the cloud in regions that are effectively fast and where outages are fairly easy to deal with. Cloudflare's situation is quite different. In July 2026 they launched Meerkat (an experimental consensus service which maintains a replicated log across the various continents). In November they published their reasoning for choosing [QuePaxa over Raft, Multi-Paxos and Viewstamped Replication](https://blog.cloudflare.com/choosing-quepaxa/).

Cloudflare point to the same election timeout problem that we saw with Paxos and Raft. It's very hard to globally tell the difference between a slow leader and a dead one. No election timeout is going to work in all cases. With a leader based protocol you just end up hanging through the election process trying to find a new leader and the competing candidates can in fact block the election even after the first failure has gone away. They reference a partial network switch failure in 2020 where the switch itself was back up in a matter of minutes, the incident lasted 6 hours 33 minutes and during that time a consensus backed dashboard was up to 80 times slower.

This is the third cost: the system was safe but made very little headway.

QuePaxa (introduced at SOSP 2023 by Tennage, Băsescu and co) makes progress without a leader and without failure detection. Each round has four phases.

Proposers pick the highest priority value that they've seen and pass that on to the other replicas. If a majority of the replicas agree then that's the value that's decided. If not then the best value gets carried forward to the next round.

The two key differences between QuePaxa and Raft are shown below in very simple pseudocode rather than a full implementation.

The first idea was hedging. In the original QuePaxa design each client would broadcast their request out to all the replicas and the replicas would then stagger their proposals. Rather than trying to work out whether the leader has failed the other replicas simply wait a short time before stepping in.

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

In Raft a timeout causes a leader election which can itself fail and take the whole thing down with it. In QuePaxa a timeout results in another proposal. If the leader was just slow then the only cost is that you've done a bit more work.

The second is convergence. In classic Paxos you can have competing proposers forever blocking each other. QuePaxa avoids that by giving each proposal a random priority and having the proposers just go with the proposal of the highest priority that they've seen.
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
    So rounds converge rather than livelock.
```
This is just the convergence bit. Safety is still based on overlapping majorities and the protocol's decision rules which together ensure that two different values cannot be decided.

Cloudflare's results show that with the leader you have a single round trip to make your decision. Without the leader you're forced to take the slowest path and that takes three round trips, and more rounds are possible. In the Cloudflare leader failure case the decision rate was down to around 65% of baseline and momentary slow path throughput could be down to a third or less. It still managed to get on. QuePaxa is still less proven than Raft or Paxos and Cloudflare are formally verifying their implementation.

FoundationDB and QuePaxa deal with failures in very different ways. FoundationDB is a low latency system and will just write to all the log replicas that are assigned to a record. It will pause for a moment to get itself back up when a failure occurs. It assumes failures are rare and recovery is quick. QuePaxa is a system that operates across many continents with very different latencies. The leader will normally make its decision in a single round trip. If the leader becomes slow or fails the system will just carry on without it (at reduced performance). It assumes slow leaders are the rule and that it's more important that you make progress than that you do it in a single round trip.

## Key lessons

These branchesgive use six practical lessons for anyone designing distributed systems wh have looked atd Paxos and Raf.t.

Firstly protectjusty the critical state that governs the rest of the system. FoundationDB uses Paxos for configuration rather than for data. Snowflakeenforcess strict consistencytno its metadata rather thantno the petabytes of dat.a.

Secondly, quorum based writes are a design choice rather than a requirement. FoundationDB writes each record to all of its f+1 assigned log replicas and handles failures via reconfiguration. That's a textbook example of the trade-off between the cost of replication and the availability you get in the face of a failure.

Thirdly use timers for progress only. Never use them for safety. Paxos, FoundationDB's recovery, Snowflake's death records and QuePaxa all work on that basis. If a design is time based (lease reads, lease based locks etc) then the time assumptions become part of the safety argument and the locks must also provide fencing at the point of write.

Fourthly consider the network when you're looking at a consensus protocol. Raft is excellent in a data centre scenario. When you're spanning across the world however a slow leader can be a massive bottleneck and in that case leaderless protocols like QuePaxa are a lot more attractive.

Fifthly, correct consensus does not necessarily lead to a correct system. Snowflake still requires explicit ownership rules on top of FoundationDB, whereas FoundationDB is reliant on simulation to test the system as a whole.

Finally pick the data store based on your workload. Strictly consistent behaviour is ideal for a high volume of small transactions but can get quite expensive for large transactions (as Datadog's migration and Inngest's current clearly demonstrate from opposite ends of the spectrum).

Paxos and Raft help machines agree safely even when some fail. The key to building reliable distributed systems is knowing what needs consensus and using it only where necessary.