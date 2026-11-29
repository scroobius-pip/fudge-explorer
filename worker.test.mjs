import assert from "node:assert/strict";
import test from "node:test";

import worker from "./worker.js";

test("serves non-query routes through the asset binding", async () => {
  const response = await worker.fetch(new Request("https://proxy.test/"), {
    ASSETS: { fetch: async () => new Response("explorer", { status: 200 }) },
  });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "explorer");
});

test("proxies capture media through the Explorer origin", async (t) => {
  let upstreamUrl;
  t.mock.method(globalThis, "fetch", async (request) => {
    upstreamUrl = String(request);
    return new Response("image-bytes", {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  });

  const response = await worker.fetch(
    new Request("https://proxy.test/v1/media/11116"),
    {},
  );

  assert.equal(upstreamUrl, "https://pin.fontofweb.com/11116");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.match(response.headers.get("cache-control"), /max-age=86400/);
  assert.equal(await response.text(), "image-bytes");
});

test("returns up to one hundred public semantic matches", async () => {
  let forwarded;
  const rows = Array.from({ length: 100 }, (_, index) => [
    index + 1,
    index / 100,
    `Capture ${index + 1}`,
    "https://example.com",
    `/${index + 1}`,
    "semantic_text",
  ]);
  const env = {
    SEMANTIC_TEXT_RATE_LIMITER: {
      limit: async () => ({ success: true }),
    },
    FUDGE_SERVICE: {
      async fetch(request) {
        forwarded = {
          url: request.url,
          body: await request.json(),
        };
        return Response.json({
          observedGeneration: 77,
          result: {
            headers: [
              "capture_id",
              "distance",
              "title",
              "origin",
              "path",
              "match_type",
            ],
            rows,
          },
          truncated: false,
        });
      },
    },
  };
  const response = await worker.fetch(
    new Request("https://proxy.test/v1/semantic-search/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "editorial pricing" }),
    }),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, {
    url: "https://fudge.internal/v1/internal/corpus/semantic-search/text",
    body: { query: "editorial pricing" },
  });
  assert.equal(body.results.length, 100);
  assert.equal(body.results[99].captureId, 100);
});

test("never runs a script sent by the visitor", async () => {
  let calls = 0;
  const env = {
    FUDGE_SERVICE: {
      fetch: async () => {
        calls += 1;
        return Response.json({});
      },
    },
  };
  const body = JSON.stringify({ script: "?[id] := *capture{id}" });

  for (const path of ["/v1/query", "/v1/query?phase=bootstrap"]) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await worker.fetch(
        new Request(`https://proxy.test${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "GET, OPTIONS");
    }
  }
  const inUrl = await worker.fetch(
    new Request(
      `https://proxy.test/v1/query?phase=bootstrap&script=${encodeURIComponent("?[id] := *capture{id}")}`,
    ),
    env,
  );
  assert.equal(inUrl.status, 400);
  assert.equal(calls, 0);
});

test("fails closed when the private service binding is absent", async () => {
  const response = await worker.fetch(
    new Request("https://proxy.test/v1/query?phase=bootstrap"),
    {},
  );

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "corpus_service_unavailable",
  });
});

test("only enables CORS for the configured Explorer origin", async () => {
  const env = {};
  const response = await worker.fetch(
    new Request("https://proxy.test/v1/query", {
      method: "OPTIONS",
      headers: { origin: "https://proxy.test" },
    }),
    env,
  );
  const rejected = await worker.fetch(
    new Request("https://proxy.test/v1/query", {
      method: "OPTIONS",
      headers: { origin: "https://attacker.example" },
    }),
    env,
  );

  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get("access-control-allow-origin"),
    "https://proxy.test",
  );
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get("access-control-allow-origin"), null);
});

