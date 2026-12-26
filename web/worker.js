// Runs the engine away from the page so the crowd keeps moving while it works.
import { learn, scoreFile } from "./engine/run.js";

let model;

/** { file, options } learns; { score: file } scores with the model already learned. */
export async function job({ file, options, score }, post) {
  let parts = [], held = 0, blob = new Blob([]);
  // Text is packed into a Blob as it comes, which the browser can keep out of memory.
  const sink = text => { parts.push(text); held += text.length; if (held > 8e6) { blob = new Blob([blob, ...parts]); parts = []; held = 0; } };
  let last = 0;
  const say = (stage, detail) => { const now = performance.now(); if (detail.share === undefined || detail.share === 1 || now - last > 80) { last = now; post({ stage, detail }); } };
  try {
    if (score) {
      let bytes = 0;
      const out = await scoreFile(score, model, sink, () => say("score", { share: Math.min(0.99, ++bytes / 100) }));
      post({ scored: { ...out, name: score.name, csv: new Blob([blob, ...parts], { type: "text/csv" }) } });
    } else {
      const result = await learn(file, options, say, sink);
      model = result.model;
      post({ result: { ...result, csv: new Blob([blob, ...parts], { type: "text/csv" }) } });
    }
  } catch (error) {
    if (!error.facts) console.error(error);
    post({ error: error.message, facts: error.facts, wasScoring: !!score });
  }
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) onmessage = event => job(event.data, postMessage);
