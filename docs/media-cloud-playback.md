# Cloud playback for review media

Status: built (2026-12-22). The owner approved the read-only signing principal, the archive
bucket with a `box-media/` prefix, and removing local copies after a verified upload.

## Goal

Agents publish review videos and screenshots with `box-proof`. These files used to be copied
into the media disk (`/mnt/data`) and served from there through `/api/raw`. They now live in
private S3. Box plays them through short-lived presigned URLs, so the box disk no longer grows
with every review.

## How it works

1. **Storage.** A file at `<root>/<path>` is stored at `s3://<bucket>/box-media/<path>`. The
   bucket blocks public access and has versioning on. Uploads use `ServerSideEncryption=AES256`,
   `ContentType` taken from the extension, and an `x-amz-meta-sha256` header. No ACL is set.
2. **Upload (`bin/box-proof`).** When `~/.config/box/media.env` names a bucket, `box-proof` runs
   its usual checks on the file. It then uploads it and downloads it again to compare SHA-256
   and size. Finally it writes a sidecar to `<root>/.box-media/<path>.json` with `{bucket,
   region, key, version_id, sha256, size, content_type, verified_at}`, and adds the same record
   to `~/.factory/artifact-archive-index/box-media/box-proof.jsonl`. No copy goes to the media
   disk. The printed Markdown is the same `sandbox:/mnt/data/<name>` link as before, so chat
   history and the client do not change. A name never overwrites different bytes, either in a
   sidecar or in the bucket.
3. **Playback (`server/cloud-media.mjs`).** When the requested path has a sidecar, `/api/raw`
   answers `302` to a presigned GET: 900-second expiry, `inline` or `attachment` disposition,
   and the sidecar's content type. `HEAD` (file-size probes) is answered from the sidecar,
   because a presigned URL is valid only for GET. `/api/resolve-paths` reports
   sidecar-backed paths as found, so links still render after the local file is gone. Paths
   without a sidecar behave as before.
4. **Signing credential.** The IAM user `box-media-reader` has a single inline policy:
   `s3:GetObject` on `arn:aws:s3:::<bucket>/box-media/*`. It has no list permission and no
   access to versions. Box reads its key from `BOX_MEDIA_READER_FILE` (default
   `~/.config/box/media-reader.env`, mode 600) each time it signs. The key never enters
   `process.env`, so agent sessions do not inherit it. Uploads use the owner's existing factory
   credential (`BOX_MEDIA_WRITER_ENV`).
5. **Existing files (`box-proof --offload PATH...`).** This uploads and verifies each file the
   same way, then hashes the local copy and the bucket object again. It deletes the local copy
   only when both match. Add `--keep-local` to upload without deleting. Files under hidden
   directories (render caches) are refused.

## Configuration

`~/.config/box/media.env` holds no secrets:

```
BOX_MEDIA_BUCKET=<bucket>
BOX_MEDIA_REGION=us-west-2
BOX_MEDIA_ROOT=/mnt/data
BOX_MEDIA_WRITER_ENV=/run/software-factory/secrets.env
```

The server reads `BOX_MEDIA_ROOT` (default `/mnt/data`) and `BOX_MEDIA_READER_FILE`. Without a
bucket, `box-proof` copies to the media disk as before. Without the reader file, sidecar-backed
paths return `503`.

## Tests

`server/cloud-media.test.mjs` covers:

- the SigV4 signer against AWS's published presigned-URL example;
- sidecar validation (only `box-media/` keys, no traversal, no hidden paths);
- a booted server that redirects sidecar paths, answers HEAD from the sidecar, still serves
  other files from disk, still requires auth, resolves cloud-backed chat links, and never logs
  the secret.
