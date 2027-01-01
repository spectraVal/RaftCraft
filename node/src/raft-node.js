export const ROLES = { FOLLOWER: "follower", CANDIDATE: "candidate", LEADER: "leader" };

export const NOT_LEADER = "Not the leader";

const RPC_TIMEOUT_MS = 150; // di bawah election timeout minimum, agar RPC macet tidak melewati satu putaran election
const CLIENT_WRITE_TIMEOUT_MS = 2000; // di atas target re-election (< 1 detik), lihat ADR-004

async function httpSend(peer, path, body) {
    const response = await fetch(`http://${peer}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    return response.json();
}

export class RaftNode {
    // send(peer, path, body) -> Promise<response JSON>; bisa diganti di unit test
    constructor (id, peers, { send = httpSend } = {}) {
        this.id = id;
        this.peers = peers; // array "host:port"
        this.send = send;
        this.term = 0;
        this.votedFor = null;
        this.role = ROLES.FOLLOWER;
        this.electionTimer = null;
        this.hearbeatInterval = null;

        // Milestone 3
        this.log = [];
        this.commitIndex = -1;
        this.lastApplied = -1;
        this.store = new Map(); // state machine hasil apply command
        this.leaderId = null;
        this.nextIndex = {}; // per peer: indext entry berikutnya yang akan dikirim
        this.matchIndex = {}; // per peer: index entry tertinggi yang telah di-acknowledge oleh peer
        this.pendingWrites = new Map(); // index log -> { resolve, timer } untuk clientSet yang menunggu commit

        this.resetElectionTimer();
    }

    resetElectionTimer() {
        clearTimeout(this.electionTimer);
        const timeoutMs = 150 + Math.random() * 150; // 150-300ms sesuai target non-functional
        this.electionTimer = setTimeout(() => this.startElection(), timeoutMs);
    }

    startElection() {
        this.role = ROLES.CANDIDATE;
        this.term += 1;
        this.votedFor = this.id;
        const electionTerm = this.term;
        this.resetElectionTimer(); // split vote -> election baru saat timeout berikutnya
        console.log(`[Node ${this.id}] election timeout -> mulai election term ${this.term}`);

        let votes = 1; // vote untuk diri sendiri
        const majority = this.majority();
        if (votes >= majority) return this.becomeLeader(); // cluster tanpa peer

        for (const peer of this.peers) {
            this.requestVoteFrom(peer).then((granted) => {
                // Respons dari election yang sudah usang (term berubah atau sudah bukan kandidat) diabaikan.
                if (!granted || this.role !== ROLES.CANDIDATE || this.term !== electionTerm) return;
                votes += 1;
                if (votes >= majority) this.becomeLeader();
            });
        }
    }

    majority() {
        return Math.floor(this.peers.length / 2) + 1;
    }

    async requestVoteFrom(peer) {
        try {
            const data = await this.send(peer, "/request-vote", {
                term: this.term,
                candidateId: this.id,
                lastLogIndex: this.log.length - 1,
                lastLogTerm: this.lastLogTerm(),
            });
            if (data.term > this.term) {
                this.becomeFollower(data.term);
                return false;
            }
            return data.voteGranted;
        } catch (err) {
            console.error(`[Node ${this.id}] Error requesting vote from ${peer}:`, err);
            return false;
        }
    }

    lastLogTerm() {
        return this.log.length > 0 ? this.log[this.log.length - 1].term : 0;
    }

    handleRequestVote(candidateTerm, candidateId, lastLogIndex, lastLogTerm) {
        if (candidateTerm > this.term) {
            this.becomeFollower(candidateTerm);
        }

        // Election restriction (§5.4.1): hanya pilih kandidat yang log-nya minimal se-up-to-date log sendiri,
        // agar leader baru pasti memiliki semua entri yang sudah committed.
        const myLastTerm = this.lastLogTerm();
        const logOk = lastLogTerm > myLastTerm ||
            (lastLogTerm === myLastTerm && lastLogIndex >= this.log.length - 1);

        if (candidateTerm === this.term && logOk && (this.votedFor === null || this.votedFor === candidateId)) {
            this.votedFor = candidateId;
            this.resetElectionTimer();
            console.log(`[Node ${this.id}] vote GRANTED ke ${candidateId} untuk term ${candidateTerm}`);
            return true;
        }

        console.log(`[Node ${this.id}] vote REJECTED ke ${candidateId} untuk term ${candidateTerm}`);
        return false;
    }

    // Satu-satunya jalur turun jabatan: menghentikan heartbeat agar node ini tidak lagi bertindak sebagai leader.
    becomeFollower(term) {
        if (term > this.term) {
            this.term = term;
            this.votedFor = null;
            this.leaderId = null;
        }
        // Follower tidak mereset timer di sini: menurut §5.2 timer hanya direset saat memberi vote atau menerima
        // AppendEntries yang sah, agar kandidat dengan log tertinggal tidak bisa terus menunda election.
        if (this.role === ROLES.FOLLOWER) return;

        this.role = ROLES.FOLLOWER;
        clearInterval(this.hearbeatInterval);
        this.hearbeatInterval = null;
        this.resetElectionTimer();

        // Entri yang belum ter-commit masih bisa di-commit atau dibuang oleh leader berikutnya: hasilnya tidak diketahui.
        for (const index of [...this.pendingWrites.keys()]) {
            this.finishWrite(index, { success: false, message: "Leader stepped down before commit; write may or may not be applied" });
        }
    }

    becomeLeader() {
        this.role = ROLES.LEADER;
        this.leaderId = this.id;
        clearTimeout(this.electionTimer);
        console.log(`[Node ${this.id}] *** JADI LEADER untuk term ${this.term} ***`)
        
        for (const peer of this.peers) {
            this.nextIndex[peer] = this.log.length;
            this.matchIndex[peer] = -1;
        }

        // Leader hanya boleh meng-commit entri dari term-nya sendiri (§5.4.2). Entri no-op ini membuat
        // entri dari term sebelumnya ikut ter-commit tanpa menunggu write baru dari client (§8).
        this.log.push({ term: this.term, command: { type: "noop" } });

        this.startHeartbeat();
    }

    startHeartbeat() {
        this.hearbeatInterval = setInterval(() => {
            for (const peer of this.peers) {
                this.replicateTo(peer);
            }
        }, 50); // target interval ~50ms
    }

    // Resolve true jika peer membalas dan masih mengakui node ini sebagai leader di term yang sama.
    async replicateTo(peer) {
        const nextIdx = this.nextIndex[peer] ?? this.log.length;
        const prevLogIndex = nextIdx - 1;
        const prevLogTerm = prevLogIndex >= 0 ? this.log[prevLogIndex].term : 0;
        const entries = this.log.slice(nextIdx);
        const sentTerm = this.term;

        try {
            const data = await this.send(peer, "/append-entries", {
                term: sentTerm,
                leaderId: this.id,
                prevLogIndex,
                prevLogTerm,
                entries,
                leaderCommit: this.commitIndex,
            });

            if (data.term > this.term) {
                this.becomeFollower(data.term);
                return false;
            }
            // Balasan untuk request dari term/kepemimpinan yang sudah lewat tidak boleh mengubah state leader.
            if (this.role !== ROLES.LEADER || this.term !== sentTerm) return false;

            if (data.success) {
                // Balasan bisa tiba tidak berurutan; matchIndex hanya boleh naik.
                this.matchIndex[peer] = Math.max(this.matchIndex[peer], prevLogIndex + entries.length);
                this.nextIndex[peer] = this.matchIndex[peer] + 1;
                this.updateCommitIndex();
            } else {
                this.nextIndex[peer] = Math.max(0, nextIdx - 1);
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    updateCommitIndex() {
        const matchIndexes = [this.log.length -1, ...Object.values(this.matchIndex)];
        matchIndexes.sort((a, b) => b - a);
        const majorityIndex = matchIndexes[Math.floor(matchIndexes.length / 2)];

        if (
            majorityIndex > this.commitIndex &&
            majorityIndex >= 0 &&
            this.log[majorityIndex].term === this.term
        ) {
            this.commitIndex = majorityIndex;
            this.applyCommitted();
        }
    }

    applyCommitted() {
        while (this.lastApplied < this.commitIndex) {
            this.lastApplied += 1;
            const { command } = this.log[this.lastApplied];
            if (command.type === "set") {
                this.store.set(command.key, command.value);
            }
            this.finishWrite(this.lastApplied, { success: true });
        }
    }

    finishWrite(index, result) {
        const pending = this.pendingWrites.get(index);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingWrites.delete(index);
        pending.resolve(result);
    }

    handleAppendEntries(payload) {
        const { term, leaderId, prevLogIndex, prevLogTerm, entries, leaderCommit } = payload;

        if (term < this.term) {
            return { success: false, term: this.term };
        }

        this.becomeFollower(term);
        this.leaderId = leaderId;
        this.resetElectionTimer();

        if (prevLogIndex >= 0) {
            const prevEntry = this.log[prevLogIndex];
            if (!prevEntry || prevEntry.term !== prevLogTerm) {
                return { success: false, term: this.term };
            }
        }

        // Potong log hanya jika ada konflik (§5.3). Memotong tanpa syarat membuat AppendEntries basi
        // yang tiba terlambat menghapus entri yang sudah dihitung leader sebagai ter-replikasi.
        entries.forEach((entry, i) => {
            const index = prevLogIndex + 1 + i;
            if (this.log[index] && this.log[index].term !== entry.term) {
                this.log = this.log.slice(0, index);
            }
            if (!this.log[index]) this.log.push(entry);
        });

        // Batasi ke entri baru terakhir: sisa log setelahnya belum diverifikasi oleh leader ini.
        const newCommitIndex = Math.min(leaderCommit, prevLogIndex + entries.length);
        if (newCommitIndex > this.commitIndex) {
            this.commitIndex = newCommitIndex;
            this.applyCommitted();
        }

        return { success: true, term: this.term };
    }

    // Client facing
    // Resolve setelah entri ter-commit dan di-apply; gagal jika timeout atau leader turun (ADR-004).
    clientSet(key, value) {
        if (this.role !== ROLES.LEADER) {
            return Promise.resolve({ success: false, message: NOT_LEADER, leaderId: this.leaderId });
        }
        this.log.push({ term: this.term, command: { type: "set", key, value } });
        const index = this.log.length - 1;
        return new Promise((resolve) => {
            const timer = setTimeout(
                () => this.finishWrite(index, { success: false, message: "Commit timeout; write may or may not be applied" }),
                CLIENT_WRITE_TIMEOUT_MS,
            );
            this.pendingWrites.set(index, { resolve, timer });
        });
    }

    // ReadIndex (§8, ADR-004): sebelum membaca, pastikan mayoritas masih mengakui node ini sebagai leader
    // dan entri dari term-nya sendiri (no-op) sudah ter-commit, agar tidak membalas data basi.
    async clientGet(key) {
        if (this.role !== ROLES.LEADER) {
            return { success: false, message: NOT_LEADER, leaderId: this.leaderId };
        }
        const term = this.term;
        const acks = await Promise.all(this.peers.map((peer) => this.replicateTo(peer)));
        const confirmed = 1 + acks.filter(Boolean).length >= this.majority();
        const committedInTerm = this.commitIndex >= 0 && this.log[this.commitIndex].term === term;

        if (this.role !== ROLES.LEADER || this.term !== term || !confirmed || !committedInTerm) {
            return { success: false, message: "Leadership not confirmed; retry" };
        }
        return { success: true, value: this.store.get(key) ?? null };
    }

    stop() {
        clearTimeout(this.electionTimer);
        clearInterval(this.hearbeatInterval);
    }

    getStatus() {
        return { 
            nodeId: this.id,
            role: this.role,
            term: this.term,
            logLength: this.log.length,
            commitIndex: this.commitIndex,
            leaderId: this.leaderId,
         };
    }
}