# Fudge Explorer Worker

This Worker serves the Fudge Explorer UI and forwards bounded, immutable CozoDB
reads to the existing same-account `FudgeInternal` service entrypoint. It does
not hold Mnestic credentials. The Explorer is public and requires no
authentication, so every route runs its own fixed queries and none accepts a
script from the visitor: the service binding can read the whole corpus. Custom
queries go through Fudge's authenticated `query_fudge` tool.

Build and deploy:

```sh
npm run deploy
```

`GET /v1/query` returns an Explorer bundle assembled from live queries. Its
catalogue projections are deliberately not fenced to one corpus generation, so
ingestion and backfills do not prevent the Explorer from loading. Each response
is still shape-checked and rejected when truncated or malformed. The browser
uses `phase=bootstrap` to materialize a deterministic
480-capture layout while mounting only the near camera window. Each mounted
capture occupies its final aspect-ratio slot before its 640px field texture
decodes; focused captures upgrade to 1600px. Search submissions append persistent
view planes at fixed z intervals, while in-view filter changes replace the
active plane. The camera moves through those planes and outward scrolling
returns to a cached parent. The view stack, active depth, and focused capture
are URL-hash state, so browser back and forward restore the same navigation.
The browser carries `observed_generation` into `phase=details` as catalogue
lineage rather than as a live-database fence;
screenshot-pixel palettes arrive in the bootstrap and measured typography
hydrates in place. Bootstrap and detail projections may reflect adjacent corpus
generations while writes are active.
Search and filters use the complete in-memory capture metadata; filtered fields
expose exact corpus totals and render up to 480 ranked matches.

The UI uses the bounded capture-similarity and evidence routes when a visitor
opens those focused-capture actions:

```http
GET /v1/similar-fonts?familyId=109&generation=70715&limit=8
GET /v1/similar-captures?captureId=9367&generation=70715&limit=12
GET /v1/capture?captureId=10445&generation=70715
GET /v1/capture-evidence?captureId=10445&generation=70715
GET /v1/term-values?termId=typography.role.body&generation=70715
GET /v1/relation-columns?relation=capture&generation=70715
GET /v1/media/10445
```

On similarity and detail routes, `generation` is optional. A page may send its
bundle's `observed_generation`, so a newer catalogue gets its own browser cache
entry. It is not used as a global database fence, and a malformed one is
refused. `phase=details` still needs one, because it names the bundle to send.
`/v1/family-font-source` answers are public and don't depend on it, so leave it
out there: each version would be cached separately.
Font targets use exact catalogue IDs. Capture results use the target capture's
stored vector from the active screenshot index. These lookups are also
unfenced, so a follow-up read may observe a newer corpus revision. Distances
are returned without conversion to an invented similarity percentage.

Font similarity results preserve the ranked face's exact content digest, face
index, and variation coordinates. The UI sends that identity to Fudge's public
server-side PNG specimen renderer, so commercial font bodies stay private. A
candidate remains visible with an explicit reason when its specimen cannot be
rendered.

Capture images and motion clips are proxied through `/v1/media/:captureId` and
`/v1/media/:captureId.webm` so WebGL can consume them from the Explorer's
origin. Measured effects, exact term support values, and schema columns remain
available from bounded live endpoints.

The texture loader also keeps prepared, resized screenshots in browser Cache
Storage so a page refresh does not repeat full-size decoding and resizing.
Entries are lossless PNGs keyed by capture URL and requested texture size,
already flipped for WebGL. This cache expires entries after 24 hours and retains
at most 300 entries of up to 512 KiB each. Storage failures, unsupported browser
APIs, missing entries, and unreadable images fall back to the original loading
path. Original image responses continue to use the normal HTTP cache.

The deployed Explorer is:

```text
https://fudge-explorer-query-proxy.simdi.workers.dev/
```

For local development, run `npm run dev`.