test("requires an explicit Explorer phase for GET /v1/query", async () => {
  const { EXPLORER_QUERIES } = await import("./explorer-bundle.js");
  const serviceCalls = [];
  const env = {
    FUDGE_SERVICE: {
      async fetch(request) {
        const body = await request.json();
        if (body.script.includes("count(capture_id)")) {
          serviceCalls.push(body);
          return Response.json({
            observedGeneration: 77,
            returnedRows: 1,
            truncated: false,
            result: { headers: ["count(capture_id)"], rows: [[0]] },
          });
        }
        const spec = Object.values(EXPLORER_QUERIES).find(
          (candidate) => candidate.script === body.script,
        );
        assert.ok(spec);
        serviceCalls.push(body);
        return Response.json({
          observedGeneration: 77,
          returnedRows: 0,
          truncated: false,
          result: { headers: spec.headers, rows: [] },
        });
      },
    },
  };
  const response = await worker.fetch(
    new Request("https://proxy.test/v1/query", {
      method: "GET",
      headers: {
        origin: "https://proxy.test",
      },
    }),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.deepEqual(body, { error: "explorer_phase_required" });
  assert.equal(serviceCalls.length, 0);
});

test("serves unfenced bootstrap and detail phases", async () => {
  const {
    EXPLORER_BOOTSTRAP_QUERY_NAMES,
    EXPLORER_DEFERRED_QUERY_NAMES,
    EXPLORER_QUERIES,
  } = await import("./explorer-bundle.js");
  const calls = [];
  const env = serviceEnv(async (request) => {
    const body = await request.json();
    if (body.script.includes("count(capture_id)")) {
      calls.push({
        name: "captureCount",
        expectedGeneration: body.expectedGeneration,
      });
      return queryResponse(["count(capture_id)"], [[0]]);
    }
    const name = Object.entries(EXPLORER_QUERIES).find(
      ([, spec]) => spec.script === body.script,
    )?.[0];
    assert.ok(name);
    calls.push({ name, expectedGeneration: body.expectedGeneration });
    return queryResponse(EXPLORER_QUERIES[name].headers, []);
  });

  const bootstrapResponse = await worker.fetch(
    new Request("https://phase-proxy.test/v1/query?phase=bootstrap"),
    env,
  );
  const bootstrap = await bootstrapResponse.json();
  assert.equal(bootstrapResponse.status, 200);
  assert.ok(
    Number(bootstrapResponse.headers.get("x-uncompressed-content-length")) > 0,
  );
  assert.deepEqual(
    calls.map((call) => call.name).sort(),
    ["captureCount", ...EXPLORER_BOOTSTRAP_QUERY_NAMES].sort(),
  );
  assert.equal(
    calls.find((call) => call.name === "captureCount").expectedGeneration,
    undefined,
  );
  assert.deepEqual(bootstrap.data.text_styles, []);

  calls.length = 0;
  const detailsResponse = await worker.fetch(
    new Request(
      "https://phase-proxy.test/v1/query?phase=details&generation=77",
    ),
    env,
  );
  const details = await detailsResponse.json();
  assert.equal(detailsResponse.status, 200);
  assert.deepEqual(
    calls.map((call) => call.name).sort(),
    [...EXPLORER_DEFERRED_QUERY_NAMES].sort(),
  );
  assert.ok(calls.every((call) => call.expectedGeneration === undefined));
  assert.equal(details.data.observed_generation, 77);
});

test("serves generation-keyed compressed corpus artifacts without live queries", async () => {
  const bootstrap = {
    data: { observed_generation: 77, captures: [] },
  };
  const details = {
    data: {
      observed_generation: 77,
      assignments: [],
      backgrounds: [],
      text_styles: [],
      hist_fonts: [],
    },
    legacyColors: {},
  };
  const compress = async (value) => {
    const stream = new Blob([JSON.stringify(value)])
      .stream()
      .pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };
  const bootstrapBytes = await compress(bootstrap);
  const detailsBytes = await compress(details);
  const manifest = {
    contractVersion: "fudge-explorer-artifact-v6",
    generation: 77,
    builtAt: new Date().toISOString(),
    bootstrap: {
      key: "explorer/corpus/v3/77/bootstrap.json.gz",
    },
    details: {
      key: "explorer/corpus/v3/77/details.json.gz",
    },
  };
  const objects = new Map([
    ["explorer/corpus/v3/current.json", JSON.stringify(manifest)],
    [manifest.bootstrap.key, bootstrapBytes],
    [manifest.details.key, detailsBytes],
  ]);
  const bucket = {
    async get(key) {
      const value = objects.get(key);
      if (value == null) return null;
      if (key.endsWith("current.json")) {
        return { json: async () => JSON.parse(value) };
      }
      const bytes = value;
      return {
        body: new Blob([bytes]).stream(),
        size: bytes.byteLength,
        httpEtag: `"${key}"`,
        customMetadata: {
          uncompressedBytes: String(
            key.includes("bootstrap")
              ? JSON.stringify(bootstrap).length
              : JSON.stringify(details).length,
          ),
        },
        writeHttpMetadata(headers) {
          headers.set("content-type", "application/json");
          headers.set("content-encoding", "gzip");
        },
      };
    },
  };
  let liveQueries = 0;
  const env = {
    CORPUS_ARTIFACTS: bucket,
    FUDGE_SERVICE: {
      async fetch() {
        liveQueries += 1;
        throw new Error("unexpected live query");
      },
    },
  };
  const read = async (url) => {
    const response = await worker.fetch(new Request(url), env);
    const decompressed = response.body.pipeThrough(
      new DecompressionStream("gzip"),
    );
    return {
      response,
      body: JSON.parse(await new Response(decompressed).text()),
    };
  };

  const bootstrapResult = await read(
    "https://artifact.test/v1/query?phase=bootstrap",
  );
  const detailsResult = await read(
    "https://artifact.test/v1/query?phase=details&generation=77",
  );

  assert.equal(bootstrapResult.response.status, 200);
  assert.equal(
    bootstrapResult.response.headers.get("x-fudge-corpus-source"),
    "artifact",
  );
  assert.deepEqual(bootstrapResult.body, bootstrap);
  assert.deepEqual(detailsResult.body, details);
  assert.equal(liveQueries, 0);
});

test("builds and persists missing corpus artifacts before serving them", async () => {
  const { EXPLORER_QUERIES } = await import("./explorer-bundle.js");
  const stored = new Map();
  const bucket = {
    async get(key) {
      const entry = stored.get(key);
      if (!entry) return null;
      if (key.endsWith("current.json")) {
        return { json: async () => JSON.parse(entry.value) };
      }
      const bytes = entry.value;
      return {
        body: new Blob([bytes]).stream(),
        size: bytes.byteLength,
        httpEtag: `"${key}"`,
        customMetadata: entry.options?.customMetadata,
        writeHttpMetadata(headers) {
          headers.set("content-type", "application/json");
          headers.set("content-encoding", "gzip");
        },
      };
    },
    async put(key, value, options) {
      stored.set(key, { value, options });
    },
  };
  let liveQueries = 0;
  const env = {
    CORPUS_ARTIFACTS: bucket,
    FUDGE_SERVICE: {
      async fetch(request) {
        liveQueries += 1;
        const body = await request.json();
        if (body.script.includes("count(capture_id)")) {
          return queryResponse(["count(capture_id)"], [[0]]);
        }
        const spec = Object.values(EXPLORER_QUERIES).find(
          (candidate) => candidate.script === body.script,
        );
        assert.ok(spec);
        return queryResponse(spec.headers, []);
      },
    },
  };

  const first = await worker.fetch(
    new Request("https://artifact-build.test/v1/query?phase=bootstrap"),
    env,
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-fudge-corpus-source"), "artifact");
  assert.ok(stored.has("explorer/corpus/v3/current.json"));
  assert.ok(stored.has("explorer/corpus/v3/77/bootstrap.json.gz"));
  assert.ok(stored.has("explorer/corpus/v3/77/details.json.gz"));
  assert.ok(liveQueries > 0);

  const queriesAfterBuild = liveQueries;
  const details = await worker.fetch(
    new Request(
      "https://artifact-build.test/v1/query?phase=details&generation=77",
    ),
    env,
  );
  assert.equal(details.status, 200);
  assert.equal(details.headers.get("x-fudge-corpus-source"), "artifact");
  assert.equal(liveQueries, queriesAfterBuild);
});

test("serves details even when the catalogue generation is stale", async () => {
  const { EXPLORER_QUERIES } = await import("./explorer-bundle.js");
  let calls = 0;
  const env = serviceEnv(async (request) => {
    const body = await request.json();
    calls += 1;
    if (body.script.includes("count(capture_id)")) {
      return queryResponse(["count(capture_id)"], [[0]]);
    }
    const spec = Object.values(EXPLORER_QUERIES).find(
      (candidate) => candidate.script === body.script,
    );
    return queryResponse(spec.headers, []);
  });
  const stale = await worker.fetch(
    new Request(
      "https://phase-rotation.test/v1/query?phase=details&generation=999",
    ),
    env,
  );
  assert.equal(stale.status, 200);
  assert.ok(calls > 0);
});

test("rejects malformed Explorer phase requests before querying", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
  });
  const urls = [
    "https://phase-invalid.test/v1/query?phase=unknown",
    "https://phase-invalid.test/v1/query?phase=bootstrap&generation=77",
    "https://phase-invalid.test/v1/query?phase=details",
    "https://phase-invalid.test/v1/query?phase=details&generation=0",
  ];
  for (const url of urls) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "invalid_explorer_phase",
    });
  }
  assert.equal(calls, 0);
});

