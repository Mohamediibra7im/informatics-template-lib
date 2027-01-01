// In-memory limit on wrong passwords. Each try is counted before the password
// is checked, so many requests at the same moment cannot slip past it.
// Lives in one process: run a single site container.
export function createThrottle(maxAttempts: number, windowMs = 15 * 60 * 1000) {
  const attempts = new Map<string, { count: number; resetAt: number }>();

  return {
    // Counts a try. Returns 0 when allowed, else the seconds to wait.
    hit(key: string): number {
      const now = Date.now();
      // Opportunistic cleanup so the map can't grow unbounded.
      if (attempts.size > 5000) {
        for (const [k, v] of attempts) if (now > v.resetAt) attempts.delete(k);
      }
      const entry = attempts.get(key);
      if (!entry || now > entry.resetAt) {
        attempts.set(key, { count: 1, resetAt: now + windowMs });
        return 0;
      }
      if (entry.count >= maxAttempts) return Math.ceil((entry.resetAt - now) / 1000);
      entry.count += 1;
      return 0;
    },
    // Takes one try back: the password was right.
    undo(key: string) {
      const entry = attempts.get(key);
      if (entry && --entry.count <= 0) attempts.delete(key);
    },
    clear(key: string) {
      attempts.delete(key);
    },
  };
}

export function tooManyAttempts(retryAfter: number): Response {
  return Response.json(
    { error: "Too many attempts. Try again later." },
    { status: 429, headers: { "Retry-After": String(retryAfter) } }
  );
}
