# Measuring screenshot repeatability

Read-only observations for [the measurement change](https://github.com/copse-dev/agent-pane/commit/0f46444fbf6ff9bea1dc15931c444a2798f09733). The decision is to keep rendering all required screenshots.

## Sources and reproduction

The [source manifest](sources.csv) identifies the 142 retained shard artifacts. It records the run, attempt, artifact ID, upload and expiry, the archive digest reported by GitHub and the independently recomputed digest of the JSON inside. Some links expire. This selection covers 84 runs from 17–21 December 2026 UTC with only a single reported runner image. It is a convenience sample of available uploads and excludes expired or unverifiable downloads.

For each retained download, first compare the archive digest to GitHub's metadata, then check the run head, repository, attempt, shard and digest of the single JSON member. Save each JSON under a distinct artifact ID. From the candidate checkout, use the following command.

```sh
node scripts/screenshot-identity.mts measure /path/to/verified-records/*.json > report.json
```

The [full local result](report.json) contains counts by filename. Only true renders with a valid marker contribute. A second calculation grouped the underlying record hashes independently. Both gave 15 scored groups across five distinct names and no disagreements. That gives no evidence about the 1,253 singletons. There are no self-hosted or mixed observations. 128 of 142 shard markers were invalidated, affecting 18,264 of 19,583 records.

## How often an input changes

The [input churn sample](churn.json) holds the current mapping fixed. For each of six input classes, intersect the filenames in all 19,583 records. Take the last first-parent commit on main by 17:00 UTC on each day from 23 November through 21 December 2026, anchored at c0b876c9a66b06e9b48c36d0e1eae3532c8d541f. Compare Git blob IDs for paths present on both sides of each day and each seven-day interval. The file lists the endpoints, changed files and counts of continuing manifest names. It omits added and removed inputs from the change count.

Every sampled record depends on package.json. Its bytes changed between all four pairs of weekly endpoints. The package or lockfile changed across 12 of 28 daily intervals. At least one shared input changed across 18. This is a lower bound on changes for this fixed set of inputs. The manifest includes browser captures as well. The observations do not establish a historical hit rate or actual renders across four weeks.

## File hashes

- `8be10652bcf26ccdb0156fbf6b3d5e2d7adcb3dbf4a9c4988387f4b2b4f4901c` [sources.csv](sources.csv)
- `8b98a279b1b77c52cb1f049678d5fe49f3ec17a05d4feb064e0029f33fc64d60` [report.json](report.json)
- `e89d0c4d25d4e02b64a993d6f7d8f7af01ab7d0d23f12c5d5307f0a82f715af9` [churn.json](churn.json)