/** The named_font_similarity operation's columns, as the API worker returns them. */
const NAMED_SIMILARITY_HEADERS = [
  "rank", "target_family", "family_id", "family_name",
  "designer_id", "designer_name", "designer_url", "vendor_id", "vendor_name", "vendor_url",
  "content_sha256", "face_index", "variation_coordinates",
  "visual_distance", "metric_distance", "common_glyphs",
  "monospace_mismatch", "italic_mismatch", "generic_class",
  "license_expression", "license_status", "license_url",
  "eligible_for_free_alternatives", "license_asserted_at",
  "agent_licence_kind", "agent_licence_party", "agent_licence_url",
  "agent_licence_checked_at",
];

function namedSimilarityRow(overrides) {
  const values = {
    rank: 1, target_family: "Inter", family_id: 1692, family_name: "Open Runde",
    face_index: 0, variation_coordinates: bytes(0), visual_distance: 0.003,
    metric_distance: 0.0013, common_glyphs: 88, monospace_mismatch: false,
    italic_mismatch: false, ...overrides,
  };
  return NAMED_SIMILARITY_HEADERS.map((name) => values[name] ?? null);
}

test("serves exact-ID font similarity through a bounded route", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      NAMED_SIMILARITY_HEADERS,
      [
        namedSimilarityRow({ content_sha256: bytes(32) }),
      ],
    );
  });

  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-fonts?familyId=109&generation=77&limit=6",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.script, "::fudge named_font_similarity");
  assert.deepEqual(Object.keys(forwarded.parameters).sort(), ["family_id", "result_limit"]);
  assert.equal(forwarded.parameters.family_id, 109);
  assert.equal(forwarded.parameters.result_limit, 6);
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.equal(forwarded.maxRows, 6);
  assert.deepEqual(body.target, {
    familyId: 109,
    familyName: "Inter",
    previewUrl:
      "https://api.withfudge.com/v1/font-previews/109?sample=Hamburgefontsiv+0123456789&width=768",
  });
  assert.deepEqual(body.results[0], {
    rank: 1,
    familyId: 1692,
    familyName: "Open Runde",
    candidateIdentity: {
      contentSha256: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      faceIndex: 0,
      variationCoordinates: "",
    },
    previewUrl:
      "https://api.withfudge.com/v1/font-previews/1692?contentSha256=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&faceIndex=0&variationCoordinates=&sample=Hamburgefontsiv+0123456789&width=768",
    visualDistance: 0.003,
    metricDistance: 0.0013,
    commonGlyphs: 88,
    monospaceMismatch: false,
    italicMismatch: false,
  });
});

