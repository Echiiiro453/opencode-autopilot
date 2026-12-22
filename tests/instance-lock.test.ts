import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store";
import { acquireInstanceLock } from "../server/instance-lock";

test("banco rejeita outro supervisor enquanto o dono está vivo e permite posse após liberação", () => {
  const store = new Store(":memory:");
  try {
    const release = acquireInstanceLock(store.db);
    assert.throws(() => acquireInstanceLock(store.db), /Autopilot ativo/);
    release();
    const releaseNext = acquireInstanceLock(store.db);
    releaseNext();
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM instance_lock").get()?.total, 0);
  } finally { store.close(); }
});
