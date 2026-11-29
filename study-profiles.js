/* Password-encrypted study profiles, stored directly in a GitHub repository. */
(function () {
  'use strict';
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const iterations = 600000;
  function bytes64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(binary);
  }
  function un64(value) {
    return Uint8Array.from(atob(value), char => char.charCodeAt(0));
  }
  function normalizeName(input) {
    const name = String(input).normalize('NFKC').trim().toLowerCase();
    if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.-]{1,47}$/u.test(name)) throw Error('Use 2–48 letters, digits, dots, dashes or underscores for the username.');
    return name;
  }
  function connection(repo, branch, token) {
    repo = repo.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/.test(repo) || /^\.{1,2}$/.test(repo.split('/')[1])) throw Error('Enter the GitHub repository as owner/repository.');
    return {repo, branch:branch.trim(), token:token.trim()};
  }
  async function identity(input) {
    if (!globalThis.crypto?.subtle) throw Error('Open the app over HTTPS or localhost to use encrypted profiles.');
    const name = normalizeName(input);
    const hash = await crypto.subtle.digest('SHA-256', encoder.encode(name));
    return {name, id: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')};
  }
  async function keys(password, salt, id) {
    if (!password) throw Error('Enter the profile password.');
    const rawSalt = un64(salt);
    if (rawSalt.length !== 16) throw Error('Invalid profile encryption format.');
    const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({name: 'PBKDF2', salt: rawSalt, iterations, hash: 'SHA-256'}, material, {name: 'AES-GCM', length: 256}, false, ['encrypt','decrypt']);
    return {key, salt, aad: encoder.encode('spektrum-a1/profile/v1/' + id)};
  }
  async function seal(secret, data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:secret.aad}, secret.key, encoder.encode(JSON.stringify(data)));
    return {format:1, salt:secret.salt, iv:bytes64(iv), ciphertext:bytes64(new Uint8Array(bytes))};
  }
  async function unseal(secret, envelope) {
    if (envelope?.format !== 1 || envelope.salt !== secret.salt) throw Error('Unrecognized encrypted profile.');
    try {
      const iv = un64(envelope.iv);
      if (iv.length !== 12) throw Error();
      const bytes = await crypto.subtle.decrypt({name:'AES-GCM', iv, additionalData:secret.aad}, secret.key, un64(envelope.ciphertext));
      const data = JSON.parse(decoder.decode(bytes));
      if (!data.state || typeof data.state !== 'object' || !data.recordings || typeof data.recordings !== 'object') throw Error();
      return data;
    } catch { throw Error('Could not unlock the profile. Check the password and try again.'); }
  }
  async function request(config, route, options = {}) {
    const response = await fetch('https://api.github.com/repos/' + config.repo + (route ? '/' + route : ''), {
      ...options, cache:'no-store', redirect:'error', credentials:'omit', signal:AbortSignal.timeout(45000),
      headers:{Accept:'application/vnd.github+json', ...(config.token ? {Authorization:'Bearer ' + config.token} : {}), ...(options.body ? {'Content-Type':'application/json'} : {})}
    });
    if (!response.ok) {
      const message = response.status === 401 || response.status === 403 ? 'Check the device token and its repository permissions.' : (await response.json().catch(() => ({}))).message || 'Request failed.';
      throw Object.assign(Error('GitHub (' + response.status + ') ' + message), {status:response.status});
    }
    return response.json();
  }
  function route(id) { return 'contents/profiles/' + id + '.json'; }
  async function read(config, id) {
    let record;
    try { record = await request(config, route(id) + (config.branch ? '?ref=' + encodeURIComponent(config.branch) : '')); }
    catch (e) { if (e.status === 404) return null; throw e; }
    if (!/^[a-f0-9]{40,64}$/i.test(record.sha)) throw Error('Invalid GitHub file revision.');
    const blob = record.content ? record : await request(config, 'git/blobs/' + record.sha);
    return {sha:record.sha, envelope:JSON.parse(decoder.decode(un64(blob.content)))};
  }
  async function put(config, id, envelope, sha) {
    if (!config.token) throw Error('Add a GitHub token with Contents read and write access to save to this repository.');
    const result = await request(config, route(id), {method:'PUT', body:JSON.stringify({
      message:'Save encrypted study profile', ...(config.branch ? {branch:config.branch} : {}), content:bytes64(encoder.encode(JSON.stringify(envelope))), ...(sha ? {sha} : {})
    })});
    return result.content.sha;
  }
  let journalDB;
  async function database() {
    if (!journalDB) journalDB = new Promise((resolve, reject) => {
      const req = indexedDB.open('spektrum-a1-encrypted-drafts', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('drafts', {keyPath:'key'}).createIndex('scope','scope');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(error => { journalDB = null; throw error; });
    return journalDB;
  }
  async function transaction(mode, run) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', mode), result = run(tx.objectStore('drafts'));
      tx.oncomplete = () => resolve(result?.result);
      tx.onabort = tx.onerror = () => reject(tx.error || Error('Device storage unavailable.'));
    });
  }
  const journal = {
    list:scope => transaction('readonly', store => store.index('scope').getAll(scope)),
    save:row => transaction('readwrite', store => store.put(row)),
    clear:row => transaction('readwrite', store => {
      const get = store.get(row.key);
      get.onsuccess = () => { if (get.result?.envelope.iv === row.envelope.iv) store.delete(row.key); };
    })
  };
  async function access(config, username, password, initial) {
    const creating = initial !== undefined;
    if (creating && !config.token) throw Error('Add a GitHub token to create a profile in this repository.');
    const {name, id} = await identity(username);
    if (!config.branch) {
      let repo;
      try { repo = await request(config, ''); }
      catch (e) {
        if (e.status === 404 && !config.token) throw Error('Public repository not found. Check the repository or add a GitHub token for private access.');
        throw e;
      }
      if (!repo.default_branch) throw Error('Could not determine the default branch. Enter a branch in GitHub storage settings.');
      config = {...config, branch:repo.default_branch};
    }
    const remote = await read(config, id);
    if (creating && remote) throw Error('That username already exists. Choose another name or open the existing profile.');
    if (!creating && !remote) throw Error(config.token ? 'Profile not found. Check the username and repository settings.' : 'Public profile not found. Check the username or add a GitHub token for a private repository.');
    if (creating && password.length < 10) throw Error('Choose a password of at least 10 characters.');
    const secret = await keys(password, creating ? bytes64(crypto.getRandomValues(new Uint8Array(16))) : remote.envelope.salt, id);
    const scope = JSON.stringify([config.repo,config.branch,id]);
    const rows = await journal.list(scope);
    if (creating && rows.length) throw Error('This device has pending changes for that username. Use a different name for the new profile.');
    const data = creating ? initial : await unseal(secret, remote.envelope);
    const drafts = [];
    for (const row of rows) drafts.push({row, data:await unseal(secret, row.envelope)});
    const sha = creating ? await put(config, id, await seal(secret, data), null) : remote.sha;
    return {name, id, config, secret, sha, scope, data, drafts};
  }
  globalThis.StudyProfiles = {connection, identity, keys, seal, unseal, read, put, access, journal, bytes64, un64};
})();
