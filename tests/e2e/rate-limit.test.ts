import { strict as assert } from "node:assert";
import * as fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl } from "../helpers/reach";

const lookupsPerMinute = 300;
const hextet = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff }));

function ipv6(groups: number[]): string {
  return new URL(`http://[${groups.map((group) => group.toString(16)).join(":")}]`).hostname.slice(1, -1);
}

async function lookupStatuses(addresses: string[]): Promise<number[]> {
  const statuses: number[] = [];
  for (let start = 0; start < addresses.length; start += 20) {
    const batch = addresses.slice(start, start + 20);
    const responses = await Promise.all(batch.map((address) => fetch(`${baseUrl}/23456789`, { headers: { "cf-connecting-ip": address } })));
    statuses.push(...responses.map((response) => response.status));
  }
  return statuses;
}

test("lookups from every address in one IPv6 /64 share one limit", async () => {
  const usedNetworks = new Set<string>();
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(hextet, hextet, hextet, hextet),
      fc.array(fc.tuple(hextet, hextet, hextet, hextet), { minLength: 2 * lookupsPerMinute + 20, maxLength: 2 * lookupsPerMinute + 20 }),
      async (prefix, hosts) => {
        const neighbourPrefix = [prefix[0], prefix[1], prefix[2], prefix[3] ^ 1];
        fc.pre(!usedNetworks.has(prefix.join(":")) && !usedNetworks.has(neighbourPrefix.join(":")));
        usedNetworks.add(prefix.join(":"));
        usedNetworks.add(neighbourPrefix.join(":"));
        const statuses = await lookupStatuses(hosts.map((host) => ipv6([...prefix, ...host])));
        assert.equal(statuses.at(0), 404);
        assert.ok(statuses.includes(429));

        const neighbour = ipv6([...neighbourPrefix, 0, 0, 0, 1]);
        assert.deepEqual(await lookupStatuses([neighbour]), [404]);
      }
    ),
    { numRuns: 2, endOnFailure: true }
  );
}, 120_000);
