import test from 'node:test';
import assert from 'node:assert/strict';
import { RaftNode, ROLES } from './raft-node.js';

// Node dengan jaringan palsu: setiap RPC keluar dicatat di `calls` dan baru selesai
// saat test memanggil reply(response) atau fail(). Waktu dimajukan lewat t.mock.timers.
function createNode(t, { id = 'A', peers = ['B', 'C'] } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const calls = [];
  const node = new RaftNode(id, peers, {
    send: (peer, path, body) => new Promise((resolve, reject) => {
      const call = { peer, path, body, done: false };
      call.reply = (response) => { call.done = true; resolve(response); };
      call.fail = () => { call.done = true; reject(new Error('unreachable')); };
      calls.push(call);
    }),
  });
  t.after(() => node.stop());
  return { node, calls };
}

// setImmediate tidak di-mock, jadi bisa dipakai untuk menunggu rantai promise selesai.
async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

function open(calls, path) {
  return calls.filter((c) => c.path === path && !c.done);
}

async function electLeader(t, node, calls) {
  t.mock.timers.tick(300); // melewati election timeout maksimum
  await flush();
  for (const call of open(calls, '/request-vote')) call.reply({ voteGranted: true, term: call.body.term });
  await flush();
  assert.equal(node.role, ROLES.LEADER, 'precondition: node harus sudah jadi leader');
}

test('follower tanpa heartbeat memulai election dan menjadi leader setelah mayoritas vote', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);
  assert.equal(node.term, 1);
  assert.equal(node.leaderId, 'A');
});

function appendEntriesCount(calls) {
  return calls.filter((c) => c.path === '/append-entries').length;
}

test('leader yang menerima RequestVote ber-term lebih tinggi berhenti mengirim heartbeat', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);
  t.mock.timers.tick(50);
  assert.ok(appendEntriesCount(calls) > 0, 'precondition: leader mengirim heartbeat');

  node.handleRequestVote(node.term + 1, 'Z', 99, 99);
  const sentBefore = appendEntriesCount(calls);
  t.mock.timers.tick(100); // di bawah election timeout minimum, jadi node belum mulai election baru
  await flush();

  assert.equal(node.role, ROLES.FOLLOWER);
  assert.equal(appendEntriesCount(calls), sentBefore, 'node yang sudah turun tidak boleh mengirim AppendEntries');
});

test('leader yang menerima AppendEntries ber-term lebih tinggi berhenti mengirim heartbeat', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  node.handleAppendEntries({ term: node.term + 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [], leaderCommit: -1 });
  const sentBefore = appendEntriesCount(calls);
  t.mock.timers.tick(100);
  await flush();

  assert.equal(node.role, ROLES.FOLLOWER);
  assert.equal(node.leaderId, 'B');
  assert.equal(appendEntriesCount(calls), sentBefore, 'node yang sudah turun tidak boleh mengirim AppendEntries');
});

test('term yang naik lewat AppendEntries mereset votedFor', (t) => {
  const { node } = createNode(t);
  assert.equal(node.handleRequestVote(1, 'X', 99, 99), true);

  node.handleAppendEntries({ term: 2, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [], leaderCommit: -1 });

  assert.equal(node.votedFor, null, 'vote di term 1 tidak berlaku di term 2');
  assert.equal(node.handleRequestVote(2, 'C', 99, 99), true);
});

test('kandidat turun menjadi follower saat respons vote membawa term lebih tinggi', async (t) => {
  const { node, calls } = createNode(t);
  t.mock.timers.tick(300);
  await flush();
  assert.equal(node.role, ROLES.CANDIDATE);

  for (const call of open(calls, '/request-vote')) call.reply({ voteGranted: false, term: 5 });
  await flush();

  assert.equal(node.role, ROLES.FOLLOWER);
  assert.equal(node.term, 5);
});

function setEntry(term, key, value) {
  return { term, command: { type: 'set', key, value } };
}

test('voter menolak kandidat yang log-nya kurang up-to-date (paper Raft §5.4.1)', (t) => {
  const { node } = createNode(t);
  // node punya dua entri committed dari leader B: index 0 (term 1) dan index 1 (term 2)
  node.handleAppendEntries({ term: 2, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'a', 1), setEntry(2, 'b', 2)], leaderCommit: 1 });

  assert.equal(node.handleRequestVote(3, 'X', -1, 0), false, 'log kosong');
  assert.equal(node.handleRequestVote(4, 'X', 0, 1), false, 'last term lebih kecil');
  assert.equal(node.handleRequestVote(5, 'X', 0, 2), false, 'last term sama tapi log lebih pendek');
  assert.equal(node.handleRequestVote(6, 'X', 1, 2), true, 'log sama persis');
  assert.equal(node.handleRequestVote(7, 'Y', 0, 3), true, 'last term lebih besar walau log lebih pendek');
});