test("serves captured-font similarity through the shared managed operation", async () => {
  let forwarded;
  const headers = [
    "rank", "target_family", "family_id", "family_name", "content_sha256", "face_index",
    "variation_coordinates", "visual_distance", "metric_distance", "common_glyphs",
    "monospace_mismatch", "italic_mismatch", "generic_class", "license_expression",
  ];
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(headers, [
      [1, "BtSans", 1692, "Open Runde", bytes(32), 0, bytes(0), 0.003, 0.0013, 88, false, false, "sans", null],
    ]);
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-captured-fonts?captureId=10473&observationIndex=0&generation=77&limit=6",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.script, "::fudge captured_font_similarity");
  assert.deepEqual(forwarded.parameters, { capture_id: 10473, observation_index: 0, result_limit: 6 });
  assert.equal(body.target.familyName, "BtSans");
  assert.equal(body.results[0].familyId, 1692);
  assert.equal(body.results[0].familyName, "Open Runde");
  assert.equal(body.results[0].commonGlyphs, 88);
});

test("fails closed when font similarity omits an exact preview identity", async () => {
  const env = serviceEnv(async () =>
    queryResponse(
      NAMED_SIMILARITY_HEADERS,
      [
        namedSimilarityRow({ content_sha256: bytes(31) }),
      ],
    ),
  );
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-fonts?familyId=109&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, "similarity_query_failed");
});

test("serves a retained unresolved captured font as a searchable entity", async () => {
  const requests = [];
  const env = serviceEnv(async (request) => {
    const body = await request.json();
    requests.push(body);
    if (requests.length === 1) {
      return queryResponse(
        [
          "capture_id",
          "observation_index",
          "declared_family",
          "computed_css_stack",
          "acquisition_index",
          "state",
          "failure_code",
        ],
        [
          [
            11201,
            0,
            "GeistSans",
            "GeistSans, GeistSans Fallback, Sans-serif",
            0,
            "searchable",
            "",
          ],
        ],
      );
    }
    return queryResponse(
      [
        "acquisition_index",
        "content_sha256",
        "face_index",
        "variation_coordinates",
        "descriptor_schema_id",
        "metadata_family",
        "metadata_subfamily",
        "typographic_family",
        "full_name",
        "postscript_name",
        "vendor_name",
        "version_string",
        "axis_count",
        "resolution_state",
        "logical_face_id",
        "canonical_family_id",
        "canonical_family_name",
      ],
      [
        [
          0,
          bytes(32),
          0,
          bytes(0),
          "swash-coverage-aware-glyph-hog-rank-blend-v2-experimental",
          "Geist",
          "Regular",
          null,
          "Geist Regular",
          "Geist-Regular",
          "Vercel",
          "Version 1.800",
          1,
          "unresolved",
          null,
          null,
          null,
        ],
      ],
    );
  });

  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/captured-font?captureId=11201&observationIndex=0&generation=77",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].parameters, {
    capture_id: 11201,
    observation_index: 0,
  });
  assert.equal(requests[0].expectedGeneration, undefined);
  assert.equal(requests[1].expectedGeneration, undefined);
  assert.match(requests[1].script, /primary_font_face_metadata_observation/);
  assert.match(requests[1].script, /acquired_face\[max\(acquisition_index\)/);
  assert.equal(body.pipeline.state, "searchable");
  assert.equal(body.observation.declaredFamily, "GeistSans");
  assert.equal(
    body.previewUrl,
    "https://api.withfudge.com/v1/font-previews/captures/11201/observations/0?sample=Hamburgefontsiv+0123456789&width=768",
  );
  assert.equal(body.faces[0].metadata.family, "Geist");
  assert.equal(body.faces[0].metadata.version, "Version 1.800");
  assert.deepEqual(body.faces[0].resolution, {
    state: "unresolved",
    logicalFaceId: null,
    familyId: null,
    familyName: null,
  });
});

