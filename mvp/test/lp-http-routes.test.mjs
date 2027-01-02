// Every RPC the app calls must have an HTTP route at the LP: the app calls it at `${url}/${method}`.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { LP_HTTP_ROUTES } from "../src/lp.mjs";

const GET = new Set(["health", "offer", "positions"]);
const BETWEEN_USERS = new Set(["renew/wanted", "renew/ready"]); // one user's app asks another's; an LP never gets it

test("each RPC the app sends to an LP has an HTTP route", () => {
  const src = fs.readdirSync(new URL("../web/src/", import.meta.url))
    .filter((f) => f.endsWith(".js"))
    .map((f) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), "utf8"))
    .join("\n");
  const called = new Set([...src.matchAll(/callLp\([^,()]+, "([a-z0-9_/]+)"/g)].map((m) => m[1]));
  assert.ok(called.has("open/strict/propose") && called.size > 10, "found the app's calls");
  for (const method of called) {
    if (BETWEEN_USERS.has(method)) continue;
    const key = `${GET.has(method) ? "GET" : "POST"} /${method}`;
    assert.equal(LP_HTTP_ROUTES[key], method, `no HTTP route ${key}`);
  }
});