test('kandidat mengirim lastLogIndex dan lastLogTerm di RequestVote', async (t) => {
  const { node, calls } = createNode(t);
  node.handleAppendEntries({ term: 2, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'a', 1), setEntry(2, 'b', 2)], leaderCommit: 1 });

  t.mock.timers.tick(300);
  await flush();

  const [call] = open(calls, '/request-vote');
  assert.deepEqual(call.body, { term: 3, candidateId: 'A', lastLogIndex: 1, lastLogTerm: 2 });
});

test('vote dari election term lama yang datang terlambat tidak dihitung di election term baru', async (t) => {
  const { node, calls } = createNode(t);
  t.mock.timers.tick(300); // election term 1, respons vote ditahan
  await flush();
  const term1Votes = open(calls, '/request-vote');
  assert.equal(term1Votes[0].body.term, 1);

  node.handleRequestVote(2, 'C', 99, 99); // node turun ke term 2 dan memilih C
  t.mock.timers.tick(300); // C tidak kunjung memimpin, node memulai election term 3
  await flush();
  assert.equal(node.term, 3);

  for (const call of term1Votes) call.reply({ voteGranted: true, term: 1 });
  await flush();
  assert.notEqual(node.role, ROLES.LEADER, 'vote term 1 tidak boleh memenangkan term 3');

  for (const call of open(calls, '/request-vote')) call.reply({ voteGranted: true, term: 3 });
  await flush();
  assert.equal(node.role, ROLES.LEADER);
});

test('kandidat langsung menjadi leader saat mayoritas tercapai tanpa menunggu peer yang tidak merespons', async (t) => {
  const { node, calls } = createNode(t);
  t.mock.timers.tick(300);
  await flush();

  const voteB = open(calls, '/request-vote').find((c) => c.peer === 'B');
  voteB.reply({ voteGranted: true, term: 1 }); // C tidak pernah membalas
  await flush();

  assert.equal(node.role, ROLES.LEADER);
});

test('AppendEntries basi yang datang terlambat tidak memotong entri yang sudah cocok', (t) => {
  const { node } = createNode(t);
  const e0 = setEntry(1, 'a', 1);
  const e1 = setEntry(1, 'b', 2);
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [e0, e1], leaderCommit: -1 });
  // request lebih lama dari leader yang sama, tiba setelah request di atas
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [e0], leaderCommit: -1 });

  assert.equal(node.log.length, 2, 'entri index 1 tidak boleh hilang');
});

test('follower memotong log mulai dari entri yang konflik dengan leader', (t) => {
  const { node } = createNode(t);
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'a', 1), setEntry(1, 'b', 2)], leaderCommit: 0 });
  node.handleAppendEntries({ term: 2, leaderId: 'C', prevLogIndex: 0, prevLogTerm: 1, entries: [setEntry(2, 'c', 3)], leaderCommit: 0 });

  assert.deepEqual(node.log.map((e) => e.term), [1, 2]);
  assert.equal(node.log[1].command.key, 'c');
});

test('matchIndex tidak mundur saat balasan AppendEntries datang tidak berurutan', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  node.clientSet('k1', 'v1');
  t.mock.timers.tick(50);
  const first = open(calls, '/append-entries').find((c) => c.peer === 'B');
  node.clientSet('k2', 'v2');
  t.mock.timers.tick(50);
  const second = open(calls, '/append-entries').find((c) => c.peer === 'B' && c !== first);
  assert.ok(second.body.entries.length > first.body.entries.length, 'precondition: request kedua membawa lebih banyak entri');

  second.reply({ success: true, term: node.term });
  await flush();
  first.reply({ success: true, term: node.term });
  await flush();

  assert.equal(node.matchIndex.B, node.log.length - 1);
});

test('balasan AppendEntries yang tiba setelah leader turun diabaikan', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);
  node.clientSet('k1', 'v1');
  t.mock.timers.tick(50);
  const inFlight = open(calls, '/append-entries');

  node.handleRequestVote(node.term + 1, 'Z', 99, 99);
  for (const call of inFlight) call.reply({ success: true, term: call.body.term });
  await flush();

  assert.deepEqual(node.matchIndex, { B: -1, C: -1 }, 'node yang sudah bukan leader tidak boleh mencatat replikasi');
});