test("serves visual candidates for an unresolved captured font", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      [
        "rank",
        "target_family",
        "family_id",
        "family_name",
        "content_sha256",
        "face_index",
        "variation_coordinates",
        "visual_distance",
        "metric_distance",
        "common_glyphs",
        "monospace_mismatch",
        "italic_mismatch",
      ],
      [
        [
          1,
          "GeistSans",
          135,
          "Geist",
          bytes(32),
          0,
          bytes(0),
          0.00039,
          0.00011,
          88,
          false,
          false,
        ],
      ],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-captured-fonts?captureId=11201&observationIndex=0&generation=77&limit=8",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.parameters.capture_id, 11201);
  assert.equal(forwarded.parameters.observation_index, 0);
  assert.equal(forwarded.parameters.result_limit, 8);
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.equal(body.target.familyName, "GeistSans");
  assert.equal(body.results[0].familyId, 135);
  assert.equal(body.results[0].familyName, "Geist");
  assert.deepEqual(body.results[0].candidateIdentity, {
    contentSha256: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
    faceIndex: 0,
    variationCoordinates: "",
  });
});

test("returns retained face metadata before a visual descriptor is ready", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
    if (calls === 1) {
      return queryResponse(
        [
          "capture_id",
          "observation_index",
          "declared_family",
          "computed_css_stack",
          "acquisition_index",
          "state",
          "failure_code",
        ],
        [
          [
            11187,
            1,
            "Albert Sans Variable",
            "Albert Sans Variable, sans-serif",
            1,
            "acquired_without_active_descriptor",
            "",
          ],
        ],
      );
    }
    return queryResponse(
      [
        "acquisition_index",
        "content_sha256",
        "face_index",
        "variation_coordinates",
        "descriptor_schema_id",
        "metadata_family",
        "metadata_subfamily",
        "typographic_family",
        "full_name",
        "postscript_name",
        "vendor_name",
        "version_string",
        "axis_count",
        "resolution_state",
        "logical_face_id",
        "canonical_family_id",
        "canonical_family_name",
      ],
      [
        [
          1,
          bytes(32),
          0,
          bytes(0),
          null,
          "Albert Sans",
          "Regular",
          null,
          "Albert Sans Regular",
          "AlbertSans-Regular",
          null,
          "Version 1",
          1,
          "unresolved",
          null,
          null,
          null,
        ],
      ],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/captured-font?captureId=11187&observationIndex=1&generation=77",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.equal(body.pipeline.state, "acquired_without_active_descriptor");
  assert.equal(body.faces[0].descriptorSchemaId, null);
  assert.equal(body.faces[0].metadata.family, "Albert Sans");
  assert.match(body.previewUrl, /\/captures\/11187\/observations\/1/);
});

test("serves explicit face-linked usage evidence for a catalogue family", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      ["capture_id", "observation_index", "declared_family", "usage_evidence"],
      [[11116, 0, "GeistSans", "confirmed_captured_face"]],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/family-font-usage?familyId=135&generation=77&limit=200",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.match(forwarded.script, /state: 'confirmed'/);
  assert.match(forwarded.script, /primary_font_similarity_attempt/);
  assert.match(forwarded.script, /capture_historical_font_attribution/);
  assert.deepEqual((await response.json()).results, [
    {
      captureId: 11116,
      observationIndex: 0,
      declaredFamily: "GeistSans",
      usageEvidence: "confirmed_captured_face",
    },
  ]);
});

test("rejects malformed captured font requests before querying", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
  });
  const urls = [
    "https://proxy.test/v1/captured-font?captureId=11201&observationIndex=-1&generation=77",
    "https://proxy.test/v1/captured-font?captureId=0&observationIndex=0&generation=77",
    "https://proxy.test/v1/similar-captured-fonts?captureId=11201&observationIndex=0&generation=0",
    "https://proxy.test/v1/family-font-usage?familyId=Geist&generation=77",
  ];
  for (const url of urls) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 400);
  }
  assert.equal(calls, 0);
});

