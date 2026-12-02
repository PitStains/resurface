import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { mirrorManifest } from "./manifest.ts";

/**
 * Query embedding in the browser (Phase B2), self-hosted so nothing leaves the
 * mirror. Same model and options as the server (packages/core/src/embeddings.ts):
 * Xenova/all-MiniLM-L6-v2, dtype "q8", mean pooling, normalized. The model comes
 * from /models (copied out of the local cache by the exporter) and the ONNX
 * runtime wasm from our own bundle — no Hugging Face CDN, no external calls.
 *
 * Loaded lazily: a browse- or keyword-only session never pays the ~23 MiB model
 * download; it happens only on the first meaning or smart query.
 */

let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

function getExtractor(): Promise<FeatureExtractionPipeline> {
  return (extractorPromise ??= (async () => {
    const { model } = await mirrorManifest();
    // Load only from the mirror (in the browser allowLocalModels defaults to
    // false), and never reach out to the Hugging Face CDN.
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = "/models/"; // /models/Xenova/all-MiniLM-L6-v2/...
    // The ONNX runtime wasm is emitted as a build asset by Vite (onnxruntime-web
    // references it via new URL(import.meta.url)), so it self-hosts from the
    // mirror with no extra copy. Stay single-threaded — Cloudflare Pages sets no
    // cross-origin-isolation headers, so SharedArrayBuffer (wasm threads) are
    // unavailable anyway.
    const wasm = env.backends?.onnx?.wasm;
    if (wasm) wasm.numThreads = 1;
    const extractor = await pipeline("feature-extraction", model, { dtype: "q8", device: "wasm" });
    return extractor as FeatureExtractionPipeline;
  })());
}

/** Embed a query string to a 384-d unit vector, matching the stored vectors. */
export async function embedQuery(text: string): Promise<Float32Array> {
  const extractor = await getExtractor();
  const out = await extractor(text, { pooling: "mean", normalize: true });
  return out.data as Float32Array;
}
