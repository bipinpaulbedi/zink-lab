---
type: concept
title: "Praxos is a building block, not an architecture"
description: "Design principles, trade-offs, and practical applications in building reliable and resilient distributed systems."
stage: evolving
created: 2026-12-07
updated: 2026-12-07
topics: [technology]
---

[github notebook](https://github.com/bipinpaulbedi/notebooks/blob/main/consensus-lab.ipynb)

Paxos and Raft give us a simple model of distributed databases: a leader, followers, and a majority agreeing on every write. FoundationDB challenges that model.

Snowflake relies on FoundationDB to manage its critical metadata. It provides strict serializability across its entire key space, yet none of its transaction commits run Paxos. Instead, Paxos protects only the cluster configuration.

The key insight is that Paxos and Raft are building blocks, not architectures. The real engineering challenge is deciding where consensus is needed, what state it protects, and how to handle failures.

We'll explore this through three systems: FoundationDB keeps consensus off the hot path, Snowflake introduces its own ownership rules, and Cloudflare moves away from a stable leader altogether.

## About the algorithm

Consensus solves a specific problem: getting a group of servers to agree on a value, even if some crash, and making sure the decision never changes. Single-decree Paxos achieves this for a single value. Multi-Paxos extends it to a sequence of values, creating a replicated log. Raft achieves the same goal but is designed to be easier for engineers to understand and implement.

Consensus relies on a simple fact: in a group of 2f+1 servers, any two majorities share at least one server. This overlap preserves earlier decisions, preventing later decisions from contradicting them.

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

The proposer follows one rule: after receiving PREPARE replies from a majority, it must reuse the previously accepted value with the highest ballot, if any. Because majorities overlap, this makes certain that an already chosen value is preserved:

```text

function choose_value(my_value, promises):
    previous ← the promises that are not NONE
    if previous is empty:
        return my_value
    return the value in previous with the highest ballot

```

This safety comes at a cost. Each log entry requires a round trip to reach a majority. A stable leader improves performance by skipping Phase 1 for later entries. Without one, competing proposers can repeatedly interrupt each other. Detecting a leader failure also requires a timer:

```text

// The only place time appears. It decides when to try, never what is right.
if now() − last_heartbeat > election_timeout:
    start_election(ballot = (current_round + 1, my_id))

```

If the timeout is too short, the cluster triggers unnecessary elections. If it's too long, recovery after a real failure is delayed. This highlights a key principle shared by both protocols: safety is independent of time, but progress depends on it. The handle function neither reads a clock nor receives timing information, so its correctness does not depend on time.

### How Paxos and Raft differ

Paxos and Raft are often seen as competing protocols, but they are remarkably similar. In 2020, Heidi Howard and Richard Mortier described [a simplified version of Paxos using Raft's terminology](https://arxiv.org/abs/2004.05074) and showed how closely the two align. The main difference is how they elect a leader and, consequently, how the new leader restores the log.

In Multi-Paxos, any server can become leader. It may lack entries, so before it can propose anything new, it has to catch up. The promises it receives in Phase 1 contain each acceptor's accepted entries, and the new leader reproposes them. Entries flow toward the leader:

```text

procedure become_leader():
    b ← a ballot higher than any seen
    send PREPARE(b, from_slot = first_unchosen_slot) to all acceptors
    wait for PROMISE from a majority          // each carries accepted (slot, ballot, value)
    for each slot from first_unchosen_slot to the highest slot reported:
        v ← choose_value(NO_OP, promises for this slot)   // NO_OP fills any gap
        send ACCEPT(b, slot, v) to all acceptors

```

Raft reverses this arrangement by making sure the leader already has all committed entries before it is elected, rather than recovering them afterwards. It does this by restricting voting: a server refuses to vote for any candidate whose log is less up-to-date than its own.

To determine whether a candidate's log is up to date, the server first compares the terms of their last log entries. The log whose last entry has the higher term is considered more up-to-date. If both terms are equal, the longer log takes precedence.

Because a candidate must receive votes from a majority of servers to become leader, and committed entries are replicated across a majority, this voting restriction makes certain that every newly elected leader contains all previously committed entries. This is known as Raft's Leader Completeness property.

Unlike in Multi-Paxos, the candidate does not need to collect or recover accepted entries from other servers during the election. Only voting information and log metadata are exchanged, so no actual log entries change hands:

```text

function on_request_vote(term, candidate_id, last_log_index, last_log_term):
    if term < current_term:
        return VOTE_DENIED
    if term > current_term:
        current_term ← term
        voted_for ← NONE
    up_to_date ← last_log_term > my_last_log_term
                 or (last_log_term = my_last_log_term and last_log_index ≥ my_last_log_index)
    if up_to_date and voted_for ∈ {NONE, candidate_id}:
        voted_for ← candidate_id // persist before replying
        reset election timer
        return VOTE_GRANTED
    return VOTE_DENIED

```

Once elected, the Raft leader uses its own log as the source of truth, overwriting conflicting entries in follower logs. Log entries flow only from the leader to its followers:

```text

function on_append_entries(term, prev_index, prev_term, entries, leader_commit):
    if term < current_term:
        return FAIL
    reset election timer                     // this message doubles as the heartbeat
    if my log has no entry at prev_index with term prev_term:
        return FAIL                          // the leader retries further back

    delete conflicting entries; append the new ones
    commit_index ← min(leader_commit, index of last new entry)
    return SUCCESS

```

### Similar concepts, different terminology

Much of the confusion between Paxos and Raft comes from terminology differences. A Paxos ballot is similar to a Raft term, and a Paxos slot corresponds to a Raft log index. Paxos uses proposers, acceptors and learners, while Raft uses leaders, followers and candidates. Paxos's Phase 1 (prepare and promise) roughly corresponds to Raft's vote requests, while Phase 2 (accept) corresponds to append-entries messages. A value marked as chosen in Paxos is considered committed in Raft. Paxos leaves heartbeat implementation to the developer, while Raft uses empty append-entries messages as heartbeats.

One important difference lies between Paxos ballots and Raft terms. In Raft, a candidate increments the term and must win an election to become its leader. A split vote can leave a term without a leader. In Paxos, each ballot belongs to a single proposer from the start, which is why the ballot above includes a proposer ID.

### Handling reads in Paxos and Raft

Serializability and linearizability are two different consistency guarantees. Serializability assures that concurrent transactions behave as if they were executed one at a time. Linearizability guarantees that a read reflects all writes completed before it began.

FoundationDB combines both guarantees to provide strict serializability. Paxos and Raft only ensure agreement on the replicated log. Providing linearizable reads requires extra measures implemented by the system builder.

Both protocols face the same problem. A leader may have been replaced without knowing it, making local reads unsafe. There are three common solutions. The first treats reads like writes and sends them through the replicated log, requiring a full consensus round. The second confirms that the leader is still in charge before serving reads. Raft implementations such as etcd use ReadIndex, while Multi-Paxos can achieve the same through heartbeats:



```text

function linearizable_read(key):
    read_index ← commit_index
    send a heartbeat to every follower; wait for a majority to reply
    wait until last_applied ≥ read_index
    return state_machine.get(key)

```

The third uses a time-based lease that allows the leader to serve reads locally until the lease expires. Paxos systems such as Google's Chubby call these master leases, while Raft systems call them lease reads. This is the fastest option, but unlike the other two, its safety depends on timing assumptions.

### Timers, messages and log structure

Raft builds timers directly into the algorithm. The leader sends regular heartbeats, and each follower waits for a randomised election timeout before becoming a candidate. Randomised timeouts reduce split votes by allowing one server to start an election before the others. Paxos does not define timers, leaving this decision to the implementer. Multi-Paxos systems use timers to trigger Phase 1, but without randomness, competing proposers can repeatedly interrupt each other.

In normal operation, both algorithms have the same communication cost. With a stable leader, each new entry requires one round trip: the leader sends a message to each follower and waits for a majority to respond. Commit notifications can be piggybacked on subsequent messages, avoiding additional communication, although Paxos may send a separate notification.

When the cluster is idle, Raft's leader continues sending heartbeats, while Paxos leaves this behaviour to the implementation.

The main difference emerges during a leadership change. A new Paxos leader collects previously accepted entries through promise messages and runs another round of accepts for unfinished slots. A new Raft leader exchanges only votes, without transferring log entries during the election, and repairs lagging followers afterwards.

Raft and Multi-Paxos organise their logs differently. Raft commits entries in order without gaps. If two logs contain the same entry at the same position and term, all preceding entries must also match. This is why on_append_entries needs only a single consistency check to detect divergence.

Multi-Paxos decides each log slot independently, allowing later entries to be decided before earlier ones. This allows greater flexibility in pipelining but can create temporary gaps, which a new leader can fill with no-ops, as shown in become_leader.

Log recovery also works differently. A Paxos leader pulls previously accepted entries from other servers. In contrast, a Raft leader pushes its own log to followers, finds the last matching entry, and replaces any conflicting entries that follow it.

Both Raft and Paxos handle crash faults only, assuming that a server either behaves correctly or stops working. If a server continues running but sends incorrect or misleading data, this is known as a Byzantine fault. Handling such faults requires protocols like PBFT, which need 3f+1 servers instead of 2f+1 to tolerate f faults, with a quorum of 2f+1 servers.

## How FoundationDB uses Paxos

The FoundationDB paper, presented at SIGMOD 2021, describes an unbundled architecture that separates the control plane from the data plane. Each runs as a separate set of processes that can fail and recover independently.

FoundationDB uses Paxos only in the control plane to manage configuration and elect a leader. A small group of servers called Coordinators uses Disk Paxos to maintain critical configuration, such as the current transaction log servers, and elect a single ClusterController. The ClusterController then recruits all other roles.

The surprise is in the data plane. A commit passes through it like this:

```text

// A commit ends in one of three outcomes: COMMITTED(version), CONFLICT or EPOCH_ENDED.
function commit(tx):
    // 1. Ordering: one ever-increasing number for every transaction in the cluster.
    (prev_version, version) ← sequencer.next_commit_version()
    // 2. Isolation: did anything this transaction read change after its read version?
    if resolvers.has_conflict(tx.read_version, tx.read_ranges, tx.write_ranges, version):
        return CONFLICT                     // the client's run_transaction loop retries
    // 3. Durability: every log replica, no vote.
    entry ← (epoch, prev_version, version, tx.mutations)
    if append_to_all(logs, entry):
        return COMMITTED(version)
    return EPOCH_ENDED                      // a log replica failed: recovery takes over
    // 4. Storage servers pull from the logs later and serve reads. Not on this path.

```

The third step is the heart of the matter, and it reads most clearly beside its Raft counterpart:

```text

// Raft and Multi-Paxos: 2f+1 replicas; wait for any f+1.

function append_to_quorum(replicas, entry):
    send entry to every replica in parallel
    wait until f+1 have acknowledged, or too many have failed for that to happen
    return (f+1 acknowledged)

// FoundationDB: f+1 replicas; wait for all of them. A failure is not routed around.

function append_to_all(logs, entry):
    send entry to every log in parallel
    wait for every log to answer
    return (every log acknowledged)

```

To tolerate one failure, Raft needs three log replicas, while FoundationDB needs only two. To tolerate two failures, Raft needs five, and FoundationDB needs three. The Coordinators still require a majority, but they store only a few kilobytes of configuration rather than the entire write stream. This reduces hardware costs and write amplification on every commit.

What happens when a log server fails? append_to_all returns false, commit returns EPOCH_ENDED, and FoundationDB stops processing writes. The ClusterController then recruits a new sequencer, proxies, resolvers and logs to form a new epoch:

```text

procedure recover():
    old ← coordinators.read_config()                    // Paxos-backed read
    new_epoch ← old.epoch + 1
    // Lock the reachable old logs, so no proxy from the old epoch can commit.
    survivors ← lock_reachable_logs(old.logs, new_epoch)
    // Each acknowledged commit reached every replica, so any one survivor holds them all.
    // That is why f+1 copies tolerate f failures.
    recovery_version ← choose_recovery_version(survivors)  // exact rule: see the paper
    next ← recruit_transaction_system(new_epoch, recovery_version)
    // The consensus write that matters: swap the configuration, guarded on the epoch.
    // (Real FoundationDB also records recovery progress through the Coordinators.)
    coordinators.compare_and_set(
        expected_epoch = old.epoch,
        new_config     = old with { epoch = new_epoch, logs = next.logs })

```

The recovery usually takes a few seconds. The benefit is that normal writes are cheaper, and crashes, upgrades and configuration changes all use the same recovery process. This means the recovery code is tested regularly through normal operation. The trade-off is that writes briefly pause whenever a failure occurs.

From the client's perspective, transaction conflicts and recovery failures are handled the same way: back off and retry. The run_transaction loop handles both, so the transaction body must be safe to run more than once. Internally, commit treats them as distinct outcomes.

FoundationDB handles geographic distance by making each commit durable in both the primary datacenter and a nearby satellite datacenter. Writes do not have to wait for replication across continents. Instead, the remote region catches up asynchronously. If the primary region fails, the satellite already holds every committed transaction, allowing recovery without data loss. This keeps write latency low without sacrificing durability.

FoundationDB relies heavily on deterministic simulation testing to validate this design. It can simulate an entire cluster, including its network, disks and clocks, in a single process, inject faults and reproduce failures exactly. Paxos provides a reliable foundation, while simulation tests the correctness of everything built on top of it.

![](./fondation-db.webp)

*Paxos runs only in the control plane; commits never wait for a vote. A commit is durable once every log replica has it.*

This diagram captures the key idea: recovery happens in the control plane, while commits happen in the data plane without waiting for a vote.

## How Snowflake manages its metadata

Snowflake stores customer data in cloud object storage as immutable files called micro-partitions. Object storage is cheap and reliable, but it cannot track which files belong to a table or who holds a lock on it. This information must always be accurate, so Snowflake has used FoundationDB to manage its metadata since 2014.

Although metadata accounts for only a tiny fraction of the total data, it powers nearly every major Snowflake feature. It maintains query history and execution statistics, tracks the micro-partitions associated with each table version, and enables Time Travel by storing historical metadata. Lock management relies on FoundationDB's watch mechanism to notify waiting clients when a key changes. Even Data Sharing relies on metadata references, so users can access shared data without creating physical copies.

The layout below is illustrative rather than Snowflake's actual schema, but it shows why the pattern suits FoundationDB so well:

```text

// Key ("tbl", table_id, "ver", version) → the micro-partition files in that version.
// Versions are immutable and never overwritten; old ones remain until retention expires.
// A write, such as an INSERT that produced new files, is one small transaction.

function commit_new_version(table, added_files, removed_files):
    in transaction tx:
        latest ← tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", ∞))
        current ← latest.value if latest exists, else { version: 0, files: [] }
        next ← { version: current.version + 1,
                 files:   (current.files minus removed_files) plus added_files }
        // Two concurrent writers both read the same latest key, so the resolver
        // rejects one of them. No table-level lock is needed for correctness.
        tx.set(("tbl", table, "ver", next.version), next)
        return next.version

// Time Travel: "the newest version at or before v" is a single reverse range read.

function as_of(table, v):
    in transaction tx:
        return tx.get_last_in_range(("tbl", table, "ver", 0), ("tbl", table, "ver", v + 1))

```

The transaction contains only the names of the partition files, not the actual data. The files are written to object storage first and remain unchanged.

Snowflake doesn't need consensus across petabytes of data. Instead, it uses FoundationDB to maintain agreement on the small amount of metadata that describes that data. The actual data never changes once written, so it only needs to be stored reliably.

Snowflake's [2026 engineering post](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/) identifies FoundationDB as its metadata backbone, but additionally highlights a problem that strict consistency alone cannot solve.

Execution Anchors: locking without relying on clocks

A strongly consistent store guarantees atomic transactions executed in a consistent order. But making sure that the right process performs the write is still the application's responsibility. In May 2026, Snowflake explained [how it solved this problem](https://www.snowflake.com/en/engineering-blog/snowflake-distributed-query-execution-anchors/).

In Snowflake, a Global Services instance manages each query. Over time, retries, crash recovery, and asynchronous flushing introduced multiple paths to update the same query metadata. Snowflake relied on conventions, timeouts, and lifecycle tracking to ensure that only one instance could write metadata for a query. When these safeguards failed, two instances could finalise the same query, resulting in inconsistent or duplicate metadata.

A common solution is a distributed lock with a time-based lease. But this approach has a flaw:

```text

lease ← lock_service.acquire("query/42", ttl = 10 seconds)
result ← finalize_query(42)       // a 15-second garbage-collection pause happens in here...
metadata.write(42, result)        // ...the lease has expired and another owner exists; the write proceeds anyway

```

The process can resume after its lease expires and write despite no longer owning the lock. As Martin Kleppmann explains in his essay on [distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), the solution is fencing: the storage layer itself must reject writes from superseded owners.

Snowflake solves this using an execution anchor, a small record in FoundationDB that identifies the current owner of a query. Before every metadata transaction, the process checks whether it still owns the query and rejects the write if it does not.

A stricter approach is also to read the anchor within the transaction itself. This is not part of Snowflake's published design, but it makes certain that if ownership changes before the transaction commits, the write is rejected:

```text

held ← empty set              // in memory, for example: the queries this instance currently owns
// Every metadata write for a query passes through here.
// Outcomes: OK, NOT_OWNER or UNHEALTHY.
function write_for_query(q, body):
    if q not in held:
        return NOT_OWNER  // in-memory guard: nearly free
    in transaction tx:
        if this instance is unhealthy:
            return UNHEALTHY  // a sick instance blocks itself
        // Stricter variant: reading the anchor puts it in the read-conflict set, so if
        // anyone moves it before the commit, the resolver aborts this transaction.
        if tx.get(("anchor", q)) ≠ self:
            return NOT_OWNER
        body(tx)
        return OK

// Voluntary transfer, as when a retry moves the query to another instance.

function hand_off(q, next_owner):
    flush_or_abort_pending_writes(q)
    in transaction tx:
        if tx.get(("anchor", q)) ≠ self:
            return false
        tx.set(("anchor", q), next_owner)
    remove q from held // after the commit; late writes now fail
    return true

// Involuntary transfer: claiming a crashed owner's query. No timers involved.

function try_claim_after_crash(q, dead_instance):
    in transaction tx:
        death_recorded ← tx.get(("dead", dead_instance)) // written by the control plane
        owner ← tx.get(("anchor", q))
        if not death_recorded or owner ≠ dead_instance
            return false   // the conditional write fails
        tx.set(("anchor", q), self)
    add q to held  // side effects only after the commit
    return true

```

Three details are worth noting. First, held is updated only after the transaction commits, since the transaction body may run more than once. Second, hand_off leaves a small window between the commit and the removal of q from held. A write could slip through the in-memory guard during this window. Snowflake avoids this by finishing or aborting pending writes first, while reading the anchor inside the transaction eliminates this risk. Third, write_for_query returns explicit outcomes, so callers can immediately detect and handle a loss of ownership.

The anchor controls who can write. Heartbeats only help an unhealthy instance stop itself. Safety relies on FoundationDB's serializable transactions and an explicit death record, not on clocks. As with the acceptor's handle, timing helps the system make progress but never determines correctness.

Consensus keeps a consistent shared record. The system built on top must decide who can write to it and confirm when an owner has truly failed.

## Cloudflare and QuePaxa: dealing with slow leaders

FoundationDB and Snowflake operate within cloud regions, where networks are fast, and failures are easier to handle. Cloudflare faces a more challenging environment. In July 2026, it introduced Meerkat, an experimental consensus service which keeps a replicated log on multiple continents. In November, it explained why it chose [QuePaxa over Raft, Multi-Paxos and Viewstamped Replication](https://blog.cloudflare.com/choosing-quepaxa/).

Cloudflare points out the same election timeout problem we saw with Paxos and Raft. Worldwide, it's difficult to distinguish a slow leader from a failed one. No election timeout works reliably in all conditions. Leader-based protocols stall while electing a new leader, and competing candidates can delay elections even after the first failure has been resolved. Cloudflare cites a partial network switch failure in 2020 that made a consensus-backed dashboard roughly 80 times slower for six hours.

This illustrates the third cost: the system remained safe but struggled to make progress.

QuePaxa, introduced at SOSP 2023 by Tennage, Băsescu and their colleagues, makes progress without relying on a leader or failure detection. Each round consists of four phases.

Proposers choose the highest-priority value they've seen and share it with other replicas. If a majority agree, the value is decided. Otherwise, the best value carries forward to the next round.

The two key ideas that distinguish QuePaxa from Raft are illustrated below using simplified pseudocode rather than a full implementation.

The first idea is hedging. Clients send each request to all replicas. Instead of trying to detect whether the leader has failed, the other replicas wait briefly before stepping in:

```text

// Runs on every replica when a client request arrives; clients broadcast to all replicas.

procedure on_client_request(cmd):
    if this replica is not the designated leader:
        sleep(hedge_delay)  // give the leader's fast path a head start
    if cmd is already decided:
        return   // usually the leader got there first
    propose(cmd)  // otherwise step in. No one was declared dead;
    // the waiting stopped.

```

In Raft, a timeout triggers a leader election, which can itself fail and stall progress. In QuePaxa, a timeout triggers another proposal. If the leader was just slow, the only cost is some extra work.

The second idea is convergence. In classic Paxos, competing proposers can block each other indefinitely. QuePaxa avoids this by assigning each proposal a random priority and having proposers adopt the highest-priority proposal they've seen:

```text

// Adopt, do not compete: keep whichever proposal has the highest priority.
function adopt(mine, seen):
    return the proposal in {mine} ∪ seen with the highest priority

// Each proposer, each round. A sketch only: the real protocol spreads and checks
// these proposals across recorders in separate phases.

function run_round(round, my_value):
    mine ← { value: my_value, priority: a random number }
    seen ← collect_from_majority(round, mine)z
    return adopt(mine, seen)
    // Everyone drifts toward the same highest-priority value,
    // so rounds converge instead of livelocking.

```

Safety still relies on overlapping majorities, which prevent two different values from being decided.

Cloudflare's results show that the leader made almost all decisions in a single round trip. When the leader failed, decisions took three round trips and throughput dropped to about a third, but the system continued to operate. QuePaxa is still less proven than Raft or Paxos, and Cloudflare plans to verify its implementation formally.

FoundationDB and QuePaxa handle failures differently. FoundationDB runs within a low-latency region, writes to every log replica, and briefly pauses to recover when a failure occurs. It assumes failures are rare and recovery is fast. QuePaxa operates on multiple continents, where network latency is unpredictable. Its leader normally makes decisions in a single round trip, but if the leader becomes slow or fails, the system continues without it, albeit at lower performance. It assumes slow leaders are common and uninterrupted progress matters more.

## When FoundationDB isn't the right fit

FoundationDB isn't always the right choice, as two migrations from 2026 show.

The first example is Datadog, whose Stream Router used FoundationDB to store a key-value routing table for its metrics pipeline. As the table grew, it hit FoundationDB's transaction size limits and slowed due to repeated sequential round trips. According to [InfoQ's report](https://www.infoq.com/news/2026/07/datadog-ai-production-migration/), switching to PostgreSQL reduced some operations from 45 minutes to about one second and cut database costs by 90%.

FoundationDB limits transaction size and duration to keep commits fast. Resolvers must track recent writes to detect conflicts, and every commit must be sent to every log replica. Keeping transactions small and under five seconds makes this process efficient. The following example shows how to work within these limits:

```text

// Against the grain: one transaction that grows with the table.
// Fine at a thousand routes; past the size and time limits, it never commits.

procedure rewrite_all_at_once(routes):

    in transaction tx:
        for each route in routes:
            tx.set(("route", route.id), route)

// With the grain: write a new generation in small, repeatable batches that readers
// cannot see yet, then flip one pointer atomically. Readers see the old table or the
// new one, never a mixture.

procedure rewrite_in_generations(routes):
    gen ← a new, unique generation number
    for each batch of 500 routes, in parallel:
        in transaction tx:
            for each route in batch:
                tx.set(("route", gen, route.id), route)
    in transaction tx:
        tx.set(("route", "current"), gen)

```

The second approach works but requires considerably more effort than a single SQL UPDATE in PostgreSQL. It also requires cleaning up old generations in production. When a workload is naturally a large relational operation, this added complexity can signal that PostgreSQL is a better fit, as Datadog found.

The second migration is [Inngest's move from Valkey to FoundationDB](https://www.inngest.com/blog/migration-to-foundationdb-part-1). Valkey stores data in memory, so running out of memory could bring down an entire cluster, and a crash could cause data loss. Its single-threaded execution also made it difficult to distribute resources fairly among tenants. FoundationDB addressed these problems with durable commits and horizontal scaling. A queue is a natural fit for FoundationDB because it involves many small transactions, each touching only a few keys.

A strongly consistent store works best with many small transactions over well-designed keys. Choose it when the workload fits this model, and structure the data accordingly.

## Key lessons

These chapters offer six practical lessons for anyone designing distributed systems after studying Paxos and Raft.

First, protect only the critical state that controls the rest of the system. FoundationDB uses Paxos for configuration, not data. Snowflake applies strict consistency to metadata rather than petabytes of actual data.

Second, quorum-based writes are a design choice, not a requirement. FoundationDB writes to all f+1 replicas and handles failures by reconfiguring. This illustrates a trade-off between replication cost and availability during failures.

Third, use timers for progress, never for safety. Paxos, FoundationDB's recovery, Snowflake's death records and QuePaxa all follow this principle. Lease-based locks must also enforce fencing at the point of writing.

Fourth, consider the network before choosing a consensus protocol. Raft works well within a data centre. Across geographical regions, a slow leader can become a bottleneck, making leaderless protocols such as QuePaxa more attractive.

Fifth, correct consensus does not guarantee a correct system. Snowflake still needs explicit ownership rules on top of FoundationDB, while FoundationDB uses simulation to test the system's overall behaviour.

Finally, choose the data store based on the workload. Strictly consistent behaviour works well for frequent, small transactions but can become expensive for large transactions, as Datadog and Inngest's contrasting experiences show.

Paxos and Raft help machines agree safely even when some fail. The key to building reliable distributed systems is knowing what needs consensus and using it only where necessary.