test("does not require the private observation-locator relation for captured font status", async () => {
  const env = serviceEnv(async (request) => {
    const body = await request.json();
    assert.doesNotMatch(body.script, /primary_pin_font_observation_locator/);
    assert.match(
      body.script,
      /not has_source\[declared_family, computed_css_stack\]/,
    );
    return queryResponse(
      [
        "capture_id",
        "observation_index",
        "declared_family",
        "computed_css_stack",
        "acquisition_index",
        "state",
        "failure_code",
      ],
      [
        [
          11202,
          0,
          "Page Sans",
          "Page Sans, sans-serif",
          null,
          "source_not_acquired",
          "",
        ],
      ],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/captured-font?captureId=11202&observationIndex=0&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).pipeline.state, "source_not_acquired");
});

test("serves Almendra's verified pinned regular face through a bounded route", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      [
        "source_adapter_id",
        "upstream_release_id",
        "upstream_revision",
        "authoritative_url",
        "release_recorded_at",
        "upstream_path",
        "content_sha256",
        "byte_length",
        "face_index",
        "variation_coordinates",
        "weight_class",
        "width_class",
        "slant",
        "trait_observed_at",
      ],
      [
        [
          "google-fonts-v1",
          "ofl/almendra",
          "00e726a90e0b9698971c37b88c35ef958965448b",
          "https://github.com/google/fonts/tree/00e726a90e0b9698971c37b88c35ef958965448b/ofl/almendra",
          1_784_774_066,
          "ofl/almendra/Almendra-Regular.ttf",
          {
            $type: "bytes",
            base64: "sSemEhIJNTtT2pznO/nTUPdBkNg4TCjt4Xnk+5RA+UY=",
          },
          68_684,
          0,
          bytes(0),
          400,
          5,
          "upright",
          1_785_155_155,
        ],
      ],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/family-font-source?familyId=2780&generation=77",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.parameters.family_id, 2780);
  assert.deepEqual(forwarded.parameters.default_coordinates, bytes(0));
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.equal(forwarded.maxRows, 1);
  assert.match(forwarded.script, /source_adapter_id: 'google-fonts-v1'/);
  assert.match(forwarded.script, /weight - 400/);
  assert.deepEqual(body.source, {
    sourceAdapterId: "google-fonts-v1",
    upstreamReleaseId: "ofl/almendra",
    upstreamRevision: "00e726a90e0b9698971c37b88c35ef958965448b",
    authoritativeUrl:
      "https://github.com/google/fonts/tree/00e726a90e0b9698971c37b88c35ef958965448b/ofl/almendra",
    upstreamPath: "ofl/almendra/Almendra-Regular.ttf",
    contentSha256: "sSemEhIJNTtT2pznO_nTUPdBkNg4TCjt4Xnk-5RA-UY",
    byteLength: 68_684,
    faceIndex: 0,
    variationCoordinates: "",
    weightClass: 400,
    widthClass: 5,
    slant: "upright",
    fontUrl:
      "https://raw.githubusercontent.com/google/fonts/00e726a90e0b9698971c37b88c35ef958965448b/ofl/almendra/Almendra-Regular.ttf",
    format: "truetype",
  });
});

test("returns no fallback when a family has no verified Google Fonts release", async () => {
  const env = serviceEnv(async () =>
    queryResponse(
      [
        "source_adapter_id",
        "upstream_release_id",
        "upstream_revision",
        "authoritative_url",
        "release_recorded_at",
        "upstream_path",
        "content_sha256",
        "byte_length",
        "face_index",
        "variation_coordinates",
        "weight_class",
        "width_class",
        "slant",
        "trait_observed_at",
      ],
      [],
    ),
  );
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/family-font-source?familyId=1&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    observedGeneration: 77,
    familyId: 1,
    source: null,
  });
});

test("fails closed on malformed family font source provenance", async () => {
  const env = serviceEnv(async () =>
    queryResponse(
      [
        "source_adapter_id",
        "upstream_release_id",
        "upstream_revision",
        "authoritative_url",
        "release_recorded_at",
        "upstream_path",
        "content_sha256",
        "byte_length",
        "face_index",
        "variation_coordinates",
        "weight_class",
        "width_class",
        "slant",
        "trait_observed_at",
      ],
      [
        [
          "google-fonts-v1",
          "ofl/almendra",
          "00e726a90e0b9698971c37b88c35ef958965448b",
          "https://attacker.example/google/fonts",
          1,
          "ofl/almendra/Almendra-Regular.ttf",
          bytes(32),
          68_684,
          0,
          bytes(0),
          400,
          5,
          "upright",
          2,
        ],
      ],
    ),
  );
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/family-font-source?familyId=2780&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 502);
  assert.equal(
    (await response.json()).error,
    "family_font_source_query_failed",
  );
});

test("serves capture neighbors from the current active index", async () => {
  const requests = [];
  const query = { $type: "vector", scalarType: "f32", values: [0.25, -0.5] };
  const env = serviceEnv(async (request) => {
    const body = await request.json();
    requests.push(body);
    if (requests.length === 1) {
      return queryResponse(
        [
          "retrieval_generation",
          "index_name",
          "model_id",
          "dimensions",
          "distance",
          "normalization",
          "media_asset_index",
          "embedding",
        ],
        [
          [
            "capture-v1",
            "semantic_generation_index",
            "model",
            2,
            "cosine",
            "l2",
            0,
            query,
          ],
        ],
      );
    }
    return queryResponse(
      ["capture_id", "distance", "title", "origin", "path", "captured_at"],
      [[42, 0.125, "Example", "https://example.com", "/", 1_700_000_000_000]],
    );
  });

  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-captures?captureId=9367&generation=77&limit=100",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].parameters.capture_id, 9367);
  assert.equal(requests[0].expectedGeneration, undefined);
  assert.match(
    requests[1].script,
    /~capture_embedding:semantic_generation_index/,
  );
  assert.equal(requests[1].expectedGeneration, undefined);
  assert.deepEqual(requests[1].parameters, { capture_id: 9367, query });
  assert.equal(requests[1].maxRows, 101);
  assert.match(requests[1].script, /:limit 100/);
  assert.deepEqual(body.results[0], {
    rank: 1,
    captureId: 42,
    distance: 0.125,
    title: "Example",
    origin: "https://example.com",
    path: "/",
    capturedAt: 1_700_000_000_000,
    screenshotUrl: "https://pin.fontofweb.com/42",
  });
});

