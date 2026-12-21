# Proposal: cloud playback for review media

Status: proposal. Nothing here is built yet. It needs three decisions from the owner, listed at
the end.

## Goal

Agents stage review videos and screenshots with `~/bin/box-proof`, which copies them into
`/mnt/data` (2 GiB cap, 50 MiB per task and revision). Box plays them from that disk through
`/api/raw`. Large media should live in private S3 instead. Box should play it through short-lived
presigned URLs, so the box disk stops growing with every review.

## Facts this design rests on

- `s3://factory-cold-archive-103002841599` (us-west-2) blocks all public access. Its only
  lifecycle rule aborts incomplete multipart uploads, so objects never move to a storage class
  that cannot stream. `session-archive.py` already writes there with SSE-S3 and checks the
  bucket settings before each upload.
- The only AWS credential on the host is the owner's IAM user, loaded from
  `/run/software-factory/secrets.env`. The Box server deliberately does not inherit provider
  credentials, so agent sessions it starts never see them.
- A presigned GET is computed locally. It contacts AWS only when the browser fetches it. Safari
  plays H.264 MP4 from a presigned URL with range requests, and `box-proof` already enforces
  H.264 `yuv420p` with `+faststart`.

## Design

1. **Storage.** Use the prefix `box-media/<task>/<revision>/<label>.<ext>` in the archive
   bucket, or a dedicated private bucket if the owner prefers separate billing and policy. Set
   `ServerSideEncryption=AES256` and `ContentType` from the extension. Never set an ACL.
2. **Upload (`box-proof --cloud`).** After the existing validation, upload the staged file and
   `head_object` it. Then download it and compare its SHA-256 with the local copy. Record
   `{key, version_id, sha256, size}` in `/mnt/data/.box-media/<name>.json`. Print the same
   `sandbox:/mnt/data/<name>` Markdown as today, so chat history does not change.
3. **Playback.** In `/api/raw`, when a requested `/mnt/data` file has a sidecar, answer `302` to
   a presigned GET (`VersionId` pinned, 15-minute expiry,
   `ResponseContentDisposition=inline`). Without a sidecar, behavior is unchanged. The
   sidecar's existence is the routing rule, so a missing local copy still plays.
4. **Signing credential.** Sign with a dedicated IAM principal that may only call
   `s3:GetObject` on `box-media/*`. Box reads just those two keys from a root-owned file at
   signing time and never puts them in `process.env`, which keeps them out of agent sessions.
   The upload side keeps using the owner's existing factory credential.
5. **Local cleanup.** A separate, explicit command (`box-proof --release <name>`) re-verifies
   the remote SHA-256 and then removes the local copy. It never runs automatically and never
   touches files that predate this feature.

## Tests to add when it is built

- `/api/raw` redirects only for sidecar-backed files and keeps serving others from disk.
- The redirect URL carries the version id, a 900-second expiry and no credential other than
  the signature.
- A fake S3 endpoint (local HTTP server checking SigV4) serves the video and WebKit plays it
  at 1440 and 390.

## Decisions needed

1. **Signing credential.** Create a read-only IAM principal for `box-media/*` and let the Box
   server read it. This is an infra and secrets change.
2. **Bucket.** Reuse the archive bucket with a `box-media/` prefix, or create a dedicated
   private bucket.
3. **Local copies.** The legal hold of 2026-11-19 forbids deleting files. Should `--release`
   wait until the hold lifts, or apply to new media only once counsel agrees?
