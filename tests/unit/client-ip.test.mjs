import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientIp } from "../../src/server/client-ip.js";

const req = (xff) => ({ headers: new Headers(xff === undefined ? {} : { "x-forwarded-for": xff }) });

describe("client address", () => {
  it("never uses the left-most entry a client can type", () => {
    assert.equal(clientIp(req("6.6.6.6, 10.0.0.1"), undefined), "10.0.0.1");
  });
  it("counts trusted proxies from the right", () => {
    assert.equal(clientIp(req("6.6.6.6, 198.51.100.7, 10.0.0.2"), "1"), "10.0.0.2");
    assert.equal(clientIp(req("6.6.6.6, 198.51.100.7, 10.0.0.2"), "2"), "198.51.100.7");
    assert.equal(clientIp(req("198.51.100.7"), "3"), "198.51.100.7");
  });
  it("falls back when the header is missing or empty", () => {
    assert.equal(clientIp(req(undefined)), "local");
    assert.equal(clientIp(req(" , ")), "local");
  });
});