test("rejects malformed similarity requests before querying", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
  });
  const requests = [
    "https://proxy.test/v1/similar-fonts?familyId=Inter&generation=77",
    "https://proxy.test/v1/similar-captures?captureId=1&generation=0",
    "https://proxy.test/v1/similar-captures?captureId=1&generation=77&limit=101",
    "https://proxy.test/v1/similar-fonts?familyId=109&generation=77&extra=true",
  ];
  for (const url of requests) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "invalid_similarity_request",
    });
  }
  assert.equal(calls, 0);
});

// None of these routes reads the catalogue version, so a page that has no catalogue need not send one.
const VERSION_OPTIONAL = [
  "/v1/capture?captureId=9367",
  "/v1/capture-evidence?captureId=9367",
  "/v1/term-values?termId=typography.role.body",
  "/v1/relation-columns?relation=capture",
  "/v1/family-font-source?familyId=2780",
  "/v1/captured-font?captureId=9367&observationIndex=0",
  "/v1/similar-captured-fonts?captureId=9367&observationIndex=0",
  "/v1/family-font-usage?familyId=109",
  "/v1/similar-fonts?familyId=109",
  "/v1/similar-captures?captureId=9367",
];

for (const path of VERSION_OPTIONAL) {
  test(`answers ${path.split("?")[0]} without a catalogue version, and refuses a malformed one`, async () => {
    let queries = 0;
    const env = serviceEnv(async () => {
      queries += 1;
      return Response.json({ code: "corpus_unavailable" }, { status: 503 });
    });
    const without = await worker.fetch(new Request(`https://proxy.test${path}`), env);
    assert.notEqual(without.status, 400);
    assert.equal(queries, 1);

    for (const version of ["0", "-1", "1.5", "latest", ""]) {
      const malformed = await worker.fetch(new Request(`https://proxy.test${path}&generation=${version}`), env);
      assert.equal(malformed.status, 400, version);
    }
    assert.equal(queries, 1);
  });
}

test("still needs a version to choose which details bundle to send", async () => {
  const response = await worker.fetch(
    new Request("https://phase-missing.test/v1/query?phase=details"),
    serviceEnv(async () => { throw new Error("must not query"); }),
  );
  assert.equal(response.status, 400);
});

test("lets visitors share a family font source, and keeps errors out of caches", async () => {
  const headers = ["source_adapter_id", "upstream_release_id", "upstream_revision", "authoritative_url",
    "release_recorded_at", "upstream_path", "content_sha256", "byte_length", "face_index",
    "variation_coordinates", "weight_class", "width_class", "slant", "trait_observed_at"];
  const found = await worker.fetch(
    new Request("https://proxy.test/v1/family-font-source?familyId=999"),
    serviceEnv(async () => queryResponse(headers, [])),
  );
  assert.equal(found.status, 200);
  assert.equal(found.headers.get("cache-control"), "public, max-age=3600, s-maxage=86400");

  const failed = await worker.fetch(
    new Request("https://proxy.test/v1/family-font-source?familyId=999"),
    serviceEnv(async () => Response.json({ code: "corpus_unavailable" }, { status: 503 })),
  );
  assert.ok(failed.status >= 500);
  assert.equal(failed.headers.get("cache-control"), "no-store");
});

test("reads font traits only for the chosen family's files", async () => {
  let script;
  await worker.fetch(
    new Request("https://proxy.test/v1/family-font-source?familyId=2780"),
    serviceEnv(async (request) => {
      ({ script } = await request.json());
      return Response.json({ code: "corpus_unavailable" }, { status: 503 });
    }),
  );
  assert.match(script, /latest_trait\[[^\]]*\] :=\s+family_file\[/);
});

test("rejects malformed family font source requests before querying", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
  });
  const urls = [
    "https://proxy.test/v1/family-font-source?familyId=Almendra&generation=77",
    "https://proxy.test/v1/family-font-source?familyId=2780&generation=0",
    "https://proxy.test/v1/family-font-source?familyId=2780&generation=77&url=https://attacker.example",
  ];
  for (const url of urls) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "invalid_font_source_request",
    });
  }
  assert.equal(calls, 0);
});

