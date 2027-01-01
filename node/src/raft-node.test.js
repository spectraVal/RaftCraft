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
