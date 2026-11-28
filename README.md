# png-squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/unuserv01-lab/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/unuserv01-lab/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for [make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127) ($100 in USDC).

One program, `main.ts` (Node 22, no dependencies), answers all 8 instances of a set in one run: it reads `/input/<id>/image.png` (1280x720 RGBA) and writes `/output/<id>/image.png`, the same pixels in as few bytes as it can. Every pixel's red, green, blue and alpha decode back exactly, including a fully transparent pixel's colour.

## Method

1. **Decode** the input PNG with its own decoder (inflate + unfilter).
2. **Analyse** the pixels: opaque? grey (R = G = B)? at most 256 colours? a single fully-transparent value no opaque pixel uses?
3. **Reduce the colour type**: palette (type 3, transparent entries first, ordered by count and by luminance), grey (type 0), grey+alpha (type 4), RGB (type 2), RGBA (type 6), or a tRNS key (type 0/2) when one transparent value covers all transparency.
4. **Choose filters per row**: every row unfiltered (0), every row Paeth (4), each row its own filter by the minimum-signed-sum heuristic, or each row its own by the fewest-distinct-byte-pairs heuristic. Each plan is compressed once with zlib level 9 and the smallest complete file wins.
5. **Fall back safely**: if any step fails for an instance, the input file is copied unchanged, so the instance is still answered with a valid file.

Output discipline: bit depth 8, no interlace, colour type 0/2/3/4/6, and only the chunks IHDR, PLTE, tRNS, IDAT, IEND, each with a correct CRC, the IDAT data one zlib stream.

The work per instance is fixed — no clock reads, no randomness, no environment-dependent branching — so two runs on the same set write byte-identical files (verified: three runs, identical SHA-256 per instance).

## Practice-set results (kit scorer)

| Instance | Theme | Colour type | Bytes | Scale bytes | Points / 1000 |
|----------|-------|-------------|------:|------------:|--------------:|
| i001 | flat | 3 (palette) | 12,496 | 13,547 | 718.4 |
| i002 | rich | 2 (RGB) | 52,273 | 55,063 | 700.4 |
| i003 | alpha | 6 (RGBA) | 108,381 | 107,892 | 663.6 |
| i004 | grey | 0 (grey) | 110,409 | 110,521 | 667.3 |
| i005 | flat | 3 (palette) | 16,552 | 18,669 | 742.3 |
| i006 | rich | 2 (RGB) | 183,307 | 185,295 | 673.8 |
| i007 | alpha | 6 (RGBA) | 60,890 | 64,285 | 701.9 |
| i008 | grey | 0 (grey) | 24,900 | 26,807 | 714.1 |
| **Total** | | | **569,608** | **581,579** | **697,728 / 1,000,000** |

All 8 instances answered, `passed: 1`, every output verified decode-identical (RGBA byte-for-byte, including alpha = 0) and chunk-clean (only IHDR/PLTE/IDAT/IEND, CRCs correct). Total wall time on the practice set: ~11 s of the 60 s budget.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
