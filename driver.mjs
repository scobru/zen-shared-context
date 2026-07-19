#!/usr/bin/env node
// Shared encrypted context over ZEN, keyed by a persistent per-agent keypair.
// Requires the target project to have @akaoio/zen installed (needs ZEN's index.js,
// not the browser-only zen.js, so wire.js's WS upgrade handler is registered).
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const IDENTITY_DIR = process.env.ZEN_AGENT_HOME || path.join(os.homedir(), '.claude', 'zen-agent');
const IDENTITY_FILE = path.join(IDENTITY_DIR, 'identity.json');

function peersFromEnv() {
  const raw = process.env.ZEN_PEERS;
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

async function loadZEN() {
  const zenIndex = process.env.ZEN_INDEX;
  if (!zenIndex) {
    throw new Error('Set ZEN_INDEX=/path/to/zen/index.js (the project that has @akaoio/zen installed).');
  }
  const mod = await import(pathToFileUrl(zenIndex));
  return mod.default;
}

function pathToFileUrl(p) {
  return 'file:///' + path.resolve(p).replace(/\\/g, '/');
}

function loadIdentity() {
  if (!fs.existsSync(IDENTITY_FILE)) return null;
  return JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8'));
}

function saveIdentity(pair) {
  fs.mkdirSync(IDENTITY_DIR, { recursive: true });
  fs.writeFileSync(IDENTITY_FILE, JSON.stringify(pair, null, 2), { mode: 0o600 });
}

async function getIdentity(ZEN) {
  const seed = process.env.ZEN_SEED;
  if (seed) return ZEN.pair(undefined, { seed }); // deterministic: same seed -> same pub everywhere, no file needed

  let pair = loadIdentity();
  if (!pair) {
    pair = await ZEN.pair();
    saveIdentity(pair);
  }
  return pair;
}

function connect(ZEN, peers) {
  return new ZEN({ peers, file: false, localStorage: false, axe: false });
}

function put(zen, soul, key, value) {
  return new Promise((resolve, reject) => {
    zen.get(soul).get(key).put(value, (ack) => (ack?.err ? reject(new Error(ack.err)) : resolve()));
  });
}

function once(zen, soul, key, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    zen.get(soul).get(key).once((data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);

  if (cmd === 'gen-seed') {
    console.log(JSON.stringify({ seed: crypto.randomBytes(16).toString('hex') }));
    return;
  }

  const ZEN = await loadZEN();
  const peers = peersFromEnv();

  if (cmd === 'identity') {
    const zen = connect(ZEN, []);
    const pair = await getIdentity(zen);
    const source = process.env.ZEN_SEED ? 'seed (ZEN_SEED, not persisted)' : IDENTITY_FILE;
    console.log(JSON.stringify({ pub: pair.pub, curve: pair.curve, source }, null, 2));
    return;
  }

  if (cmd === 'remember') {
    const [key, json] = args;
    if (!key || json === undefined) throw new Error('usage: remember <key> <json-value>');
    const zen = connect(ZEN, peers);
    const pair = await getIdentity(zen);
    const value = JSON.parse(json);
    const ct = await zen.encrypt(value, pair);
    await put(zen, `agents/${pair.pub}/memory`, key, ct);
    await wait(1500); // let AXE propagate to the relay before the process exits
    console.log(JSON.stringify({ ok: true, pub: pair.pub, key }));
    return;
  }

  if (cmd === 'recall') {
    const [key] = args;
    const pubFlagIdx = args.indexOf('--pub');
    const ownerPub = pubFlagIdx >= 0 ? args[pubFlagIdx + 1] : null;
    if (!key) throw new Error('usage: recall <key> [--pub <ownerPub>]');
    const zen = connect(ZEN, peers);
    const pair = await getIdentity(zen);
    const owner = ownerPub || pair.pub;
    const ct = await once(zen, `agents/${owner}/memory`, key);
    if (ct === undefined) throw new Error('no value found (relay unreachable, wrong key, or not yet propagated)');
    const value = await zen.decrypt(ct, pair);
    console.log(JSON.stringify(value, null, 2));
    return;
  }

  if (cmd === 'share') {
    const [peerPub, key, json] = args;
    if (!peerPub || !key || json === undefined) throw new Error('usage: share <peerPub> <key> <json-value>');
    const zen = connect(ZEN, peers);
    const pair = await getIdentity(zen);
    const shared = await ZEN.secret({ pub: peerPub, curve: pair.curve }, pair);
    const value = JSON.parse(json);
    const ct = await zen.encrypt(value, { priv: shared, curve: pair.curve });
    await put(zen, `agents/${pair.pub}/share/${peerPub}`, key, ct);
    await wait(1500);
    console.log(JSON.stringify({ ok: true, from: pair.pub, to: peerPub, key }));
    return;
  }

  if (cmd === 'accept') {
    const [ownerPub, key] = args;
    if (!ownerPub || !key) throw new Error('usage: accept <ownerPub> <key>');
    const zen = connect(ZEN, peers);
    const pair = await getIdentity(zen);
    const shared = await ZEN.secret({ pub: ownerPub, curve: pair.curve }, pair);
    const ct = await once(zen, `agents/${ownerPub}/share/${pair.pub}`, key);
    if (ct === undefined) throw new Error('no shared value found (relay unreachable, wrong key, or not yet propagated)');
    const value = await zen.decrypt(ct, { priv: shared, curve: pair.curve });
    console.log(JSON.stringify(value, null, 2));
    return;
  }

  throw new Error('usage: driver.mjs <identity|remember|recall|share|accept> ...');
}

main()
  .then(() => process.exit(0)) // ZEN keeps WS/multicast sockets open — process won't exit on its own
  .catch((e) => {
    console.error('FAILED:', e.message || e);
    process.exit(1);
  });