test("returns an empty result when a capture has no active embedding", async () => {
  const env = serviceEnv(async () =>
    queryResponse(
      [
        "retrieval_generation",
        "index_name",
        "model_id",
        "dimensions",
        "distance",
        "normalization",
        "media_asset_index",
        "embedding",
      ],
      [],
    ),
  );
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/similar-captures?captureId=1&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    observedGeneration: 77,
    target: { captureId: 1, available: false },
    results: [],
  });
});

test("serves bounded capture effects from the current corpus", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      ["kind", "identity", "values"],
      [
        ["radius", 0, [8_000, 12, "dom_computed_style"]],
        ["completeness", "radius_observation", ["complete", 1, 1, 0, null]],
      ],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/capture-evidence?captureId=42&generation=77",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.parameters.capture_id, 42);
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.equal(body.evidence.radius[0].values[0], 8_000);
  assert.equal(body.evidence.completeness[0].identity, "radius_observation");
  assert.match(forwarded.script, /capture_text_style/);
  assert.match(forwarded.script, /capture_historical_font_attribution/);
  assert.match(forwarded.script, /historical_capture_color_observation/);
});

test("serves exact term support values from the current corpus", async () => {
  let forwarded;
  const headers = [
    "capture_id",
    "assignment_scope",
    "confidence",
    "resolution_kind",
    "evidence_index",
    "evidence_kind",
    "support_kind",
    "support_index",
    "values",
  ];
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(headers, [
      [
        42,
        "capture",
        0.9,
        "automatic",
        0,
        "measured_observation",
        "text_style",
        0,
        [
          null,
          "unknown",
          400,
          null,
          16_000,
          24_000,
          null,
          17,
          17,
          17,
          null,
          10,
        ],
      ],
    ]);
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/term-values?termId=typography.role.body&generation=77",
    ),
    env,
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(forwarded.parameters.term_id, "typography.role.body");
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.deepEqual(body.rows[0].slice(0, 4), [42, "capture", 0.9, "automatic"]);
});

test("serves columns only for a validated relation name", async () => {
  let forwarded;
  const env = serviceEnv(async (request) => {
    forwarded = await request.json();
    return queryResponse(
      ["column", "is_key", "index", "type", "has_default", "default_expr"],
      [["id", true, 0, "Int", false, null]],
    );
  });
  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/relation-columns?relation=capture&generation=77",
    ),
    env,
  );
  const rejected = await worker.fetch(
    new Request(
      "https://proxy.test/v1/relation-columns?relation=capture%20%3Alimit%201&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.equal(forwarded.script, "::columns capture");
  assert.equal(forwarded.expectedGeneration, undefined);
  assert.equal(rejected.status, 400);
});

test("restarts a current-corpus lookup after a typed generation conflict", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
    if (calls === 1) {
      return Response.json(
        { code: "corpus_generation_changed", recoverable: true },
        { status: 409 },
      );
    }
    return queryResponse(
      ["kind", "identity", "values"],
      [["radius", 0, [8_000, 12, "dom_computed_style"]]],
      { observedGeneration: 78 },
    );
  });

  const response = await worker.fetch(
    new Request(
      "https://proxy.test/v1/capture-evidence?captureId=42&generation=77",
    ),
    env,
  );

  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.equal((await response.json()).observedGeneration, 78);
});

test("rejects malformed evidence requests before querying", async () => {
  let calls = 0;
  const env = serviceEnv(async () => {
    calls += 1;
  });
  const urls = [
    "https://proxy.test/v1/capture-evidence?captureId=0&generation=77",
    "https://proxy.test/v1/term-values?termId=bad%20term&generation=77",
    "https://proxy.test/v1/relation-columns?relation=capture&generation=77&extra=1",
  ];
  for (const url of urls) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 400);
  }
  assert.equal(calls, 0);
});

function serviceEnv(fetch) {
  return { FUDGE_SERVICE: { fetch } };
}

function queryResponse(headers, rows, overrides = {}) {
  return Response.json({
    observedGeneration: 77,
    returnedRows: rows.length,
    truncated: false,
    result: { headers, rows },
    ...overrides,
  });
}

function bytes(length) {
  return {
    $type: "bytes",
    base64: Buffer.from(Array.from({ length }, (_, index) => index)).toString(
      "base64",
    ),
  };
}

test("capture evidence carries each observation's identity-resolved family and reviewed display name", async () => {
  const { CAPTURE_EVIDENCE_QUERY } = await import("./evidence-queries.js");
  assert.match(CAPTURE_EVIDENCE_QUERY, /kind = 'font_identity',\s+values = \[declared_family, canonical_family_id, family_name\]/);
  assert.match(CAPTURE_EVIDENCE_QUERY, /\*primary_font_face_resolution\{\s+content_sha256, logical_face_id, state: 'confirmed'/);
  assert.match(CAPTURE_EVIDENCE_QUERY, /kind = 'font_display_name',\s+values = \[raw_family, display_family\]/);
});
