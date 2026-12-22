// ── PHP's sort, reproduced (2026-12-21) ──────────────────────────────────────
// TheSession's API orders a tune's settings (`orderby=popular`) with an
// ORDER BY in SQL (Jeremy, 2026-12-22), and settings with the same popularity
// come out in an order the database leaves them in — not by id, not by date,
// and nowhere specified. This algorithm, run on the settings in date order,
// happens to give that order: a stable sort gets 93 tunes of 131 right, this
// one 130 (the last one explained by a week's drift in the counts), and the
// first setting of 650 more, measured against the live API. It is an
// imitation, not the same code: a change on TheSession's side (database
// version, query plan) can change the order of equal counts without notice.
//
// A port of zend_sort() from php-src, Zend/zend_sort.c (PHP-7.4 branch),
// whose own hybrid part is derived from LLVM's libc++ std::sort: an insertion
// sort up to 16 elements (with fixed networks for 2 to 5), a quicksort with a
// median pivot above. Kept line for line with the C, indices for pointers, so
// that it can be checked against it — the order of equal elements depends on
// every comparison and every swap, and any "simplification" changes it.

/** Sorts `items` in place with PHP's zend_sort and returns it. `cmp(a, b) > 0`
 *  means a goes after b — the only test the algorithm ever makes. */
export function zendSort<T>(items: T[], cmp: (a: T, b: T) => number): T[] {
  const a = items;
  const c = (x: number, y: number) => cmp(a[x]!, a[y]!);
  const swp = (x: number, y: number) => { const t = a[x]!; a[x] = a[y]!; a[y] = t; };

  const sort2 = (x: number, y: number) => { if (c(x, y) > 0) swp(x, y); };
  const sort3 = (x: number, y: number, z: number) => {
    if (!(c(x, y) > 0)) {
      if (!(c(y, z) > 0)) return;
      swp(y, z);
      if (c(x, y) > 0) swp(x, y);
      return;
    }
    if (!(c(z, y) > 0)) { swp(x, z); return; }
    swp(x, y);
    if (c(y, z) > 0) swp(y, z);
  };
  const sort4 = (x: number, y: number, z: number, w: number) => {
    sort3(x, y, z);
    if (c(z, w) > 0) {
      swp(z, w);
      if (c(y, z) > 0) {
        swp(y, z);
        if (c(x, y) > 0) swp(x, y);
      }
    }
  };
  const sort5 = (x: number, y: number, z: number, w: number, v: number) => {
    sort4(x, y, z, w);
    if (c(w, v) > 0) {
      swp(w, v);
      if (c(z, w) > 0) {
        swp(z, w);
        if (c(y, z) > 0) {
          swp(y, z);
          if (c(x, y) > 0) swp(x, y);
        }
      }
    }
  };

  /** zend_insert_sort: plain insertion for the first six, then a search that
   *  steps back two at a time. */
  const insertSort = (start: number, n: number) => {
    switch (n) {
      case 0: case 1: return;
      case 2: sort2(start, start + 1); return;
      case 3: sort3(start, start + 1, start + 2); return;
      case 4: sort4(start, start + 1, start + 2, start + 3); return;
      case 5: sort5(start, start + 1, start + 2, start + 3, start + 4); return;
    }
    const end = start + n;
    const sentry = start + 6;
    for (let i = start + 1; i < sentry; i++) {
      let j = i - 1;
      if (!(c(j, i) > 0)) continue;
      while (j !== start) {
        j--;
        if (!(c(j, i) > 0)) { j++; break; }
      }
      for (let k = i; k > j; k--) swp(k, k - 1);
    }
    for (let i = sentry; i < end; i++) {
      let j = i - 1;
      if (!(c(j, i) > 0)) continue;
      for (;;) {
        j -= 2;
        if (!(c(j, i) > 0)) {
          j++;
          if (!(c(j, i) > 0)) j++;
          break;
        }
        if (j === start) break;
        if (j === start + 1) {
          j--;
          if (c(i, j) > 0) j++;
          break;
        }
      }
      for (let k = i; k > j; k--) swp(k, k - 1);
    }
  };

  const sort = (base: number, n: number): void => {
    for (;;) {
      if (n <= 16) { insertSort(base, n); return; }
      const start = base;
      const end = start + n;
      const offset = n >> 1;
      let pivot = start + offset;
      if (n >> 10) {
        const delta = offset >> 1;
        sort5(start, start + delta, pivot, pivot + delta, end - 1);
      } else {
        sort3(start, pivot, end - 1);
      }
      swp(start + 1, pivot);
      pivot = start + 1;
      let i = pivot + 1;
      let j = end - 1;
      partition: for (;;) {
        while (c(pivot, i) > 0) {
          i++;
          if (i === j) break partition;
        }
        j--;
        if (j === i) break partition;
        while (c(j, pivot) > 0) {
          j--;
          if (j === i) break partition;
        }
        swp(i, j);
        i++;
        if (i === j) break partition;
      }
      swp(pivot, i - 1);
      if ((i - 1) - start < end - i) {
        sort(start, (i - start) - 1);
        base = i;
        n = end - i;
      } else {
        sort(i, end - i);
        n = (i - start) - 1;
      }
    }
  };

  sort(0, a.length);
  return a;
}
