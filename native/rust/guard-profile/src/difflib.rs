//! Byte-for-byte behaviour of CPython 3 `difflib.SequenceMatcher` with
//! `autojunk=False` and no junk predicate, limited to the ratio we need.

/// Keep the earliest (a, b) pair on ties, as SequenceMatcher does.
/// Only equal bytes can extend the diagonal from the previous row.
pub fn ratio(a: &[u8], b: &[u8]) -> f64 {
    if a == b { return 1.0; }
    let mut positions: [Vec<usize>; 256] = std::array::from_fn(|_| Vec::new());
    for (j, &byte) in b.iter().enumerate() {
        positions[byte as usize].push(j);
    }
    let mut row = vec![(0, 0); b.len() + 1];
    let mut ranges = vec![(0, a.len(), 0, b.len())];
    let mut total = 0;
    while let Some((alo, ahi, blo, bhi)) = ranges.pop() {
        row[blo..=bhi].fill((0, 0));
        let (mut x, mut y, mut best) = (0, 0, 0);
        for (i, &byte) in a.iter().enumerate().take(ahi).skip(alo) {
            // Descending indices keep the previous diagonal intact.
            for &j in positions[byte as usize].iter().rev() {
                if j < blo { break }
                if j >= bhi { continue }
                let (last, len) = row[j];
                let n = if last == i { len + 1 } else { 1 };
                row[j + 1] = (i + 1, n);
                let start = (i + 1 - n, j + 1 - n);
                if n > best || (n == best && start < (x, y)) {
                    (x, y) = start;
                    best = n;
                }
            }
        }
        if best == 0 { continue }
        total += best;
        if alo < x && blo < y { ranges.push((alo, x, blo, y)); }
        if x + best < ahi && y + best < bhi { ranges.push((x + best, ahi, y + best, bhi)); }
    }
    (2 * total) as f64 / (a.len() + b.len()) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identical_is_one() {
        assert_eq!(ratio(b"abc", b"abc"), 1.0);
        assert_eq!(ratio(b"", b""), 1.0);
    }

    #[test]
    fn empty_side_is_zero() {
        assert_eq!(ratio(b"abc", b""), 0.0);
    }

    #[test]
    fn matches_known_python_values() {
        assert_eq!(ratio(b"abcd", b"bcde"), 0.75);
        assert_eq!(ratio(b"abcd", b"abxd"), 0.75);
    }
}
