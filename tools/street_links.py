"""Road hops between the network's lines, found and measured on the street map.

Starting from a point on one mapped line, this rides out along the streets
(data/streets.json), the legal way down one-way streets, and finds the other
lines it reaches. So a road hop follows real streets: it never jumps a river
or a railway, it knows how far it really is, and how busy its streets are
(their average streets.json cost per metre: 1 a cycle track, 1.15 a
residential street, 2.6 a main road).
"""
import heapq
import math
from collections import defaultdict

from quiet_routes import BACK, FWD

ATTACH = 35  # metres: a network point further than this from every street isn't on one


class StreetLinks:
    def __init__(self, st, nodes):
        """`st`: quiet_routes.Streets. `nodes`: the network's points, projected."""
        self.st = st
        m = len(st.a)
        self.elen = [sum(math.dist(p, q) for p, q in zip(sh, sh[1:])) for sh in st.shape]
        self.inc = defaultdict(list)  # junction -> [(edge, junction at its other end)], rideable that way
        for e in range(m):
            if st.flags[e] & FWD:
                self.inc[st.a[e]].append((e, st.b[e]))
            if st.flags[e] & BACK:
                self.inc[st.b[e]].append((e, st.a[e]))

        # Each network point sits on its nearest street: (edge, metres along it from a, metres off it).
        self.att = [None] * len(nodes)
        self.on_edge = defaultdict(list)
        for v, p in enumerate(nodes):
            best = None
            for e in st.near([p]):
                if st.cost[e] > 3.9:  # walk the bike
                    continue
                sh, along = st.shape[e], 0.0
                for q, r in zip(sh, sh[1:]):
                    vx, vy = r[0] - q[0], r[1] - q[1]
                    L2 = vx * vx + vy * vy
                    t = 0 if not L2 else max(0, min(1, ((p[0] - q[0]) * vx + (p[1] - q[1]) * vy) / L2))
                    d = math.hypot(p[0] - q[0] - t * vx, p[1] - q[1] - t * vy)
                    if d <= ATTACH and (best is None or d < best[2]):
                        best = (e, along + t * math.sqrt(L2), d)
                    along += math.sqrt(L2)
            if best:
                self.att[v] = best
                self.on_edge[best[0]].append((best[1], v, best[2]))

    def attached(self, v):
        return self.att[v] is not None

    def reach(self, src, limit):
        """Network points reachable from `src` within `limit` metres of riding:
        {point: (metres, busyness)}, busyness being the average cost per metre.
        The way taken is the one a cyclist would rather ride, not the shortest."""
        st, elen = self.st, self.elen
        e0, s0, p0 = self.att[src]
        found, best = {}, {}

        def note(v, real, cost):
            if v != src and real <= limit and (v not in best or cost < best[v]):
                best[v] = cost
                found[v] = (real, cost / real if real > 0 else 1.0)

        # Points on the same street, either way along it.
        for s, v, p in self.on_edge[e0]:
            if (s >= s0 and st.flags[e0] & FWD) or (s < s0 and st.flags[e0] & BACK):
                d = abs(s - s0)
                note(v, d + p0 + p, d * st.cost[e0] + p0 + p)
        pq = []
        if st.flags[e0] & FWD:
            d = elen[e0] - s0
            heapq.heappush(pq, (d * st.cost[e0] + p0, d + p0, st.b[e0]))
        if st.flags[e0] & BACK:
            heapq.heappush(pq, (s0 * st.cost[e0] + p0, s0 + p0, st.a[e0]))
        done = set()
        while pq:
            cost, real, u = heapq.heappop(pq)
            if u in done:
                continue
            done.add(u)
            for e, w in self.inc[u]:
                fwd = st.a[e] == u
                for s, v, p in self.on_edge[e]:
                    d = s if fwd else elen[e] - s
                    note(v, real + d + p, cost + d * st.cost[e] + p)
                nr = real + elen[e]
                if nr <= limit and w not in done:
                    heapq.heappush(pq, (cost + elen[e] * st.cost[e], nr, w))
        return found

    def measure(self, a, b, limit=3000):
        """(metres, busyness) of riding from a to b, or None."""
        if not (self.att[a] and self.att[b]):
            return None
        return self.reach(a, limit).get(b)
