export const CAPTURE_SIMILARITY_TARGET_QUERY = String.raw`
?[retrieval_generation, index_name, model_id, dimensions, distance,
  normalization, media_asset_index, embedding] :=
  *capture_retrieval_active{
    singleton: 'current',
    active_generation_id: retrieval_generation
  },
  *capture_retrieval_generation{
    generation_id: retrieval_generation,
    index_name,
    model_id,
    dimensions,
    distance,
    normalization
  },
  *capture_embedding{
    generation_id: retrieval_generation,
    capture_id: $capture_id,
    media_asset_index,
    modality: 'screenshot',
    embedding
  }

:order media_asset_index
:limit 1
`.trim();

export function captureSimilarityQuery(indexName, resultLimit) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(indexName)) {
    throw new Error("Invalid capture similarity index");
  }
  if (
    !Number.isSafeInteger(resultLimit) ||
    resultLimit < 1 ||
    resultLimit > 100
  ) {
    throw new Error("Invalid capture similarity limit");
  }
  const candidateLimit = resultLimit + 1;
  return String.raw`
?[capture_id, distance, title, origin, path, captured_at] :=
  *capture_retrieval_active{
    singleton: 'current',
    active_generation_id: retrieval_generation
  },
  ~capture_embedding:${indexName}{
    generation_id: retrieval_generation,
    capture_id |
    query: $query,
    k: ${candidateLimit},
    ef: 128,
    bind_distance: distance
  },
  capture_id != $capture_id,
  *capture{id: capture_id, page_id, title, captured_at},
  *page{id: page_id, domain_id, path},
  *domain{id: domain_id, origin}

:sort distance
:limit ${resultLimit}
`.trim();
}
