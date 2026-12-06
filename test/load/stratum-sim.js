#!/usr/bin/env node
// Simulated Stratum V1 miners for load tests of the pool.
//
// node test/load/stratum-sim.js --port 3333 --addresses addresses.json [--ua NerdMinerV2/1.0]
//
// One connection per address in addresses.json. Events are written to stdout as JSON
// lines, commands are read from stdin as JSON lines:
//   {"cmd":"submit","client":3}   submit a share for the current job of client 3
//   {"cmd":"reset"}               zero the counters of the probe
//   {"cmd":"report"}              write the counters as one "report" event
//   {"cmd":"quit"}
// With --probe-ms N every miner also sends a share with a random nonce every N ms (with
// jitter) for its current job, whatever the pool has sent since. The answers are counted:
// "Job not found" is a stale share, "Duplicate share" a duplicate, "Difficulty too low" a
// share for a current job that missed the target (the expected answer when the session
// difficulty is high), true a valid share. Jobs that carry the same header data as one the
// miner got before are counted as repeated work (a source of duplicate shares).
// The shares carry a random nonce and no work: with a very low HOBBY_MINER_DIFFICULTY on
// regtest almost every share meets the network target, so the pool finds a block with it.
// The simulator does not hash; the pool and the node decide whether a share is valid.
'use strict';
const net = require('net');
const fs = require('fs');
const readline = require('readline');
const crypto = require('crypto');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const port = parseInt(args.port || '3333', 10);
const host = args.host || '127.0.0.1';
const addresses = JSON.parse(fs.readFileSync(args.addresses, 'utf8'));
const ua = args.ua || 'NerdMinerV2/1.0';
const connectGapMs = parseInt(args.gap || '0', 10);
const probeMs = parseInt(args['probe-ms'] || '0', 10);
const stats = { replies: {}, repeatedJobs: 0, notifies: 0 };
const tally = (k) => { stats.replies[k] = (stats.replies[k] || 0) + 1; };

const emit = (o) => process.stdout.write(JSON.stringify({ t: Date.now(), ...o }) + '\n');
const clients = [];

class Client {
    constructor(index, address) {
        this.index = index;
        this.address = address;
        this.buffer = '';
        this.job = null;
        this.pending = new Map();
        this.nextId = 10;
        this.connectedAt = Date.now();
        this.firstJob = false;
        this.seenWork = new Set();
        this.socket = net.createConnection({ host, port }, () => {
            if (probeMs > 0) this.startProbe();
            this.send(1, 'mining.subscribe', [ua]);
            this.send(2, 'mining.authorize', [`${address}.sim${index}`, 'x']);
        });
        this.socket.setNoDelay(true);
        this.socket.on('data', (d) => this.onData(d));
        this.socket.on('error', (e) => emit({ ev: 'error', client: index, msg: e.message }));
        this.socket.on('close', () => emit({ ev: 'closed', client: index }));
    }

    send(id, method, params) {
        this.socket.write(JSON.stringify({ id, method, params }) + '\n');
    }

    onData(d) {
        this.buffer += d.toString();
        let nl;
        while ((nl = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, nl);
            this.buffer = this.buffer.slice(nl + 1);
            if (line.trim()) this.onMessage(JSON.parse(line));
        }
    }

    onMessage(m) {
        if (m.method === 'mining.notify') {
            const [jobId, prevhash, cb1, cb2, branch, version, nbits, ntime, clean] = m.params;
            this.job = { jobId, ntime, prevhash };
            stats.notifies++;
            const work = [prevhash, cb1, cb2, branch.join(','), version, nbits, ntime].join('|');
            if (this.seenWork.has(work)) stats.repeatedJobs++;
            this.seenWork.add(work);
            if (clean) this.seenWork = new Set([work]);
            if (clean || !this.firstJob) {
                emit({ ev: 'notify', client: this.index, clean, prevhash, first: !this.firstJob, sinceConnectMs: Date.now() - this.connectedAt });
            }
            this.firstJob = true;
        } else if (m.id != null && this.pending.has(m.id)) {
            const p = this.pending.get(m.id);
            this.pending.delete(m.id);
            if (p.probe) {
                tally(m.result === true ? 'valid' : (m.error ? m.error[1] : 'error'));
                return;
            }
            emit({ ev: 'submit', client: this.index, ok: m.result === true, err: m.error ? m.error[1] : null, ms: Date.now() - p.sentAt, attempts: p.attempt });
        } else if (m.id === 2 && m.result !== true) {
            emit({ ev: 'authfail', client: this.index, err: JSON.stringify(m.error) });
        }
    }

    startProbe() {
        const tick = () => {
            if (this.socket.destroyed) return;
            if (this.job) this.submit(true);
            setTimeout(tick, probeMs * (0.5 + Math.random()));
        };
        setTimeout(tick, probeMs * Math.random());
    }

    submit(probe = false) {
        if (!this.job) return emit({ ev: 'submit', client: this.index, ok: false, err: 'no job', ms: 0, attempts: 0 });
        const id = this.nextId++;
        this.pending.set(id, { sentAt: Date.now(), attempt: 1, probe });
        const nonce = crypto.randomBytes(4).toString('hex');
        this.send(id, 'mining.submit', [`${this.address}.sim${this.index}`, this.job.jobId, '', this.job.ntime, nonce]);
    }
}

(async () => {
    for (let i = 0; i < addresses.length; i++) {
        clients.push(new Client(i, addresses[i]));
        if (connectGapMs) await new Promise((r) => setTimeout(r, connectGapMs));
    }
    emit({ ev: 'started', clients: clients.length });
})();

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const c = JSON.parse(line);
    if (c.cmd === 'submit') clients[c.client].submit();
    else if (c.cmd === 'reset') { stats.replies = {}; stats.repeatedJobs = 0; stats.notifies = 0; }
    else if (c.cmd === 'report') emit({ ev: 'report', ...stats });
    else if (c.cmd === 'quit') { clients.forEach((x) => x.socket.destroy()); process.exit(0); }
});
