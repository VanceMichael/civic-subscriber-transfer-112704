import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const data = JSON.parse(await readFile(new URL('../data/records.json', import.meta.url), 'utf8'));

test("双卡设备、故障轮次与原开通用量的关联", () => {
  for (const [collection, rows] of Object.entries(data)) {
    const ids = rows.map((row) => row.id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0), collection);
    assert.equal(new Set(ids).size, ids.length, collection);
  }
  for (const [collection, field, related] of [
  [
    "devices",
    "store",
    "stores"
  ],
  [
    "outages",
    "store",
    "stores"
  ],
  [
    "usage",
    "pool",
    "pools"
  ],
  [
    "allocations",
    "outage",
    "outages"
  ],
  [
    "allocations",
    "device",
    "devices"
  ],
  [
    "allocations",
    "pool",
    "pools"
  ],
  [
    "outageReplies",
    "outage",
    "outages"
  ]
]) {
    const ids = new Set(data[related].map((row) => row.id));
    for (const row of data[collection]) {
      for (const id of [row[field]].flat()) {
        assert.ok(ids.has(id), collection + '/' + row.id + '/' + field);
      }
    }
  }
  for (const [collection, id, field, expected] of [
  [
    "pools",
    "carrier-a",
    "totalMb",
    900
  ],
  [
    "usage",
    "u55-r2",
    "mb",
    505
  ],
  [
    "devices",
    "pos-k",
    "cards",
    {
      "carrier-a": "ic-50",
      "carrier-b": "ic-51"
    }
  ]
]) {
    assert.deepEqual(data[collection].find((row) => row.id === id)?.[field], expected);
  }
});

import { openPartner } from '../integration/partner.mjs';

const partner = JSON.parse(await readFile(new URL('../data/partner.json', import.meta.url), 'utf8'));

test("网络端可区别计划提交失联、受理和真实生效", async (t) => {
  const { server, url } = await openPartner();
  t.after(() => new Promise((done) => server.close(done)));
  for (const { path, method, replies } of partner.routes) {
    for (const reply of replies) {
      const pending = fetch(url + path, {
        method,
        ...(method === 'POST' || method === 'PUT' ? {
          headers: { 'content-type': 'application/json' },
          body: '{}',
        } : {}),
        signal: AbortSignal.timeout(3000),
      });
      if (reply.drop) {
        await assert.rejects(pending);
      } else {
        const response = await pending;
        assert.equal(response.status, reply.status);
        if (reply.body !== undefined) assert.deepEqual(await response.json(), reply.body);
        else assert.equal(await response.text(), '');
      }
    }
  }
  const unknown = await fetch(url + '/__unlisted__', { signal: AbortSignal.timeout(3000) });
  assert.equal(unknown.status, 404);
  assert.ok(partner.events.length > 0);
});
