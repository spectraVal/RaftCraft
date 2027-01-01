import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, 'server.js');
const IDS = ['A', 'B', 'C'];

// Regression test untuk bug safety yang dulu terbukti di cluster nyata (lihat ADR-004 dan riwayat commit).
function startCluster(ports) {
  return ports.map((port, i) => spawn('node', [serverPath], {
    env: {
      ...process.env,
      NODE_ID: IDS[i],
      PORT: String(port),
      PEERS: ports.filter((p) => p !== port).map((p) => `localhost:${p}`).join(','),
    },
  }));
}

async function getStatus(port) {
  const res = await fetch(`http://localhost:${port}/status`);
  return res.json();
}

async function post(port, urlPath, body) {
  const res = await fetch(`http://localhost:${port}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function waitFor(conditionFn, timeoutMs = 5000, intervalMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await conditionFn();
      if (value) return value;
    } catch {
      // node belum siap -> retry
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

async function findLeader(ports) {
  return waitFor(async () => {
    const statuses = await Promise.all(ports.map(getStatus));
    const i = statuses.findIndex((s) => s.role === 'leader');
    return i >= 0 ? { port: ports[i], status: statuses[i] } : null;
  });
}

test('follower yang punya data committed tidak memberi vote ke kandidat berlog kosong', async () => {
  const ports = [6101, 6102, 6103];
  const procs = startCluster(ports);

  try {
    const leader = await findLeader(ports);
    assert.ok(leader, 'Harus ada leader dalam 5 detik');
    const write = await post(leader.port, '/client/set', { key: 'foo', value: 'bar' });
    assert.equal(write.success, true, 'Write harus ter-commit');

    const { logLength } = await getStatus(leader.port);
    const followerPort = await waitFor(async () => {
      for (const port of ports.filter((p) => p !== leader.port)) {
        if ((await getStatus(port)).logLength === logLength) return port;
      }
      return null;
    });
    assert.ok(followerPort, 'Minimal satu follower harus sudah menerima entri foo');

    const { term } = await getStatus(followerPort);
    const vote = await post(followerPort, '/request-vote', { term: term + 1, candidateId: 'X', lastLogIndex: -1, lastLogTerm: 0 });
    assert.equal(vote.voteGranted, false, 'Kandidat berlog kosong bisa menimpa data committed jika menang');
  } finally {
    for (const proc of procs) proc.kill();
  }
});

test('leader yang turun karena term lebih tinggi tidak lagi bertindak sebagai leader', async () => {
  const ports = [6201, 6202, 6203];
  const procs = startCluster(ports);

  try {
    const leader = await findLeader(ports);
    assert.ok(leader, 'Harus ada leader dalam 5 detik');
    const { nodeId, term } = leader.status;

    // Kandidat fiktif Z dengan log paling up-to-date membuat leader turun dan memberi vote ke Z di term + 10,
    // jadi tidak ada node yang sah menjadi leader dengan nodeId tersebut di term itu.
    const vote = await post(leader.port, '/request-vote', { term: term + 10, candidateId: 'Z', lastLogIndex: 99, lastLogTerm: 99 });
    assert.equal(vote.voteGranted, true, 'precondition: leader harus turun dan memberi vote ke Z');

    const start = Date.now();
    while (Date.now() - start < 300) {
      const statuses = await Promise.all(ports.map((p) => getStatus(p).catch(() => null)));
      const zombie = statuses.find((s) => s?.term === term + 10 && s.leaderId === nodeId);
      assert.equal(zombie, undefined, `Node ${zombie?.nodeId} masih menganggap ${nodeId} leader di term ${term + 10}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    for (const proc of procs) proc.kill();
  }
});