test('leader baru meng-commit entri dari term sebelumnya lewat no-op tanpa menunggu write baru', async (t) => {
  const { node, calls } = createNode(t);
  // entri dari leader B (term 1) sudah ada di node, tapi B mati sebelum memberitahu commit-nya
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'foo', 'bar')], leaderCommit: -1 });

  await electLeader(t, node, calls);
  t.mock.timers.tick(50);
  for (const call of open(calls, '/append-entries')) call.reply({ success: true, term: node.term });
  await flush();

  assert.equal(node.store.get('foo'), 'bar');
});

function track(promiseOrValue) {
  const state = { result: undefined };
  Promise.resolve(promiseOrValue).then((r) => { state.result = r; });
  return state;
}

test('set baru membalas sukses setelah entri ter-commit di mayoritas', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  const write = track(node.clientSet('k', 'v'));
  await flush();
  assert.equal(write.result, undefined, 'belum boleh membalas sebelum mayoritas mengonfirmasi');

  t.mock.timers.tick(50);
  for (const call of open(calls, '/append-entries')) call.reply({ success: true, term: node.term });
  await flush();

  assert.deepEqual(write.result, { success: true });
  assert.equal(node.store.get('k'), 'v');
});

test('set gagal jika tidak ter-commit dalam 2 detik', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  const write = track(node.clientSet('k', 'v')); // peer tidak pernah membalas
  t.mock.timers.tick(1999);
  await flush();
  assert.equal(write.result, undefined);

  t.mock.timers.tick(1);
  await flush();
  assert.equal(write.result.success, false);
});

test('set gagal jika leader turun sebelum entri ter-commit', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  const write = track(node.clientSet('k', 'v'));
  node.handleRequestVote(node.term + 1, 'Z', 99, 99);
  await flush();

  assert.equal(write.result.success, false);
});

test('get ditolak jika leader tidak bisa mengonfirmasi kepemimpinannya ke mayoritas', async (t) => {
  const { node, calls } = createNode(t);
  await electLeader(t, node, calls);

  const read = track(node.clientGet('k'));
  await flush();
  for (const call of open(calls, '/append-entries')) call.fail(); // leader terisolasi dari jaringan
  await flush();

  assert.equal(read.result.success, false);
});

test('get leader baru mengembalikan data committed dari term sebelumnya, bukan null', async (t) => {
  const { node, calls } = createNode(t);
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'foo', 'bar')], leaderCommit: -1 });
  await electLeader(t, node, calls);

  const read = track(node.clientGet('foo')); // sebelum heartbeat pertama, no-op belum ter-commit
  await flush();
  for (const call of open(calls, '/append-entries')) call.reply({ success: true, term: node.term });
  await flush();

  assert.deepEqual(read.result, { success: true, value: 'bar' });
});

test('follower tidak mereset election timer saat menolak kandidat ber-term lebih tinggi yang log-nya tertinggal', (t) => {
  t.mock.method(Math, 'random', () => 0); // election timeout tepat 150ms
  const { node } = createNode(t);
  node.handleAppendEntries({ term: 1, leaderId: 'B', prevLogIndex: -1, prevLogTerm: 0, entries: [setEntry(1, 'a', 1)], leaderCommit: 0 });

  t.mock.timers.tick(100);
  assert.equal(node.handleRequestVote(5, 'X', -1, 0), false, 'precondition: kandidat berlog kosong ditolak');
  t.mock.timers.tick(60); // 160ms sejak heartbeat terakhir

  assert.equal(node.role, ROLES.CANDIDATE, 'kandidat yang ditolak tidak boleh menunda election');
});

test('split vote: kandidat memulai election baru di term berikutnya saat timeout berikutnya', async (t) => {
  t.mock.method(Math, 'random', () => 0); // election timeout tepat 150ms
  const { node, calls } = createNode(t);
  t.mock.timers.tick(150);
  await flush();
  for (const call of open(calls, '/request-vote')) call.reply({ voteGranted: false, term: 1 }); // peer sudah memilih kandidat lain
  await flush();
  assert.equal(node.role, ROLES.CANDIDATE, 'tanpa mayoritas node tetap kandidat');

  t.mock.timers.tick(150);
  await flush();

  assert.equal(node.term, 2);
  assert.ok(open(calls, '/request-vote').every((c) => c.body.term === 2));
});
